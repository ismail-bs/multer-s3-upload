// Code written for multer-s3 with @types/multer-s3 must compile after only the import changed.
import type { Request } from 'express';
import multer = require('multer');
import multerS3 = require('multer-s3-upload');
import { S3Client } from '@aws-sdk/client-s3';

const s3 = new S3Client({});
export const upload = multer({
  storage: multerS3({
    s3: s3,
    bucket: 'some-bucket',
    metadata: function (req, file, cb) {
      cb(null, { fieldName: file.fieldname });
    },
    key: function (req, file, cb) {
      cb(null, Date.now().toString());
    },
    contentType: multerS3.AUTO_CONTENT_TYPE,
    acl: 'public-read',
    cacheControl: 'max-age=31536000',
    contentDisposition: 'attachment',
    serverSideEncryption: 'AES256',
  }),
});

// The type of req.file that @types/multer-s3 declared globally, and its stream type.
export function describe(file: Express.MulterS3.File): string {
  return `${file.bucket}/${file.key} ${file.location} ${file.etag} ${file.size}`;
}
export const withStream = multerS3({
  s3: s3,
  bucket: 'some-bucket',
  contentType: (req, file, cb) => {
    const replacement: NodeJS.ReadableStream = file.stream;
    cb(null, 'text/plain', replacement);
  },
});
export const wrapped = multerS3({
  s3: s3,
  bucket: 'some-bucket',
  contentType: (req, file, cb) =>
    multerS3.AUTO_CONTENT_TYPE(req, file, (error, mime, stream) => cb(error, mime, stream)),
});

// The request is often annotated with the type of Express.
export const annotated = multer({
  storage: multerS3({
    s3: s3,
    bucket: 'some-bucket',
    key: (req: Request, file: Express.Multer.File, cb: (error: any, key?: string) => void) =>
      cb(null, `${req.params.id}/${file.originalname}`),
    metadata: (req: Request, file, cb) => cb(null, { ip: req.ip ?? '' }),
    contentType: (req: Request, file, cb) =>
      cb(null, req.is('json') ? 'application/json' : undefined),
    acl: (
      req: Express.Request,
      file: Express.Multer.File,
      cb: (error: any, acl?: string) => void,
    ) => cb(null, 'private'),
  }),
});
