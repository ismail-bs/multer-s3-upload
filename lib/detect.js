'use strict';

/**
 * File type detection from the first bytes of a file.
 *
 * Responsibility: map the leading bytes of an upload to a MIME type, for
 * `AUTO_CONTENT_TYPE`. Depends on: nothing. Used by: `index.js`.
 *
 * Why an own table: the Content-Type that S3 stores decides how a browser
 * treats the file later. The type the client claims (`file.mimetype`) is under
 * the uploader's control, so it is never used here; only the bytes count. A
 * table kept in this file needs no dependency and cannot change under us.
 *
 * Where `multer-s3` 3.x (file-type 3.9) knew a format, the same string is
 * returned, so switching does not change stored types.
 */

const ascii = (buffer, start, end) => buffer.toString('latin1', start, end);

/** `true` if `buffer` has `bytes` at `offset`. */
function has(buffer, bytes, offset = 0) {
  if (buffer.length < offset + bytes.length) return false;
  for (let i = 0; i < bytes.length; i++) if (buffer[offset + i] !== bytes[i]) return false;
  return true;
}

// ISO base media files (MP4 family) name their kind in a "brand" after `ftyp`.
const BRANDS = new Map([
  ['avif', 'image/avif'],
  ['avis', 'image/avif'],
  ['heic', 'image/heic'],
  ['heix', 'image/heic'],
  ['hevc', 'image/heic'],
  ['hevx', 'image/heic'],
  ['heim', 'image/heic'],
  ['heis', 'image/heic'],
  ['hevm', 'image/heic'],
  ['hevs', 'image/heic'],
  ['mif2', 'image/heif'],
  ['avci', 'image/heif'],
  ['avcs', 'image/heif'],
  ['mif1', 'image/heif'],
  ['msf1', 'image/heif'],
  ['qt  ', 'video/quicktime'],
  ...['isom', 'iso2', 'iso4', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1', 'dash', 'mmp4', 'MSNV'].map(
    (brand) => [brand, 'video/mp4'],
  ),
  ['M4A ', 'audio/m4a'],
  ['M4V ', 'video/x-m4v'],
  ['M4VH', 'video/x-m4v'],
  ['M4VP', 'video/x-m4v'],
  ['M4B ', 'audio/mp4'],
  ['F4A ', 'audio/mp4'],
  ['F4B ', 'audio/mp4'],
  ['M4P ', 'audio/mp4'],
  ['M4R ', 'audio/mp4'],
  ['aax ', 'audio/mp4'],
  ['crx ', 'image/x-canon-cr3'],
]);

/** Major brands of ordinary MP4 files. */
function isoMedia(buffer) {
  const major = ascii(buffer, 8, 12);
  // A generic HEIF brand is often followed by the exact one (avif, heic) in
  // the list of compatible brands, so that list wins.
  if (major === 'mif1' || major === 'msf1' || major === 'mif2') {
    const boxEnd = Math.min(buffer.readUInt32BE(0), buffer.length, 64);
    for (let at = 16; at + 4 <= boxEnd; at += 4) {
      const brand = ascii(buffer, at, at + 4);
      if (BRANDS.get(brand)?.startsWith('image/') && !['mif1', 'msf1', 'mif2'].includes(brand)) {
        return BRANDS.get(brand);
      }
    }
  }
  if (BRANDS.has(major)) return BRANDS.get(major);
  if (major.startsWith('3g2')) return 'video/3gpp2';
  if (major.startsWith('3g')) return 'video/3gpp';
  // Any other brand made of printable characters, in a header that says a
  // believable length (small, in whole brands): the container is the one of
  // MP4. Bytes that are no brand at all, and text that only has the letters
  // "ftyp" in that place, give no opinion, so the answer of the older rules
  // stands.
  const length = buffer.readUInt32BE(0);
  const header = length >= 16 && length <= 1024 && length % 4 === 0;
  return header && /^[\x20-\x7e]{4}$/.test(major) ? 'video/mp4' : undefined;
}

// The three Office formats are ZIP files that differ only in the folder that
// holds the document. The folder name is searched in the bytes we have; when
// it is further back in the file, the honest answer is "a ZIP file".
const OFFICE = [
  ['word/', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['xl/', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['ppt/', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
];

function zip(buffer) {
  // Walk the local file headers: signature, 26 bytes to the name length, name at 30.
  let at = 0;
  let sawContentTypes = false;
  while (at + 30 <= buffer.length && has(buffer, [0x50, 0x4b, 0x03, 0x04], at)) {
    const nameLength = buffer.readUInt16LE(at + 26);
    const extraLength = buffer.readUInt16LE(at + 28);
    const name = ascii(buffer, at + 30, at + 30 + nameLength);
    if (name === '[Content_Types].xml') sawContentTypes = true;
    for (const [folder, mime] of OFFICE) if (name.startsWith(folder)) return mime;
    const flags = buffer.readUInt16LE(at + 6);
    const compressedSize = buffer.readUInt32LE(at + 18);
    // With bit 3 set the size comes after the data, so the next header cannot be found by arithmetic.
    if (flags & 0x08) break;
    at += 30 + nameLength + extraLength + compressedSize;
  }
  if (sawContentTypes) {
    const text = ascii(buffer, 0, buffer.length);
    for (const [folder, mime] of OFFICE) {
      // A later header's name: "PK\x03\x04" + 26 bytes + name.
      if (new RegExp(`PK\\x03\\x04[\\s\\S]{26}${folder.replace('/', '\\/')}`).test(text))
        return mime;
    }
  }
  return 'application/zip';
}

function bmp(buffer) {
  // "BM" alone is two common letters. A real bitmap also has four zero bytes
  // after the size and one of the known header sizes.
  if (buffer.length < 18 || buffer.readUInt32LE(6) !== 0) return undefined;
  return [12, 40, 52, 56, 64, 108, 124].includes(buffer.readUInt32LE(14)) ? 'image/bmp' : undefined;
}

function ico(buffer) {
  // 00 00 01 00, then the number of images and, in the first entry, a reserved zero byte.
  if (buffer.length < 22) return undefined;
  const count = buffer.readUInt16LE(4);
  return count > 0 && count <= 256 && buffer[9] === 0 ? 'image/x-icon' : undefined;
}

// Small building blocks for the rules below.
const sig =
  (offset, ...bytes) =>
  (buffer) =>
    has(buffer, bytes, offset);
const str = (offset, text) => sig(offset, ...Buffer.from(text, 'latin1'));
const all =
  (...tests) =>
  (buffer) =>
    tests.every((test) => test(buffer));
const any =
  (...tests) =>
  (buffer) =>
    tests.some((test) => test(buffer));
const pk34 = sig(0, 0x50, 0x4b, 0x03, 0x04);
const tiff = any(sig(0, 0x49, 0x49, 0x2a, 0x00), sig(0, 0x4d, 0x4d, 0x00, 0x2a));
const box = (size) => all(sig(0, 0x00, 0x00, 0x00, size), str(4, 'ftyp'));

/**
 * The rules of multer-s3 3.x (file-type 3.9), in its order: the first rule
 * that matches decides. Keeping the order is what keeps the answers: many
 * rules look at different places of the file, so one file can match several.
 * `detectBinary` then corrects the few answers that were wrong.
 */
const RULES = [
  ['image/jpeg', sig(0, 0xff, 0xd8, 0xff)],
  ['image/png', sig(0, 0x89, 0x50, 0x4e, 0x47)],
  ['image/gif', str(0, 'GIF')],
  ['image/webp', str(8, 'WEBP')],
  ['image/flif', str(0, 'FLIF')],
  ['image/x-canon-cr2', all(tiff, str(8, 'CR'))],
  ['image/tiff', tiff],
  ['image/bmp', str(0, 'BM')],
  ['image/vnd.ms-photo', sig(0, 0x49, 0x49, 0xbc)],
  ['image/vnd.adobe.photoshop', str(0, '8BPS')],
  ['application/epub+zip', all(pk34, str(30, 'mimetypeapplication/epub+zip'))],
  ['application/x-xpinstall', all(pk34, str(30, 'META-INF/mozilla.rsa'))],
  [
    'application/zip',
    (b) => b[0] === 0x50 && b[1] === 0x4b && [3, 5, 7].includes(b[2]) && [4, 6, 8].includes(b[3]),
  ],
  ['application/x-tar', str(257, 'ustar')],
  [
    'application/x-rar-compressed',
    all(sig(0, 0x52, 0x61, 0x72, 0x21, 0x1a, 0x07), (b) => b[6] === 0 || b[6] === 1),
  ],
  ['application/gzip', sig(0, 0x1f, 0x8b, 0x08)],
  ['application/x-bzip2', str(0, 'BZh')],
  ['application/x-7z-compressed', sig(0, 0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c)],
  ['application/x-apple-diskimage', sig(0, 0x78, 0x01)],
  [
    'video/mp4',
    any(
      box(0x18),
      box(0x20),
      str(0, '3gp5'),
      all(box(0x1c), str(8, 'mp42'), str(16, 'mp41mp42isom')),
      all(box(0x1c), str(8, 'isom')),
      all(box(0x1c), str(8, 'mp42'), sig(12, 0, 0, 0, 0)),
    ),
  ],
  ['video/x-m4v', all(box(0x1c), str(8, 'M4V'))],
  ['audio/midi', str(0, 'MThd')],
  ['video/x-matroska', str(31, 'matroska')],
  ['video/webm', sig(0, 0x1a, 0x45, 0xdf, 0xa3)],
  ['video/quicktime', box(0x14)],
  ['video/x-msvideo', all(str(0, 'RIFF'), str(8, 'AVI'))],
  ['video/x-ms-wmv', sig(0, 0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11, 0xa6, 0xd9)],
  // The fourth byte written in hexadecimal starts with "b": B0 to BF, and also 0B.
  [
    'video/mpeg',
    all(sig(0, 0x00, 0x00, 0x01), (b) => b.length > 3 && (b[3] >> 4 === 0x0b || b[3] === 0x0b)),
  ],
  ['audio/mpeg', any(str(0, 'ID3'), sig(0, 0xff, 0xfb))],
  ['audio/m4a', any(str(4, 'ftypM4A'), str(0, 'M4A '))],
  ['audio/opus', str(28, 'OpusHead')],
  ['audio/ogg', str(0, 'OggS')],
  ['audio/x-flac', str(0, 'fLaC')],
  ['audio/x-wav', all(str(0, 'RIFF'), str(8, 'WAVE'))],
  ['audio/amr', str(0, '#!AMR\n')],
  ['application/pdf', str(0, '%PDF')],
  ['application/x-msdownload', str(0, 'MZ')],
  ['application/x-shockwave-flash', any(str(0, 'CWS'), str(0, 'FWS'))],
  ['application/rtf', str(0, '{\\rtf')],
  [
    'application/font-woff',
    all(str(0, 'wOFF'), any(sig(4, 0x00, 0x01, 0x00, 0x00), str(4, 'OTTO'))),
  ],
  [
    'application/font-woff',
    all(str(0, 'wOF2'), any(sig(4, 0x00, 0x01, 0x00, 0x00), str(4, 'OTTO'))),
  ],
  // Embedded OpenType: it was given no type of its own, and that answer came before the font rules.
  [
    'application/octet-stream',
    all(
      str(34, 'LP'),
      any(sig(8, 0x00, 0x00, 0x01), sig(8, 0x01, 0x00, 0x02), sig(8, 0x02, 0x00, 0x02)),
    ),
  ],
  ['application/font-sfnt', sig(0, 0x00, 0x01, 0x00, 0x00, 0x00)],
  ['application/font-sfnt', sig(0, 0x4f, 0x54, 0x54, 0x4f, 0x00)],
  ['image/x-icon', sig(0, 0x00, 0x00, 0x01, 0x00)],
  ['video/x-flv', sig(0, 0x46, 0x4c, 0x56, 0x01)],
  ['application/postscript', str(0, '%!')],
  ['application/x-xz', sig(0, 0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00)],
  ['application/x-sqlite3', str(0, 'SQLi')],
  ['application/x-nintendo-nes-rom', sig(0, 0x4e, 0x45, 0x53, 0x1a)],
  ['application/x-google-chrome-extension', str(0, 'Cr24')],
  ['application/vnd.ms-cab-compressed', any(str(0, 'MSCF'), str(0, 'ISc('))],
  ['application/x-deb', str(0, '!<arch>\ndebian-binary')],
  ['application/x-unix-archive', str(0, '!<arch>')],
  ['application/x-rpm', sig(0, 0xed, 0xab, 0xee, 0xdb)],
  ['application/x-compress', any(sig(0, 0x1f, 0xa0), sig(0, 0x1f, 0x9d))],
  ['application/x-lzip', str(0, 'LZIP')],
  ['application/x-msi', sig(0, 0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1)],
];

/** The answers of the MP4 rules above, which looked at the length of the header instead of the brand. */
const MP4_FAMILY = ['video/mp4', 'video/x-m4v', 'video/quicktime', 'audio/m4a'];

/**
 * Finds the MIME type of binary content.
 *
 * @param {Buffer} buffer The first bytes of the file.
 * @returns {string | undefined} The type, or `undefined` when the bytes match no known format.
 */
function detectBinary(buffer) {
  if (buffer.length < 2) return undefined;
  const rule = RULES.find(([, test]) => test(buffer));
  const type = rule ? rule[0] : undefined;

  // The corrections. Each one starts from an answer of the rules above (or
  // from no answer), so a file that had another type before keeps it.
  if (str(4, 'ftyp')(buffer) && (type === undefined || MP4_FAMILY.includes(type))) {
    const byBrand = isoMedia(buffer);
    if (byBrand) return byBrand;
  }
  if (type === 'application/zip' && pk34(buffer)) return zip(buffer);
  if (type === 'video/webm' && ascii(buffer, 0, Math.min(buffer.length, 64)).includes('matroska')) {
    return 'video/x-matroska';
  }
  if (type === 'image/bmp') return bmp(buffer);
  if (type === 'image/x-icon') return ico(buffer);
  return type === 'application/octet-stream' ? undefined : type;
}

/** How much of the start of a file is looked at to recognise SVG. */
const SVG_SCAN = 16384;

/**
 * Says whether text content starts like an SVG image.
 *
 * It skips what may stand before the root element (an XML declaration,
 * comments, a doctype with its entity declarations) and then wants an `<svg>`
 * tag, as multer-s3 3.x does.
 *
 * The text is walked once from left to right, and only its start is looked
 * at. Regular expressions for this job easily need time that grows with the
 * square of the input (on text such as `<!AAAA...` or a long run of spaces),
 * and the input is chosen by whoever uploads the file: one small upload could
 * then block the whole process.
 *
 * @param {string} text The first part of the file, as text.
 * @returns {boolean} `true` if the first element is `<svg>`.
 */
function isSvg(text) {
  const svg = text.length > SVG_SCAN ? text.slice(0, SVG_SCAN) : text;
  let at = 0;
  for (;;) {
    while (at < svg.length && /\s/.test(svg[at])) at += 1;
    if (svg.startsWith('<?', at)) {
      const end = svg.indexOf('?>', at + 2);
      if (end === -1) return false;
      at = end + 2;
    } else if (svg.startsWith('<!--', at)) {
      const end = svg.indexOf('-->', at + 4);
      if (end === -1) return false;
      at = end + 3;
    } else if (svg.startsWith('<!', at)) {
      // A doctype may hold declarations in square brackets, each with its own ">".
      const open = svg.indexOf('[', at);
      const close = svg.indexOf('>', at);
      if (close === -1) return false;
      if (open !== -1 && open < close) {
        const subsetEnd = svg.indexOf(']', open);
        const end = subsetEnd === -1 ? -1 : svg.indexOf('>', subsetEnd);
        if (end === -1) return false;
        at = end + 1;
      } else {
        at = close + 1;
      }
    } else {
      break;
    }
  }
  if (svg.slice(at, at + 4).toLowerCase() !== '<svg') return false;
  const next = svg[at + 4];
  // "<svg" must be the whole tag name, and the tag must be closed in what we see.
  return (next === '>' || next === '/' || /\s/.test(next ?? '')) && svg.indexOf('>', at) !== -1;
}

/**
 * Finds the MIME type to store for a file.
 *
 * @param {Buffer} buffer The first bytes of the file; may be empty.
 * @param {{ svg?: 'detect' | 'octet-stream' }} [options] `svg: 'octet-stream'` stores SVG content as plain data.
 * @returns {string} The type; `application/octet-stream` when the content is unknown.
 */
function detect(buffer, options = {}) {
  const binary = detectBinary(buffer);
  if (binary) return binary;
  if (
    options.svg !== 'octet-stream' &&
    isSvg(buffer.toString('utf8', 0, Math.min(buffer.length, SVG_SCAN)))
  ) {
    return 'image/svg+xml';
  }
  return 'application/octet-stream';
}

module.exports = { detect, isSvg };
