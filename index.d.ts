import type { S3Client } from '@aws-sdk/client-s3';
import type { StorageEngine } from 'multer';

declare namespace multerS3 {
  /** Gives a value for one file. Call `callback` once, with an error or with the value. */
  export type Getter<T> = (
    req: Express.Request,
    file: Express.Multer.File,
    callback: (error: any, value?: T) => void,
  ) => void;

  /**
   * Gives the content type for one file. The optional third argument of `callback` is a
   * stream to upload instead of `file.stream`, for a function that had to read `file.stream`.
   */
  export type ContentTypeGetter = (
    req: Express.Request,
    file: Express.Multer.File,
    callback: (error: any, mime?: string, stream?: NodeJS.ReadableStream) => void,
  ) => void;

  export interface Options {
    /** The S3 client (AWS SDK version 3) that sends every request. */
    s3: S3Client;
    /** The bucket: a name, or a function that chooses one for each file. */
    bucket: string | Getter<string>;
    /** The object key. Default: 32 random hex characters, so a client cannot choose the path. */
    key?(
      req: Express.Request,
      file: Express.Multer.File,
      callback: (error: any, key?: string) => void,
    ): void;
    /** The canned ACL. Default: `'private'`. */
    acl?: string | Getter<string>;
    /**
     * The `Content-Type` stored with the object. Default: `application/octet-stream`.
     * Pass `multerS3.AUTO_CONTENT_TYPE` to choose it from the content of the file.
     */
    contentType?(
      req: Express.Request,
      file: Express.Multer.File,
      callback: (error: any, mime?: string, stream?: NodeJS.ReadableStream) => void,
    ): void;
    /** The object metadata (`x-amz-meta-*`). Default: none. */
    metadata?(
      req: Express.Request,
      file: Express.Multer.File,
      callback: (error: any, metadata?: Record<string, string>) => void,
    ): void;
    /** The `Cache-Control` header stored with the object. Default: none. */
    cacheControl?: string | Getter<string>;
    /** The `Content-Disposition` header stored with the object. Default: none. */
    contentDisposition?: string | Getter<string>;
    /** The `Content-Encoding` header stored with the object. Default: none. */
    contentEncoding?: string | Getter<string>;
    /** The storage class. Default: `'STANDARD'`. */
    storageClass?: string | Getter<string>;
    /** Server-side encryption, `'AES256'` or `'aws:kms'`. Default: the bucket's own setting. */
    serverSideEncryption?: string | Getter<string>;
    /** The KMS key for `serverSideEncryption: 'aws:kms'`. Default: the account's S3 key. */
    sseKmsKeyId?: string | Getter<string>;
    /**
     * The object tags as a URL query string, for example `'project=blue&temp=1'`. Default: none.
     * @since 1.0.0
     */
    tagging?: string | Getter<string>;
    /**
     * Bytes per part of a large upload, from 5 MiB to 5 GiB. Default: 5 MiB. A file smaller than
     * one part is sent in one request. S3 allows 10,000 parts, so the largest file is
     * `partSize * 10000` (about 48 GiB by default).
     * @since 1.0.0
     */
    partSize?: number;
    /**
     * Parts of one file that are sent at the same time, from 1 to 64. Default: 4. Each file holds
     * up to `partSize * (concurrency + 1)` bytes in memory while it is uploaded.
     * @since 1.0.0
     */
    concurrency?: number;
    /**
     * What `AUTO_CONTENT_TYPE` does with SVG content. `'detect'` (default) stores it as
     * `image/svg+xml`. `'octet-stream'` stores it as `application/octet-stream`, so a browser
     * downloads the file instead of running scripts that it may contain.
     * @since 1.0.0
     */
    svg?: 'detect' | 'octet-stream';
  }

  /** `req.file` and the items of `req.files` after an upload. */
  export interface File extends Express.Multer.File {
    /** The number of bytes stored. */
    size: number;
    bucket: string;
    key: string;
    acl: string;
    /** The content type that was sent to S3. Not set only when an own `contentType` function gave none. */
    contentType: string;
    contentDisposition: string | null;
    contentEncoding: string | null;
    storageClass: string;
    serverSideEncryption: string | null;
    metadata: Record<string, string> | undefined;
    /** The address of the stored object. */
    location: string;
    etag: string;
    /** Set when the bucket has versioning. */
    versionId?: string;
  }
}

declare global {
  namespace Express {
    namespace MulterS3 {
      /**
       * `req.file` as `@types/multer-s3` declares it, member for member, so that code written
       * with that package compiles without it, and with it. New code: use `File` of this package.
       */
      interface File extends Multer.File {
        bucket: string;
        key: string;
        acl: string;
        contentType: string;
        contentDisposition: null;
        storageClass: string;
        serverSideEncryption: null;
        metadata: any;
        location: string;
        etag: string;
      }
    }
  }
}

/**
 * Creates a Multer storage engine that stores uploaded files in S3.
 *
 * @param options `s3` and `bucket` are required.
 * @returns A storage engine for `multer({ storage })`.
 * @throws TypeError if an option has the wrong type; RangeError if `partSize` or `concurrency`
 * is out of range; Error if `bucket` is missing.
 * @example
 * const upload = multer({ storage: multerS3({ s3: new S3Client({}), bucket: 'my-bucket' }) });
 * @since 1.0.0
 */
declare function multerS3(options: multerS3.Options): StorageEngine;

declare namespace multerS3 {
  /** The same function as the default export, for `import { multerS3 }`. */
  export { multerS3 };
  /**
   * A value for the `contentType` option: the type is chosen from the content of the file,
   * never from what the client claims. Unknown content is `application/octet-stream`.
   * @since 1.0.0
   */
  export const AUTO_CONTENT_TYPE: ContentTypeGetter;
  /**
   * A value for the `contentType` option: always `application/octet-stream`. This is the default.
   * @since 1.0.0
   */
  export const DEFAULT_CONTENT_TYPE: ContentTypeGetter;
}

export = multerS3;
