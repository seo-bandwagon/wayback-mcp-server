import { createRequire } from 'module';

export const VERSION: string = createRequire(import.meta.url)('../../package.json').version;
