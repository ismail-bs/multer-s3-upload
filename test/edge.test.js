'use strict';

// Rare orders of events: a file stream that is dead before the upload starts, an application that
// replaces `req.body`, and requests that S3 never answers.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough, Readable } = require('node:stream');
const multerS3 = require('../index.js');
const { detect } = require('../lib/detect.js');
const { setup, post, pattern, sleep, MB } = require('./support/app.js');

const byName = { key: (req, file, cb) => cb(null, file.originalname) };
const slowKey = { key: (req, file, cb) => setTimeout(() => cb(null, file.originalname), 20) };

/** A stand-in for the S3 client that records the commands and answers as told. */
function fakeClient(answer = () => undefined) {
  const sent = [];
  return {
    sent,
    config: {},
    send: async (command) => {
      const op = command.constructor.name.replace(/Command$/, '');
      sent.push(op);
      const result = await answer(op, command.input);
      if (result instanceof Error) throw result;
      return { ETag: '"e"', UploadId: 'u1', ...result };
    },
  };
}

function handle(storage, req, file) {
  return new Promise((resolve) =>
    storage._handleFile(req, file, (error, info) => resolve(error || info)),
  );
}

function request(extra = {}) {
  return Object.assign(new EventEmitter(), { complete: true, body: Object.create(null), ...extra });
}

function collectWarnings(t) {
  const warnings = [];
  const onWarning = (warning) => warnings.push([warning.code, warning.message]);
  process.on('warning', onWarning);
  t.after(() => process.off('warning', onWarning));
  return warnings;
}

const viaAuto = (req, file, cb) => multerS3.AUTO_CONTENT_TYPE(req, file, cb);

test('AUTO_CONTENT_TYPE called directly: a file stream that is already dead is an error, not an empty file', async () => {
  for (const reason of [undefined, new Error('Unexpected end of form')]) {
    const s3 = fakeClient();
    const storage = multerS3({ s3, bucket: 'b', ...slowKey, contentType: viaAuto });
    const stream = new PassThrough();
    stream.on('error', () => {});
    const pending = handle(storage, request(), { stream, originalname: 'cut.bin' });
    // The file dies while the key is still being chosen.
    stream.destroy(reason);
    const result = await pending;
    assert.ok(result instanceof Error);
    assert.equal(
      reason ? result.message : result.code,
      reason ? 'Unexpected end of form' : 'ERR_STREAM_PREMATURE_CLOSE',
    );
    assert.deepEqual(s3.sent, []);
  }
});

test('a content type function that answers late, after the file stream has failed, still gets an end', async () => {
  for (const reason of [undefined, new Error('cut')]) {
    const s3 = fakeClient();
    const storage = multerS3({
      s3,
      bucket: 'b',
      ...byName,
      contentType: (req, file, cb) =>
        multerS3.AUTO_CONTENT_TYPE(req, file, (error, mime, stream) =>
          setTimeout(() => cb(error, mime, stream), 50),
        ),
    });
    const stream = new PassThrough();
    stream.on('error', () => {});
    const pending = handle(storage, request(), { stream, originalname: 'late.bin' });
    stream.write(Buffer.alloc(3000, 1));
    setTimeout(() => stream.destroy(reason), 10);
    const result = await Promise.race([pending, sleep(2000).then(() => 'no answer')]);
    assert.ok(result instanceof Error, String(result));
    assert.equal(
      reason ? result.message : result.code,
      reason ? 'cut' : 'ERR_STREAM_PREMATURE_CLOSE',
    );
    assert.deepEqual(s3.sent, []);
  }
});

test('AUTO_CONTENT_TYPE called directly, its stream not passed on: the whole file is stored', async (t) => {
  const app = await setup({
    storage: {
      ...byName,
      contentType: (req, file, cb) =>
        multerS3.AUTO_CONTENT_TYPE(req, file, (error, mime) => cb(error, mime)),
    },
  });
  t.after(app.close);
  for (const size of [10, 3 * MB + 8, 12 * MB]) {
    const data = Buffer.concat([Buffer.from('%PDF-1.7\n'), pattern(size)]);
    const { status, body } = await post(app.base, '/one', [{ name: `f${size}.pdf`, data }]);
    assert.equal(status, 200);
    assert.equal(body.file.size, data.length);
    assert.equal(body.file.contentType, 'application/pdf');
    assert.ok(app.fake.objects.get(`b/f${size}.pdf`).body.equals(data));
  }
});

test('an application that replaces req.body does not start a new attempt', async () => {
  const s3 = fakeClient((op, input) => (input.Key === 'bad' ? new Error('S3 is busy') : undefined));
  const storage = multerS3({ s3, bucket: 'b', ...byName });
  const file = (name) => ({ stream: Readable.from([Buffer.from('hello')]), originalname: name });
  const req = request();
  assert.equal((await handle(storage, req, file('f0'))).size, 5);
  assert.equal((await handle(storage, req, file('bad'))).message, 'S3 is busy');
  req.body = { ...req.body };
  assert.equal((await handle(storage, req, file('f1'))).code, 'ERR_REQUEST_FAILED');
  // Multer's own new run has a body without prototype: that is a new attempt.
  req.body = Object.create(null);
  assert.equal((await handle(storage, req, file('f2'))).size, 5);
  assert.deepEqual(s3.sent, ['PutObject', 'PutObject', 'PutObject']);
});

test('after req.body was replaced, a failure or a client that leaves still stops the earlier uploads', async () => {
  for (const how of ['later file fails', 'client leaves']) {
    const s3 = fakeClient((op, input) =>
      input.Key === 'bad' ? new Error('S3 is busy') : undefined,
    );
    const storage = multerS3({ s3, bucket: 'b', ...byName });
    const req = request({ complete: false });
    const long = new PassThrough();
    const first = handle(storage, req, { stream: long, originalname: 'long' });
    long.write(Buffer.alloc(6 * MB));
    await sleep(30);
    req.body = { ...req.body };
    const second =
      how === 'client leaves'
        ? handle(storage, req, { stream: new PassThrough(), originalname: 'other' })
        : handle(storage, req, { stream: Readable.from([Buffer.from('x')]), originalname: 'bad' });
    if (how === 'client leaves') {
      await sleep(10);
      req.emit('close');
    }
    const results = await Promise.race([
      Promise.all([first, second]),
      sleep(2000).then(() => 'no answer'),
    ]);
    assert.notEqual(results, 'no answer', how);
    assert.ok(results[0] instanceof Error, how);
    assert.ok(results[1] instanceof Error, how);
    assert.equal(s3.sent.filter((op) => op === 'CreateMultipartUpload').length, 1, how);
    assert.equal(s3.sent.filter((op) => op === 'AbortMultipartUpload').length, 1, how);
    assert.ok(!s3.sent.includes('CompleteMultipartUpload'), how);
  }
});

test('a new run on a request whose client has already left stores nothing', async () => {
  const s3 = fakeClient();
  const storage = multerS3({ s3, bucket: 'b', ...byName });
  const file = () => ({ stream: Readable.from([Buffer.from('hello')]), originalname: 'f' });
  const req = request();
  assert.equal((await handle(storage, req, file())).size, 5);
  Object.assign(req, { destroyed: true, complete: false, body: Object.create(null) });
  assert.equal((await handle(storage, req, file())).code, 'ERR_REQUEST_FAILED');
  assert.deepEqual(s3.sent, ['PutObject']);
});

test('a request that S3 never answers: the warning says that something may be there', async (t) => {
  const warnings = collectWarnings(t);
  const timeout = () => Object.assign(new Error('socket timed out'), { name: 'TimeoutError' });
  const refused = () =>
    Object.assign(new Error('Access Denied'), {
      name: 'AccessDenied',
      $metadata: { httpStatusCode: 403 },
    });
  const noSuchUpload = () =>
    Object.assign(new Error('gone'), { name: 'NoSuchUpload', $metadata: { httpStatusCode: 404 } });
  const cases = [
    ['PutObject', 10, timeout, /an object may be in the bucket "b" at the key "k"/],
    [
      'CreateMultipartUpload',
      6 * MB,
      timeout,
      /an unfinished multipart upload may be in the bucket "b" at the key "k"/,
    ],
    ['CompleteMultipartUpload', 6 * MB, timeout, /an object may be/, noSuchUpload],
    // Also when the abort goes through: some S3 services accept it after the object was made.
    ['CompleteMultipartUpload', 6 * MB, timeout, /an object may be/],
    // S3 answered, with a refusal: nothing was made.
    ['PutObject', 10, refused, undefined],
    ['CreateMultipartUpload', 6 * MB, refused, undefined],
    // A part that was never answered is removed by the abort.
    ['UploadPart', 6 * MB, timeout, undefined],
  ];
  for (const [failing, size, failure, expected, abortAnswer] of cases) {
    warnings.length = 0;
    const s3 = fakeClient((op) =>
      op === failing
        ? failure()
        : op === 'AbortMultipartUpload' && abortAnswer
          ? abortAnswer()
          : undefined,
    );
    const storage = multerS3({ s3, bucket: 'b', key: (req, file, cb) => cb(null, 'k') });
    const result = await handle(storage, request(), {
      stream: Readable.from([Buffer.alloc(size)]),
    });
    await sleep(20);
    assert.ok(result instanceof Error, failing);
    assert.equal(result.message, failure().message, failing);
    if (expected) {
      assert.equal(warnings.length, 1, failing);
      assert.equal(warnings[0][0], 'MULTER_S3_UPLOAD_LEFTOVER');
      assert.match(warnings[0][1], expected);
      assert.match(warnings[0][1], /^S3 did not answer/);
    } else {
      assert.deepEqual(warnings, [], failing);
    }
    // Nothing is deleted blindly: an object that was at the key before could be lost.
    assert.ok(!s3.sent.includes('DeleteObject'), failing);
  }
});

test('a real request timeout of the S3 client gives that warning', async (t) => {
  let NodeHttpHandler;
  for (const name of ['@smithy/node-http-handler', '@aws-sdk/node-http-handler']) {
    try {
      ({ NodeHttpHandler } = require(name));
      break;
    } catch {
      // The other name, in other versions of the AWS SDK.
    }
  }
  if (!NodeHttpHandler) return t.skip('this AWS SDK has no request handler to configure');
  const warnings = collectWarnings(t);
  const app = await setup({
    storage: byName,
    s3: { delay: (entry) => (entry.op === 'PutObject' ? 600 : 0) },
    clientOptions: {
      requestHandler: new NodeHttpHandler({
        requestTimeout: 150,
        socketTimeout: 150,
        throwOnRequestTimeout: true,
      }),
    },
  });
  t.after(app.close);
  const { status } = await post(app.base, '/one', [{ name: 'slow.bin', data: pattern(100) }]);
  assert.equal(status, 500);
  await sleep(700);
  // S3 did store it, after the client had given up.
  assert.ok(app.fake.objects.has('b/slow.bin'));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0][1], /an object may be in the bucket "b" at the key "slow.bin"/);
});

test('an abort that S3 answers with "no such upload" leaves nothing and gives no warning', async (t) => {
  const warnings = collectWarnings(t);
  const s3 = fakeClient((op) =>
    op === 'UploadPart'
      ? new Error('part refused')
      : op === 'AbortMultipartUpload'
        ? Object.assign(new Error('gone'), {
            name: 'NoSuchUpload',
            $metadata: { httpStatusCode: 404 },
          })
        : undefined,
  );
  const storage = multerS3({ s3, bucket: 'b', ...byName });
  const result = await handle(storage, request(), {
    stream: Readable.from([Buffer.alloc(6 * MB)]),
    originalname: 'k',
  });
  await sleep(20);
  assert.equal(result.message, 'part refused');
  assert.equal(result.cause, undefined);
  assert.deepEqual(warnings, []);
});

test('a removal names the version, so a bucket with versioning keeps nothing', async () => {
  const inputs = [];
  const s3 = {
    config: {},
    send: async (command) => {
      inputs.push([command.constructor.name, command.input]);
      return { ETag: '"e"', UploadId: 'u1', VersionId: 'v7' };
    },
  };
  const storage = multerS3({ s3, bucket: 'b', ...byName });
  const remove = (file) => new Promise((resolve) => storage._removeFile({}, file, resolve));
  // What Multer asks for, with the file that the engine gave it.
  const stored = await handle(storage, request(), {
    stream: Readable.from([Buffer.from('hello')]),
    originalname: 'k',
  });
  assert.equal(stored.versionId, 'v7');
  assert.equal(await remove(stored), null);
  assert.deepEqual(inputs.at(-1), [
    'DeleteObjectCommand',
    { Bucket: 'b', Key: 'k', VersionId: 'v7' },
  ]);
  // A bucket without versioning gives no id: the request stays as it was.
  for (const versionId of [undefined, null, '']) {
    await remove({ bucket: 'b', key: 'k', versionId });
    assert.deepEqual(inputs.at(-1), ['DeleteObjectCommand', { Bucket: 'b', Key: 'k' }]);
  }
});

test('a stop during the last request removes the stored version, small and large files', async () => {
  for (const size of [10, 6 * MB]) {
    const inputs = [];
    let upload;
    const last = size === 10 ? 'PutObjectCommand' : 'CompleteMultipartUploadCommand';
    const s3 = {
      config: {},
      send: async (command) => {
        const name = command.constructor.name;
        inputs.push([name, command.input]);
        // The client leaves while the last request is on its way.
        if (name === last) req.emit('close');
        return { ETag: '"e"', UploadId: 'u1', VersionId: name === last ? 'v9' : undefined };
      },
    };
    const storage = multerS3({ s3, bucket: 'b', ...byName });
    const req = request({ complete: false });
    upload = await handle(storage, req, {
      stream: Readable.from([Buffer.alloc(size)]),
      originalname: 'k',
    });
    assert.equal(upload.code, 'ECONNRESET', String(size));
    assert.deepEqual(
      inputs.at(-1),
      ['DeleteObjectCommand', { Bucket: 'b', Key: 'k', VersionId: 'v9' }],
      String(size),
    );
  }
});

test('_removeFile without a file does nothing', async () => {
  const s3 = fakeClient();
  const storage = multerS3({ s3, bucket: 'b' });
  for (const file of [undefined, null]) {
    assert.equal(await new Promise((resolve) => storage._removeFile({}, file, resolve)), null);
  }
  assert.deepEqual(s3.sent, []);
});

test('a file of the MP4 family gets the same type whatever the length of its header', () => {
  const header = (brand, size) => {
    const buffer = Buffer.alloc(64);
    buffer.writeUInt32BE(size, 0);
    buffer.write('ftyp' + brand, 4, 'latin1');
    buffer.write('isomiso2', 16, 'latin1');
    return buffer;
  };
  const expected = {
    isom: 'video/mp4',
    'M4V ': 'video/x-m4v',
    M4VH: 'video/x-m4v',
    M4VP: 'video/x-m4v',
    'M4A ': 'audio/m4a',
    'M4B ': 'audio/mp4',
    'F4A ': 'audio/mp4',
    'qt  ': 'video/quicktime',
    '3gp5': 'video/3gpp',
    'crx ': 'image/x-canon-cr3',
    MSNV: 'video/mp4',
    zzzz: 'video/mp4',
  };
  for (const [brand, type] of Object.entries(expected)) {
    // A brand that is not in the table counts only in a header of a believable length.
    const known = brand !== 'zzzz';
    for (const size of [0x14, 0x18, 0x1c, 0x20, 0x24, ...(known ? [0, 1, 0xffffffff] : [])]) {
      assert.equal(detect(header(brand, size)), type, `${brand}, header length ${size}`);
    }
  }
});

/** An S3 client stand-in that runs the middleware of each command, as the SDK does, with retries. */
function retryingClient(attempts) {
  const sent = [];
  return {
    sent,
    config: {},
    send: async (command) => {
      const op = command.constructor.name.replace(/Command$/, '');
      const stack = command.middlewareStack.clone();
      const plan = attempts[op] || [];
      let count = 0;
      const handler = stack.resolve(async () => {
        sent.push(op);
        const answer = plan[count++];
        if (answer instanceof Error) throw answer;
        return { response: {}, output: { ETag: '"e"', UploadId: 'u' + count, ...answer } };
      }, {});
      let last;
      for (let n = 0; n < 3; n++) {
        try {
          return (await handler({ input: command.input, request: {} })).output;
        } catch (error) {
          last = error;
          if (error.$metadata && error.$metadata.httpStatusCode < 500) break;
        }
      }
      throw last;
    },
  };
}

test('an attempt without answer that the SDK repeated is not forgotten', async (t) => {
  const warnings = collectWarnings(t);
  const timeout = () => Object.assign(new Error('timed out'), { name: 'TimeoutError' });
  const status = (code, name = 'Injected') =>
    Object.assign(new Error('injected ' + code), { name, $metadata: { httpStatusCode: code } });
  const cases = [
    // [what is tried, file size, answers per operation, error for the application, warnings]
    [
      'put: timeout, then refused',
      10,
      { PutObject: [timeout(), status(403)] },
      'injected 403',
      [/an object may be/],
    ],
    [
      'put: timeout, then two errors',
      10,
      { PutObject: [timeout(), status(500), status(500)] },
      'injected 500',
      [/an object may be/],
    ],
    // The second attempt wrote the same key: what is there is the file.
    ['put: timeout, then stored', 10, { PutObject: [timeout(), {}] }, undefined, []],
    [
      'create: timeout, then made',
      6 * MB,
      { CreateMultipartUpload: [timeout(), {}] },
      undefined,
      [/an unfinished multipart upload may be/],
    ],
    [
      'create: timeout, then refused',
      6 * MB,
      { CreateMultipartUpload: [timeout(), status(403)] },
      'injected 403',
      [/an unfinished multipart upload may be/],
    ],
    [
      'complete: timeout, then "no such upload"',
      6 * MB,
      {
        CompleteMultipartUpload: [timeout(), status(404, 'NoSuchUpload')],
        AbortMultipartUpload: [status(404, 'NoSuchUpload')],
      },
      'injected 404',
      [/an object may be/],
    ],
    [
      'complete: timeout, then done',
      6 * MB,
      { CompleteMultipartUpload: [timeout(), {}] },
      undefined,
      [],
    ],
    // An abort that is not answered: nobody knows, and the words say so.
    [
      'abort: timeout',
      6 * MB,
      { UploadPart: [status(403)], AbortMultipartUpload: [timeout(), timeout(), timeout()] },
      'injected 403',
      [/^S3 did not answer, so an unfinished multipart upload may be/],
    ],
    ['nothing unusual', 6 * MB, {}, undefined, []],
  ];
  for (const [name, size, attempts, message, expected] of cases) {
    warnings.length = 0;
    const s3 = retryingClient(attempts);
    const storage = multerS3({ s3, bucket: 'b', key: (req, file, cb) => cb(null, 'k') });
    const result = await handle(storage, request(), {
      stream: Readable.from([Buffer.alloc(size)]),
    });
    await sleep(20);
    if (message) assert.equal(result.message, message, name);
    else assert.equal(result.size, size, name);
    assert.equal(warnings.length, expected.length, `${name}: ${JSON.stringify(warnings)}`);
    expected.forEach((pattern, i) => assert.match(warnings[i][1], pattern, name));
    assert.ok(!s3.sent.includes('DeleteObject'), name);
  }
});

test('AUTO_CONTENT_TYPE called directly in unusual ways still stores the whole file', async (t) => {
  const AUTO = multerS3.AUTO_CONTENT_TYPE;
  const ways = {
    'called twice': (req, file, cb) => AUTO(req, file, () => AUTO(req, file, cb)),
    'called twice, stream not passed on': (req, file, cb) =>
      AUTO(req, file, () => AUTO(req, file, (error, mime) => cb(error, mime))),
    'called with another object for the same stream': (req, file, cb) =>
      AUTO(req, { stream: file.stream }, (error, mime) => cb(error, mime)),
    'file.stream itself passed on': (req, file, cb) =>
      AUTO(req, file, (error, mime) => cb(error, mime, file.stream)),
  };
  for (const [name, contentType] of Object.entries(ways)) {
    const app = await setup({ storage: { ...byName, contentType } });
    for (const size of [4, 70000, 12 * MB]) {
      const data = Buffer.concat([Buffer.from('%PDF-1.7\n'), pattern(size)]);
      const answer = await Promise.race([
        post(app.base, '/one', [{ name: `f${size}`, data }]),
        sleep(5000).then(() => ({ status: 'no answer' })),
      ]);
      assert.equal(answer.status, 200, `${name}, ${size}`);
      assert.equal(answer.body.file.size, data.length, `${name}, ${size}`);
      assert.equal(answer.body.file.contentType, 'application/pdf', `${name}, ${size}`);
      assert.ok(app.fake.objects.get(`b/f${size}`).body.equals(data), `${name}, ${size}`);
    }
    await app.close();
  }
  void t;
});

test('AUTO_CONTENT_TYPE called directly, then an own stream or an error: the request still ends', async () => {
  const AUTO = multerS3.AUTO_CONTENT_TYPE;
  const own = await setup({
    storage: {
      ...byName,
      contentType: (req, file, cb) =>
        AUTO(req, file, (error, mime) => cb(error, mime, Readable.from([Buffer.from('own')]))),
    },
  });
  const refusing = await setup({
    storage: {
      ...byName,
      contentType: (req, file, cb) => AUTO(req, file, () => cb(new Error('not wanted'))),
    },
  });
  for (const size of [10, 20 * MB]) {
    const data = pattern(size);
    const first = await Promise.race([
      post(own.base, '/one', [{ name: `o${size}`, data }]),
      sleep(8000).then(() => ({ status: 'no answer' })),
    ]);
    assert.equal(first.status, 200, String(size));
    assert.equal(first.body.file.size, 3);
    assert.equal(own.fake.objects.get(`b/o${size}`).body.toString(), 'own');
    const second = await Promise.race([
      post(refusing.base, '/one', [{ name: `r${size}`, data }]),
      sleep(8000).then(() => ({ status: 'no answer' })),
    ]);
    assert.equal(second.status, 500, String(size));
    assert.equal(second.body.message, 'not wanted');
    assert.equal(refusing.fake.objects.size, 0);
  }
  await own.close();
  await refusing.close();
});

test('image and audio brands of the MP4 container are not taken for video', () => {
  const box = (...brands) => {
    const buffer = Buffer.alloc(64);
    buffer.writeUInt32BE(8 + 4 + 4 + 4 * (brands.length - 1), 0);
    buffer.write('ftyp' + brands[0], 4, 'latin1');
    brands.slice(1).forEach((brand, i) => buffer.write(brand, 16 + 4 * i, 'latin1'));
    return buffer;
  };
  const expected = [
    [['heim', 'mif1', 'heim'], 'image/heic'],
    [['heis', 'msf1', 'heis'], 'image/heic'],
    [['hevm', 'hevm'], 'image/heic'],
    [['hevs', 'hevs'], 'image/heic'],
    [['mif2', 'mif2', 'miaf'], 'image/heif'],
    [['mif2', 'mif2', 'avif'], 'image/avif'],
    [['avci', 'avci'], 'image/heif'],
    [['avcs', 'avcs'], 'image/heif'],
    [['3g2a', '3g2a'], 'video/3gpp2'],
    [['3gp4', '3gp4'], 'video/3gpp'],
    [['M4P ', 'M4P '], 'audio/mp4'],
    [['M4R ', 'M4R '], 'audio/mp4'],
    [['aax ', 'aax '], 'audio/mp4'],
  ];
  for (const [brands, type] of expected) assert.equal(detect(box(...brands)), type, brands[0]);
});

test('text that only has the letters "ftyp" in the fourth place is not a video', () => {
  for (const text of [
    'the ftyp box is a header',
    'id,\nftyp,name\n1,2,3',
    '<!--ftyp box--><svg xmlns="http://www.w3.org/2000/svg"></svg>',
  ]) {
    const type = detect(Buffer.from(text));
    assert.notEqual(type, 'video/mp4', text);
  }
  assert.equal(
    detect(Buffer.from('<!--ftyp box--><svg xmlns="http://www.w3.org/2000/svg"></svg>')),
    'image/svg+xml',
  );
  // A generic image brand is not turned into audio or video by its list of brands.
  const box = Buffer.alloc(32);
  box.writeUInt32BE(24, 0);
  box.write('ftypmif1', 4, 'latin1');
  box.write('M4A qt  ', 16, 'latin1');
  assert.equal(detect(box), 'image/heif');
});

test('AUTO_CONTENT_TYPE called directly: a reader that the application attaches late loses nothing', async () => {
  const AUTO = multerS3.AUTO_CONTENT_TYPE;
  const later = {
    'after a promise': (run) => Promise.resolve().then(run),
    'after setImmediate': (run) => setImmediate(run),
    'after 20 ms': (run) => setTimeout(run, 20),
  };
  for (const [name, defer] of Object.entries(later)) {
    const app = await setup({
      storage: {
        ...byName,
        contentType: (req, file, cb) =>
          AUTO(req, file, (error, mime, stream) => {
            const out = new PassThrough();
            cb(error, mime, out);
            defer(() => stream.pipe(out));
          }),
      },
    });
    for (const size of [1, 65536, 3 * MB, 20 * MB]) {
      const data = pattern(size);
      const answer = await Promise.race([
        post(app.base, '/one', [{ name: `f${size}`, data }]),
        sleep(8000).then(() => ({ status: 'no answer' })),
      ]);
      assert.equal(answer.status, 200, `${name}, ${size}`);
      assert.equal(answer.body.file.size, size, `${name}, ${size}`);
      assert.ok(app.fake.objects.get(`b/f${size}`).body.equals(data), `${name}, ${size}`);
    }
    await app.close();
  }
});

test('AUTO_CONTENT_TYPE called twice at once: one answer for both, and the request ends', async () => {
  const AUTO = multerS3.AUTO_CONTENT_TYPE;
  const ways = {
    'pass none': (req, file, cb) => {
      let answers = 0;
      const done = (error, mime) => ++answers === 2 && cb(error, mime);
      AUTO(req, file, done);
      AUTO(req, file, done);
    },
    'pass the stream of the second call': (req, file, cb) => {
      AUTO(req, file, () => {});
      AUTO(req, file, cb);
    },
  };
  for (const [name, contentType] of Object.entries(ways)) {
    for (const limits of [undefined, { fileSize: MB }]) {
      const app = await setup({ storage: { ...byName, contentType }, limits });
      for (const size of [0, 1, 65536, 20 * MB]) {
        const data = size
          ? Buffer.concat([Buffer.from('%PDF-1.7 '), pattern(size)])
          : Buffer.alloc(0);
        const answer = await Promise.race([
          post(app.base, '/one', [{ name: `f${size}`, data }]),
          sleep(8000).then(() => ({ status: 'no answer' })),
        ]);
        const label = `${name}, ${size}, limit ${Boolean(limits)}`;
        if (limits && data.length > MB) {
          assert.equal(answer.body.error, 'LIMIT_FILE_SIZE', label);
          await sleep(50);
          assert.ok(!app.fake.objects.has(`b/f${size}`), label);
          assert.equal(app.fake.openUploads(), 0, label);
        } else {
          assert.equal(answer.status, 200, label);
          assert.equal(answer.body.file.size, data.length, label);
          assert.ok(app.fake.objects.get(`b/f${size}`).body.equals(data), label);
        }
      }
      await app.close();
    }
  }
});

test('what a custom client throws reaches the caller as it is, and nothing thrown becomes an error', async () => {
  const frozen = Object.freeze(new Error('frozen'));
  for (const thrown of [frozen, 'a text', 7, undefined, null]) {
    for (const [failing, size] of [
      ['PutObject', 10],
      ['CreateMultipartUpload', 6 * MB],
      ['CompleteMultipartUpload', 6 * MB],
    ]) {
      const s3 = {
        config: {},
        send: async (command) => {
          if (command.constructor.name === failing + 'Command') throw thrown;
          return { ETag: '"e"', UploadId: 'u1' };
        },
      };
      const storage = multerS3({ s3, bucket: 'b', ...byName });
      const result = await new Promise((resolve) =>
        storage._handleFile(
          request(),
          { stream: Readable.from([Buffer.alloc(size)]), originalname: 'k' },
          (error, info) => resolve({ error, info }),
        ),
      );
      assert.equal(result.info, undefined, failing);
      // Nothing thrown is still a failure: without an error Multer would call the file stored.
      if (thrown === undefined || thrown === null) {
        assert.equal(result.error.code, 'ERR_NO_ERROR', `${failing}: ${String(thrown)}`);
      } else {
        assert.equal(result.error, thrown, `${failing}: ${String(thrown)}`);
      }
    }
  }
  // And an error of the SDK gets nothing added to it.
  const plain = new Error('S3 is busy');
  const s3 = { config: {}, send: async () => Promise.reject(plain) };
  const result = await handle(multerS3({ s3, bucket: 'b' }), request(), {
    stream: Readable.from([Buffer.from('x')]),
  });
  assert.equal(result, plain);
  assert.deepEqual(Object.getOwnPropertySymbols(result), []);
});

test('an answer that breaks off after its first line counts as no answer, also when the SDK repeats', async (t) => {
  const http = require('node:http');
  const { S3Client } = require('@aws-sdk/client-s3');
  const warnings = collectWarnings(t);
  for (const [cut, size, expected] of [
    [
      'CreateMultipartUpload',
      6 * MB,
      /an unfinished multipart upload may be in the bucket "b" at the key "k"/,
    ],
    ['PutObject', 10, undefined],
  ]) {
    warnings.length = 0;
    const seen = [];
    const server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        const q = new URL(req.url, 'http://x').searchParams;
        const op =
          req.method === 'POST' && q.has('uploads')
            ? 'CreateMultipartUpload'
            : req.method === 'POST'
              ? 'CompleteMultipartUpload'
              : q.has('partNumber')
                ? 'UploadPart'
                : 'PutObject';
        seen.push(op);
        const first = seen.filter((name) => name === op).length === 1;
        const body =
          op === 'CreateMultipartUpload'
            ? `<InitiateMultipartUploadResult><UploadId>u${seen.length}</UploadId></InitiateMultipartUploadResult>`
            : op === 'CompleteMultipartUpload'
              ? '<CompleteMultipartUploadResult><ETag>"e"</ETag></CompleteMultipartUploadResult>'
              : '';
        if (op === cut && first) {
          // S3 has done it; the answer is lost on its way.
          res.writeHead(200, {
            'content-type': 'application/xml',
            'content-length': 500,
            etag: '"e"',
          });
          res.write(body.slice(0, 5) || ' ');
          setTimeout(() => res.destroy(), 20);
          return;
        }
        res.writeHead(200, { 'content-type': 'application/xml', etag: '"e"' });
        res.end(body);
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const client = new S3Client({
      region: 'us-east-1',
      endpoint: 'http://127.0.0.1:' + server.address().port,
      forcePathStyle: true,
      credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
      maxAttempts: 3,
    });
    const storage = multerS3({ s3: client, bucket: 'b', key: (req, file, cb) => cb(null, 'k') });
    const result = await handle(storage, request(), {
      stream: Readable.from([Buffer.alloc(size)]),
    });
    await sleep(30);
    client.destroy();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    assert.equal(result.size, size, `${cut}: ${result.message}`);
    assert.equal(seen.filter((name) => name === cut).length, 2, cut);
    if (expected) {
      assert.equal(warnings.length, 1, `${cut}: ${JSON.stringify(warnings)}`);
      assert.match(warnings[0][1], expected);
    } else {
      // The second attempt wrote the same key, and the bucket has no versions.
      assert.deepEqual(warnings, [], cut);
    }
  }
});

test('a repeated request for a small file on a bucket with versioning: the earlier version is named', async (t) => {
  const warnings = collectWarnings(t);
  const timeout = () => Object.assign(new Error('timed out'), { name: 'TimeoutError' });
  for (const [versionId, expected] of [
    ['v3', [/an earlier version of the object may be in the bucket "b" at the key "k"/]],
    ['null', []],
    [undefined, []],
  ]) {
    warnings.length = 0;
    const s3 = retryingClient({ PutObject: [timeout(), { VersionId: versionId }] });
    const storage = multerS3({ s3, bucket: 'b', key: (req, file, cb) => cb(null, 'k') });
    const result = await handle(storage, request(), { stream: Readable.from([Buffer.alloc(10)]) });
    await sleep(20);
    assert.equal(result.size, 10);
    assert.equal(warnings.length, expected.length, String(versionId));
    expected.forEach((pattern, i) => assert.match(warnings[i][1], pattern));
  }
});

test('AUTO_CONTENT_TYPE called from the key function: the whole file is stored, with every contentType option', async () => {
  const AUTO = multerS3.AUTO_CONTENT_TYPE;
  const key = (req, file, cb) =>
    AUTO(req, file, (error, mime) =>
      cb(error, `${file.originalname}.${String(mime).split('/')[1]}`),
    );
  const options = {
    default: [undefined, 'application/octet-stream'],
    AUTO_CONTENT_TYPE: [AUTO, 'application/pdf'],
    'an own function that calls it too': [
      (req, file, cb) => AUTO(req, file, cb),
      'application/pdf',
    ],
    'an own function': [(req, file, cb) => cb(null, 'text/plain'), 'text/plain'],
  };
  for (const [name, [contentType, expected]] of Object.entries(options)) {
    const app = await setup({ storage: { key, ...(contentType ? { contentType } : {}) } });
    for (const size of [1, 1000, 65536, 300000, 20 * MB]) {
      const data = Buffer.concat([Buffer.from('%PDF-1.7 '), pattern(size)]);
      const answer = await Promise.race([
        post(app.base, '/one', [{ name: `f${size}`, data }]),
        sleep(8000).then(() => ({ status: 'no answer' })),
      ]);
      assert.equal(answer.status, 200, `${name}, ${size}`);
      assert.equal(answer.body.file.key, `f${size}.pdf`, `${name}, ${size}`);
      assert.equal(answer.body.file.size, data.length, `${name}, ${size}`);
      assert.equal(answer.body.file.contentType, expected, `${name}, ${size}`);
      assert.ok(app.fake.objects.get(`b/f${size}.pdf`).body.equals(data), `${name}, ${size}`);
    }
    // An empty file, and a file that fails before its first byte.
    const empty = await post(app.base, '/one', [{ name: 'empty', data: Buffer.alloc(0) }]);
    assert.equal(empty.status, 200, name);
    assert.equal(empty.body.file.size, 0, name);
    await app.close();
  }
});

test('a contentType function that answers before its AUTO_CONTENT_TYPE call does: whole file, small memory', async () => {
  const AUTO = multerS3.AUTO_CONTENT_TYPE;
  let made;
  let most = 0;
  const app = await setup({
    storage: {
      ...byName,
      contentType: (req, file, cb) => {
        AUTO(req, file, (error, mime, stream) => {
          made = stream;
        });
        cb(null, 'text/plain');
      },
    },
    s3: { delay: (entry) => (entry.op === 'UploadPart' ? 30 : 0) },
  });
  const watch = setInterval(() => {
    if (made) most = Math.max(most, made.writableLength + made.readableLength);
  }, 5);
  for (const size of [0, 1, 65536, 40 * MB]) {
    made = undefined;
    const data = pattern(size);
    const answer = await Promise.race([
      post(app.base, '/one', [{ name: `f${size}`, data }]),
      sleep(15000).then(() => ({ status: 'no answer' })),
    ]);
    assert.equal(answer.status, 200, String(size));
    assert.equal(answer.body.file.size, size);
    assert.equal(answer.body.file.contentType, 'text/plain');
    assert.ok(app.fake.objects.get(`b/f${size}`).body.equals(data), String(size));
  }
  clearInterval(watch);
  await app.close();
  // The stream that AUTO_CONTENT_TYPE made is read as the upload goes, not filled with the file.
  assert.ok(most < 2 * MB, `the stream held ${most} bytes`);
});

test('an error from before anything was sent is no "S3 did not answer" warning', async (t) => {
  const { S3Client } = require('@aws-sdk/client-s3');
  const warnings = collectWarnings(t);
  for (const shape of [{ code: 'ETIMEDOUT' }, { name: 'TimeoutError' }, { code: 'ECONNRESET' }]) {
    for (const size of [10, 6 * MB]) {
      const failure = Object.assign(new Error('no credentials in time'), shape);
      const client = new S3Client({
        region: 'us-east-1',
        endpoint: 'http://127.0.0.1:9',
        forcePathStyle: true,
        credentials: async () => Promise.reject(failure),
        maxAttempts: 3,
      });
      const storage = multerS3({ s3: client, bucket: 'b', ...byName });
      const result = await handle(storage, request(), {
        stream: Readable.from([Buffer.alloc(size)]),
        originalname: 'k',
      });
      client.destroy();
      await sleep(20);
      assert.ok(result instanceof Error);
      assert.match(result.message, /no credentials in time/);
      assert.deepEqual(warnings, [], JSON.stringify(shape));
    }
  }
});

test('a file that reached the size limit before its upload starts is refused, and nothing is sent', async () => {
  // Without Multer: only the event tells it, as with a stream that has no `truncated` field.
  for (const sign of ['event', 'field']) {
    const s3 = fakeClient();
    const storage = multerS3({ s3, bucket: 'b', ...slowKey });
    const stream = new PassThrough();
    const pending = handle(storage, request(), { stream, originalname: 'big' });
    stream.write(Buffer.alloc(1000));
    if (sign === 'event') stream.emit('limit');
    else stream.truncated = true;
    stream.end();
    const result = await pending;
    assert.equal(result.code, 'LIMIT_FILE_SIZE', sign);
    assert.deepEqual(s3.sent, [], sign);
  }
  // With Multer, and option functions that answer late.
  const app = await setup({ storage: slowKey, limits: { fileSize: 1000 } });
  const { body } = await post(app.base, '/one', [{ name: 'big.bin', data: pattern(5000) }]);
  await sleep(100);
  assert.equal(body.error, 'LIMIT_FILE_SIZE');
  assert.deepEqual(app.fake.ops(), []);
  await app.close();
});

test('after a failure, the option functions are not even asked for the later files', async () => {
  let asked = 0;
  const s3 = fakeClient((op, input) => (input.Key === 'bad' ? new Error('S3 is busy') : undefined));
  const storage = multerS3({
    s3,
    bucket: 'b',
    key: (req, file, cb) => {
      asked += 1;
      cb(null, file.originalname);
    },
  });
  const file = (name) => ({ stream: Readable.from([Buffer.from('x')]), originalname: name });
  const req = request();
  assert.equal((await handle(storage, req, file('bad'))).message, 'S3 is busy');
  assert.equal((await handle(storage, req, file('later'))).code, 'ERR_REQUEST_FAILED');
  assert.equal(asked, 1);
});

test('an answer of S3 that is called a timeout is still an answer: no warning', async (t) => {
  const warnings = collectWarnings(t);
  // S3 answers 400 RequestTimeout when the client sent its data too slowly: nothing was made.
  const answered = () =>
    Object.assign(new Error('Your socket connection to the server was not read from in time'), {
      name: 'RequestTimeout',
      code: 'ETIMEDOUT',
      $metadata: { httpStatusCode: 400 },
    });
  for (const [failing, size] of [
    ['PutObject', 10],
    ['CreateMultipartUpload', 6 * MB],
    ['CompleteMultipartUpload', 6 * MB],
  ]) {
    const s3 = fakeClient((op) => (op === failing ? answered() : undefined));
    const storage = multerS3({ s3, bucket: 'b', key: (req, file, cb) => cb(null, 'k') });
    const result = await handle(storage, request(), {
      stream: Readable.from([Buffer.alloc(size)]),
    });
    await sleep(20);
    assert.equal(result.name, 'RequestTimeout', failing);
    assert.deepEqual(warnings, [], failing);
  }
});

test('a part that a custom client rejects with nothing: an error, and the upload is not completed without it', async () => {
  for (const thrown of [undefined, null, 0, '']) {
    const sent = [];
    const s3 = {
      config: {},
      send: async (command) => {
        const op = command.constructor.name.replace(/Command$/, '');
        sent.push(op + (command.input.PartNumber || ''));
        if (op === 'UploadPart' && command.input.PartNumber === 1) throw thrown;
        return { ETag: '"e"', UploadId: 'u1' };
      },
    };
    const result = await new Promise((resolve) =>
      multerS3({ s3, bucket: 'b', ...byName })._handleFile(
        request(),
        { stream: Readable.from([Buffer.alloc(11 * MB)]), originalname: 'k' },
        (error, info) => resolve({ error, info }),
      ),
    );
    assert.equal(result.info, undefined, String(thrown));
    assert.equal(result.error.code, 'ERR_NO_ERROR', String(thrown));
    assert.ok(!sent.includes('CompleteMultipartUpload'), sent.join());
    assert.equal(sent.at(-1), 'AbortMultipartUpload', sent.join());
  }
});

test('an option function that throws nothing: an error, not a stored file', async () => {
  for (const option of ['key', 'contentType']) {
    const s3 = fakeClient();
    const storage = multerS3({
      s3,
      bucket: 'b',
      [option]: () => {
        throw undefined;
      },
    });
    const result = await new Promise((resolve) =>
      storage._handleFile(request(), { stream: Readable.from([Buffer.alloc(10)]) }, (error, info) =>
        resolve({ error, info }),
      ),
    );
    assert.equal(result.info, undefined, option);
    assert.equal(result.error.code, 'ERR_NO_ERROR', option);
    assert.deepEqual(s3.sent, [], option);
  }
});

test('AUTO_CONTENT_TYPE called from the key function, and a contentType function that makes its own stream from file.stream: the whole file', async (t) => {
  const AUTO = multerS3.AUTO_CONTENT_TYPE;
  const key = (req, file, cb) =>
    AUTO(req, file, (error, mime) =>
      cb(error, `${file.originalname}.${String(mime).split('/')[1]}`),
    );
  // The way of `multer-s3`: read `file.stream`, hand over a stream made from it.
  const contentType = (req, file, cb) =>
    cb(null, 'application/pdf', file.stream.pipe(new PassThrough()));
  const app = await setup({ storage: { key, contentType } });
  t.after(() => app.close());
  for (const size of [1, 1000, 65536, 100000, 300000, 12 * MB]) {
    const data = Buffer.concat([Buffer.from('%PDF-1.7 '), pattern(size)]);
    const answer = await Promise.race([
      post(app.base, '/one', [{ name: `f${size}`, data }]),
      sleep(8000).then(() => ({ status: 'no answer' })),
    ]);
    assert.equal(answer.status, 200, String(size));
    assert.equal(answer.body.file.size, data.length, String(size));
    assert.ok(app.fake.objects.get(`b/f${size}.pdf`).body.equals(data), String(size));
  }
  const empty = await post(app.base, '/one', [{ name: 'empty', data: Buffer.alloc(0) }]);
  assert.equal(empty.status, 200);
  assert.equal(empty.body.file.size, 0);
  const open = [...app.fake.uploads.values()].filter((upload) => upload.state === 'open');
  assert.equal(open.length, 0);
});

test('after a direct AUTO_CONTENT_TYPE call, file.stream is the whole file, and a second call gives the same answer', async () => {
  const source = new PassThrough();
  const file = {};
  // As Multer defines it: not writable.
  Object.defineProperty(file, 'stream', { configurable: true, enumerable: false, value: source });
  const first = new Promise((resolve) =>
    multerS3.AUTO_CONTENT_TYPE({}, file, (error, mime, stream) => resolve({ mime, stream })),
  );
  source.write(Buffer.from('%PDF-1.7 abc'));
  source.end(Buffer.from('def'));
  const one = await first;
  assert.equal(file.stream, one.stream);
  const two = await new Promise((resolve) =>
    multerS3.AUTO_CONTENT_TYPE({}, file, (error, mime, stream) => resolve({ mime, stream })),
  );
  assert.equal(two.stream, one.stream);
  assert.equal(two.mime, 'application/pdf');
  const chunks = [];
  for await (const chunk of file.stream) chunks.push(chunk);
  assert.equal(Buffer.concat(chunks).toString(), '%PDF-1.7 abcdef');
});

test('a client that leaves when the request was parsed but not read to its end: the upload stops and is aborted', async () => {
  // Multer 2.0.x does not destroy the file stream then. `complete` is true
  // here: S3 was slower than the client, and the last bytes still waited.
  for (const [fields, stops] of [
    [{ complete: true, readableEnded: false }, true],
    [{ complete: false, readableEnded: false }, true],
    [{ complete: true, readableEnded: true }, false],
    [{ complete: true }, false],
  ]) {
    const s3 = fakeClient();
    const storage = multerS3({ s3, bucket: 'b', ...byName });
    const req = request(fields);
    const stream = new PassThrough({ highWaterMark: 16 * MB });
    const pending = handle(storage, req, { stream, originalname: 'k' });
    stream.write(Buffer.alloc(6 * MB));
    await sleep(30);
    req.emit('close');
    await sleep(30);
    if (!stops) stream.end(Buffer.alloc(10));
    const result = await Promise.race([pending, sleep(3000).then(() => 'never ended')]);
    if (stops) {
      assert.equal(result.code, 'ECONNRESET', JSON.stringify(fields));
      assert.equal(s3.sent.at(-1), 'AbortMultipartUpload', JSON.stringify(fields));
    } else {
      assert.equal(result.size, 6 * MB + 10, JSON.stringify(fields));
    }
    stream.destroy();
  }
});

test('a file handed over after such a request has closed is refused at once', async () => {
  const s3 = fakeClient();
  const storage = multerS3({ s3, bucket: 'b', ...byName });
  const req = request({ complete: true, readableEnded: false, destroyed: true });
  const result = await handle(storage, req, { stream: Readable.from([Buffer.alloc(10)]) });
  assert.equal(result.code, 'ERR_REQUEST_FAILED');
  assert.deepEqual(s3.sent, []);
});

test('an S3Client whose send was replaced: a request without an answer still gives the warning', async (t) => {
  const { S3Client } = require('@aws-sdk/client-s3');
  const warnings = collectWarnings(t);
  for (const [failing, size, what] of [
    ['PutObject', 10, /an object may be in/],
    ['CreateMultipartUpload', 6 * MB, /an unfinished multipart upload may be in/],
    ['CompleteMultipartUpload', 6 * MB, /an object may be in/],
  ]) {
    warnings.length = 0;
    const s3 = new S3Client({ region: 'us-east-1' });
    s3.send = async (command) => {
      if (command.constructor.name === failing + 'Command') {
        throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
      }
      return { ETag: '"e"', UploadId: 'u1' };
    };
    const result = await handle(multerS3({ s3, bucket: 'b', ...byName }), request(), {
      stream: Readable.from([Buffer.alloc(size)]),
      originalname: 'k',
    });
    await sleep(20);
    assert.equal(result.name, 'TimeoutError', failing);
    assert.equal(warnings.length, 1, `${failing}: ${JSON.stringify(warnings)}`);
    assert.equal(warnings[0][0], 'MULTER_S3_UPLOAD_LEFTOVER');
    assert.match(warnings[0][1], what);
  }
});

test('an option function that calls AUTO_CONTENT_TYPE without waiting, while contentType pipes file.stream: the request ends with the whole file', async (t) => {
  const AUTO = multerS3.AUTO_CONTENT_TYPE;
  const app = await setup({
    storage: {
      ...byName,
      metadata: (req, file, cb) => {
        AUTO(req, file, () => {});
        cb(null, { a: '1' });
      },
      contentType: (req, file, cb) =>
        cb(null, 'application/pdf', file.stream.pipe(new PassThrough())),
    },
  });
  t.after(() => app.close());
  for (const size of [0, 1000, 100000, 300000, 12 * MB]) {
    const data = size ? Buffer.concat([Buffer.from('%PDF-1.7 '), pattern(size)]) : Buffer.alloc(0);
    const answer = await Promise.race([
      post(app.base, '/one', [{ name: `f${size}`, data }]),
      sleep(8000).then(() => ({ status: 'no answer' })),
    ]);
    assert.equal(answer.status, 200, String(size));
    assert.equal(answer.body.file.size, data.length, String(size));
    assert.ok(app.fake.objects.get(`b/f${size}`).body.equals(data), String(size));
  }
});

test('README: a file that the route handler refuses after the upload stays in the bucket, and limits.fileSize stops it before', async (t) => {
  const express = require('express5');
  const multer = require('multer');
  const base = await setup();
  const upload = multer({
    storage: multerS3({ s3: base.client, bucket: 'b', ...byName }),
    limits: { fileSize: 2000 },
  });
  const app = express();
  app.post('/refuse', upload.single('file'), (req, res) => {
    if (req.file.size > 1000) return res.status(400).json({ error: 'too large for this route' });
    res.json({ file: req.file });
  });
  app.use((err, req, res, next) => {
    res.status(413).json({ error: err.code });
    void next;
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await base.close();
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const refused = await post(url, '/refuse', [{ name: 'by-handler', data: Buffer.alloc(1500) }]);
  assert.equal(refused.status, 400);
  assert.equal(base.fake.objects.get('b/by-handler').body.length, 1500);
  const limited = await post(url, '/refuse', [{ name: 'by-limit', data: Buffer.alloc(2500) }]);
  assert.equal(limited.status, 413);
  assert.equal(limited.body.error, 'LIMIT_FILE_SIZE');
  await sleep(50);
  assert.equal(base.fake.objects.has('b/by-limit'), false);
});
