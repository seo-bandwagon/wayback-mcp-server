import { mkdirSync, readFileSync, renameSync, rmdirSync, statSync, writeFileSync } from 'fs';
import { join } from 'path';

export type Endpoint = 'availability' | 'cdx' | 'content' | 'commoncrawl' | 'registry' | 'certificates';

const MINUTE = 60 * 1000;

// Requests per window, for all sessions on this computer together
const LIMITS: Record<Endpoint, { requests: number; windowMs: number }> = {
  availability: { requests: 15, windowMs: MINUTE },
  cdx: { requests: 10, windowMs: MINUTE },     // index queries are heavier
  content: { requests: 5, windowMs: MINUTE },  // full page fetches
  commoncrawl: { requests: 1, windowMs: 1000 }, // many small reads, one a second as Common Crawl asks
  registry: { requests: 10, windowMs: MINUTE }, // rdap.org refused 8 requests sent in 10 seconds
  certificates: { requests: 5, windowMs: MINUTE } // crt.sh is slow and often overloaded
};

// After a block, how long before any session may try that endpoint again
const BLOCK_PAUSE_MS = 60 * 60 * 1000;

// The lock is held for milliseconds. Waiting must outlast a lock left by a killed session.
const LOCK_STALE_MS = 3 * 1000;
const LOCK_WAIT_MS = 10 * 1000;

interface State {
  requests: Partial<Record<Endpoint, number[]>>;
  pausedUntil: Partial<Record<Endpoint, number>>;
}

const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/**
 * Sliding-window rate limits and block pauses, kept in a file because every
 * open Claude session runs its own copy of this server.
 */
export class RateLimiter {
  private readonly file: string;
  private readonly lock: string;
  // Used only when the shared file cannot be locked
  private readonly local: State = { requests: {}, pausedUntil: {} };

  constructor(dir: string) {
    this.file = join(dir, 'limits.json');
    this.lock = join(dir, 'limits.lock');
  }

  /** Wait for a free slot and take it. Returns how long that took. */
  async acquire(endpoint: Endpoint): Promise<number> {
    const { requests, windowMs } = LIMITS[endpoint];
    let waited = 0;

    for (;;) {
      const waitTime = await this.withState(state => {
        const now = Date.now();
        const recent = (state.requests[endpoint] || []).filter(ts => ts > now - windowMs);
        if (recent.length < requests) {
          state.requests[endpoint] = [...recent, now];
          return 0;
        }
        return Math.max(1, recent[0] + windowMs - now);
      });

      if (waitTime === 0) return waited;
      if (windowMs >= MINUTE) console.error(`Rate limit reached for ${endpoint}. Waiting ${Math.ceil(waitTime / 1000)}s...`);
      await this.sleep(waitTime);
      waited += waitTime;
    }
  }

  /** Stop every session from using an endpoint for a while. Returns when it reopens. */
  async pauseAfterBlock(endpoint: Endpoint, ms = BLOCK_PAUSE_MS): Promise<number> {
    const until = Date.now() + ms;
    await this.withState(state => { state.pausedUntil[endpoint] = until; });
    return until;
  }

  /** When a paused endpoint reopens, or null if it is open */
  pausedUntil(endpoint: Endpoint): number | null {
    const until = Math.max(this.read().pausedUntil[endpoint] ?? 0, this.local.pausedUntil[endpoint] ?? 0);
    return until > Date.now() ? until : null;
  }

  private async withState<T>(change: (state: State) => T): Promise<T> {
    if (!(await this.takeLock())) return change(this.local);
    try {
      const state = this.read();
      const result = change(state);
      const temp = `${this.file}.${process.pid}.tmp`;
      writeFileSync(temp, JSON.stringify(state));
      renameSync(temp, this.file);
      return result;
    } finally {
      try { rmdirSync(this.lock); } catch { /* already gone */ }
    }
  }

  private async takeLock(): Promise<boolean> {
    const deadline = Date.now() + LOCK_WAIT_MS;
    while (Date.now() < deadline) {
      try {
        mkdirSync(this.lock);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return false;
      }
      try {
        // Left behind by a session that was killed
        if (Date.now() - statSync(this.lock).mtimeMs > LOCK_STALE_MS) rmdirSync(this.lock);
      } catch { /* released in the meantime */ }
      await pause(10 + Math.random() * 20);
    }
    return false;
  }

  private read(): State {
    try {
      const state = JSON.parse(readFileSync(this.file, 'utf-8')) as Partial<State>;
      return { requests: state.requests ?? {}, pausedUntil: state.pausedUntil ?? {} };
    } catch {
      return { requests: {}, pausedUntil: {} };
    }
  }

  private sleep(ms: number): Promise<void> {
    return pause(ms);
  }
}
