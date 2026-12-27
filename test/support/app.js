'use strict';

// Starts the stand-in S3 and an Express app with one storage engine, and posts files to it.
const multer = require('multer');
const { S3Client } = require('@aws-sdk/client-s3');
const { startFakeS3 } = require('./fake-s3.js');

const MB = 1024 * 1024;

// The keys are made up: the stand-in does not check them.
function client(endpoint, extra = {}) {
  return new S3Client({
    region: 'us-east-1',
    endpoint,
    forcePathStyle: true,
    credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
    requestChecksumCalculation: 'WHEN_REQUIRED',
    maxAttempts: 1,
    ...extra,
  });
}

async function setup({
  express = require('express5'),
  engine = require('../../index.js'),
  storage = {},
  limits,
  s3,
  clientOptions,
} = {}) {
  const fake = await startFakeS3(s3);
  const s3client = client(fake.endpoint, clientOptions);
  const upload = multer({ storage: engine({ s3: s3client, bucket: 'b', ...storage }), limits });
  const app = express();
  const seen = {};
  app.post('/one', upload.single('file'), (req, res) => {
    seen.file = req.file;
    res.json({ file: req.file });
  });
  app.post('/many', upload.array('files', 10), (req, res) => {
    seen.files = req.files;
    res.json({ files: req.files });
  });
  app.use((err, req, res, next) => {
    seen.error = err;
    res.status(500).json({ error: err.code || err.name, message: err.message });
    void next;
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    fake,
    base,
    seen,
    client: s3client,
    close: async () => {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      await fake.close();
      s3client.destroy();
    },
  };
}

async function post(base, path, files, field = 'file') {
  const form = new FormData();
  for (const f of files)
    form.append(field, new Blob([f.data], { type: f.type ?? 'application/octet-stream' }), f.name);
  const response = await fetch(base + path, { method: 'POST', body: form });
  return { status: response.status, body: await response.json().catch(() => null) };
}

/** Bytes that differ along the file, so a part in the wrong place is noticed. */
function pattern(size) {
  const buffer = Buffer.allocUnsafe(size);
  for (let i = 0; i < size; i++) buffer[i] = (i * 31 + (i >>> 16)) & 0xff;
  return buffer;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

module.exports = { setup, post, client, pattern, sleep, MB };
