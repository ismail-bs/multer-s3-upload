import express from 'express';
import multer from 'multer';
import multerS3, {
  AUTO_CONTENT_TYPE,
  DEFAULT_CONTENT_TYPE,
  multerS3 as named,
  type File,
  type Options,
} from 'multer-s3-upload';
import { S3Client } from '@aws-sdk/client-s3';

const options: Options = { s3: new S3Client({}), bucket: 'bucket', contentType: AUTO_CONTENT_TYPE };
const upload = multer({ storage: multerS3(options) });
const other = multer({ storage: named({ ...options, contentType: DEFAULT_CONTENT_TYPE }) });
const app = express();
app.post('/', upload.array('files'), other.none(), (req, res) => {
  const files = req.files as File[];
  res.json(files.map((file) => [file.key, file.size, file.etag]));
});
