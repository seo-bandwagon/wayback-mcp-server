import { createRequire } from 'module';

/** Filled in when the skill's script is built, which has no package.json beside it */
declare const BUNDLED_VERSION: string | undefined;

export const VERSION: string = typeof BUNDLED_VERSION === 'string'
  ? BUNDLED_VERSION
  : createRequire(import.meta.url)('../../package.json').version;
