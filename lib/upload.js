'use strict';

/**
 * Sends one readable stream to S3.
 *
 * Responsibility: read the stream once, send it as one PutObject (small files)
 * or as a multipart upload (large files), count the bytes, and leave nothing
 * behind when anything goes wrong. Depends on: the commands of
 * `@aws-sdk/client-s3` (peer dependency). Used by: `index.js`.
 *
 * Why not `@aws-sdk/lib-storage`: it reports no byte count for a stream, a
 * stop races with its own requests, and it pins a recent SDK version. The rules it follows for checksums and for the `Location` of
 * the result are followed here too, so the stored object is the same.
 */

const {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  PutObjectCommand,
  UploadPartCommand,
} = require('@aws-sdk/client-s3');

/** S3 refuses a part (other than the last) below 5 MiB, and a part above 5 GiB. */
const MIN_PART_SIZE = 5 * 1024 * 1024;
const MAX_PART_SIZE = 5 * 1024 * 1024 * 1024;
/** S3 refuses a multipart upload with more parts. */
const MAX_PARTS = 10_000;

const CHECKSUM_FIELDS = [
  'ChecksumCRC32',
  'ChecksumCRC32C',
  'ChecksumCRC64NVME',
  'ChecksumSHA1',
  'ChecksumSHA256',
];

/**
 * Remembers the address a command was sent to, so `Location` can be reported
 * for a PutObject (S3 does not return one). The address is read from the
 * signed request itself: no endpoint rule has to be repeated here, and custom
 * endpoints, path style and virtual-hosted style all come out right.
 */
function captureLocation(command, into) {
  command.middlewareStack.add(
    (next) => async (args) => {
      const request = args.request;
      if (request && typeof request.hostname === 'string') {
        const port = request.port ? `:${request.port}` : '';
        into.location = `${request.protocol}//${request.hostname}${port}${request.path}`;
      }
      return next(args);
    },
    { step: 'finalizeRequest', name: 'multerS3UploadLocation', override: true },
  );
}

async function checksumAlgorithm(client, params) {
  if (params.ChecksumAlgorithm) return params.ChecksumAlgorithm;
  const setting = client.config && client.config.requestChecksumCalculation;
  if (typeof setting !== 'function') return undefined;
  // With this setting the SDK adds a CRC32 to every part. S3 then refuses the
  // parts unless the upload was created with the same algorithm.
  return (await setting()) === 'WHEN_SUPPORTED' ? 'CRC32' : undefined;
}

/**
 * Uploads a stream.
 *
 * @param {object} options
 * @param {{ send: Function, config?: object }} options.client An `S3Client`.
 * @param {object} options.params Parameters shared by all commands (`Bucket`, `Key`, `ContentType`, ...), without `Body`.
 * @param {(head: Buffer) => object | Promise<object>} [options.prepare] Called once, before the first request, with
 *   the first bytes of the data (all of it for a small file, nothing for an empty one). What it returns is added to
 *   `params`. This is how the content type is chosen from the content without reading the stream twice.
 * @param {import('node:stream').Readable} options.body The data.
 * @param {number} options.partSize Bytes per part.
 * @param {number} options.concurrency Parts sent at the same time.
 * @returns {{ done: Promise<{ size: number, params: object, location?: string, etag?: string, versionId?: string }>, abort: (reason: Error) => void }}
 *   `done` settles when the object is stored or when everything is cleaned up after a failure.
 *   `abort` stops the upload; `done` then rejects with `reason`, also when the stop arrives during the last
 *   request (the object that S3 stored in that moment is deleted again).
 */
function uploadStream({ client, params: baseParams, prepare, body, partSize, concurrency }) {
  let failure;
  let wake = () => {};

  /** First failure wins; later ones are consequences of the stop. */
  function fail(error) {
    if (failure) return;
    // A custom client can reject with nothing (`Promise.reject()`). Kept as it
    // is, the upload would go on without the failed part and be reported as
    // stored, so a failure is always an error.
    failure =
      error ||
      Object.assign(new Error('The upload failed without an error'), { code: 'ERR_NO_ERROR' });
    wake();
  }

  // No request is cancelled in flight. A cancelled request may still reach S3:
  // a "create" would then leave an upload nobody knows about, and a part that
  // arrives after the abort request stays stored (and billed) in S3. So after
  // a failure no new request is started, the running ones are awaited, and
  // only then the upload is aborted.
  const send = (command) => client.send(command);
  // A request that makes something in one step, with no id to undo it by.
  // When S3 never answers it (a timeout), nobody knows whether S3 did it, and
  // a blind delete could remove an object that was there before. So it is
  // said, not guessed. The AWS SDK repeats such a request by itself, and the
  // last answer hides the earlier attempts, so every attempt is watched.
  // Never throws: what was thrown can be anything (a custom client), so it
  // is handed back as it is.
  const sendWatched = async (command) => {
    const seen = watchAttempts(command);
    try {
      return { result: await send(command), unanswered: seen.unanswered };
    } catch (error) {
      return {
        failed: true,
        error,
        // A client that runs no middleware (a custom one, or an `S3Client`
        // whose `send` was replaced) shows only its last error. The SDK's own
        // client is judged by its attempts alone: an error from before
        // anything was sent (credentials) is no attempt.
        unanswered: seen.unanswered ?? (!seen.entered && noAnswer(error) ? error : undefined),
      };
    }
  };
  const sendOnce = async (command, what, alsoAfterSuccess) => {
    const { result, failed, error, unanswered } = await sendWatched(command);
    // After a failure nobody knows what the attempt without answer did. A
    // "create" that was repeated can have made two uploads even when the
    // second one worked; only that one is known and will be finished or aborted.
    if (unanswered && (failed || alsoAfterSuccess)) warnLeftover(what, params, unanswered, true);
    if (failed) throw error;
    return { result, unanswered };
  };
  let completeUnanswered;
  let params = baseParams;

  async function run() {
    let chunks = [];
    let buffered = 0;
    let size = 0;
    // The stream may already be over when it gets here (an empty file whose
    // end was seen by a content type function). Waiting for an 'end' event
    // that has already happened would hang the request for ever.
    let ended = body.readableEnded === true;
    let prepared = false;
    let uploadId;
    let partNumber = 0;
    const parts = [];
    const inFlight = new Set();
    const first = {};

    const onData = (data) => {
      // A stream with an encoding set, or a replacement stream made from
      // texts, gives strings. They are stored as the bytes they stand for.
      const chunk =
        typeof data === 'string' ? Buffer.from(data, body.readableEncoding ?? 'utf8') : data;
      if (!Buffer.isBuffer(chunk) && !(chunk instanceof Uint8Array)) {
        return fail(new TypeError('The stream to upload must give Buffers or strings'));
      }
      chunks.push(chunk);
      buffered += chunk.length;
      size += chunk.length;
      // Stop reading while a full part waits to be sent: memory stays bounded
      // by partSize * (concurrency + 1) however fast the client sends.
      if (buffered >= partSize) body.pause();
      wake();
    };
    const onEnd = () => {
      ended = true;
      wake();
    };
    const onError = (error) => fail(error);
    // A stream that closes without ending was cut (client gone, parser torn
    // down). Storing what arrived would store a broken file as if it were whole.
    const onClose = () => {
      if (!ended)
        fail(
          Object.assign(new Error('The upload stream closed before the file was complete'), {
            code: 'ERR_STREAM_PREMATURE_CLOSE',
          }),
        );
    };
    if (!ended && body.destroyed) onClose();
    body.on('data', onData).once('end', onEnd).on('error', onError).once('close', onClose);

    // A stop that arrives while the last request is on its way cannot hold it
    // back, and the object exists once S3 has answered. The caller was told
    // that a stopped upload leaves nothing, so the object is removed again.
    // On a bucket with versioning, a delete without the version id only hides
    // the object behind a delete marker: the bytes would stay, and be billed.
    const removeStored = async (versionId) => {
      try {
        await send(
          new DeleteObjectCommand({
            Bucket: params.Bucket,
            Key: params.Key,
            ...(versionId ? { VersionId: versionId } : {}),
          }),
        );
      } catch (deleteError) {
        if (failure instanceof Error && failure.cause === undefined) failure.cause = deleteError;
        warnLeftover('object', params, deleteError);
      }
      throw failure;
    };

    /** How many leading bytes `prepare` gets to look at. */
    const HEAD_BYTES = 256 * 1024;
    const prepareOnce = async () => {
      if (prepared) return;
      prepared = true;
      if (!prepare) return;
      if (chunks.length > 1) chunks = [Buffer.concat(chunks, buffered)];
      const head = chunks.length === 1 ? chunks[0].subarray(0, HEAD_BYTES) : Buffer.alloc(0);
      params = { ...params, ...(await prepare(head)) };
      if (failure) throw failure;
    };

    const takePart = (bytes) => {
      const all = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, buffered);
      const part = all.subarray(0, bytes);
      const rest = all.subarray(bytes);
      chunks = rest.length > 0 ? [rest] : [];
      buffered = rest.length;
      return part;
    };

    const sendPart = (data) => {
      partNumber += 1;
      if (partNumber > MAX_PARTS) {
        throw new Error(
          `The file needs more than ${MAX_PARTS} parts of ${partSize} bytes; set a larger partSize`,
        );
      }
      const number = partNumber;
      const task = send(
        new UploadPartCommand({
          Bucket: params.Bucket,
          Key: params.Key,
          UploadId: uploadId,
          PartNumber: number,
          Body: data,
          ...sseCustomer(params),
        }),
      ).then((result) => {
        if (!result.ETag) throw new Error(`S3 returned no ETag for part ${number}`);
        const part = { PartNumber: number, ETag: result.ETag };
        for (const field of CHECKSUM_FIELDS) if (result[field]) part[field] = result[field];
        parts.push(part);
      });
      const tracked = task.catch(fail).finally(() => {
        inFlight.delete(tracked);
        wake();
      });
      inFlight.add(tracked);
    };

    try {
      for (;;) {
        if (failure) throw failure;
        if (buffered >= partSize && inFlight.size < concurrency) {
          await prepareOnce();
          if (!uploadId) {
            const create = new CreateMultipartUploadCommand({
              ...params,
              ChecksumAlgorithm: await checksumAlgorithm(client, params),
            });
            uploadId = (await sendOnce(create, 'unfinished multipart upload', true)).result
              .UploadId;
            if (failure) throw failure;
            if (!uploadId) throw new Error('S3 returned no UploadId');
          }
          sendPart(takePart(partSize));
          continue;
        }
        if (ended && buffered < partSize) {
          // A small file goes out in one request, below. In a multipart
          // upload the rest is the last part: it may be smaller than the
          // minimum, but it waits for a free slot like every other part.
          if (!uploadId || buffered === 0) break;
          if (inFlight.size < concurrency) {
            sendPart(takePart(buffered));
            continue;
          }
        }
        if (!ended && buffered < partSize) body.resume();
        await new Promise((resolve) => {
          wake = resolve;
        });
      }

      if (!uploadId) {
        // Everything fitted into one part: one request, no upload to clean up.
        await prepareOnce();
        if (failure) throw failure;
        const put = new PutObjectCommand({ ...params, Body: takePart(buffered) });
        captureLocation(put, first);
        const { result, unanswered } = await sendOnce(put, 'object');
        // The repeated request wrote the same key. Only a bucket with
        // versioning keeps what the first one may have written, as a version
        // that no answer has named.
        if (unanswered && result.VersionId && result.VersionId !== 'null') {
          warnLeftover('earlier version of the object', params, unanswered, true);
        }
        if (failure) await removeStored(result.VersionId);
        return {
          size,
          params,
          location: first.location ?? (await fallbackLocation(client, params)),
          etag: result.ETag,
          versionId: result.VersionId,
        };
      }

      while (inFlight.size > 0) await Promise.race(inFlight);
      if (failure) throw failure;

      parts.sort((a, b) => a.PartNumber - b.PartNumber);
      const completed = await sendWatched(
        new CompleteMultipartUploadCommand({
          Bucket: params.Bucket,
          Key: params.Key,
          UploadId: uploadId,
          MultipartUpload: { Parts: parts },
          ...sseCustomer(params),
        }),
      );
      if (completed.failed) {
        completeUnanswered = completed.unanswered;
        throw completed.error;
      }
      const result = completed.result;
      const location =
        typeof result.Location === 'string'
          ? result.Location.replace(/%2F/g, '/')
          : result.Location;
      uploadId = undefined;
      if (failure) await removeStored(result.VersionId);
      return { size, params, location, etag: result.ETag, versionId: result.VersionId };
    } catch (error) {
      fail(error);
      // Parts still on their way must be answered before the abort request is
      // sent, or they would be stored after it (see `send` above).
      await Promise.allSettled(inFlight);
      if (uploadId) {
        try {
          await client.send(
            new AbortMultipartUploadCommand({
              Bucket: params.Bucket,
              Key: params.Key,
              UploadId: uploadId,
            }),
          );
        } catch (abortError) {
          if (noAnswer(abortError)) {
            warnLeftover('unfinished multipart upload', params, abortError, true);
          } else if (!gone(abortError)) {
            // The parts stay in the bucket and are billed until someone removes
            // them, so the caller must be able to see this.
            if (failure instanceof Error && failure.cause === undefined) failure.cause = abortError;
            warnLeftover('unfinished multipart upload', params, abortError);
          }
        }
        // Whatever the abort says: a "complete" that was never answered may
        // have made the object first.
        if (completeUnanswered) warnLeftover('object', params, completeUnanswered, true);
      }
      throw failure;
    } finally {
      // The 'error' listener stays: a stream that fails after the upload is
      // over (a replacement stream that the caller still feeds) would
      // otherwise emit an unhandled 'error' event and stop the process.
      body.off('data', onData).off('end', onEnd).off('close', onClose);
      // Keep the data flowing: the multipart parser behind this stream cannot
      // reach the next field while an unread file blocks it.
      if (!ended && !body.destroyed) body.resume();
    }
  }

  return { done: run(), abort: fail };
}

/**
 * Says, outside the error, that something stayed in the bucket. The error of
 * this file does not always reach the application: when another file of the
 * request failed first, or Multer reports a limit, only that error is passed
 * on. What is left costs money until it is removed, so it must not be silent.
 */
function warnLeftover(what, params, error, unsure) {
  const where = `the bucket "${params.Bucket}" at the key "${params.Key}": ${error && error.message}`;
  process.emitWarning(
    unsure
      ? `S3 did not answer, so an ${what} may be in ${where}`
      : `An ${what} could not be removed and stays in ${where}`,
    { type: 'MulterS3UploadWarning', code: 'MULTER_S3_UPLOAD_LEFTOVER' },
  );
}

/** True when the request went out and no answer came back: S3 may have done it. */
function noAnswer(error) {
  if (!error || (error.$metadata && error.$metadata.httpStatusCode !== undefined)) return false;
  return (
    error.name === 'TimeoutError' ||
    error.name === 'RequestTimeout' ||
    ['ETIMEDOUT', 'ESOCKETTIMEDOUT', 'ECONNRESET', 'EPIPE'].includes(error.code)
  );
}

/** True when S3 says that the multipart upload does not exist. */
function gone(error) {
  return Boolean(error && (error.name === 'NoSuchUpload' || error.Code === 'NoSuchUpload'));
}

/**
 * Notes, for one command, whether an attempt went out and got no answer. The
 * middleware sits below the retries of the SDK, so it sees every attempt, and
 * above the reading of the answer, so it also sees an answer that breaks off.
 */
function watchAttempts(command) {
  const seen = { unanswered: undefined, entered: false };
  // Whether the client runs the middleware of the command at all. Having a
  // `middlewareStack` does not say so: a `send` that was replaced never does.
  command.middlewareStack.add(
    (next) => (args) => {
      seen.entered = true;
      return next(args);
    },
    { step: 'initialize', name: 'multerS3UploadEntered', override: true, priority: 'high' },
  );
  command.middlewareStack.add(
    (next) => async (args) => {
      try {
        return await next(args);
      } catch (error) {
        if (noAnswer(error)) seen.unanswered = error;
        throw error;
      }
    },
    { step: 'deserialize', name: 'multerS3UploadAttempts', override: true, priority: 'high' },
  );
  return seen;
}

/** Customer-provided encryption keys must be repeated on every part. */
function sseCustomer(params) {
  const out = {};
  for (const key of [
    'SSECustomerAlgorithm',
    'SSECustomerKey',
    'SSECustomerKeyMD5',
    'RequestPayer',
    'ExpectedBucketOwner',
  ]) {
    if (params[key] !== undefined) out[key] = params[key];
  }
  return out;
}

/**
 * `Location` when the request could not be observed (a client whose `send` is
 * replaced in tests). Uses the client's configured endpoint, if there is one.
 */
async function fallbackLocation(client, params) {
  try {
    const endpoint =
      client.config && typeof client.config.endpoint === 'function'
        ? await client.config.endpoint()
        : undefined;
    if (!endpoint) return undefined;
    const key = String(params.Key).split('/').map(encodeURIComponent).join('/');
    const port = endpoint.port ? `:${endpoint.port}` : '';
    return `${endpoint.protocol}//${endpoint.hostname}${port}/${encodeURIComponent(params.Bucket)}/${key}`;
  } catch {
    return undefined;
  }
}

module.exports = { uploadStream, warnLeftover, MIN_PART_SIZE, MAX_PART_SIZE };
