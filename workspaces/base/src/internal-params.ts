/**
 * The params of the package's errors that tell the inside of the service: the code that catches
 * an error reads them and the log writes them, but no caller gets them (`internalParams` of
 * `@ErrorDef`), so the answer of a failed call names no connection and no driver. The key of the
 * object stays: the caller gave it. A service that wants more in its answer turns the error into
 * its own.
 */
export const BUCKET_INTERNAL_PARAMS: readonly string[] = ['connection', 'driver'];
