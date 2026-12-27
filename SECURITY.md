# Security policy

The newest version gets security fixes.

Please do not open a public issue for a security problem. On the
[repository page](https://github.com/ismail-bs/multer-s3-upload) open **Security → Report a
vulnerability**, and include the request, the options and the versions.

In scope: a file that is stored although the upload failed, was cut at the size limit or was
cut by the client; parts of a failed upload that stay in the bucket without an error that says so;
a wrong `req.file.size`; a content type from `AUTO_CONTENT_TYPE` that the content of the file does
not have; an upload within Multer's limits that makes the process very slow or crashes it.

Out of scope: the limits listed in the README under "What it does not do", and what a client can do
with a key or a content type that the application's own functions build from the client's input.
