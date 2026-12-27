'use strict';

// The same uploads through multer-s3 3.0.1 and through this package. What Multer puts on
// `req.file` and what S3 receives must be the same, except the corrections named here.
const test = require('node:test');
const assert = require('node:assert/strict');
const { S3Client } = require('@aws-sdk/client-s3');
const multer = require('multer');
const express = require('express5');
const oldEngine = require('multer-s3');
const newEngine = require('../index.js');
const { setup, post, pattern, sleep, MB } = require('./support/app.js');
const { samples } = require('./support/samples.js');

const byName = { key: (req, file, cb) => cb(null, file.originalname) };

// Headers that differ between any two requests, or that only say who sent the request.
const VOLATILE = new Set([
  'host',
  'authorization',
  'x-amz-date',
  'amz-sdk-invocation-id',
  'amz-sdk-request',
  'user-agent',
  'x-amz-user-agent',
  'connection',
]);
const stable = (headers) =>
  Object.fromEntries(
    Object.entries(headers)
      .filter(([name]) => !VOLATILE.has(name))
      .sort(),
  );

async function both(t, options, files, path = '/one', field = 'file') {
  const out = [];
  for (const engine of [oldEngine, newEngine]) {
    const storage =
      typeof options.storage === 'function' ? options.storage(engine) : options.storage;
    const app = await setup({ ...options, engine, storage });
    t.after(app.close);
    const response = await post(app.base, path, files, field);
    const normalise = (file) =>
      file && {
        ...file,
        location: file.location && file.location.replace(app.fake.endpoint, 'ENDPOINT'),
      };
    out.push({
      status: response.status,
      error: response.body && response.body.error,
      file: normalise(response.body && response.body.file),
      files: response.body && response.body.files && response.body.files.map(normalise),
      first: app.fake.log[0] && {
        op: app.fake.log[0].op,
        path: app.fake.log[0].path,
        headers: stable(app.fake.log[0].headers),
      },
      ops: app.fake.ops(),
      stored: [...app.fake.objects].map(([key, value]) => [
        key,
        value.body.length,
        value.headers['content-type'],
      ]),
    });
  }
  return out;
}

const everyOption = {
  ...byName,
  acl: 'public-read',
  cacheControl: 'max-age=60',
  contentDisposition: 'attachment; filename="a.txt"',
  contentEncoding: 'identity',
  storageClass: 'STANDARD_IA',
  serverSideEncryption: 'aws:kms',
  sseKmsKeyId: 'key-1',
  metadata: (req, file, cb) => cb(null, { field: file.fieldname, name: file.originalname }),
  contentType: (req, file, cb) => cb(null, 'text/x-test'),
};

test('small files: the same req.file, the same request to S3, the same object', async (t) => {
  const scenarios = {
    'default options': [
      { storage: byName },
      [{ name: 'a.txt', data: Buffer.from('hello'), type: 'text/plain' }],
    ],
    'every option': [{ storage: everyOption }, [{ name: 'a.txt', data: Buffer.from('hello') }]],
    'a key with spaces, slashes and other letters': [
      { storage: { key: (req, file, cb) => cb(null, 'dir one/sub/ä b+c&d=e.txt') } },
      [{ name: 'x', data: Buffer.from('x') }],
    ],
    'a bucket chosen by a function': [
      { storage: { ...byName, bucket: (req, file, cb) => cb(null, 'second') } },
      [{ name: 'a', data: Buffer.from('x') }],
    ],
    'an empty file': [{ storage: byName }, [{ name: 'empty', data: Buffer.alloc(0) }]],
    'an own contentType function that gives no type': [
      { storage: { ...byName, contentType: (req, file, cb) => cb(null) } },
      [{ name: 'a', data: Buffer.from('x') }],
    ],
    'a file just under one part': [
      { storage: byName },
      [{ name: 'under.bin', data: pattern(5 * MB - 1) }],
    ],
  };
  for (const [name, [options, files]] of Object.entries(scenarios)) {
    const [old, now] = await both(t, options, files);
    assert.equal(old.status, 200, name);
    assert.deepEqual(now, old, name);
  }
});

test('several files: the same req.files', async (t) => {
  const files = [1, 2, 3].map((i) => ({
    name: `m${i}.txt`,
    data: Buffer.from('x'.repeat(i * 1000)),
  }));
  const [old, now] = await both(t, { storage: byName }, files, '/many', 'files');
  assert.equal(old.files.length, 3);
  assert.deepEqual(now.files, old.files);
  assert.deepEqual(now.stored.sort(), old.stored.sort());
});

test('large files: the same, except that the size is right', async (t) => {
  for (const [name, storage] of Object.entries({
    'default options': byName,
    'every option': everyOption,
  })) {
    const size = 12 * MB + 3;
    const [old, now] = await both(t, { storage }, [{ name: 'big.bin', data: pattern(size) }]);
    assert.equal(old.status, 200);
    // The correction: multer-s3 3.0.1 reports 0 for a file that was sent in parts.
    assert.equal(old.file.size, 0, 'multer-s3 reports the size now; drop this correction');
    assert.equal(now.file.size, size);
    assert.deepEqual({ ...now.file, size: 0 }, old.file, name);
    assert.deepEqual(now.first, old.first, name);
    assert.deepEqual(now.stored, old.stored, name);
    assert.deepEqual(now.ops.slice().sort(), old.ops.slice().sort(), name);
  }
});

test('AUTO_CONTENT_TYPE: the same type for every format both know', async (t) => {
  const changed = new Set([
    'heic',
    'heic (generic major brand)',
    'heif',
    'm4a',
    'm4v',
    '3gp',
    'mkv',
    'docx',
    'xlsx',
    'pptx',
    'the letters BM',
    'four zero-one bytes',
    'avif',
    'avif (generic major brand)',
    'mp4 (long header)',
    'a camera raw file in the same container',
    'audio book',
    'an unknown brand in the same container',
  ]);
  let compared = 0;
  for (const [name, [data]] of Object.entries(samples)) {
    // An empty file never gets an answer from multer-s3 (next test).
    if (data.length === 0 || changed.has(name)) continue;
    const [old, now] = await both(
      t,
      { storage: (engine) => ({ ...byName, contentType: engine.AUTO_CONTENT_TYPE }) },
      [{ name, data }],
    );
    assert.deepEqual(now, old, name);
    compared += 1;
  }
  assert.ok(compared >= 25, `only ${compared} formats compared`);
});

test('correction: an empty file with AUTO_CONTENT_TYPE gets an answer', async (t) => {
  const answers = [];
  for (const engine of [oldEngine, newEngine]) {
    const app = await setup({
      engine,
      storage: { ...byName, contentType: engine.AUTO_CONTENT_TYPE },
    });
    t.after(app.close);
    answers.push(
      await Promise.race([
        post(app.base, '/one', [{ name: 'empty', data: Buffer.alloc(0) }]).then((r) => r.status),
        sleep(1500).then(() => 'no answer'),
      ]),
    );
  }
  assert.equal(answers[0], 'no answer', 'multer-s3 answers now; drop this correction');
  assert.equal(answers[1], 200);
});

test('a file over the limit: the same error, and nothing stored by either', async (t) => {
  for (const [limit, size] of [
    [1 * MB, 3 * MB],
    [6 * MB, 20 * MB],
  ]) {
    const [old, now] = await both(t, { storage: byName, limits: { fileSize: limit } }, [
      { name: 'big.bin', data: pattern(size) },
    ]);
    await sleep(100);
    assert.equal(now.status, old.status);
    assert.equal(now.error, old.error);
    assert.equal(now.error, 'LIMIT_FILE_SIZE');
    assert.deepEqual(now.stored, []);
    // The correction: multer-s3 sends the cut file and deletes it; here it is never sent whole.
    assert.ok(
      old.ops.includes('PutObject') || old.ops.includes('CompleteMultipartUpload'),
      'multer-s3 no longer stores the cut file; drop this correction',
    );
    assert.equal(
      now.ops.includes('PutObject') || now.ops.includes('CompleteMultipartUpload'),
      false,
    );
  }
});

test('an option function that fails: the same error', async (t) => {
  for (const option of ['bucket', 'key', 'acl', 'metadata', 'contentType']) {
    const [old, now] = await both(
      t,
      { storage: { [option]: (req, file, cb) => cb(new Error(`no ${option}`)) } },
      [{ name: 'a', data: Buffer.from('x') }],
    );
    assert.equal(old.status, 500);
    assert.deepEqual(now, old, option);
  }
});

// `location` on real AWS addresses, without the network: the request stops at a handler that
// answers like S3.
function offlineClient(config) {
  const { Readable } = require('node:stream');
  return new S3Client({
    credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
    maxAttempts: 1,
    ...config,
    requestHandler: {
      handle: async (request) => {
        const multipart = request.query && 'uploadId' in request.query && request.method === 'POST';
        const create = request.query && 'uploads' in request.query;
        const body = create
          ? '<InitiateMultipartUploadResult><UploadId>u</UploadId></InitiateMultipartUploadResult>'
          : multipart
            ? `<CompleteMultipartUploadResult><Location>https://${request.hostname}${request.path.replace(/\//g, '%2F').replace('%2F', '/')}</Location><ETag>"m"</ETag></CompleteMultipartUploadResult>`
            : '';
        return {
          response: { statusCode: 200, headers: { etag: '"e"' }, body: Readable.from([body]) },
        };
      },
      updateHttpClientConfig() {},
      httpHandlerConfigs: () => ({}),
    },
  });
}

async function locationOf(engine, config, bucket, key, size) {
  const upload = multer({
    storage: engine({ s3: offlineClient(config), bucket, key: (req, file, cb) => cb(null, key) }),
  });
  const app = express();
  app.post('/', upload.single('file'), (req, res) => res.json({ location: req.file.location }));
  app.use((err, req, res, next) => {
    res.status(500).json({ error: err.message });
    void next;
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const { body } = await post(`http://127.0.0.1:${server.address().port}`, '/', [
      { name: 'f', data: Buffer.alloc(size, 1) },
    ]);
    return body.location ?? body.error;
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
}

test('location: the same address on AWS, in every addressing style', async () => {
  const configs = {
    'us-east-1': { region: 'us-east-1' },
    'eu-west-1': { region: 'eu-west-1' },
    'path style': { region: 'eu-west-1', forcePathStyle: true },
    'custom endpoint': {
      region: 'us-east-1',
      endpoint: 'https://files.example:9000',
      forcePathStyle: true,
    },
    'custom endpoint, bucket in the host name': {
      region: 'us-east-1',
      endpoint: 'https://files.example',
    },
    'dual stack': { region: 'us-west-2', useDualstackEndpoint: true },
    accelerate: { region: 'us-east-1', useAccelerateEndpoint: true },
  };
  const targets = [
    ['my-bucket', 'plain.txt'],
    ['my-bucket', 'dir/sub dir/ä b+c&d=e (1).txt'],
    ['my.dotted.bucket', 'a/b'],
  ];
  let compared = 0;
  let corrected = 0;
  for (const [name, config] of Object.entries(configs)) {
    for (const [bucket, key] of targets) {
      if (name === 'accelerate' && bucket.includes('.')) continue; // refused by the SDK itself
      const old = await locationOf(oldEngine, config, bucket, key, 10);
      const now = await locationOf(newEngine, config, bucket, key, 10);
      assert.match(old, /^https:\/\//, `${name} ${bucket} ${key}: ${old}`);
      if (process.env.SHOW_LOCATIONS) console.log(`${name} | ${bucket} | ${old} | ${now}`);
      if (bucket.includes('.') && now !== old) {
        // The correction: a bucket name with dots cannot be a host name under https (the
        // certificate does not cover it), so the SDK sends the request to the path-style address.
        // multer-s3 reports a host-style address that the request never used.
        assert.equal(new URL(old).hostname.startsWith(`${bucket}.`), true, `${name}: ${old}`);
        assert.equal(new URL(now).pathname.startsWith(`/${bucket}/`), true, `${name}: ${now}`);
        corrected += 1;
        continue;
      }
      assert.equal(now, old, `${name} ${bucket} ${key}`);
      compared += 1;
    }
  }
  assert.equal(compared + corrected, 20);
  if (process.env.SHOW_LOCATIONS) console.log({ compared, corrected });
});

test('location of a large file: what S3 answered, in both', async () => {
  const old = await locationOf(
    oldEngine,
    { region: 'eu-west-1' },
    'my-bucket',
    'dir/big file.bin',
    6 * MB,
  );
  const now = await locationOf(
    newEngine,
    { region: 'eu-west-1' },
    'my-bucket',
    'dir/big file.bin',
    6 * MB,
  );
  assert.match(old, /^https:\/\/my-bucket\.s3\.eu-west-1\.amazonaws\.com\/dir\//);
  assert.equal(now, old);
});
