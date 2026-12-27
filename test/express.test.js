'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { PassThrough } = require('node:stream');
const multerS3 = require('../index.js');
const { setup, post, pattern, sleep, MB } = require('./support/app.js');
const { samples } = require('./support/samples.js');

const byName = { key: (req, file, cb) => cb(null, file.originalname) };

for (const [label, express] of [
  ['Express 4', require('express4')],
  ['Express 5', require('express5')],
]) {
  const start = async (t, options = {}) => {
    const app = await setup({ express, ...options });
    t.after(app.close);
    return app;
  };

  test(`${label}: req.file after a small upload`, async (t) => {
    const app = await start(t, { storage: byName });
    const { status, body } = await post(app.base, '/one', [
      { name: 'a.txt', data: Buffer.from('hello world'), type: 'text/plain' },
    ]);
    assert.equal(status, 200);
    assert.deepEqual(body.file, {
      fieldname: 'file',
      originalname: 'a.txt',
      encoding: '7bit',
      mimetype: 'text/plain',
      size: 11,
      bucket: 'b',
      key: 'a.txt',
      acl: 'private',
      contentType: 'application/octet-stream',
      contentDisposition: null,
      contentEncoding: null,
      storageClass: 'STANDARD',
      serverSideEncryption: null,
      location: `${app.fake.endpoint}/b/a.txt`,
      etag: '"single"',
      versionId: 'v-single',
    });
    assert.equal(app.fake.objects.get('b/a.txt').body.toString(), 'hello world');
  });

  test(`${label}: req.file.size is the real size, also above 5 MB`, async (t) => {
    const app = await start(t, { storage: byName });
    for (const size of [0, 1, 5 * MB, 5 * MB + 1, 6 * MB, 20 * MB]) {
      const data = pattern(size);
      const { body } = await post(app.base, '/one', [{ name: `s${size}.bin`, data }]);
      assert.equal(body.file.size, size);
      assert.ok(app.fake.objects.get(`b/s${size}.bin`).body.equals(data));
    }
  });

  test(`${label}: the default key is random and never the client's file name`, async (t) => {
    const app = await start(t);
    const keys = new Set();
    for (let i = 0; i < 5; i++) {
      const { body } = await post(app.base, '/one', [
        { name: '../../etc/passwd', data: Buffer.from('x') },
      ]);
      assert.match(body.file.key, /^[0-9a-f]{32}$/);
      keys.add(body.file.key);
    }
    assert.equal(keys.size, 5);
  });

  test(`${label}: several files in one request`, async (t) => {
    const app = await start(t, { storage: byName });
    const files = [1, 2, 3, 4].map((i) => ({ name: `m${i}.bin`, data: pattern(i * 3 * MB) }));
    const { status, body } = await post(app.base, '/many', files, 'files');
    assert.equal(status, 200);
    assert.deepEqual(
      body.files.map((f) => [f.key, f.size]),
      files.map((f) => [f.name, f.data.length]),
    );
    for (const f of files) assert.ok(app.fake.objects.get(`b/${f.name}`).body.equals(f.data));
  });

  test(`${label}: every option reaches S3, as a text and as a function`, async (t) => {
    const values = {
      acl: ['public-read', 'x-amz-acl'],
      cacheControl: ['max-age=60', 'cache-control'],
      contentDisposition: ['attachment', 'content-disposition'],
      contentEncoding: ['gzip', 'content-encoding'],
      storageClass: ['STANDARD_IA', 'x-amz-storage-class'],
      serverSideEncryption: ['aws:kms', 'x-amz-server-side-encryption'],
      sseKmsKeyId: ['key-1', 'x-amz-server-side-encryption-aws-kms-key-id'],
      tagging: ['project=blue&temp=1', 'x-amz-tagging'],
    };
    const asText = Object.fromEntries(
      Object.entries(values).map(([name, [value]]) => [name, value]),
    );
    const calls = [];
    const asFunction = Object.fromEntries(
      Object.entries(values).map(([name, [value]]) => [
        name,
        (req, file, cb) => {
          calls.push([name, typeof req.headers, file.originalname]);
          setImmediate(cb, null, value);
        },
      ]),
    );
    for (const [kind, storage] of [
      ['text', asText],
      ['function', asFunction],
    ]) {
      for (const size of [10, 6 * MB]) {
        const app = await start(t, {
          storage: {
            ...storage,
            ...byName,
            bucket: kind === 'text' ? 'other' : (req, file, cb) => cb(null, 'other'),
            metadata: (req, file, cb) => cb(null, { field: file.fieldname }),
          },
        });
        const { status, body } = await post(app.base, '/one', [
          { name: 'o.bin', data: pattern(size) },
        ]);
        assert.equal(status, 200, `${kind} ${size}`);
        const headers = app.fake.log[0].headers;
        for (const [name, [value, header]] of Object.entries(values))
          assert.equal(headers[header], value, `${kind} ${size} ${name}`);
        assert.equal(headers['x-amz-meta-field'], 'file');
        assert.ok(app.fake.objects.has('other/o.bin'));
        assert.equal(body.file.bucket, 'other');
        assert.equal(body.file.acl, 'public-read');
        assert.equal(body.file.contentDisposition, 'attachment');
        assert.equal(body.file.contentEncoding, 'gzip');
        assert.equal(body.file.storageClass, 'STANDARD_IA');
        assert.equal(body.file.serverSideEncryption, 'aws:kms');
        assert.deepEqual(body.file.metadata, { field: 'file' });
      }
    }
    assert.ok(calls.every(([, req, name]) => req === 'object' && name === 'o.bin'));
  });

  test(`${label}: an option function that fails stops the upload`, async (t) => {
    const failing = {
      'gives an error': (req, file, cb) => cb(new Error('not allowed')),
      throws: () => {
        throw new Error('not allowed');
      },
      'gives an error, then a value': (req, file, cb) => {
        cb(new Error('not allowed'));
        cb(null, 'late');
      },
    };
    for (const option of [
      'bucket',
      'key',
      'acl',
      'metadata',
      'cacheControl',
      'contentDisposition',
      'contentEncoding',
      'storageClass',
      'serverSideEncryption',
      'sseKmsKeyId',
      'tagging',
      'contentType',
    ]) {
      for (const [how, fn] of Object.entries(failing)) {
        const app = await start(t, { storage: { [option]: fn } });
        const { status, body } = await post(app.base, '/one', [
          { name: 'a', data: Buffer.from('x') },
        ]);
        assert.equal(status, 500, `${option} ${how}`);
        assert.equal(body.message, 'not allowed');
        assert.deepEqual(app.fake.ops(), []);
      }
    }
  });

  test(`${label}: a function that answers twice uploads once`, async (t) => {
    const app = await start(t, {
      storage: {
        key: (req, file, cb) => {
          cb(null, 'first');
          cb(null, 'second');
        },
        contentType: (req, file, cb) => {
          cb(null, 'text/a');
          cb(null, 'text/b');
        },
      },
    });
    const { status, body } = await post(app.base, '/one', [{ name: 'a', data: Buffer.from('x') }]);
    assert.equal(status, 200);
    assert.equal(body.file.key, 'first');
    assert.equal(body.file.contentType, 'text/a');
    assert.deepEqual(app.fake.ops(), ['PutObject']);
  });

  test(`${label}: own contentType function, with and without a replacement stream`, async (t) => {
    const app = await start(t, {
      storage: {
        ...byName,
        contentType: (req, file, cb) =>
          cb(null, file.originalname === 'a.css' ? 'text/css' : undefined),
      },
    });
    assert.equal(
      (await post(app.base, '/one', [{ name: 'a.css', data: Buffer.from('a{}') }])).body.file
        .contentType,
      'text/css',
    );
    assert.equal(app.fake.objects.get('b/a.css').headers['content-type'], 'text/css');
    assert.equal(
      (await post(app.base, '/one', [{ name: 'other', data: Buffer.from('x') }])).status,
      200,
    );

    const upper = await start(t, {
      storage: {
        ...byName,
        contentType: (req, file, cb) => {
          const replacement = new PassThrough();
          file.stream
            .on('data', (chunk) => replacement.write(chunk.toString().toUpperCase()))
            .on('end', () => replacement.end());
          cb(null, 'text/plain', replacement);
        },
      },
    });
    const { body } = await post(upper.base, '/one', [
      { name: 'shout.txt', data: Buffer.from('hello') },
    ]);
    assert.equal(upper.fake.objects.get('b/shout.txt').body.toString(), 'HELLO');
    assert.equal(body.file.size, 5);
  });

  test(`${label}: AUTO_CONTENT_TYPE stores the type of the content, not the client's claim`, async (t) => {
    const app = await start(t, { storage: { ...byName, contentType: multerS3.AUTO_CONTENT_TYPE } });
    for (const [name, [data, expected]] of Object.entries(samples)) {
      const { status, body } = await post(app.base, '/one', [{ name, data, type: 'text/html' }]);
      assert.equal(status, 200, name);
      assert.equal(body.file.contentType, expected, name);
      assert.equal(app.fake.objects.get(`b/${name}`).headers['content-type'], expected, name);
      assert.ok(app.fake.objects.get(`b/${name}`).body.equals(data), name);
      assert.equal(body.file.size, data.length, name);
    }
  });

  test(`${label}: AUTO_CONTENT_TYPE on a large file, and an empty file gets an answer`, async (t) => {
    const app = await start(t, { storage: { ...byName, contentType: multerS3.AUTO_CONTENT_TYPE } });
    const png = Buffer.concat([samples.png[0], pattern(7 * MB)]);
    const large = await post(app.base, '/one', [{ name: 'large.png', data: png }]);
    assert.equal(large.body.file.contentType, 'image/png');
    assert.equal(app.fake.log[0].op, 'CreateMultipartUpload');
    assert.equal(app.fake.log[0].headers['content-type'], 'image/png');
    assert.ok(app.fake.objects.get('b/large.png').body.equals(png));

    const empty = await Promise.race([
      post(app.base, '/one', [{ name: 'empty', data: Buffer.alloc(0) }]),
      sleep(3000).then(() => 'no answer'),
    ]);
    assert.notEqual(empty, 'no answer');
    assert.equal(empty.status, 200);
    assert.equal(empty.body.file.size, 0);
    assert.equal(empty.body.file.contentType, 'application/octet-stream');
  });

  test(`${label}: svg: 'octet-stream' stores SVG content as plain data`, async (t) => {
    const app = await start(t, {
      storage: { ...byName, contentType: multerS3.AUTO_CONTENT_TYPE, svg: 'octet-stream' },
    });
    assert.equal(
      (await post(app.base, '/one', [{ name: 'a.svg', data: samples.svg[0] }])).body.file
        .contentType,
      'application/octet-stream',
    );
    assert.equal(
      (await post(app.base, '/one', [{ name: 'a.png', data: samples.png[0] }])).body.file
        .contentType,
      'image/png',
    );
  });

  test(`${label}: AUTO_CONTENT_TYPE called from an own function`, async (t) => {
    const app = await start(t, {
      storage: {
        ...byName,
        contentType: (req, file, cb) =>
          multerS3.AUTO_CONTENT_TYPE(req, file, (error, mime, stream) =>
            cb(error, mime === 'application/octet-stream' ? 'text/plain' : mime, stream),
          ),
      },
    });
    const png = Buffer.concat([samples.png[0], pattern(6 * MB)]);
    assert.equal(
      (await post(app.base, '/one', [{ name: 'a.png', data: png }])).body.file.contentType,
      'image/png',
    );
    assert.ok(app.fake.objects.get('b/a.png').body.equals(png));
    assert.equal(
      (await post(app.base, '/one', [{ name: 'a.txt', data: Buffer.from('hi') }])).body.file
        .contentType,
      'text/plain',
    );
    assert.equal(app.fake.objects.get('b/a.txt').body.toString(), 'hi');
    const empty = await Promise.race([
      post(app.base, '/one', [{ name: 'empty', data: Buffer.alloc(0) }]),
      sleep(3000).then(() => 'no answer'),
    ]);
    assert.equal(empty.status, 200);
    assert.equal(empty.body.file.size, 0);
  });

  test(`${label}: a file over the size limit is refused and never stored`, async (t) => {
    for (const [limit, size] of [
      [1 * MB, 3 * MB],
      [1 * MB, 1 * MB + 1],
      [6 * MB, 20 * MB],
      [12 * MB, 12 * MB + 1],
    ]) {
      for (const contentType of [undefined, multerS3.AUTO_CONTENT_TYPE]) {
        const app = await start(t, {
          storage: { ...byName, contentType },
          limits: { fileSize: limit },
        });
        const { status, body } = await post(app.base, '/one', [
          { name: 'big.bin', data: pattern(size) },
        ]);
        await sleep(50);
        assert.equal(status, 500);
        assert.equal(body.error, 'LIMIT_FILE_SIZE');
        assert.equal(app.fake.objects.size, 0);
        assert.equal(app.fake.openUploads(), 0);
        const ops = app.fake.ops();
        assert.equal(ops.includes('PutObject'), false, 'a cut file was sent');
        assert.equal(ops.includes('CompleteMultipartUpload'), false, 'a cut file was completed');
      }
    }
  });

  test(`${label}: at the limit, the answer is the one Multer gives with its own storage`, async (t) => {
    // Whether a file of exactly `fileSize` bytes passes changed between Multer versions. This
    // package must not have an opinion of its own: same file, same limit, same answer.
    const multer = require('multer');
    for (const size of [6 * MB - 1, 6 * MB, 6 * MB + 1]) {
      const memory = express();
      memory.post(
        '/one',
        multer({ storage: multer.memoryStorage(), limits: { fileSize: 6 * MB } }).single('file'),
        (req, res) => res.json({ size: req.file.size }),
      );
      memory.use((err, req, res, next) => {
        res.status(500).json({ error: err.code });
        void next;
      });
      const server = await new Promise((resolve) => {
        const s = memory.listen(0, '127.0.0.1', () => resolve(s));
      });
      t.after(() => {
        server.closeAllConnections();
        server.close();
      });
      const expected = await post(`http://127.0.0.1:${server.address().port}`, '/one', [
        { name: 'edge.bin', data: pattern(size) },
      ]);

      const app = await start(t, { storage: byName, limits: { fileSize: 6 * MB } });
      const actual = await post(app.base, '/one', [{ name: 'edge.bin', data: pattern(size) }]);
      await sleep(50);
      assert.equal(actual.status, expected.status, `${size} bytes`);
      if (expected.status === 200) {
        assert.equal(actual.body.file.size, size);
        assert.equal(app.fake.objects.get('b/edge.bin').body.length, size);
      } else {
        assert.equal(actual.body.error, expected.body.error);
        assert.equal(app.fake.objects.size, 0);
        assert.equal(app.fake.openUploads(), 0);
      }
    }
  });

  test(`${label}: when a later file is too large, the earlier files are removed again`, async (t) => {
    const app = await start(t, { storage: byName, limits: { fileSize: 1 * MB } });
    const { status, body } = await post(
      app.base,
      '/many',
      [
        { name: 'ok.bin', data: pattern(1000) },
        { name: 'bad.bin', data: pattern(3 * MB) },
      ],
      'files',
    );
    await sleep(100);
    assert.equal(status, 500);
    assert.equal(body.error, 'LIMIT_FILE_SIZE');
    assert.equal(app.fake.objects.size, 0);
  });

  test(`${label}: an S3 failure reaches the error handler and leaves nothing`, async (t) => {
    for (const size of [100, 12 * MB]) {
      const app = await start(t, {
        storage: byName,
        s3: {
          fail: (e) =>
            e.op === 'PutObject' || (e.op === 'UploadPart' && e.part === 2) ? 500 : undefined,
        },
      });
      const { status, body } = await post(app.base, '/one', [
        { name: 'x.bin', data: pattern(size) },
      ]);
      assert.equal(status, 500);
      assert.match(body.message, /injected failure 500/);
      assert.equal(app.fake.objects.size, 0);
      assert.equal(app.fake.openUploads(), 0);
    }
  });

  test(`${label}: a client that cuts the connection leaves nothing`, async (t) => {
    for (const sendBytes of [1 * MB, 17 * MB]) {
      const app = await start(t, { storage: byName });
      const boundary = 'xBOUNDARYx';
      const head = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="cut.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`;
      const url = new URL(app.base);
      const socket = net.connect(Number(url.port), url.hostname);
      socket.on('error', () => {});
      await new Promise((resolve) => socket.once('connect', resolve));
      socket.write(
        `POST /one HTTP/1.1\r\nHost: x\r\nContent-Type: multipart/form-data; boundary=${boundary}\r\nContent-Length: ${head.length + 50 * MB + boundary.length + 8}\r\n\r\n${head}`,
      );
      const chunk = Buffer.alloc(MB, 1);
      for (let sent = 0; sent < sendBytes; sent += MB)
        await new Promise((resolve) => socket.write(chunk, resolve));
      await sleep(200);
      socket.destroy();
      await sleep(600);
      assert.equal(app.seen.file, undefined);
      assert.equal(app.fake.objects.size, 0);
      assert.equal(app.fake.openUploads(), 0);
      assert.equal(app.fake.ops().includes('PutObject'), false);
      assert.equal(app.fake.ops().includes('CompleteMultipartUpload'), false);
    }
  });

  test(`${label}: when one file of a request fails, no other file of it stays in the bucket`, async (t) => {
    // Small files before, large files around, small files after the one that fails: some are
    // already stored, some are on their way, some have not started. Multer 2.0 forgets the ones
    // that finish after its cleanup, so the engine must not let them finish.
    const names = ['s1', 'L1', 's2', 'L2', 's3', 'L3'];
    const files = names.map((name) => ({ name, data: pattern(name[0] === 'L' ? 10 * MB : 2000) }));
    for (const failing of ['CreateMultipartUpload', 'UploadPart', 'CompleteMultipartUpload']) {
      for (const maxAttempts of [1, 3]) {
        const app = await start(t, {
          storage: byName,
          clientOptions: { maxAttempts },
          s3: {
            fail: (e) => (e.op === failing && e.path === 'b/L2' ? 500 : undefined),
            delay: (e) => (e.op === 'UploadPart' ? 20 : 0),
          },
        });
        const { status } = await post(app.base, '/many', files, 'files');
        await sleep(300);
        assert.equal(status, 500, `${failing} ${maxAttempts}`);
        assert.deepEqual([...app.fake.objects.keys()], [], `${failing} ${maxAttempts}`);
        assert.equal(app.fake.openUploads(), 0, `${failing} ${maxAttempts}`);
      }
    }
  });

  test(`${label}: many files in one request add one listener to the request, not one each`, async (t) => {
    const warnings = [];
    const onWarning = (warning) => warnings.push(warning.name);
    process.on('warning', onWarning);
    t.after(() => process.off('warning', onWarning));
    const multer = require('multer');
    const fake = await require('./support/fake-s3.js').startFakeS3({ delay: () => 100 });
    const s3client = require('./support/app.js').client(fake.endpoint);
    const counts = [];
    const app = express();
    app.post(
      '/',
      (req, res, next) => {
        const before = req.listenerCount('close');
        const timer = setInterval(() => counts.push(req.listenerCount('close') - before), 10);
        res.on('close', () => clearInterval(timer));
        next();
      },
      multer({ storage: multerS3({ s3: s3client, bucket: 'b' }) }).any(),
      (req, res) => res.json({ files: req.files.length }),
    );
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    t.after(async () => {
      server.closeAllConnections();
      server.close();
      s3client.destroy();
      await fake.close();
    });
    const files = Array.from({ length: 30 }, (unused, i) => ({
      name: `f${i}`,
      data: Buffer.from('x'),
    }));
    const { body } = await post(`http://127.0.0.1:${server.address().port}`, '/', files);
    await sleep(50);
    assert.equal(body.files, 30);
    assert.ok(
      Math.max(...counts) <= 3,
      `up to ${Math.max(...counts)} close listeners were added to the request`,
    );
    assert.deepEqual(
      warnings.filter((name) => name === 'MaxListenersExceededWarning'),
      [],
    );
  });

  test(`${label}: a contentType function that throws after it answered leaves nothing`, async (t) => {
    const app = await start(t, {
      storage: {
        ...byName,
        contentType: (req, file, cb) => {
          cb(null, 'text/plain');
          throw new Error('thrown after the callback');
        },
      },
    });
    const { status, body } = await post(app.base, '/one', [{ name: 'a.bin', data: pattern(1000) }]);
    await sleep(50);
    assert.equal(status, 500);
    assert.equal(body.message, 'thrown after the callback');
    assert.equal(app.fake.objects.size, 0);
  });

  test(`${label}: a replacement stream that fails after the upload failed does not stop the process`, async (t) => {
    let replacement;
    const app = await start(t, {
      storage: {
        ...byName,
        contentType: (req, file, cb) => {
          replacement = file.stream.pipe(new PassThrough());
          cb(null, 'text/plain', replacement);
        },
      },
      s3: { fail: (e) => (e.op === 'CreateMultipartUpload' ? 403 : undefined) },
    });
    const { status } = await post(app.base, '/one', [{ name: 'a.bin', data: pattern(12 * MB) }]);
    assert.equal(status, 500);
    // Without a listener of the engine this error would be an uncaught exception.
    replacement.destroy(new Error('scanner timed out'));
    await sleep(100);
    assert.equal(app.fake.objects.size, 0);
  });

  test(`${label}: a replacement stream whose source fails leaves nothing`, async (t) => {
    // A body that ends without its closing boundary, with an honest Content-Length: the request
    // is complete, the file is not. Multer makes the file stream fail; `pipe` does not pass that
    // on to the replacement.
    const app = await start(t, {
      storage: {
        ...byName,
        contentType: (req, file, cb) => cb(null, 'text/plain', file.stream.pipe(new PassThrough())),
      },
    });
    const boundary = 'xBOUNDARYx';
    const body = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="cut.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`,
      ),
      pattern(12 * MB),
    ]);
    const response = await fetch(`${app.base}/one`, {
      method: 'POST',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      body,
    });
    await sleep(300);
    assert.equal(response.status, 500);
    assert.equal(app.fake.objects.size, 0);
    assert.equal(app.fake.openUploads(), 0);
    assert.equal(app.fake.ops().at(-1), 'AbortMultipartUpload');
  });

  test(`${label}: a clean-up that fails is announced with a warning, whatever error the application gets`, async (t) => {
    const warnings = [];
    const onWarning = (warning) => warnings.push([warning.code, warning.message]);
    process.on('warning', onWarning);
    t.after(() => process.off('warning', onWarning));
    // The file is over the limit, so the application gets Multer's own error, and the abort fails.
    const app = await start(t, {
      storage: byName,
      limits: { fileSize: 11 * MB },
      s3: { fail: (e) => (e.op === 'AbortMultipartUpload' ? 500 : undefined) },
    });
    const { body } = await post(app.base, '/one', [{ name: 'left.bin', data: pattern(14 * MB) }]);
    await sleep(100);
    assert.equal(body.error, 'LIMIT_FILE_SIZE');
    assert.equal(app.fake.openUploads(), 1);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0][0], 'MULTER_S3_UPLOAD_LEFTOVER');
    assert.match(
      warnings[0][1],
      /unfinished multipart upload .* bucket "b" at the key "left\.bin": .*injected failure 500/,
    );
  });

  test(`${label}: AUTO_CONTENT_TYPE wrapped by an own function gives a stream that can be piped on`, async (t) => {
    const app = await start(t, {
      storage: {
        ...byName,
        contentType: (req, file, cb) =>
          multerS3.AUTO_CONTENT_TYPE(req, file, (error, mime, stream) =>
            cb(error, mime, stream.pipe(new PassThrough())),
          ),
      },
    });
    const pdf = Buffer.concat([samples.pdf[0], pattern(6 * MB)]);
    const large = await post(app.base, '/one', [{ name: 'a.pdf', data: pdf }]);
    assert.equal(large.status, 200);
    assert.equal(large.body.file.contentType, 'application/pdf');
    assert.equal(large.body.file.size, pdf.length);
    assert.ok(app.fake.objects.get('b/a.pdf').body.equals(pdf));
    const empty = await Promise.race([
      post(app.base, '/one', [{ name: 'empty', data: Buffer.alloc(0) }]),
      sleep(3000).then(() => 'no answer'),
    ]);
    assert.equal(empty.status, 200);
    assert.equal(empty.body.file.size, 0);
  });

  test(`${label}: a stream that gives texts is stored as the bytes of the texts`, async (t) => {
    const { Readable } = require('node:stream');
    const fromTexts = await start(t, {
      storage: {
        ...byName,
        contentType: (req, file, cb) => {
          file.stream.resume();
          cb(null, 'text/plain', Readable.from(['héllo', ' wörld']));
        },
      },
    });
    const first = await post(fromTexts.base, '/one', [{ name: 't.txt', data: Buffer.from('x') }]);
    assert.equal(first.status, 200);
    assert.equal(first.body.file.size, 13);
    assert.equal(fromTexts.fake.objects.get('b/t.txt').body.toString(), 'héllo wörld');

    const withEncoding = await start(t, {
      storage: {
        ...byName,
        contentType: (req, file, cb) => {
          file.stream.setEncoding('utf8');
          cb(null, 'text/plain');
        },
      },
    });
    const text = 'ß→日本語 '.repeat(100000);
    const second = await post(withEncoding.base, '/one', [
      { name: 'u.txt', data: Buffer.from(text) },
    ]);
    assert.equal(second.status, 200);
    assert.equal(second.body.file.size, Buffer.byteLength(text));
    assert.equal(withEncoding.fake.objects.get('b/u.txt').body.toString(), text);
  });

  test(`${label}: a stream that gives something else is refused`, async (t) => {
    const { Readable } = require('node:stream');
    const app = await start(t, {
      storage: {
        ...byName,
        contentType: (req, file, cb) => {
          file.stream.resume();
          cb(null, 'text/plain', Readable.from([{ not: 'bytes' }]));
        },
      },
    });
    const { status, body } = await post(app.base, '/one', [{ name: 'o', data: Buffer.from('x') }]);
    assert.equal(status, 500);
    assert.equal(body.message, 'The stream to upload must give Buffers or strings');
    assert.equal(app.fake.objects.size, 0);
  });

  test(`${label}: an earlier file that cannot be deleted again is announced with a warning`, async (t) => {
    const warnings = [];
    const onWarning = (warning) => warnings.push([warning.code, warning.message]);
    process.on('warning', onWarning);
    t.after(() => process.off('warning', onWarning));
    const app = await start(t, {
      storage: byName,
      s3: {
        fail: (e) =>
          (e.op === 'PutObject' && e.path === 'b/second') || e.op === 'DeleteObject'
            ? 500
            : undefined,
      },
    });
    const { status } = await post(
      app.base,
      '/many',
      [
        { name: 'first', data: pattern(100) },
        { name: 'second', data: pattern(100) },
      ],
      'files',
    );
    await sleep(100);
    assert.equal(status, 500);
    assert.deepEqual([...app.fake.objects.keys()], ['b/first']);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0][0], 'MULTER_S3_UPLOAD_LEFTOVER');
    assert.match(
      warnings[0][1],
      /An object could not be removed and stays in the bucket "b" at the key "first"/,
    );
  });

  test(`${label}: partSize and concurrency`, async (t) => {
    const app = await start(t, {
      storage: { ...byName, partSize: 6 * MB, concurrency: 1 },
      s3: { delay: (e) => (e.op === 'UploadPart' ? 20 : 0) },
    });
    const data = pattern(13 * MB);
    await post(app.base, '/one', [{ name: 'p.bin', data }]);
    assert.deepEqual(
      app.fake.log.filter((e) => e.op === 'UploadPart').map((e) => e.size),
      [6 * MB, 6 * MB, 1 * MB],
    );
    assert.equal(app.fake.maxPartsInFlight(), 1);
    assert.ok(app.fake.objects.get('b/p.bin').body.equals(data));
    const small = await post(app.base, '/one', [{ name: 'q.bin', data: pattern(5 * MB + 1) }]);
    assert.equal(small.body.file.size, 5 * MB + 1);
    assert.equal(app.fake.log.at(-1).op, 'PutObject');
  });
}

test('wrong options are refused when the storage is created', () => {
  const s3 = {};
  const bad = [
    [undefined, TypeError, 'Expected opts to be object'],
    [null, TypeError, 'Expected opts to be object'],
    [{ bucket: 'b' }, TypeError, 'Expected opts.s3 to be object'],
    [{ s3: 'x', bucket: 'b' }, TypeError, 'Expected opts.s3 to be object'],
    [{ s3: null, bucket: 'b' }, TypeError, 'Expected opts.s3 to be object'],
    [{ s3 }, Error, 'bucket is required'],
    [{ s3, bucket: 5 }, TypeError, 'Expected opts.bucket to be string or function'],
    [{ s3, bucket: 'b', key: 'fixed' }, TypeError, 'Expected opts.key to be undefined or function'],
    [
      { s3, bucket: 'b', acl: 1 },
      TypeError,
      'Expected opts.acl to be undefined, string or function',
    ],
    [
      { s3, bucket: 'b', contentType: 'text/plain' },
      TypeError,
      'Expected opts.contentType to be undefined or function',
    ],
    [
      { s3, bucket: 'b', metadata: {} },
      TypeError,
      'Expected opts.metadata to be undefined or function',
    ],
    [
      { s3, bucket: 'b', cacheControl: 1 },
      TypeError,
      'Expected opts.cacheControl to be undefined, string or function',
    ],
    [
      { s3, bucket: 'b', contentDisposition: 1 },
      TypeError,
      'Expected opts.contentDisposition to be undefined, string or function',
    ],
    [
      { s3, bucket: 'b', contentEncoding: 1 },
      TypeError,
      'Expected opts.contentEncoding to be undefined, string or function',
    ],
    [
      { s3, bucket: 'b', storageClass: 1 },
      TypeError,
      'Expected opts.storageClass to be undefined, string or function',
    ],
    [
      { s3, bucket: 'b', serverSideEncryption: 1 },
      TypeError,
      'Expected opts.serverSideEncryption to be undefined, string or function',
    ],
    [
      { s3, bucket: 'b', sseKmsKeyId: 1 },
      TypeError,
      'Expected opts.sseKmsKeyId to be undefined, string or function',
    ],
    [
      { s3, bucket: 'b', tagging: {} },
      TypeError,
      'Expected opts.tagging to be undefined, string or function',
    ],
    [
      { s3, bucket: 'b', svg: 'no' },
      TypeError,
      "Expected opts.svg to be 'detect' or 'octet-stream'",
    ],
    [
      { s3, bucket: 'b', partSize: 1024 },
      RangeError,
      'Expected opts.partSize to be a whole number from 5242880 to 5368709120',
    ],
    [
      { s3, bucket: 'b', partSize: 5 * MB + 0.5 },
      RangeError,
      'Expected opts.partSize to be a whole number from 5242880 to 5368709120',
    ],
    [
      { s3, bucket: 'b', partSize: '6000000' },
      RangeError,
      'Expected opts.partSize to be a whole number from 5242880 to 5368709120',
    ],
    [
      { s3, bucket: 'b', concurrency: 0 },
      RangeError,
      'Expected opts.concurrency to be a whole number from 1 to 64',
    ],
    [
      { s3, bucket: 'b', concurrency: 65 },
      RangeError,
      'Expected opts.concurrency to be a whole number from 1 to 64',
    ],
  ];
  for (const [options, type, message] of bad) {
    assert.throws(
      () => multerS3(options),
      (error) => error instanceof type && error.message === message,
      JSON.stringify(options),
    );
  }
  assert.doesNotThrow(() =>
    multerS3({ s3, bucket: 'b', partSize: 5 * MB, concurrency: 64, svg: 'detect' }),
  );
});

test('a request that was already cut when its first file arrives gets an answer at once', async () => {
  const { EventEmitter } = require('node:events');
  const { Readable } = require('node:stream');
  const sent = [];
  const storage = multerS3({
    s3: { send: async (command) => sent.push(command.constructor.name) },
    bucket: 'b',
  });
  // What Multer 2.0 hands over after a slow fileFilter when the client has left: the 'close'
  // event of the request is in the past, and the file stream never ends.
  const req = Object.assign(new EventEmitter(), { destroyed: true, complete: false });
  const error = await Promise.race([
    new Promise((resolve) =>
      storage._handleFile(req, { stream: new Readable({ read() {} }) }, resolve),
    ),
    new Promise((resolve) => setTimeout(resolve, 1000, 'no answer')),
  ]);
  assert.equal(error.code, 'ERR_REQUEST_FAILED');
  assert.deepEqual(sent, []);

  // A request that is complete is not mistaken for one.
  const whole = Object.assign(new EventEmitter(), { destroyed: true, complete: true });
  const info = await new Promise((resolve, reject) =>
    storage._handleFile(whole, { stream: Readable.from([Buffer.from('x')]) }, (failure, result) =>
      failure ? reject(failure) : resolve(result),
    ),
  );
  assert.equal(info.size, 1);
});

test('a second run on the same request is a new attempt', async () => {
  const { EventEmitter } = require('node:events');
  const { Readable } = require('node:stream');
  let attempt = 0;
  const s3 = {
    config: {},
    send: async () => {
      if (++attempt === 1) throw new Error('S3 is busy');
      return { ETag: '"e"' };
    },
  };
  const storage = multerS3({ s3, bucket: 'b' });
  const handle = (req) =>
    new Promise((resolve) =>
      storage._handleFile(req, { stream: Readable.from([Buffer.from('hello')]) }, (error, info) =>
        resolve(error || info),
      ),
    );
  // Multer gives req.body a new object at the start of every run.
  const req = Object.assign(new EventEmitter(), { complete: true, body: Object.create(null) });
  assert.equal((await handle(req)).message, 'S3 is busy');
  // Still the first run: its other files are refused.
  assert.equal((await handle(req)).code, 'ERR_REQUEST_FAILED');
  req.body = Object.create(null);
  assert.equal((await handle(req)).size, 5);
  assert.equal(req.listenerCount('close'), 1);
});

test('_removeFile deletes the object and reports a failure', async () => {
  const sent = [];
  const storage = multerS3({
    s3: { send: async (command) => sent.push(command.input) },
    bucket: 'b',
  });
  await new Promise((resolve, reject) =>
    storage._removeFile({}, { bucket: 'x', key: 'y' }, (error) =>
      error ? reject(error) : resolve(),
    ),
  );
  assert.deepEqual(sent, [{ Bucket: 'x', Key: 'y' }]);
  const failing = multerS3({
    s3: { send: async () => Promise.reject(new Error('denied')) },
    bucket: 'b',
  });
  const error = await new Promise((resolve) =>
    failing._removeFile({}, { bucket: 'x', key: 'y' }, resolve),
  );
  assert.equal(error.message, 'denied');
});

test('_removeFile sends nothing for a file that was never stored', async (t) => {
  // A warning of the test before this one can still be on its way.
  await sleep(20);
  const warnings = [];
  const onWarning = (warning) => warnings.push(warning.code);
  process.on('warning', onWarning);
  t.after(() => process.off('warning', onWarning));
  const sent = [];
  const storage = multerS3({
    s3: { send: async (command) => sent.push(command.input) },
    bucket: 'b',
  });
  // Multer before 2.5 passes the file of a failed upload: it has no bucket and no key.
  for (const file of [
    { fieldname: 'file', originalname: 'a.bin' },
    { bucket: 'b' },
    { key: 'k' },
  ]) {
    const error = await new Promise((resolve) => storage._removeFile({}, file, resolve));
    assert.equal(error, null);
  }
  await sleep(20);
  assert.deepEqual(sent, []);
  assert.deepEqual(warnings, []);
});

test('the default key reports a failure of the random source', (t) => {
  const crypto = require('node:crypto');
  t.mock.method(crypto, 'randomBytes', (size, cb) => cb(new Error('no entropy')));
  const storage = multerS3({ s3: {}, bucket: 'b' });
  storage.getKey({}, {}, (error, key) => {
    assert.equal(error.message, 'no entropy');
    assert.equal(key, undefined);
  });
});

test('AUTO_CONTENT_TYPE alone: stream error, stream already over', async () => {
  const broken = new PassThrough();
  const first = new Promise((resolve) =>
    multerS3.AUTO_CONTENT_TYPE({}, { stream: broken }, (error, mime) =>
      resolve([error && error.message, mime]),
    ),
  );
  broken.destroy(new Error('cut'));
  assert.deepEqual(await first, ['cut', undefined]);

  const over = new PassThrough();
  over.destroy();
  const second = await new Promise((resolve) =>
    multerS3.AUTO_CONTENT_TYPE({}, { stream: over }, (error, mime) =>
      resolve([error && error.code, mime]),
    ),
  );
  // Destroyed without an end: a cut file, not an empty one.
  assert.deepEqual(second, ['ERR_STREAM_PREMATURE_CLOSE', undefined]);

  const ended = new PassThrough();
  ended.end();
  ended.resume();
  await new Promise((resolve) => ended.once('end', resolve));
  const empty = await new Promise((resolve) =>
    multerS3.AUTO_CONTENT_TYPE({}, { stream: ended }, (error, mime) => resolve([error, mime])),
  );
  assert.deepEqual(empty, [null, 'application/octet-stream']);

  const closing = new PassThrough();
  const third = new Promise((resolve) =>
    multerS3.AUTO_CONTENT_TYPE({}, { stream: closing }, (error, mime) =>
      resolve([error && error.code, mime]),
    ),
  );
  closing.destroy();
  assert.deepEqual(await third, ['ERR_STREAM_PREMATURE_CLOSE', undefined]);
});

test('the exports, with require and with import', async () => {
  assert.equal(multerS3.multerS3, multerS3);
  assert.equal(typeof multerS3.AUTO_CONTENT_TYPE, 'function');
  const viaDefault = await new Promise((resolve) =>
    multerS3.DEFAULT_CONTENT_TYPE({}, {}, (error, mime) => resolve(mime)),
  );
  assert.equal(viaDefault, 'application/octet-stream');
  const esm = await import('../index.mjs');
  assert.equal(esm.default, multerS3);
  assert.equal(esm.multerS3, multerS3);
  assert.equal(esm.AUTO_CONTENT_TYPE, multerS3.AUTO_CONTENT_TYPE);
  assert.equal(esm.DEFAULT_CONTENT_TYPE, multerS3.DEFAULT_CONTENT_TYPE);
  assert.deepEqual(Object.keys(esm).sort(), [
    'AUTO_CONTENT_TYPE',
    'DEFAULT_CONTENT_TYPE',
    'default',
    'multerS3',
  ]);
});
