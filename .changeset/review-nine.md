---
'multer-s3-upload': patch
---

Fixes for rare cases:

- A `key` (or other option) function that calls `AUTO_CONTENT_TYPE`, together with a `contentType` function that makes its own stream from `file.stream`: the file was stored without its first bytes, or the request did not end. After such a call, `file.stream` is now the whole file.
- Multer 2.0 to 2.4: a client that left after sending everything, while S3 was still slower than the client, left the upload waiting with its parts in the bucket. It is stopped and aborted now.
- A custom S3 client that rejects without an error, or an option function that throws nothing: the file was reported as stored. It is an error with the code `ERR_NO_ERROR` now.
- An `S3Client` whose `send` was replaced got no `MULTER_S3_UPLOAD_LEFTOVER` warning for a request without an answer.

The README says that a file your own code refuses after the upload stays in the bucket.
