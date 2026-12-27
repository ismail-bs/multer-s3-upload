'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const { detect, isSvg } = require('../lib/detect.js');
const { samples, legacy } = require('./support/samples.js');

// The detection library inside multer-s3 3.0.1, to prove that known formats keep their type.
const oldFileType = createRequire(require.resolve('multer-s3'))('file-type');

test('every sample gets its type', () => {
  for (const [name, [buffer, expected]] of Object.entries(samples)) {
    assert.equal(detect(buffer), expected, name);
  }
});

// Where the two answers differ on purpose. Everything else must be equal.
const corrected = {
  heic: 'was video/mp4',
  'heic (generic major brand)': 'was video/mp4',
  heif: 'was video/mp4',
  m4a: 'was video/mp4 unless the header had one exact length',
  m4v: 'was video/quicktime unless the header had one exact length',
  '3gp': 'was video/quicktime',
  mkv: 'was video/webm',
  'mp4 (long header)': 'was unknown unless the header had one of three lengths',
  docx: 'was application/zip',
  xlsx: 'was application/zip',
  pptx: 'was application/zip',
  'the letters BM': 'text that starts with "BM" was image/bmp',
  'four zero-one bytes': 'any data that starts with 00 00 01 00 was image/x-icon',
  'a camera raw file in the same container': 'was a video type for some header lengths',
  'audio book': 'depended on the header length',
  'an unknown brand in the same container': 'was video/quicktime for this header length',
};

test('a format that multer-s3 3.x knew keeps the same type, except the listed corrections', () => {
  let same = 0;
  for (const [name, [buffer]] of Object.entries(samples)) {
    const old = oldFileType(buffer);
    // Unknown there (or "xml", only a step towards SVG): nothing to keep.
    if (!old || old.ext === 'xml') continue;
    if (name in corrected) {
      assert.notEqual(
        detect(buffer),
        old.mime,
        `${name} is listed as corrected but did not change`,
      );
    } else {
      assert.equal(detect(buffer), old.mime, name);
      same += 1;
    }
  }
  assert.ok(same >= 20, `only ${same} formats compared`);
});

test('formats that multer-s3 3.x did not know at all', () => {
  for (const name of ['avif', 'avif (generic major brand)']) {
    assert.equal(oldFileType(samples[name][0]), null, name);
    assert.equal(detect(samples[name][0]), 'image/avif', name);
  }
});

test('every other format that multer-s3 3.x knew has the type it gave', () => {
  for (const [name, [buffer, expected]] of Object.entries(legacy)) {
    assert.equal(detect(buffer), expected, name);
    const old = oldFileType(buffer);
    assert.equal(
      old ? old.mime : 'application/octet-stream',
      expected,
      `${name}: the sample is not what multer-s3 knew`,
    );
  }
});

/** What multer-s3 3.0.1 itself stores for this content: its own AUTO_CONTENT_TYPE, SVG rule included. */
function oldAnswer(buffer) {
  const { Readable } = require('node:stream');
  return new Promise((resolve, reject) => {
    require('multer-s3').AUTO_CONTENT_TYPE(
      {},
      { stream: Readable.from([buffer]) },
      (error, mime) => (error ? reject(error) : resolve(mime)),
    );
  });
}

/** The only ways in which an answer may differ from the one of multer-s3 3.x. */
function allowedDifference(buffer, old, now) {
  const isoMedia = buffer.length >= 8 && buffer.toString('latin1', 4, 8) === 'ftyp';
  const mp4Family = /^(video\/(mp4|quicktime|x-m4v)|audio\/m4a|application\/octet-stream)$/;
  // The MP4 family is told apart by its brand, not by the length of its header.
  if (
    isoMedia &&
    mp4Family.test(old) &&
    /^(image\/(avif|heic|heif|x-canon-cr3)|audio\/(m4a|mp4)|video\/(mp4|quicktime|x-m4v|3gpp))$/.test(
      now,
    )
  )
    return 'brand';
  if (old === 'application/zip' && now.startsWith('application/vnd.openxmlformats-officedocument.'))
    return 'office';
  if (old === 'video/webm' && now === 'video/x-matroska') return 'matroska';
  // Two bytes "BM" or four bytes 00 00 01 00 are not enough for an image.
  if (old === 'image/bmp' && now === 'application/octet-stream') return 'bmp';
  if (old === 'image/x-icon' && now === 'application/octet-stream') return 'ico';
  // Text that is SVG for one and plain data for the other: the two read unusual XML differently.
  const pair = [old, now].sort().join();
  if (pair === 'application/octet-stream,image/svg+xml') return 'svg';
  return undefined;
}

test('on thousands of inputs the answer is the one of multer-s3 3.x, or a named correction', async () => {
  const seeds = [...Object.values(samples), ...Object.values(legacy)].map(([buffer]) => buffer);
  let seed = Number(process.env.DETECT_SEED ?? 20261226);
  const random = (n) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
  const snippets = [
    'matroska',
    'ftypisom',
    'ftypavif',
    'WEBP',
    'ustar',
    'OpusHead',
    'LP',
    'CR',
    '<svg>',
    '<?xml?>',
    '<!-- c -->',
    'mimetypeapplication/epub+zip',
  ];
  const inputs = [...seeds];
  for (let round = 0; round < 20000; round++) {
    const base = Buffer.from(seeds[random(seeds.length)]);
    const input = Buffer.concat([base, Buffer.alloc(Math.max(0, 300 - base.length))]);
    const kind = random(7);
    if (kind === 0) {
      // another format's first bytes at a place where some rule looks
      const other = seeds[random(seeds.length)];
      other.copy(
        input,
        [0, 4, 8, 12, 16, 28, 30, 31, 34, 257][random(10)],
        0,
        Math.min(other.length, 12),
      );
    } else if (kind === 1) {
      input[random(40)] = random(256);
    } else if (kind === 2) {
      for (let i = 2 + random(10); i < input.length; i++) input[i] = random(256);
    } else if (kind === 3) {
      inputs.push(input.subarray(0, 1 + random(40)));
      continue;
    } else if (kind === 4) {
      // words that some rule searches for, at the places where rules look
      for (let n = 1 + random(3); n > 0; n--)
        input.write(
          snippets[random(snippets.length)],
          [0, 4, 8, 16, 28, 30, 31, 34, 40, 257][random(10)],
          'latin1',
        );
    } else if (kind === 5) {
      // a different header length in an MP4-like file
      input[3] = [0x14, 0x18, 0x1c, 0x20, 0x24][random(5)];
    }
    inputs.push(input);
  }
  const reasons = {};
  let same = 0;
  for (const input of inputs) {
    if (input.length === 0) continue; // multer-s3 never answers for an empty file
    const old = await oldAnswer(input);
    const now = detect(input);
    if (old === now) {
      same += 1;
      continue;
    }
    const reason = allowedDifference(input, old, now);
    assert.ok(
      reason,
      `multer-s3: ${old}, here: ${now}, for ${input.subarray(0, 48).toString('hex')}`,
    );
    reasons[reason] = (reasons[reason] ?? 0) + 1;
  }
  assert.ok(same > 10000, `only ${same} equal answers`);
  for (const reason of ['bmp', 'brand', 'ico', 'matroska', 'office'])
    assert.ok(reasons[reason] > 0, `no input for ${reason}`);
});

test('the SVG samples get the same answer from multer-s3 3.x', async () => {
  for (const name of [
    'svg',
    'svg (xml declaration, doctype, comment)',
    'html',
    'plain text',
    'json',
  ]) {
    assert.equal(detect(samples[name][0]), await oldAnswer(samples[name][0]), name);
  }
});

test('svg: "octet-stream" stores SVG content as plain data and changes nothing else', () => {
  assert.equal(detect(samples.svg[0], { svg: 'octet-stream' }), 'application/octet-stream');
  assert.equal(detect(samples.png[0], { svg: 'octet-stream' }), 'image/png');
  assert.equal(detect(samples.svg[0], { svg: 'detect' }), 'image/svg+xml');
});

test('an Office file whose folder is not in the first bytes is a ZIP file', () => {
  const start = samples.docx[0].subarray(0, 60);
  assert.equal(detect(start), 'application/zip');
});

test('an Office folder found after an entry of unknown length', () => {
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(0x08, 6); // sizes follow the data
  header.writeUInt16LE(19, 26);
  const later = Buffer.alloc(30);
  later.writeUInt32LE(0x04034b50, 0);
  later.writeUInt16LE(11, 26);
  const file = Buffer.concat([
    header,
    Buffer.from('[Content_Types].xml'),
    Buffer.from('compressed bytes'),
    later,
    Buffer.from('xl/workbook'),
  ]);
  assert.equal(detect(file), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
});

test('truncated headers never throw', () => {
  for (const [name, [buffer]] of Object.entries(samples)) {
    for (let length = 0; length <= Math.min(buffer.length, 40); length++) {
      assert.equal(typeof detect(buffer.subarray(0, length)), 'string', `${name} cut at ${length}`);
    }
  }
});

test('random bytes never throw', () => {
  let seed = 12345;
  const random = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) & 0xff;
  for (let round = 0; round < 3000; round++) {
    const buffer = Buffer.from(Array.from({ length: round % 97 }, random));
    assert.equal(typeof detect(buffer), 'string');
  }
});

test('isSvg', () => {
  assert.equal(isSvg('  <svg>'), true);
  assert.equal(isSvg('<SVG width="1">'), true);
  assert.equal(isSvg('<p><svg></svg></p>'), false);
  assert.equal(isSvg(''), false);
  assert.equal(isSvg('<svgfoo>'), false);
  assert.equal(isSvg('<svg'), false);
  assert.equal(isSvg('<svg/>'), true);
  assert.equal(isSvg('<?xml version="1.0"?><svg>'), true);
  assert.equal(isSvg('<?xml version="1.0"'), false);
  assert.equal(isSvg('<!-- never closed <svg>'), false);
  assert.equal(isSvg('<!DOCTYPE svg [ <!ENTITY a "b"> <!ENTITY c "d"> ]>\n<svg>'), true);
  assert.equal(isSvg('<!DOCTYPE svg [ <!ENTITY a "b"> '), false);
  assert.equal(isSvg('<!DOCTYPE svg [ never closed'), false);
  assert.equal(isSvg('<!DOCTYPE svg'), false);
  // Only the first 16 KiB are looked at.
  assert.equal(isSvg(`<!--${'x'.repeat(20000)}--><svg>`), false);
});

test('a very long first chunk is scanned in bounded time', () => {
  for (const text of [
    '<!' + 'A'.repeat(4_000_000),
    '<!--'.repeat(1_000_000),
    ' '.repeat(4_000_000),
    '<!A>'.repeat(1_000_000),
  ]) {
    const hostile = Buffer.from(text);
    // The best of five: one run can be held up by other work on the machine,
    // which says nothing about the scanner.
    let ms = Infinity;
    for (let run = 0; run < 5; run++) {
      const started = process.hrtime.bigint();
      detect(hostile);
      ms = Math.min(ms, Number(process.hrtime.bigint() - started) / 1e6);
    }
    assert.ok(ms < 50, `${text.slice(0, 8)}: ${ms} ms`);
  }
});
