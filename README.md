# multer-s3-upload

A [Multer](https://github.com/expressjs/multer) storage engine that sends uploaded files straight to
Amazon S3, for Multer 2 and the AWS SDK version 3.

- `req.file.size` is the real size of the stored file, for small and for large files.
- Every upload ends with a stored file or with an error. Nothing is left in the bucket after an
  error, a file over the size limit, or a client that disconnects.
- The content type can be chosen from the content of the file, never from what the client claims.
- The options and the fields of `req.file` have the names used by `multer-s3` 3.x.
- No dependencies. TypeScript types are included.

## Install

```bash
npm install multer-s3-upload multer @aws-sdk/client-s3
```

It needs Node.js 20 or later, Multer 2 and `@aws-sdk/client-s3` 3. It works with Express 4 and 5.

## Use

```js
const express = require('express');
const multer = require('multer');
const { S3Client } = require('@aws-sdk/client-s3');
const multerS3 = require('multer-s3-upload');

const s3 = new S3Client({ region: 'eu-west-1' });

const upload = multer({
  storage: multerS3({
    s3,
    bucket: 'my-bucket',
    contentType: multerS3.AUTO_CONTENT_TYPE,
  }),
  limits: { fileSize: 20 * 1024 * 1024 },
});

const app = express();
app.post('/upload', upload.single('file'), (req, res) => {
  res.json({ key: req.file.key, size: req.file.size, type: req.file.contentType });
});
```

With `import`:

```js
import multerS3, { AUTO_CONTENT_TYPE } from 'multer-s3-upload';
```

The file is never written to your disk. It is read from the request and sent to S3 at the same
time.

## What you get on `req.file`

Besides the fields that Multer sets (`fieldname`, `originalname`, `encoding`, `mimetype`):

| Field                  | Meaning                                                  |
| ---------------------- | -------------------------------------------------------- |
| `size`                 | The number of bytes stored                               |
| `bucket`               | The bucket                                               |
| `key`                  | The object key                                           |
| `acl`                  | The ACL that was sent                                    |
| `contentType`          | The content type that was stored                         |
| `contentDisposition`   | The `Content-Disposition` that was stored, or `null`     |
| `contentEncoding`      | The `Content-Encoding` that was stored, or `null`        |
| `storageClass`         | The storage class                                        |
| `serverSideEncryption` | The server-side encryption that was asked for, or `null` |
| `metadata`             | The metadata that was stored                             |
| `location`             | The address of the object                                |
| `etag`                 | The ETag that S3 returned                                |
| `versionId`            | The version, when the bucket has versioning              |

`mimetype` is what the client claimed. `contentType` is what was stored.

## Options

`s3` and `bucket` are required. Every other option has a default.

| Option                 | Default                    | Meaning                                               |
| ---------------------- | -------------------------- | ----------------------------------------------------- |
| `s3`                   |                            | The `S3Client` that sends the requests                |
| `bucket`               |                            | The bucket name                                       |
| `key`                  | 32 random hex characters   | The object key                                        |
| `acl`                  | `'private'`                | The canned ACL                                        |
| `contentType`          | `application/octet-stream` | The content type, see below                           |
| `metadata`             | none                       | An object of texts, stored as `x-amz-meta-*`          |
| `cacheControl`         | none                       | The `Cache-Control` header of the object              |
| `contentDisposition`   | none                       | The `Content-Disposition` header of the object        |
| `contentEncoding`      | none                       | The `Content-Encoding` header of the object           |
| `storageClass`         | `'STANDARD'`               | The storage class                                     |
| `serverSideEncryption` | none                       | `'AES256'` or `'aws:kms'`                             |
| `sseKmsKeyId`          | none                       | The KMS key for `'aws:kms'`                           |
| `tagging`              | none                       | Object tags, as `'project=blue&temp=1'`               |
| `partSize`             | `5242880` (5 MiB)          | Bytes per part of a large file, from 5 MiB to 5 GiB   |
| `concurrency`          | `4`                        | Parts of one file sent at the same time, from 1 to 64 |
| `svg`                  | `'detect'`                 | What `AUTO_CONTENT_TYPE` does with SVG content        |

`bucket`, `acl`, `cacheControl`, `contentDisposition`, `contentEncoding`, `storageClass`,
`serverSideEncryption`, `sseKmsKeyId` and `tagging` take a text or a function. `key`, `contentType`
and `metadata` take a function. A function is called for each file:

```js
multerS3({
  s3,
  bucket: 'my-bucket',
  key: (req, file, cb) => cb(null, `users/${req.user.id}/${Date.now()}`),
  metadata: (req, file, cb) => cb(null, { originalName: file.originalname }),
});
```

The default key is random on purpose. The file name comes from the client. If you build the key
from `file.originalname`, a client can choose the path and overwrite other objects.

## Content type

By default every file is stored as `application/octet-stream`: a browser downloads it and does not
show or run it.

With `contentType: multerS3.AUTO_CONTENT_TYPE` the type is chosen from the first bytes of the
file. The type that the client sent (`file.mimetype`) is not used. These formats are known:

| Kind      | Formats                                                          |
| --------- | ---------------------------------------------------------------- |
| Images    | JPEG, PNG, GIF, WebP, AVIF, HEIC, HEIF, CR3, BMP, TIFF, ICO, SVG |
| Documents | PDF, DOCX, XLSX, PPTX                                            |
| Video     | MP4, MOV, M4V, 3GP, WebM, MKV, AVI                               |
| Audio     | MP3, M4A, M4B, WAV, OGG, FLAC                                    |
| Archives  | ZIP, GZIP, 7z, RAR                                               |

It also knows the other formats that `multer-s3` knew, and gives them the same types: CR2, FLIF,
JXR, PSD, EPUB, XPI, TAR, BZ2, XZ, Z, LZ, DMG, MIDI, Opus, AMR, WMV, MPEG, FLV, SWF, RTF, PostScript,
EXE, MSI, CAB, DEB, AR, RPM, CRX, NES, SQLite, WOFF, WOFF2, TTF, OTF.

Anything else, and an empty file, is stored as `application/octet-stream`. An Office file whose
inner folder is not in the first 256 KiB is stored as `application/zip`.

For SVG, the first 16 KiB of the file are read.

You can also give a function of your own:

```js
multerS3({
  s3,
  bucket: 'my-bucket',
  contentType: (req, file, cb) => cb(null, 'text/csv'),
});
```

Your function may call `multerS3.AUTO_CONTENT_TYPE(req, file, callback)` itself. Called like that
it works as in `multer-s3`: it looks only at the first chunk that arrives, the `svg` option does
not apply, and the callback gets the stream to upload as its third argument. Pass that stream
on, or pass none: then the same stream is used. Another option function, such as `key`, may call it as
well, for example to choose the file name by the type.

MP4, MOV, M4A, M4V, 3GP, AVIF, HEIC and CR3 files share one container and differ by a four-letter
brand at the start. A file of that container with a brand that is not known here gets `video/mp4`, when its header has a usual length.

### SVG

An SVG image can contain scripts. If a browser opens an SVG file directly from your bucket, the
scripts run with the rights of that address. With `svg: 'octet-stream'`, SVG content is stored as
`application/octet-stream`, so the browser downloads it:

```js
multerS3({
  s3,
  bucket: 'my-bucket',
  contentType: multerS3.AUTO_CONTENT_TYPE,
  svg: 'octet-stream',
});
```

The default is `'detect'`, which stores SVG content as `image/svg+xml`.

## Large files

A file smaller than `partSize` is sent in one request. A larger file is sent in parts
(a multipart upload), `concurrency` parts at the same time.

- Memory: for each file that is being uploaded, the package holds up to
  `partSize * (concurrency + 1)` bytes, about 25 MiB with the defaults. The AWS SDK and Node.js
  add their own buffers for the requests on their way. Reading from the client waits while S3 is
  slower.
- Largest file: S3 allows 10,000 parts, so `partSize * 10000`, about 48 GiB with the default. A
  larger file ends with an error that names `partSize`.

## When something goes wrong

| What happens                              | Result                                                       |
| ----------------------------------------- | ------------------------------------------------------------ |
| The file is larger than `limits.fileSize` | Multer's error `LIMIT_FILE_SIZE`; the cut file is not stored |
| The client disconnects in the middle      | Nothing is stored                                            |
| S3 answers with an error                  | The error reaches your error handler; nothing is stored      |
| S3 does not answer in time                | The error reaches your error handler; see below              |
| A later file of the same request fails    | Multer asks for the earlier files to be deleted again        |

For a large file, "nothing is stored" means that the multipart upload is aborted. If that abort
request fails too, the parts stay in the bucket. Then the error of that file has the abort error in
`error.cause`, and Node.js prints a warning with the code `MULTER_S3_UPLOAD_LEFTOVER` that names the
bucket and the key. The warning is there because your error handler does not always get the error
of that file: after a limit, or when another file of the request failed first, it gets that error.

When a request to S3 ends without an answer (a timeout, a connection that breaks), nobody can know
whether S3 has done it. The package does not delete at that key then, because an object that was
there before could be lost. It prints the same warning, which then says that an object or an
unfinished multipart upload may be in the bucket. This also holds when the AWS SDK repeated the
request by itself and a later attempt got an answer.

On a bucket with versioning, a file that is removed again (after a failure of another file, or
after a stop during the last request) is removed with its version id, so no old version stays
behind a delete marker. For that, your key needs the right `s3:DeleteObjectVersion` as well as
`s3:DeleteObject`. Without it the removal fails, and the warning above tells you. One case is left: when the AWS SDK repeated the request for a small file after no answer, the first attempt may have written a version that no answer has named. The warning says so.

A file that your own code refuses after the upload stays in the bucket: a check in the route
handler, a form that fails validation, an error thrown later. The file is stored before your handler
runs, and the package cannot see what happens there. Refuse by size with `limits.fileSize`, which
stops the upload itself. For everything else, delete the object where you refuse it, with `bucket`
and `key` of `req.file` (and `versionId` on a bucket with versioning).

A lifecycle rule that removes incomplete multipart uploads after some days is a good safety net
for every bucket.

## NestJS

```ts
import { Controller, Post, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { S3Client } from '@aws-sdk/client-s3';
import multerS3, { AUTO_CONTENT_TYPE, type File } from 'multer-s3-upload';

const s3 = new S3Client({ region: 'eu-west-1' });

@Controller()
export class UploadController {
  @Post('upload')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: multerS3({ s3, bucket: 'my-bucket', contentType: AUTO_CONTENT_TYPE }),
    }),
  )
  upload(@UploadedFile() file: File) {
    return { key: file.key, size: file.size };
  }
}
```

## TypeScript

The types are part of the package. `File` is the type of `req.file`:

```ts
import multerS3, { type File, type Options } from 'multer-s3-upload';

const file = req.file as File;
```

## Bundlers and other runtimes

The package is CommonJS with an entry for `import`. Each release is installed into fresh projects
and run with Node.js, Bun, Deno, tsx, NestJS 10 to 12, Next.js 14 to 16, webpack, Rspack, Rollup,
Vite, esbuild, Jest and Vitest.

One case needs a setting: esbuild with `--format=esm` cannot bundle CommonJS code that loads
Node.js modules, in this or in any other package. Add the `createRequire` banner from esbuild's
documentation, or keep the package outside the bundle with `--external:multer-s3-upload`.

## Coming from `multer-s3`

Change the import. The options and the fields of `req.file` keep their names and meanings.

```diff
- const multerS3 = require('multer-s3');
+ const multerS3 = require('multer-s3-upload');
```

You can remove `multer-s3` and `@types/multer-s3`. What is different from `multer-s3` 3.0.1:

| Subject                                                                      | `multer-s3` 3.0.1                              | `multer-s3-upload`                                       |
| ---------------------------------------------------------------------------- | ---------------------------------------------- | -------------------------------------------------------- |
| `req.file.size`, file above 5 MB                                             | `0`                                            | the real size                                            |
| Empty file with `AUTO_CONTENT_TYPE`                                          | the request gets no answer                     | stored, `application/octet-stream`                       |
| File over `limits.fileSize`                                                  | the cut file is stored, then deleted           | never stored                                             |
| A file removed again, on a bucket with versioning                            | hidden by a delete marker; the version stays   | the version is removed                                   |
| AVIF, HEIC, HEIF                                                             | unknown, or `video/mp4`                        | `image/avif`, `image/heic`, `image/heif`                 |
| MP4, M4A, M4V, 3GP, MOV                                                      | right only for some lengths of the file header | by the brand in the header; `video/mp4` if it is unknown |
| DOCX, XLSX, PPTX                                                             | `application/zip`                              | their own types                                          |
| MKV                                                                          | `video/webm` in some files                     | `video/x-matroska`                                       |
| Data that starts with `BM` or `00 00 01 00` but is no image                  | `image/bmp`, `image/x-icon`                    | `application/octet-stream`                               |
| Text that only starts like SVG, such as `<svgfoo>`, or SVG after unusual XML | can differ                                     | `image/svg+xml` only when the first element is `<svg>`   |
| A file whose first chunk from the network is very small                      | judged by that chunk, so often unknown         | judged by up to 256 KiB                                  |
| `location`, bucket name with dots                                            | a host name the request did not use            | the address the request was sent to                      |

Everything else is checked to be the same. The tests send the same uploads through both packages
and compare `req.file`, the request that S3 receives and the stored object, and they compare the
content type that both choose for 20,000 different inputs.

## What it does not do

- It does not resize or change files.
- It does not make presigned URLs.
- It does not check that a file is safe. A file with the type `image/png` starts like a PNG file;
  the rest of it can be anything.
- It sets no time limit for S3. If S3 never answers a request, the upload waits, as with every
  use of the AWS SDK. Set a request timeout on your `S3Client`, one that ends the request (with the current AWS SDK:
  `requestTimeout` together with `throwOnRequestTimeout: true`).
- Its tests use a stand-in for S3 that records every request. Against Amazon S3 itself it is
  checked by hand before a release: small, large and empty files, and a file over the limit.

## License

MIT
