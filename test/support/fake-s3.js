'use strict';

// An S3 stand-in for the tests: PutObject, multipart upload and DeleteObject over real HTTP.
// It keeps the bytes, records every request with its headers, counts how many part requests
// run at the same time, and can be told to fail or to answer slowly.
const http = require('node:http');
const crypto = require('node:crypto');

function startFakeS3({ fail = () => undefined, delay = () => 0 } = {}) {
  const objects = new Map(); // "bucket/key" -> { body, headers }
  const uploads = new Map(); // uploadId -> { path, headers, parts: Map<number, Buffer>, state }
  const log = [];
  let partsInFlight = 0;
  let maxPartsInFlight = 0;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://fake');
    const path = decodeURIComponent(url.pathname.slice(1));
    const q = url.searchParams;
    const op =
      req.method === 'POST' && q.has('uploads')
        ? 'CreateMultipartUpload'
        : req.method === 'PUT' && q.has('uploadId')
          ? 'UploadPart'
          : req.method === 'POST' && q.has('uploadId')
            ? 'CompleteMultipartUpload'
            : req.method === 'DELETE' && q.has('uploadId')
              ? 'AbortMultipartUpload'
              : req.method === 'PUT'
                ? 'PutObject'
                : req.method === 'DELETE'
                  ? 'DeleteObject'
                  : 'Other';
    const part = q.has('partNumber') ? Number(q.get('partNumber')) : undefined;
    if (op === 'UploadPart') maxPartsInFlight = Math.max(maxPartsInFlight, ++partsInFlight);
    const chunks = [];
    let cut = false;
    req.on('aborted', () => {
      cut = true;
    });
    req.on('close', () => {
      if (op === 'UploadPart') partsInFlight -= 1;
    });
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const body = Buffer.concat(chunks);
      const entry = {
        op,
        path,
        part,
        size: body.length,
        headers: req.headers,
        query: Object.fromEntries(q),
      };
      log.push(entry);
      const send = (code, xml = '', headers = {}) => {
        if (cut || res.destroyed) return;
        res.writeHead(code, { 'content-type': 'application/xml', ...headers });
        res.end(xml);
      };
      const wait = delay(entry);
      if (wait) await new Promise((r) => setTimeout(r, wait));
      const failure = fail(entry);
      if (failure) {
        entry.failed = failure;
        return send(
          failure,
          `<Error><Code>Injected</Code><Message>injected failure ${failure}</Message></Error>`,
        );
      }
      if (op === 'CreateMultipartUpload') {
        const id = crypto.randomUUID();
        uploads.set(id, { path, headers: req.headers, parts: new Map(), state: 'open' });
        return send(
          200,
          `<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`,
        );
      }
      if (op === 'UploadPart') {
        const upload = uploads.get(q.get('uploadId'));
        if (!upload || upload.state !== 'open')
          return send(404, '<Error><Code>NoSuchUpload</Code></Error>');
        upload.parts.set(part, body);
        const headers = { etag: `"part-${part}"` };
        if (req.headers['x-amz-checksum-crc32'])
          headers['x-amz-checksum-crc32'] = req.headers['x-amz-checksum-crc32'];
        return send(200, '', headers);
      }
      if (op === 'CompleteMultipartUpload') {
        const upload = uploads.get(q.get('uploadId'));
        if (!upload || upload.state !== 'open')
          return send(404, '<Error><Code>NoSuchUpload</Code></Error>');
        const xml = body.toString();
        const numbers = [...xml.matchAll(/<PartNumber>(\d+)<\/PartNumber>/g)].map((m) =>
          Number(m[1]),
        );
        entry.partNumbers = numbers;
        entry.xml = xml;
        upload.state = 'completed';
        objects.set(path, {
          body: Buffer.concat(numbers.map((n) => upload.parts.get(n))),
          headers: upload.headers,
        });
        return send(
          200,
          `<CompleteMultipartUploadResult><Location>http://fake/${encodeURIComponent(path)}</Location><ETag>"multi"</ETag></CompleteMultipartUploadResult>`,
          { 'x-amz-version-id': 'v-multi' },
        );
      }
      if (op === 'AbortMultipartUpload') {
        const upload = uploads.get(q.get('uploadId'));
        if (upload) upload.state = 'aborted';
        return send(204);
      }
      if (op === 'PutObject') {
        objects.set(path, { body, headers: req.headers });
        return send(200, '', { etag: '"single"', 'x-amz-version-id': 'v-single' });
      }
      if (op === 'DeleteObject') {
        objects.delete(path);
        return send(204);
      }
      send(404, '<Error><Code>NoSuchKey</Code></Error>');
    });
  });

  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({
        endpoint: `http://127.0.0.1:${server.address().port}`,
        objects,
        uploads,
        log,
        ops: () => log.map((entry) => entry.op),
        openUploads: () => [...uploads.values()].filter((u) => u.state === 'open').length,
        maxPartsInFlight: () => maxPartsInFlight,
        close: () =>
          new Promise((r) => {
            server.closeAllConnections();
            server.close(r);
          }),
      }),
    ),
  );
}

module.exports = { startFakeS3 };
