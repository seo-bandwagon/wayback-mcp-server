import { homedir } from 'os';
import { join } from 'path';
import type { WaybackConfig } from '../types/index.js';

export function getConfig(): WaybackConfig {
  return {
    // The cache, the request log and the shared rate limits all live in this file's folder
    cachePath: process.env.WAYBACK_CACHE_PATH || join(homedir(), '.wayback-mcp', 'cache.json')
  };
}
