'use strict';

// The first bytes of real file formats, built by hand: no binary files in the repository.
const pad = (buffer, n = 64) => Buffer.concat([buffer, Buffer.alloc(n)]);
const bytes = (...values) => Buffer.from(values);
const ftyp = (major, ...compatible) =>
  pad(
    Buffer.concat([
      bytes(0, 0, 0, 16 + compatible.length * 4),
      Buffer.from('ftyp' + major),
      bytes(0, 0, 0, 0),
      Buffer.from(compatible.join('')),
    ]),
  );

function zipEntry(name, data = Buffer.alloc(0)) {
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt32LE(data.length, 18);
  header.writeUInt32LE(data.length, 22);
  header.writeUInt16LE(Buffer.byteLength(name), 26);
  return Buffer.concat([header, Buffer.from(name), data]);
}
const office = (folder) =>
  Buffer.concat([
    zipEntry('[Content_Types].xml', Buffer.from('<Types/>')),
    zipEntry('_rels/.rels', Buffer.from('<r/>')),
    zipEntry(`${folder}/document.xml`),
  ]);

const bmp = Buffer.alloc(64);
bmp.write('BM');
bmp.writeUInt32LE(40, 14);
const ico = Buffer.alloc(64);
ico.writeUInt16LE(1, 2);
ico.writeUInt16LE(1, 4);

/** name -> [bytes, expected type] */
const samples = {
  jpeg: [pad(bytes(0xff, 0xd8, 0xff, 0xe0)), 'image/jpeg'],
  png: [pad(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)), 'image/png'],
  gif: [pad(Buffer.from('GIF89a')), 'image/gif'],
  webp: [
    pad(Buffer.concat([Buffer.from('RIFF'), bytes(0x24, 0, 0, 0), Buffer.from('WEBPVP8 ')])),
    'image/webp',
  ],
  avif: [ftyp('avif', 'avif', 'mif1', 'miaf'), 'image/avif'],
  'avif (generic major brand)': [ftyp('mif1', 'mif1', 'avif', 'miaf'), 'image/avif'],
  heic: [ftyp('heic', 'mif1', 'heic'), 'image/heic'],
  'heic (generic major brand)': [ftyp('mif1', 'mif1', 'heic'), 'image/heic'],
  heif: [ftyp('mif1', 'mif1', 'miaf'), 'image/heif'],
  bmp: [bmp, 'image/bmp'],
  tiff: [pad(bytes(0x49, 0x49, 0x2a, 0x00)), 'image/tiff'],
  'tiff (big endian)': [pad(bytes(0x4d, 0x4d, 0x00, 0x2a)), 'image/tiff'],
  ico: [ico, 'image/x-icon'],
  pdf: [pad(Buffer.from('%PDF-1.7\n')), 'application/pdf'],
  mp4: [ftyp('isom', 'isom', 'mp42'), 'video/mp4'],
  mov: [ftyp('qt  ', 'qt  '), 'video/quicktime'],
  'mp4 (long header)': [ftyp('isom', 'isom', 'iso2', 'avc1', 'mp41', 'dash'), 'video/mp4'],
  'a camera raw file in the same container': [
    ftyp('crx ', 'crx ', 'isom', 'iso2'),
    'image/x-canon-cr3',
  ],
  'm4v (other brand)': [ftyp('M4VH', 'M4VH', 'M4V ', 'mp42'), 'video/x-m4v'],
  'audio book': [ftyp('M4B ', 'M4B ', 'mp42', 'isom'), 'audio/mp4'],
  'an unknown brand in the same container': [ftyp('zzzz', 'zzzz'), 'video/mp4'],
  'an unknown brand, long header': [ftyp('zzzz', 'zzzz', 'isom', 'iso2', 'mp41'), 'video/mp4'],
  m4a: [ftyp('M4A ', 'M4A ', 'mp42'), 'audio/m4a'],
  m4v: [ftyp('M4V ', 'M4V '), 'video/x-m4v'],
  '3gp': [ftyp('3gp5', '3gp5'), 'video/3gpp'],
  webm: [
    pad(
      Buffer.concat([
        bytes(
          0x1a,
          0x45,
          0xdf,
          0xa3,
          0x9f,
          0x42,
          0x86,
          0x81,
          0x01,
          0x42,
          0xf7,
          0x81,
          0x01,
          0x42,
          0xf2,
          0x81,
          0x04,
          0x42,
          0xf3,
          0x81,
          0x08,
          0x42,
          0x82,
          0x84,
        ),
        Buffer.from('webm'),
      ]),
    ),
    'video/webm',
  ],
  mkv: [
    pad(
      Buffer.concat([
        bytes(
          0x1a,
          0x45,
          0xdf,
          0xa3,
          0xa3,
          0x42,
          0x86,
          0x81,
          0x01,
          0x42,
          0xf7,
          0x81,
          0x01,
          0x42,
          0xf2,
          0x81,
          0x04,
          0x42,
          0xf3,
          0x81,
          0x08,
          0x42,
          0x82,
          0x88,
        ),
        Buffer.from('matroska'),
      ]),
    ),
    'video/x-matroska',
  ],
  avi: [
    pad(Buffer.concat([Buffer.from('RIFF'), bytes(0x24, 0, 0, 0), Buffer.from('AVI LIST')])),
    'video/x-msvideo',
  ],
  'mp3 (with ID3)': [pad(Buffer.from('ID3\x03\x00')), 'audio/mpeg'],
  'mp3 (frame)': [pad(bytes(0xff, 0xfb, 0x90, 0x00)), 'audio/mpeg'],
  wav: [
    pad(Buffer.concat([Buffer.from('RIFF'), bytes(0x24, 0, 0, 0), Buffer.from('WAVEfmt ')])),
    'audio/x-wav',
  ],
  ogg: [pad(Buffer.from('OggS\x00\x02')), 'audio/ogg'],
  flac: [pad(Buffer.from('fLaC\x00\x00\x00\x22')), 'audio/x-flac'],
  zip: [
    Buffer.concat([zipEntry('readme.txt', Buffer.from('hi')), zipEntry('data/a.csv')]),
    'application/zip',
  ],
  'zip (empty)': [pad(bytes(0x50, 0x4b, 0x05, 0x06)), 'application/zip'],
  gzip: [pad(bytes(0x1f, 0x8b, 0x08, 0x00)), 'application/gzip'],
  '7z': [pad(bytes(0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c)), 'application/x-7z-compressed'],
  rar: [pad(bytes(0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00)), 'application/x-rar-compressed'],
  docx: [office('word'), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  xlsx: [office('xl'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  pptx: [
    office('ppt'),
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  ],
  svg: [
    Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><circle r="1"/></svg>'),
    'image/svg+xml',
  ],
  'svg (xml declaration, doctype, comment)': [
    Buffer.from(
      '<?xml version="1.0"?>\n<!-- drawn by hand -->\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "x.dtd">\n<svg></svg>',
    ),
    'image/svg+xml',
  ],
  'plain text': [Buffer.from('hello world'), 'application/octet-stream'],
  json: [Buffer.from('{"a":1}'), 'application/octet-stream'],
  html: [
    Buffer.from('<!doctype html><html><body><svg></svg></body></html>'),
    'application/octet-stream',
  ],
  empty: [Buffer.alloc(0), 'application/octet-stream'],
  'one byte': [bytes(0xff), 'application/octet-stream'],
  'the letters BM': [Buffer.from('BMW is a car maker, not a bitmap'), 'application/octet-stream'],
  'four zero-one bytes': [pad(bytes(0x00, 0x00, 0x01, 0x00), 2), 'application/octet-stream'],
  'RIFF of another kind': [
    pad(Buffer.from('RIFF\x24\x00\x00\x00CDDAfmt ')),
    'application/octet-stream',
  ],
};

const at = (offset, ...values) => {
  const buffer = Buffer.alloc(Math.max(offset + values.length + 8, 64));
  Buffer.from(values).copy(buffer, offset);
  return buffer;
};
const text = (value, offset = 0) => at(offset, ...Buffer.from(value, 'latin1'));

/** The other formats that multer-s3 3.x knew: name -> [bytes, the type it gave]. */
const legacy = {
  CR2: [
    Buffer.concat([
      bytes(0x49, 0x49, 0x2a, 0x00, 0x10, 0, 0, 0),
      Buffer.from('CR'),
      Buffer.alloc(54),
    ]),
    'image/x-canon-cr2',
  ],
  FLIF: [text('FLIF'), 'image/flif'],
  JXR: [at(0, 0x49, 0x49, 0xbc), 'image/vnd.ms-photo'],
  PSD: [text('8BPS'), 'image/vnd.adobe.photoshop'],
  EPUB: [zipEntry('mimetype', Buffer.from('application/epub+zip')), 'application/epub+zip'],
  XPI: [zipEntry('META-INF/mozilla.rsa', Buffer.alloc(40)), 'application/x-xpinstall'],
  'ZIP (spanned)': [at(0, 0x50, 0x4b, 0x07, 0x08), 'application/zip'],
  TAR: [Buffer.concat([text('ustar', 257), Buffer.alloc(200)]), 'application/x-tar'],
  BZ2: [text('BZh9'), 'application/x-bzip2'],
  DMG: [at(0, 0x78, 0x01), 'application/x-apple-diskimage'],
  MIDI: [text('MThd'), 'audio/midi'],
  WMV: [at(0, 0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11, 0xa6, 0xd9), 'video/x-ms-wmv'],
  MPEG: [at(0, 0x00, 0x00, 0x01, 0xba), 'video/mpeg'],
  Opus: [
    Buffer.concat([
      Buffer.from('OggS'),
      Buffer.alloc(24),
      Buffer.from('OpusHead'),
      Buffer.alloc(28),
    ]),
    'audio/opus',
  ],
  AMR: [text('#!AMR\n'), 'audio/amr'],
  EXE: [text('MZ'), 'application/x-msdownload'],
  SWF: [text('CWS'), 'application/x-shockwave-flash'],
  'SWF (uncompressed)': [text('FWS'), 'application/x-shockwave-flash'],
  RTF: [text('{\\rtf1'), 'application/rtf'],
  WOFF: [at(0, 0x77, 0x4f, 0x46, 0x46, 0x00, 0x01, 0x00, 0x00), 'application/font-woff'],
  'WOFF (OpenType)': [text('wOFFOTTO'), 'application/font-woff'],
  WOFF2: [at(0, 0x77, 0x4f, 0x46, 0x32, 0x00, 0x01, 0x00, 0x00), 'application/font-woff'],
  'WOFF2 (OpenType)': [text('wOF2OTTO'), 'application/font-woff'],
  TTF: [at(0, 0x00, 0x01, 0x00, 0x00, 0x00), 'application/font-sfnt'],
  OTF: [at(0, 0x4f, 0x54, 0x54, 0x4f, 0x00), 'application/font-sfnt'],
  FLV: [at(0, 0x46, 0x4c, 0x56, 0x01), 'video/x-flv'],
  PostScript: [text('%!PS-Adobe-3.0'), 'application/postscript'],
  XZ: [at(0, 0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00), 'application/x-xz'],
  SQLite: [text('SQLite format 3'), 'application/x-sqlite3'],
  NES: [at(0, 0x4e, 0x45, 0x53, 0x1a), 'application/x-nintendo-nes-rom'],
  CRX: [text('Cr24'), 'application/x-google-chrome-extension'],
  CAB: [text('MSCF'), 'application/vnd.ms-cab-compressed'],
  'CAB (InstallShield)': [text('ISc('), 'application/vnd.ms-cab-compressed'],
  DEB: [text('!<arch>\ndebian-binary'), 'application/x-deb'],
  AR: [text('!<arch>\nfoo.o'), 'application/x-unix-archive'],
  RPM: [at(0, 0xed, 0xab, 0xee, 0xdb), 'application/x-rpm'],
  Z: [at(0, 0x1f, 0x9d), 'application/x-compress'],
  'Z (LZH)': [at(0, 0x1f, 0xa0), 'application/x-compress'],
  LZ: [text('LZIP'), 'application/x-lzip'],
  MSI: [at(0, 0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1), 'application/x-msi'],
  'MP4 (3gp5 at the start)': [text('3gp5'), 'video/mp4'],
  'M4A (at the start)': [text('M4A '), 'audio/m4a'],
  'WebM (no doctype in sight)': [at(0, 0x1a, 0x45, 0xdf, 0xa3), 'video/webm'],
  'UTF-16 text': [
    Buffer.concat([bytes(0xff, 0xfe), Buffer.from('hello', 'utf16le'), Buffer.alloc(40)]),
    'application/octet-stream',
  ],
};

module.exports = { samples, legacy };
