'use strict';

/**
 * multer-s3-upload: a Multer storage engine that streams uploads to S3.
 *
 * Responsibility: the public API. Reads the options, asks them for the values
 * of one file, hands the file's stream to the uploader and reports the result
 * to Multer. Depends on: `lib/upload.js`, `lib/detect.js`, and the peer
 * dependencies `multer` (2.x) and `@aws-sdk/client-s3` (3.x). Used by: the
 * application, through `multer({ storage: multerS3({ ... }) })`.
 *
 * Every option and every field of `req.file` has the name and meaning it has in
 * multer-s3 3.x, so that package can be replaced by changing the import.
 */

const crypto = require('node:crypto');
const { PassThrough } = require('node:stream');
const { DeleteObjectCommand } = require('@aws-sdk/client-s3');
const { detect } = require('./lib/detect.js');
const { uploadStream, warnLeftover, MIN_PART_SIZE, MAX_PART_SIZE } = require('./lib/upload.js');

function staticValue(value) {
  return function (req, file, cb) {
    cb(null, value);
  };
}

const defaultAcl = staticValue('private');
const defaultContentType = staticValue('application/octet-stream');
const defaultMetadata = staticValue(undefined);
const defaultCacheControl = staticValue(null);
const defaultContentDisposition = staticValue(null);
const defaultContentEncoding = staticValue(null);
const defaultStorageClass = staticValue('STANDARD');
const defaultSSE = staticValue(null);
const defaultSSEKMS = staticValue(null);
const defaultTagging = staticValue(null);

// The client chooses the file name. A random key means an upload can never
// overwrite another object or choose its own path in the bucket.
function defaultKey(req, file, cb) {
  crypto.randomBytes(16, function (err, raw) {
    cb(err, err ? undefined : raw.toString('hex'));
  });
}

// What `autoContentType`, called directly, has made of a file stream.
const replacements = new WeakMap();

/**
 * Chooses the content type from the content of the file, never from what the
 * client claims.
 *
 * Passed as the `contentType` option, the storage engine looks at the first
 * bytes inside the upload itself (up to 256 KiB) and follows the `svg` option.
 * Called directly (from an own `contentType` function), it works as in
 * multer-s3: it looks at the first chunk of `file.stream` only, knows nothing
 * of the `svg` option, and gives the callback the stream to upload.
 *
 * @param {object} req The request.
 * @param {{ stream: import('node:stream').Readable }} file The file Multer is handling.
 * @param {(error: any, mime?: string, stream?: import('node:stream').Readable) => void} cb Receives the type.
 * @returns {void}
 * @since 1.0.0
 */
function autoContentType(req, file, cb) {
  const source = file.stream;
  // A second call for the same file: the first chunk is gone from the source,
  // so the answer of the first call is the only right one.
  const earlier = replacements.get(source);
  if (earlier) {
    // Also while the first call still waits for the first bytes: a second
    // reader of the same stream would hold it back for ever.
    if (earlier.waiting) earlier.waiting.push(cb);
    else cb(earlier.error, earlier.mime, earlier.stream);
    return;
  }
  // Remembered for a caller that does not pass the stream on: the first
  // chunk is in it, and `file.stream` alone would be a file without its start.
  const entry = { waiting: [cb], error: null, mime: undefined, stream: undefined };
  replacements.set(source, entry);
  // From here on the file is whole only in the stream made below. Code that
  // runs later and reads `file.stream` again (another option function that
  // builds its own stream from it) would get a file without its start, stored
  // as if it were complete. So `file.stream` becomes that stream. Multer
  // defines the property as not writable, hence `defineProperty`.
  const handOver = (replacement) => {
    replacements.set(replacement, entry);
    if (file.stream !== source) return;
    try {
      Object.defineProperty(file, 'stream', {
        configurable: true,
        enumerable: false,
        writable: true,
        value: replacement,
      });
    } catch {
      // A frozen file object: the callers that pass the stream on still work.
    }
  };
  const done = (error, mime, replacement) => {
    source.off('data', onData).off('end', onEnd).off('error', onError).off('close', onClose);
    const waiting = entry.waiting;
    Object.assign(entry, { waiting: undefined, error, mime, stream: replacement });
    for (const callback of waiting) callback(error, mime, replacement);
  };
  // The callback always gets a stream to upload, as in multer-s3: code that
  // wraps this function pipes that stream further.
  const onData = (firstChunk) => {
    const replacement = new PassThrough();
    // Somebody else reads `file.stream` already (an option function that
    // piped it before this call got its first bytes). A pipe slows the source
    // down to its slowest reader, so a replacement that nobody reads would
    // stop that other reader for ever, with the request left open.
    const shared = source.listenerCount('data') > 0;
    replacement.write(firstChunk);
    if (shared) {
      // Fed by hand, not with `pipe`: what a paused pipe reports differs
      // between Node.js versions (Node.js 20 emits no 'pause' here).
      const feed = (chunk) => {
        if (replacement.write(chunk)) return;
        const read =
          replacement.readableFlowing !== null || replacement.listenerCount('readable') > 0;
        if (read) {
          // A slow reader: wait for it, as a pipe would.
          source.pause();
          replacement.once('drain', () => source.resume());
          return;
        }
        stop();
        // It no longer gets the whole file, so it must not look like one to
        // a reader that comes later: an error, never a file cut short.
        entry.error = Object.assign(
          new Error('The stream of AUTO_CONTENT_TYPE was not read while file.stream was read'),
          { code: 'ERR_STREAM_NOT_READ' },
        );
        replacement.on('error', () => {});
        replacement.destroy(entry.error);
      };
      const end = () => {
        stop();
        replacement.end();
      };
      const stop = () => source.off('data', feed).off('end', end).off('close', stop);
      source.on('data', feed).once('end', end).once('close', stop);
    } else {
      source.pipe(replacement);
    }
    handOver(replacement);
    done(
      null,
      detect(Buffer.isBuffer(firstChunk) ? firstChunk : Buffer.from(firstChunk)),
      replacement,
    );
  };
  // An empty file sends no data at all. Without this the callback would never
  // be called and the request would stay open for ever.
  const onEnd = () => {
    const replacement = new PassThrough();
    replacement.end();
    handOver(replacement);
    done(null, detect(Buffer.alloc(0)), replacement);
  };
  const onError = (error) => done(error);
  // Closed without 'end': the file was cut (a broken form, a client that
  // left). That is a failure, never an empty file.
  const onClose = () => done(source.errored || cutShort());
  if (source.readableEnded) return onEnd();
  if (source.destroyed) return onClose();
  source.once('data', onData).once('end', onEnd).once('error', onError).once('close', onClose);
}

/** Calls every getter at once; the first error wins and `cb` is called once. */
function collect(storage, req, file, cb) {
  const getters = [
    ['bucket', storage.getBucket],
    ['key', storage.getKey],
    ['acl', storage.getAcl],
    ['metadata', storage.getMetadata],
    ['cacheControl', storage.getCacheControl],
    ['contentDisposition', storage.getContentDisposition],
    ['storageClass', storage.getStorageClass],
    ['serverSideEncryption', storage.getSSE],
    ['sseKmsKeyId', storage.getSSEKMS],
    ['contentEncoding', storage.getContentEncoding],
    ['tagging', storage.getTagging],
  ];
  const values = {};
  let pending = getters.length;
  let finished = false;
  const finish = (error) => {
    if (finished) return;
    finished = true;
    cb(error, values);
  };
  for (const [name, getter] of getters) {
    let called = false;
    try {
      getter.call(storage, req, file, (error, value) => {
        if (called) return;
        called = true;
        if (error) return finish(error);
        values[name] = value;
        if (--pending === 0) finish(null);
      });
    } catch (error) {
      finish(error || thrownNothing());
    }
  }
}

// `throw undefined` in an option function. To Multer, a callback without an
// error means that the file is stored, so a failure always needs an error.
function thrownNothing() {
  return Object.assign(new Error('An option function failed without an error'), {
    code: 'ERR_NO_ERROR',
  });
}

function clientGone() {
  return Object.assign(
    new Error('The client closed the connection before the upload was complete'),
    { code: 'ECONNRESET' },
  );
}

function cutShort() {
  return Object.assign(new Error('The file stream closed before the file was complete'), {
    code: 'ERR_STREAM_PREMATURE_CLOSE',
  });
}

function fileTooLarge() {
  return Object.assign(new Error('File too large'), { code: 'LIMIT_FILE_SIZE' });
}

function option(opts, name, kinds, fallback) {
  const value = opts[name];
  const kind = typeof value;
  if (kind === 'undefined' && fallback) return fallback;
  if (kind === 'function' && kinds.includes('function')) return value;
  if (kind === 'string' && kinds.includes('string')) return staticValue(value);
  const allowed = [
    ...(fallback ? ['undefined'] : []),
    ...kinds.filter((k) => k !== 'function'),
    ...(kinds.includes('function') ? ['function'] : []),
  ];
  const list =
    allowed.length > 1
      ? `${allowed.slice(0, -1).join(', ')} or ${allowed[allowed.length - 1]}`
      : allowed[0];
  throw new TypeError(`Expected opts.${name} to be ${list}`);
}

function wholeNumber(opts, name, fallback, min, max) {
  const value = opts[name];
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`Expected opts.${name} to be a whole number from ${min} to ${max}`);
  }
  return value;
}

function S3Storage(opts) {
  if (opts === null || typeof opts !== 'object') throw new TypeError('Expected opts to be object');

  if (opts.s3 === null || typeof opts.s3 !== 'object')
    throw new TypeError('Expected opts.s3 to be object');
  this.s3 = opts.s3;

  if (opts.bucket === undefined) throw new Error('bucket is required');
  this.getBucket = option(opts, 'bucket', ['string', 'function']);
  this.getKey = option(opts, 'key', ['function'], defaultKey);
  this.getAcl = option(opts, 'acl', ['string', 'function'], defaultAcl);
  this.getContentType = option(opts, 'contentType', ['function'], defaultContentType);
  this.getMetadata = option(opts, 'metadata', ['function'], defaultMetadata);
  this.getCacheControl = option(opts, 'cacheControl', ['string', 'function'], defaultCacheControl);
  this.getContentDisposition = option(
    opts,
    'contentDisposition',
    ['string', 'function'],
    defaultContentDisposition,
  );
  this.getContentEncoding = option(
    opts,
    'contentEncoding',
    ['string', 'function'],
    defaultContentEncoding,
  );
  this.getStorageClass = option(opts, 'storageClass', ['string', 'function'], defaultStorageClass);
  this.getSSE = option(opts, 'serverSideEncryption', ['string', 'function'], defaultSSE);
  this.getSSEKMS = option(opts, 'sseKmsKeyId', ['string', 'function'], defaultSSEKMS);
  this.getTagging = option(opts, 'tagging', ['string', 'function'], defaultTagging);

  this.partSize = wholeNumber(opts, 'partSize', MIN_PART_SIZE, MIN_PART_SIZE, MAX_PART_SIZE);
  this.concurrency = wholeNumber(opts, 'concurrency', 4, 1, 64);

  if (opts.svg !== undefined && opts.svg !== 'detect' && opts.svg !== 'octet-stream') {
    throw new TypeError("Expected opts.svg to be 'detect' or 'octet-stream'");
  }
  this.svg = opts.svg ?? 'detect';
}

/**
 * What the files of one request share. When one file fails, Multer gives up the
 * whole request, but which files it then removes differs between Multer
 * versions (2.0.x forgets files that finish after its cleanup). So the engine
 * keeps the rule itself: after the first failure, the other uploads of the
 * request are stopped and no new one starts.
 */
const requests = new WeakMap();

// Multer gives `req.body` a new object without prototype at the start of
// every run. An application that replaces `req.body` itself between two files
// (`req.body = { ...req.body }`) makes a normal object, which is not a new run.
function freshBody(body) {
  return body !== null && typeof body === 'object' && Object.getPrototypeOf(body) === null;
}

function requestState(req) {
  if (req === null || typeof req !== 'object') {
    return { failed: false, uploads: new Set(), body: undefined };
  }
  let entry = requests.get(req);
  if (!entry) {
    // The uploads are kept per request, not per run: whatever stops the
    // request stops every upload that still runs for it.
    const created = { uploads: new Set(), state: undefined };
    entry = created;
    requests.set(req, entry);
    if (typeof req.once === 'function') {
      // One listener for the whole request, however many files it has.
      //
      // Multer 2.0.x neither ends nor destroys a file stream when the client
      // disconnects in the middle of a file, so the upload would wait for ever
      // with its parts stored in S3. The request itself says what happened: it
      // closes without being complete, or (S3 slower than the client) complete
      // but not read to its end: Node.js then drops the bytes that still
      // waited, and the file stream never ends either.
      req.once('close', () => {
        // The state of the run that is current when the request closes.
        if (cutOff(req)) failRequest(created.state, clientGone());
      });
    }
  }
  const current = entry.state;
  if (current && (current.body === req.body || !freshBody(req.body))) {
    current.body = req.body;
    return current;
  }
  // A second run on the same request (an application that tries the upload
  // again) is a new attempt and must not inherit the failure of the first.
  const state = { failed: false, uploads: entry.uploads, body: req.body };
  entry.state = state;
  // With an asynchronous fileFilter, Multer 2.0.x can hand over a file after
  // the client has left: the 'close' above will not come a second time.
  if (req.destroyed === true && cutOff(req)) state.failed = true;
  return state;
}

// `readableEnded` is compared with false, not with "not true": a request
// object that is no stream (a test double) has neither field and is not cut.
function cutOff(req) {
  return req.complete === false || req.readableEnded === false;
}

function failRequest(state, error) {
  if (state.failed) return;
  state.failed = true;
  for (const upload of state.uploads) upload.abort(error);
}

function requestFailed() {
  return Object.assign(new Error('Another file of this request failed'), {
    code: 'ERR_REQUEST_FAILED',
  });
}

S3Storage.prototype._handleFile = function (req, file, cb) {
  const storage = this;
  const source = file.stream;
  const state = requestState(req);
  let upload;
  let tooLarge = false;
  let finished = false;

  const finish = (error, info) => {
    if (finished) return;
    finished = true;
    source.off('limit', onLimit);
    if (watchingSource) source.off('error', onSourceError).off('close', onSourceClose);
    if (upload) state.uploads.delete(upload);
    if (error) failRequest(state, requestFailed());
    // The stream that `AUTO_CONTENT_TYPE`, called directly, has made, when
    // nobody reads it (the application uploaded a stream of its own, or
    // answered with an error): it would fill up and hold back the rest of the
    // request. Only now, at the end: an application may attach its reader late.
    const unread = replacements.get(source)?.stream;
    if (unread && unread.readableFlowing === null) unread.resume();
    cb(error, info);
  };

  // Multer cuts a file at `limits.fileSize` and then ends its stream as if the
  // file were complete. The 'limit' event is the only sign, so it is watched
  // from the first moment: a cut file must never be stored as a whole one.
  const onLimit = () => {
    tooLarge = true;
    if (upload) upload.abort(fileTooLarge());
  };
  source.once('limit', onLimit);

  // A replacement stream is fed by the caller from `file.stream`. When the
  // source fails, most ways of feeding (`pipe`, for one) neither end nor
  // destroy the replacement, so the upload would wait for ever with its parts
  // in S3. The source is therefore watched as well.
  const onSourceError = (error) => upload.abort(error);
  const onSourceClose = () => {
    if (source.readableEnded !== true) upload.abort(cutShort());
  };
  let watchingSource = false;
  const watchSource = () => {
    // The source can have failed before the upload starts (a content type
    // function that answers late): those events will not come again.
    if (source.destroyed && source.readableEnded !== true) {
      upload.abort(source.errored || cutShort());
      return;
    }
    watchingSource = true;
    source.on('error', onSourceError).once('close', onSourceClose);
  };

  if (state.failed) return finish(requestFailed());

  collect(storage, req, file, function (err, opts) {
    if (err) return finish(err);

    const start = (auto, contentType, replacementStream) => {
      // `AUTO_CONTENT_TYPE` may have been called directly for this file, from
      // any option function. It has then taken the first bytes out of
      // `file.stream`, so the file is whole only in the stream it made.
      const own = replacementStream && replacementStream !== source;
      const direct = replacements.get(source);
      if (direct && !own) {
        // Still looking at the first bytes: reading `file.stream` next to it
        // would put the whole file into memory.
        if (direct.waiting) {
          direct.waiting.push(() => start(auto, contentType, replacementStream));
          return;
        }
        if (direct.error) return finish(direct.error);
      }
      if (tooLarge || source.truncated) return finish(fileTooLarge());
      if (state.failed) return finish(requestFailed());

      const params = {
        Bucket: opts.bucket,
        Key: opts.key,
        ACL: opts.acl,
        CacheControl: opts.cacheControl,
        ContentType: contentType,
        Metadata: opts.metadata,
        StorageClass: opts.storageClass,
        ServerSideEncryption: opts.serverSideEncryption,
        SSEKMSKeyId: opts.sseKmsKeyId,
      };
      if (opts.contentDisposition) params.ContentDisposition = opts.contentDisposition;
      if (opts.contentEncoding) params.ContentEncoding = opts.contentEncoding;
      if (opts.tagging) params.Tagging = opts.tagging;

      const body = own ? replacementStream : direct?.stream || source;
      upload = uploadStream({
        client: storage.s3,
        params,
        // Chosen inside the upload, from the bytes it has already read: the
        // stream is read once and an empty file needs no special case.
        prepare: auto ? (head) => ({ ContentType: detect(head, { svg: storage.svg }) }) : undefined,
        body,
        partSize: storage.partSize,
        concurrency: storage.concurrency,
      });
      state.uploads.add(upload);
      if (body !== source) watchSource();

      upload.done.then(
        (result) =>
          finish(null, {
            size: result.size,
            bucket: opts.bucket,
            key: opts.key,
            acl: opts.acl,
            contentType: result.params.ContentType,
            contentDisposition: opts.contentDisposition,
            contentEncoding: opts.contentEncoding,
            storageClass: opts.storageClass,
            serverSideEncryption: opts.serverSideEncryption,
            metadata: opts.metadata,
            location: result.location,
            etag: result.etag,
            versionId: result.versionId,
          }),
        (error) => finish(error),
      );
    };

    if (storage.getContentType === autoContentType) return start(true);

    let called = false;
    try {
      storage.getContentType(req, file, function (error, contentType, replacementStream) {
        if (called) return;
        called = true;
        if (error) return finish(error);
        start(false, contentType, replacementStream);
      });
    } catch (error) {
      // Thrown after it had already answered: the upload is on its way and
      // must not end as a stored file next to an error.
      if (upload) upload.abort(error);
      else finish(error || thrownNothing());
    }
  });
};

S3Storage.prototype._removeFile = function (req, file, cb) {
  // Multer before 2.5 also asks to remove a file whose upload failed. Such a
  // file has no key: nothing of it is stored, because the failed upload has
  // removed its own parts already.
  if (!file || typeof file.key !== 'string' || typeof file.bucket !== 'string') {
    cb(null);
    return;
  }
  // With the version id the stored version itself is removed. Without it, a
  // bucket with versioning would keep the bytes behind a delete marker.
  const target = { Bucket: file.bucket, Key: file.key };
  if (typeof file.versionId === 'string' && file.versionId) target.VersionId = file.versionId;
  this.s3.send(new DeleteObjectCommand(target)).then(
    () => cb(null),
    (error) => {
      // Multer keeps this error in `storageErrors` of the error it passes on,
      // where few applications look; the object stays and is billed.
      warnLeftover('object', { Bucket: file.bucket, Key: file.key }, error);
      cb(error);
    },
  );
};

/**
 * Creates a Multer storage engine that stores uploaded files in S3.
 *
 * @param {object} opts The options; `s3` and `bucket` are required. See the README for every option.
 * @returns {{ _handleFile: Function, _removeFile: Function }} A storage engine for `multer({ storage })`.
 * @throws {TypeError} If an option has the wrong type.
 * @throws {RangeError} If `partSize` or `concurrency` is out of range.
 * @throws {Error} If `bucket` is missing.
 * @example
 * const upload = multer({ storage: multerS3({ s3: new S3Client({}), bucket: 'my-bucket' }) });
 * app.post('/upload', upload.single('file'), (req, res) => res.json({ key: req.file.key }));
 * @since 1.0.0
 */
function multerS3(opts) {
  return new S3Storage(opts);
}

module.exports = multerS3;
module.exports.multerS3 = multerS3;
module.exports.AUTO_CONTENT_TYPE = autoContentType;
module.exports.DEFAULT_CONTENT_TYPE = defaultContentType;
