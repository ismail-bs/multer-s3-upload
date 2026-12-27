'use strict';

// Every claim of the README that can be run is run here, from the text of the README itself.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const multerS3 = require('../index.js');
const { detect } = require('../lib/detect.js');
const { startFakeS3 } = require('./support/fake-s3.js');
const { client, post, pattern, MB } = require('./support/app.js');
const { samples, legacy } = require('./support/samples.js');

const readme = readFileSync(join(__dirname, '..', 'README.md'), 'utf8').replaceAll('\r\n', '\n');
const example = (text) => {
  const found = [...readme.matchAll(/```js\n(.*?)```/gs)].map(([, code]) => code);
  const [code, ...more] = found.filter((block) => block.includes(text));
  assert.ok(code && more.length === 0, `one example with ${text}`);
  return code;
};
const table = (heading) => {
  const section = readme.slice(readme.indexOf(`\n${heading}\n`));
  const rows = section.slice(section.indexOf('\n|')).split('\n\n')[0].trim().split('\n').slice(2);
  return rows.map((row) =>
    row
      .split('|')
      .slice(1, -1)
      .map((cell) => cell.trim()),
  );
};
const run = (code, names, values) => new Function(...names, code)(...values);

/** The modules an example asks for; the S3 client goes to the stand-in. */
const loader = (fake) => (name) => {
  if (name === 'multer-s3-upload') return multerS3;
  if (name === 'express') return require('express5');
  if (name === 'multer') return require('multer');
  assert.equal(name, '@aws-sdk/client-s3');
  return {
    S3Client: function () {
      return client(fake.endpoint);
    },
  };
};

async function serve(t, app) {
  const server = app.listen(0, '127.0.0.1');
  // Not at the end: a failed check would leave the server open, and the test run would never end.
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  await new Promise((resolve) => server.once('listening', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

test('the example under "Use"', async (t) => {
  const fake = await startFakeS3();
  t.after(fake.close);
  const app = run(`${example('upload.single')}\nreturn app;`, ['require'], [loader(fake)]);
  app.use((err, req, res, next) => {
    res.status(500).json({ error: err.code });
    void next;
  });
  const base = await serve(t, app);

  const small = await post(base, '/upload', [
    { name: 'photo.png', data: samples.png[0], type: 'text/html' },
  ]);
  assert.equal(small.status, 200);
  assert.match(small.body.key, /^[0-9a-f]{32}$/);
  assert.deepEqual(
    { ...small.body, key: '' },
    { key: '', size: samples.png[0].length, type: 'image/png' },
  );
  assert.ok(fake.objects.has(`my-bucket/${small.body.key}`));

  const large = await post(base, '/upload', [{ name: 'big', data: pattern(12 * MB) }]);
  assert.equal(large.body.size, 12 * MB);

  const tooLarge = await post(base, '/upload', [{ name: 'huge', data: pattern(20 * MB + 1) }]);
  assert.deepEqual([tooLarge.status, tooLarge.body.error], [500, 'LIMIT_FILE_SIZE']);
  assert.equal(fake.objects.size, 2);
  assert.equal(fake.openUploads(), 0);
});

test('the table of req.file fields is the list of fields this package sets', async (t) => {
  const fake = await startFakeS3();
  t.after(fake.close);
  const file = await new Promise((resolve, reject) => {
    const { Readable } = require('node:stream');
    const storage = multerS3({
      s3: client(fake.endpoint),
      bucket: 'b',
      metadata: (req, f, cb) => cb(null, { a: '1' }),
    });
    storage._handleFile({}, { stream: Readable.from([Buffer.from('x')]) }, (error, info) =>
      error ? reject(error) : resolve(info),
    );
  });
  assert.deepEqual(
    table('## What you get on `req.file`').map(([field]) => field.replaceAll('`', '')),
    Object.keys(file),
  );
});

test('the table of options: every option is accepted, no other is documented, defaults are true', () => {
  const rows = table('## Options');
  const names = rows.map(([name]) => name.replaceAll('`', ''));
  assert.deepEqual(names, [
    's3',
    'bucket',
    'key',
    'acl',
    'contentType',
    'metadata',
    'cacheControl',
    'contentDisposition',
    'contentEncoding',
    'storageClass',
    'serverSideEncryption',
    'sseKmsKeyId',
    'tagging',
    'partSize',
    'concurrency',
    'svg',
  ]);
  const storage = multerS3({ s3: {}, bucket: 'b' });
  const get = (getter) =>
    new Promise((resolve) => getter({}, {}, (error, value) => resolve(value)));
  const defaults = Object.fromEntries(
    rows.map(([name, value]) => [name.replaceAll('`', ''), value]),
  );
  return Promise.all([
    get(storage.getAcl),
    get(storage.getContentType),
    get(storage.getStorageClass),
    get(storage.getKey),
    get(storage.getTagging),
    get(storage.getMetadata),
  ]).then(([acl, type, storageClass, key, tagging, metadata]) => {
    assert.equal(defaults.acl, `\`'${acl}'\``);
    assert.equal(defaults.contentType, `\`${type}\``);
    assert.equal(defaults.storageClass, `\`'${storageClass}'\``);
    assert.equal(defaults.key, '32 random hex characters');
    assert.match(key, /^[0-9a-f]{32}$/);
    assert.equal(defaults.tagging, 'none');
    assert.equal(tagging, null);
    assert.equal(metadata, undefined);
    assert.equal(defaults.partSize, `\`${storage.partSize}\` (5 MiB)`);
    assert.equal(defaults.concurrency, `\`${storage.concurrency}\``);
    assert.equal(defaults.svg, `\`'${storage.svg}'\``);
  });
});

test('the sentence about texts and functions', () => {
  const s3 = {};
  const textOrFunction = [
    'bucket',
    'acl',
    'cacheControl',
    'contentDisposition',
    'contentEncoding',
    'storageClass',
    'serverSideEncryption',
    'sseKmsKeyId',
    'tagging',
  ];
  const functionOnly = ['key', 'contentType', 'metadata'];
  const sentence = readme.slice(
    readme.indexOf('`bucket`, `acl`,'),
    readme.indexOf('A function is called for each file'),
  );
  assert.deepEqual(
    [...sentence.matchAll(/`(\w+)`/g)].map(([, name]) => name),
    [...textOrFunction, ...functionOnly],
  );
  for (const name of textOrFunction) {
    assert.doesNotThrow(() => multerS3({ s3, bucket: 'b', [name]: 'text' }), name);
    assert.doesNotThrow(() => multerS3({ s3, bucket: 'b', [name]: () => {} }), name);
  }
  for (const name of functionOnly) {
    assert.throws(() => multerS3({ s3, bucket: 'b', [name]: 'text' }), TypeError, name);
    assert.doesNotThrow(() => multerS3({ s3, bucket: 'b', [name]: () => {} }), name);
  }
});

test('the examples with own functions', async (t) => {
  const fake = await startFakeS3();
  t.after(fake.close);
  const express = require('express5');
  const multer = require('multer');
  for (const [text, check] of [
    [
      'users/${req.user.id}',
      (file, stored) => {
        assert.match(file.key, /^users\/7\/\d+$/);
        assert.equal(stored.headers['x-amz-meta-originalname'], 'report.pdf');
      },
    ],
    ["'text/csv'", (file, stored) => assert.equal(stored.headers['content-type'], 'text/csv')],
    [
      "svg: 'octet-stream'",
      (file, stored) => assert.equal(stored.headers['content-type'], 'application/octet-stream'),
    ],
  ]) {
    const storage = run(
      `return ${example(text).trim().replace(/;$/, '')};`,
      ['multerS3', 's3'],
      [multerS3, client(fake.endpoint)],
    );
    const app = express();
    app.post(
      '/',
      (req, res, next) => ((req.user = { id: 7 }), next()),
      multer({ storage }).single('file'),
      (req, res) => res.json(req.file),
    );
    const base = await serve(t, app);
    const { status, body } = await post(base, '/', [{ name: 'report.pdf', data: samples.svg[0] }]);
    assert.equal(status, 200, text);
    check(body, fake.objects.get(`my-bucket/${body.key}`));
  }
});

test('the table of known formats', () => {
  const sampleFor = {
    JPEG: 'jpeg',
    PNG: 'png',
    GIF: 'gif',
    WebP: 'webp',
    AVIF: 'avif',
    HEIC: 'heic',
    HEIF: 'heif',
    CR3: 'a camera raw file in the same container',
    BMP: 'bmp',
    TIFF: 'tiff',
    ICO: 'ico',
    SVG: 'svg',
    PDF: 'pdf',
    DOCX: 'docx',
    XLSX: 'xlsx',
    PPTX: 'pptx',
    MP4: 'mp4',
    MOV: 'mov',
    M4V: 'm4v',
    '3GP': '3gp',
    WebM: 'webm',
    MKV: 'mkv',
    AVI: 'avi',
    MP3: 'mp3 (frame)',
    M4A: 'm4a',
    M4B: 'audio book',
    WAV: 'wav',
    OGG: 'ogg',
    FLAC: 'flac',
    ZIP: 'zip',
    GZIP: 'gzip',
    '7z': '7z',
    RAR: 'rar',
  };
  const prefix = { Images: 'image/', Video: 'video/', Audio: 'audio/' };
  const documented = [];
  for (const [kind, formats] of table('## Content type')) {
    for (const format of formats.split(', ')) {
      const type = detect(samples[sampleFor[format]][0]);
      assert.notEqual(type, 'application/octet-stream', format);
      if (prefix[kind]) assert.ok(type.startsWith(prefix[kind]), `${format}: ${type}`);
      documented.push(type);
    }
  }
  // Nothing is detected that the table does not name.
  const detected = new Set(
    Object.values(samples)
      .map(([, type]) => type)
      .filter((type) => type !== 'application/octet-stream'),
  );
  assert.deepEqual(
    [...detected].filter((type) => !documented.includes(type)),
    [],
  );
  assert.equal(documented.length, Object.keys(sampleFor).length);
});

test('the list of other formats is the list of the tested ones', () => {
  const sentence = readme.slice(
    readme.indexOf('It also knows the other formats'),
    readme.indexOf('Anything else, and an empty file'),
  );
  const listed = sentence
    .slice(sentence.indexOf(':') + 1)
    .replaceAll('\n', ' ')
    .replace('.', '')
    .split(',')
    .map((name) => name.trim());
  // Variants of one format share a name; four samples are variants of formats in the table above.
  const tested = new Set(Object.keys(legacy).map((name) => name.replace(/ \(.*\)$/, '')));
  for (const name of ['ZIP', 'MP4', 'M4A', 'WebM', 'UTF-16 text'])
    assert.ok(tested.delete(name), name);
  assert.deepEqual(listed.slice().sort(), [...tested].sort());
  for (const [name, [buffer, type]] of Object.entries(legacy))
    assert.equal(detect(buffer), type, name);
});

test('the numbers under "Large files"', () => {
  const storage = multerS3({ s3: {}, bucket: 'b' });
  const text = readme.slice(
    readme.indexOf('## Large files'),
    readme.indexOf('## When something goes wrong'),
  );
  assert.equal(Math.round((storage.partSize * (storage.concurrency + 1)) / MB), 25);
  assert.match(text, /about 25 MiB with the defaults/);
  assert.equal(Math.floor((storage.partSize * 10000) / 1024 ** 3), 48);
  assert.match(text, /about 48 GiB with the default/);
});

test('the supported versions in the README are the ones in package.json', () => {
  const manifest = require('../package.json');
  assert.equal(manifest.engines.node, '>=20');
  assert.equal(manifest.peerDependencies.multer, '^2.0.0');
  assert.equal(manifest.peerDependencies['@aws-sdk/client-s3'], '^3.0.0');
  assert.match(
    readme,
    /It needs Node\.js 20 or later, Multer 2 and `@aws-sdk\/client-s3` 3\. It works with Express 4 and 5\./,
  );
  assert.equal(manifest.dependencies, undefined);
});
