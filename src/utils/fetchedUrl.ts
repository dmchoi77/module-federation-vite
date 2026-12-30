/**
 * The property of `import.meta` that the SSR entry loader sets to the URL it fetched a module from.
 * `import.meta.url` is a local path there: of a temporary file, or of the source file in dev.
 */
export const FETCHED_URL = '__mfUrl';
