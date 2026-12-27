import express = require('express');
import multer = require('multer');
import multerS3 = require('multer-s3-upload');
import { S3Client } from '@aws-sdk/client-s3';

const s3 = new S3Client({ region: 'us-east-1' });
const options: multerS3.Options = {
  s3,
  bucket: (req, file, cb) => cb(null, 'bucket'),
  key: (req, file, cb) => cb(null, file.originalname),
  acl: 'private',
  contentType: multerS3.AUTO_CONTENT_TYPE,
  metadata: (req, file, cb) => cb(null, { field: file.fieldname }),
  cacheControl: 'max-age=60',
  contentDisposition: (req, file, cb) => cb(null, 'attachment'),
  contentEncoding: 'gzip',
  storageClass: 'STANDARD_IA',
  serverSideEncryption: 'aws:kms',
  sseKmsKeyId: 'key',
  tagging: 'a=b',
  partSize: 8 * 1024 * 1024,
  concurrency: 2,
  svg: 'octet-stream',
};
const upload = multer({ storage: multerS3(options), limits: { fileSize: 1024 } });
const app = express();
app.post('/', upload.single('file'), (req, res) => {
  const file = req.file as multerS3.File;
  const size: number = file.size;
  const location: string = file.location;
  const version: string | undefined = file.versionId;
  res.json({ size, location, version, key: file.key, type: file.contentType });
});
export const same: typeof multerS3 = multerS3.multerS3;
export const fallback: multerS3.ContentTypeGetter = multerS3.DEFAULT_CONTENT_TYPE;
// @ts-expect-error bucket is required
multerS3({ s3 });
// @ts-expect-error unknown option
multerS3({ s3, bucket: 'b', region: 'x' });
// @ts-expect-error wrong value
multerS3({ s3, bucket: 'b', svg: 'allow' });
// @ts-expect-error key cannot be a fixed text
multerS3({ s3, bucket: 'b', key: 'same-for-all' });
