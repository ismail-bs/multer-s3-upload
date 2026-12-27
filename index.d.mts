import multerS3 = require('./index.js');

export type Options = multerS3.Options;
export type File = multerS3.File;
export type Getter<T> = multerS3.Getter<T>;
export type ContentTypeGetter = multerS3.ContentTypeGetter;
export declare const AUTO_CONTENT_TYPE: typeof multerS3.AUTO_CONTENT_TYPE;
export declare const DEFAULT_CONTENT_TYPE: typeof multerS3.DEFAULT_CONTENT_TYPE;
export { multerS3 };
export default multerS3;
