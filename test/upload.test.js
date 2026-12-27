'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable, PassThrough } = require('node:stream');
const { uploadStream, MIN_PART_SIZE } = require('../lib/upload.js');
const { startFakeS3 } = require('./support/fake-s3.js');
const { client, pattern, sleep, MB } = require('./support/app.js');

/** A stream that gives `buffer` in pieces of `piece` bytes. */
function chunked(buffer, piece = 64 * 1024) {
  let at = 0;
  return new Readable({
    read() {
      if (at >= buffer.length) return this.push(null);
      this.push(buffer.subarray(at, (at += piece)));
    },
  });
}

async function run(t, { size, body, s3, clientOptions, params = {}, ...rest }) {
  const fake = await startFakeS3(s3);
  const s3client = client(fake.endpoint, clientOptions);
  t.after(async () => {
    s3client.destroy();
    await fake.close();
  });
  const data = size === undefined ? undefined : pattern(size);
  const upload = uploadStream({
    client: s3client,
    params: { Bucket: 'b', Key: 'k', ...params },
    body: body ?? chunked(data),
    partSize: MIN_PART_SIZE,
    concurrency: 4,
    ...rest,
  });
  return { fake, data, upload, client: s3client };
}

test('every size around the part size is stored byte for byte', async (t) => {
  for (const size of [
    0,
    1,
    1000,
    5 * MB - 1,
    5 * MB,
    5 * MB + 1,
    10 * MB,
    10 * MB + 1,
    17 * MB + 12345,
  ]) {
    await t.test(`${size} bytes`, async (t) => {
      const { fake, data, upload } = await run(t, { size });
      const result = await upload.done;
      assert.equal(result.size, size);
      assert.ok(fake.objects.get('b/k').body.equals(data), 'stored bytes differ');
      assert.equal(fake.openUploads(), 0);
      const expectedParts = size < 5 * MB ? 0 : Math.ceil(size / (5 * MB));
      assert.equal(fake.ops().filter((op) => op === 'UploadPart').length, expectedParts);
      assert.equal(fake.ops().includes('PutObject'), size < 5 * MB);
    });
  }
});

test('one small request for a small file, with location, etag and version', async (t) => {
  const { fake, upload } = await run(t, {
    size: 10,
    params: { Key: 'dir/a b.txt', ContentType: 'text/plain' },
  });
  const result = await upload.done;
  assert.deepEqual(fake.ops(), ['PutObject']);
  assert.equal(result.location, `${fake.endpoint}/b/dir/a%20b.txt`);
  assert.equal(result.etag, '"single"');
  assert.equal(result.versionId, 'v-single');
  assert.equal(fake.objects.get('b/dir/a b.txt').headers['content-type'], 'text/plain');
});

test('a large file: create, parts in order in the final request, complete', async (t) => {
  const { fake, upload } = await run(t, {
    size: 22 * MB,
    params: { ContentType: 'video/mp4', Metadata: { a: '1' } },
  });
  const result = await upload.done;
  const ops = fake.ops();
  assert.equal(ops[0], 'CreateMultipartUpload');
  assert.equal(ops.at(-1), 'CompleteMultipartUpload');
  assert.deepEqual(fake.log.at(-1).partNumbers, [1, 2, 3, 4, 5]);
  assert.deepEqual(
    fake.log
      .filter((e) => e.op === 'UploadPart')
      .map((e) => e.size)
      .sort((a, b) => a - b),
    [2 * MB, 5 * MB, 5 * MB, 5 * MB, 5 * MB],
  );
  assert.equal(fake.log[0].headers['content-type'], 'video/mp4');
  assert.equal(fake.log[0].headers['x-amz-meta-a'], '1');
  assert.equal(result.etag, '"multi"');
  assert.equal(result.versionId, 'v-multi');
  assert.equal(result.location, 'http://fake/b/k');
});

test('never more parts in flight than `concurrency`, and reading waits for S3', async (t) => {
  for (const concurrency of [1, 2, 4]) {
    // Not a multiple of the part size: the short last part must wait for a slot too.
    const { fake, data, upload } = await run(t, {
      size: 42 * MB + 7,
      concurrency,
      s3: { delay: (e) => (e.op === 'UploadPart' ? 30 : 0) },
    });
    await upload.done;
    assert.ok(
      fake.maxPartsInFlight() <= concurrency,
      `${fake.maxPartsInFlight()} > ${concurrency}`,
    );
    if (concurrency > 1) assert.equal(fake.maxPartsInFlight(), concurrency);
    assert.ok(fake.objects.get('b/k').body.equals(data));
  }
});

test('memory stays bounded while S3 is slow', async (t) => {
  let produced = 0;
  const total = 60 * MB;
  const body = new Readable({
    read() {
      if (produced >= total) return this.push(null);
      produced += 64 * 1024;
      this.push(Buffer.alloc(64 * 1024, 1));
    },
  });
  const { fake, upload } = await run(t, {
    body,
    concurrency: 2,
    s3: { delay: (e) => (e.op === 'UploadPart' ? 150 : 0) },
  });
  await sleep(120);
  // Two parts are on their way and one waits: the stream must not have been read far beyond that.
  const consumedAtPeak = produced;
  assert.ok(consumedAtPeak <= 5 * MB * 4, `read ${consumedAtPeak} bytes while S3 had not answered`);
  await upload.done;
  assert.equal(fake.objects.get('b/k').body.length, total);
});

test('prepare sees the first bytes once and its result is sent', async (t) => {
  for (const size of [0, 100, 6 * MB]) {
    const heads = [];
    const { fake, upload } = await run(t, {
      size,
      prepare: (head) => {
        heads.push(head.length);
        return { ContentType: `x/len-${Math.min(head.length, 9)}` };
      },
    });
    const result = await upload.done;
    assert.equal(heads.length, 1);
    assert.equal(heads[0], Math.min(size, 256 * 1024));
    assert.equal(result.params.ContentType, `x/len-${Math.min(size, 9)}`);
    assert.equal(fake.log[0].headers['content-type'], `x/len-${Math.min(size, 9)}`);
  }
});

test('a failing prepare stops before anything is sent', async (t) => {
  const { fake, upload } = await run(t, {
    size: 100,
    prepare: () => Promise.reject(new Error('no type')),
  });
  await assert.rejects(upload.done, /no type/);
  assert.deepEqual(fake.ops(), []);
});

test('an S3 error is passed on and nothing is left', async (t) => {
  const cases = {
    'PutObject fails': { size: 100, fail: (e) => e.op === 'PutObject' && 500, only: 'PutObject' },
    'create fails': {
      size: 6 * MB,
      fail: (e) => e.op === 'CreateMultipartUpload' && 403,
      only: 'CreateMultipartUpload',
    },
    'second part fails': {
      size: 16 * MB,
      fail: (e) => e.op === 'UploadPart' && e.part === 2 && 500,
      aborted: true,
    },
    'last part fails': {
      size: 16 * MB,
      fail: (e) => e.op === 'UploadPart' && e.part === 4 && 500,
      aborted: true,
    },
    'complete fails': {
      size: 6 * MB,
      fail: (e) => e.op === 'CompleteMultipartUpload' && 500,
      aborted: true,
    },
  };
  for (const [name, c] of Object.entries(cases)) {
    await t.test(name, async (t) => {
      const { fake, upload } = await run(t, { size: c.size, s3: { fail: c.fail } });
      await assert.rejects(upload.done, /injected failure/);
      assert.equal(fake.objects.size, 0);
      assert.equal(fake.openUploads(), 0);
      // Some SDK versions repeat a failed request on their own; no other kind of request may follow.
      if (c.only) assert.deepEqual([...new Set(fake.ops())], [c.only]);
      if (c.aborted) assert.equal(fake.ops().at(-1), 'AbortMultipartUpload');
    });
  }
});

test('no part request arrives after the abort request', async (t) => {
  const { fake, upload } = await run(t, {
    size: 40 * MB,
    s3: {
      fail: (e) => e.op === 'UploadPart' && e.part === 1 && 500,
      delay: (e) => (e.op === 'UploadPart' && e.part !== 1 ? 80 : 0),
    },
  });
  await assert.rejects(upload.done);
  await sleep(200);
  const ops = fake.ops();
  assert.equal(ops.filter((op) => op === 'AbortMultipartUpload').length, 1);
  assert.equal(ops.at(-1), 'AbortMultipartUpload');
});

test('when the abort request fails too, the error says so', async (t) => {
  const { upload } = await run(t, {
    size: 6 * MB,
    s3: {
      fail: (e) =>
        e.op === 'UploadPart' ? 500 : e.op === 'AbortMultipartUpload' ? 503 : undefined,
    },
  });
  const error = await upload.done.catch((e) => e);
  assert.match(error.message, /injected failure 500/);
  assert.match(error.cause.message, /injected failure 503/);
});

test('abort() stops a small and a large upload and leaves nothing', async (t) => {
  for (const [already, later] of [
    [1000, 1000],
    [12 * MB, 12 * MB],
  ]) {
    const body = new PassThrough();
    const { fake, upload } = await run(t, {
      body,
      s3: { delay: (e) => (e.op === 'UploadPart' ? 50 : 0) },
    });
    body.write(pattern(already));
    await sleep(100);
    const reason = new Error('stop now');
    upload.abort(reason);
    await assert.rejects(upload.done, (e) => e === reason);
    body.end(pattern(later));
    await sleep(150);
    assert.equal(fake.objects.size, 0);
    assert.equal(fake.openUploads(), 0);
    assert.equal(body.readableFlowing, true, 'the stream is still drained after a stop');
  }
});

test('abort() while the last request is on its way: the stored object is removed again', async (t) => {
  for (const [size, last] of [
    [1000, 'PutObject'],
    [11 * MB, 'CompleteMultipartUpload'],
  ]) {
    let upload;
    const reason = new Error('stop now');
    const started = await run(t, {
      size,
      // The stop arrives when S3 has the request and has not answered yet.
      s3: { delay: (e) => (e.op === last ? (setTimeout(() => upload.abort(reason), 10), 80) : 0) },
    });
    upload = started.upload;
    await assert.rejects(upload.done, (e) => e === reason);
    assert.equal(started.fake.ops().at(-2), last);
    assert.equal(started.fake.ops().at(-1), 'DeleteObject');
    assert.equal(started.fake.objects.size, 0);
    assert.equal(started.fake.openUploads(), 0);
  }
});

test('when that removal fails too, the error says so', async (t) => {
  let upload;
  const reason = new Error('stop now');
  const started = await run(t, {
    size: 1000,
    s3: {
      delay: (e) => (e.op === 'PutObject' ? (setTimeout(() => upload.abort(reason), 10), 80) : 0),
      fail: (e) => (e.op === 'DeleteObject' ? 503 : undefined),
    },
  });
  upload = started.upload;
  const error = await upload.done.catch((e) => e);
  assert.equal(error, reason);
  assert.match(error.cause.message, /injected failure 503/);
});

test('a stream that fails after the upload is over does not throw', async (t) => {
  const body = new PassThrough();
  const { upload } = await run(t, {
    body,
    s3: { fail: (e) => (e.op === 'PutObject' ? 500 : undefined) },
  });
  body.end(pattern(100));
  await assert.rejects(upload.done, /injected failure/);
  body.destroy(new Error('late'));
  await sleep(30);
});

test('a stream error or a stream that closes early is a failure, not a short file', async (t) => {
  for (const [name, end] of [
    ['error', (body) => body.destroy(new Error('socket hang up'))],
    ['close without end', (body) => body.destroy()],
  ]) {
    for (const size of [1000, 12 * MB]) {
      await t.test(`${name}, after ${size} bytes`, async (t) => {
        const body = new PassThrough();
        const { fake, upload } = await run(t, { body });
        body.write(pattern(size));
        await sleep(80);
        end(body);
        await assert.rejects(
          upload.done,
          name === 'error' ? /socket hang up/ : /closed before the file was complete/,
        );
        assert.equal(fake.objects.size, 0);
        assert.equal(fake.openUploads(), 0);
      });
    }
  }
});

test('a stream that has already ended is an empty file, not a hang', async (t) => {
  const body = Readable.from([]);
  body.resume();
  await new Promise((resolve) => body.once('end', resolve));
  const { fake, upload } = await run(t, { body });
  const result = await upload.done;
  assert.equal(result.size, 0);
  assert.equal(fake.objects.get('b/k').body.length, 0);
});

test('a stream that was destroyed before the upload starts is a failure', async (t) => {
  const body = new PassThrough();
  body.destroy();
  const { fake, upload } = await run(t, { body });
  await assert.rejects(upload.done, /closed before the file was complete/);
  assert.equal(fake.objects.size, 0);
});

test('the SDK checksum setting: the upload is created with CRC32 and every part checksum is sent back', async (t) => {
  const {
    fake,
    upload,
    client: s3client,
  } = await run(t, {
    size: 11 * MB,
    clientOptions: { requestChecksumCalculation: 'WHEN_SUPPORTED' },
  });
  // Older SDK versions have no such setting and send no checksums: nothing to check there.
  if (typeof s3client.config.requestChecksumCalculation !== 'function') {
    await upload.done;
    return t.skip('this AWS SDK version has no requestChecksumCalculation setting');
  }
  await upload.done;
  assert.equal(fake.log[0].headers['x-amz-checksum-algorithm'], 'CRC32');
  const parts = fake.log.filter((e) => e.op === 'UploadPart');
  assert.equal(parts.length, 3);
  for (const part of parts) assert.ok(part.headers['x-amz-checksum-crc32']);
  const complete = fake.log.at(-1);
  assert.equal([...complete.xml.matchAll(/<ChecksumCRC32>/g)].length, 3);
});

test('without that setting no checksum algorithm is announced', async (t) => {
  const { fake, upload } = await run(t, { size: 6 * MB });
  await upload.done;
  assert.equal(fake.log[0].headers['x-amz-checksum-algorithm'], undefined);
  assert.doesNotMatch(fake.log.at(-1).xml, /Checksum/);
});

// Stub clients: for what the stand-in cannot do.
function stub(answer) {
  const sent = [];
  return {
    sent,
    client: {
      config: {},
      send: async (command) => {
        sent.push(command.constructor.name);
        return answer(command);
      },
    },
  };
}

test('more than 10,000 parts: a clear error and the upload is aborted', async () => {
  const { client: fakeClient, sent } = stub((command) =>
    command.constructor.name === 'CreateMultipartUploadCommand'
      ? { UploadId: 'u' }
      : { ETag: '"e"' },
  );
  const upload = uploadStream({
    client: fakeClient,
    params: { Bucket: 'b', Key: 'k' },
    body: chunked(Buffer.alloc(10_002), 1),
    partSize: 1,
    concurrency: 8,
  });
  await assert.rejects(upload.done, /more than 10000 parts of 1 bytes; set a larger partSize/);
  assert.equal(sent.at(-1), 'AbortMultipartUploadCommand');
  assert.equal(sent.includes('CompleteMultipartUploadCommand'), false);
});

test('a part answer without ETag, or a create answer without UploadId, is an error', async () => {
  const noEtag = stub((command) =>
    command.constructor.name === 'CreateMultipartUploadCommand' ? { UploadId: 'u' } : {},
  );
  await assert.rejects(
    uploadStream({
      client: noEtag.client,
      params: { Bucket: 'b', Key: 'k' },
      body: chunked(Buffer.alloc(3)),
      partSize: 2,
      concurrency: 1,
    }).done,
    /no ETag for part 1/,
  );
  assert.equal(noEtag.sent.at(-1), 'AbortMultipartUploadCommand');
  const noId = stub(() => ({}));
  await assert.rejects(
    uploadStream({
      client: noId.client,
      params: { Bucket: 'b', Key: 'k' },
      body: chunked(Buffer.alloc(3)),
      partSize: 2,
      concurrency: 1,
    }).done,
    /no UploadId/,
  );
});

test('location when the request cannot be seen: from the configured endpoint, or none', async () => {
  const withEndpoint = stub(() => ({ ETag: '"e"' }));
  withEndpoint.client.config.endpoint = async () => ({
    protocol: 'https:',
    hostname: 'files.example',
    port: 8443,
  });
  const a = await uploadStream({
    client: withEndpoint.client,
    params: { Bucket: 'b', Key: 'x/y z' },
    body: chunked(Buffer.alloc(3)),
    partSize: 10,
    concurrency: 1,
  }).done;
  assert.equal(a.location, 'https://files.example:8443/b/x/y%20z');
  const without = stub(() => ({ ETag: '"e"' }));
  const b = await uploadStream({
    client: without.client,
    params: { Bucket: 'b', Key: 'k' },
    body: chunked(Buffer.alloc(3)),
    partSize: 10,
    concurrency: 1,
  }).done;
  assert.equal(b.location, undefined);
  const broken = stub(() => ({ ETag: '"e"' }));
  broken.client.config.endpoint = async () => {
    throw new Error('no endpoint');
  };
  const c = await uploadStream({
    client: broken.client,
    params: { Bucket: 'b', Key: 'k' },
    body: chunked(Buffer.alloc(3)),
    partSize: 10,
    concurrency: 1,
  }).done;
  assert.equal(c.location, undefined);
});

test('customer-provided encryption keys are repeated on parts and on complete', async () => {
  const seen = [];
  const fakeClient = {
    config: {},
    send: async (command) => {
      seen.push([command.constructor.name, command.input.SSECustomerAlgorithm, command.input.ACL]);
      return command.constructor.name === 'CreateMultipartUploadCommand'
        ? { UploadId: 'u' }
        : { ETag: '"e"' };
    },
  };
  await uploadStream({
    client: fakeClient,
    params: { Bucket: 'b', Key: 'k', ACL: 'private', SSECustomerAlgorithm: 'AES256' },
    body: chunked(Buffer.alloc(5)),
    partSize: 2,
    concurrency: 1,
  }).done;
  assert.deepEqual(seen, [
    ['CreateMultipartUploadCommand', 'AES256', 'private'],
    ['UploadPartCommand', 'AES256', undefined],
    ['UploadPartCommand', 'AES256', undefined],
    ['UploadPartCommand', 'AES256', undefined],
    ['CompleteMultipartUploadCommand', 'AES256', undefined],
  ]);
});
