import { createHash } from 'crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'fs';
import { join } from 'path';

interface CacheEntry {
  key: string;
  expires: number;
  data: unknown;
}

const ENTRY_FILE = /^[0-9a-f]{64}\.json$/;

/**
 * One file per entry, so sessions running at the same time add to the cache
 * instead of overwriting each other's.
 */
export class Cache {
  constructor(private readonly dir: string) {}

  initialize(): void {
    try {
      mkdirSync(this.dir, { recursive: true });
      this.cleanup();
    } catch (error) {
      console.error('Running without a cache:', error instanceof Error ? error.message : error);
    }
  }

  get<T>(key: string): T | null {
    const entry = this.read(this.path(key));
    return entry && entry.expires > Date.now() ? entry.data as T : null;
  }

  set<T>(key: string, data: T, ttlSeconds: number): void {
    const path = this.path(key);
    const temp = `${path}.${process.pid}.tmp`;
    const entry: CacheEntry = { key, expires: Date.now() + ttlSeconds * 1000, data };
    try {
      writeFileSync(temp, JSON.stringify(entry));
      renameSync(temp, path);
    } catch {
      // The cache is optional; initialize() has already said if it is unusable
    }
  }

  generateKey(prefix: string, params: Record<string, unknown>): string {
    const defined = Object.entries(params)
      .filter(([, value]) => value !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `${prefix}:${JSON.stringify(defined)}`;
  }

  private cleanup(): void {
    for (const file of readdirSync(this.dir)) {
      if (!ENTRY_FILE.test(file)) continue;
      const path = join(this.dir, file);
      const entry = this.read(path);
      if (!entry || entry.expires <= Date.now()) {
        try { unlinkSync(path); } catch { /* another session removed it */ }
      }
    }
  }

  private read(path: string): CacheEntry | null {
    try {
      return JSON.parse(readFileSync(path, 'utf-8')) as CacheEntry;
    } catch {
      return null;
    }
  }

  private path(key: string): string {
    return join(this.dir, `${createHash('sha256').update(key).digest('hex')}.json`);
  }
}

// Cache TTL constants (in seconds)
export const CACHE_TTL = {
  AVAILABILITY: 3600,   // 1 hour - availability status can change
  SNAPSHOTS: 86400,     // 24 hours - historical snapshot list is stable
  PAGE: 604800,         // 7 days - archived content is immutable
  CDX_QUERIES: 43200,   // 12 hours - snapshot lists rarely change
  CRAWL_LIST: 604800,   // 7 days - Common Crawl adds about one crawl a month
  CRAWL_INDEX: 7776000, // 90 days - a finished crawl never changes
  REGISTRATION: 86400,  // 24 hours - expiry and name servers can change
  CERTIFICATES: 604800  // 7 days - the log is slow, and history only grows
};
