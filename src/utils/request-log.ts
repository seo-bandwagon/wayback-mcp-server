import { AsyncLocalStorage } from 'async_hooks';
import { randomUUID } from 'crypto';
import { appendFileSync, readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import type { Endpoint } from './rate-limiter.js';
import { VERSION } from './version.js';

export type Outcome =
  | 'ok' | 'blocked' | 'rate_limited' | 'unavailable' | 'not_found'
  | 'archived_error' | 'http_error' | 'timeout' | 'network_error';

/** One HTTP request sent to an archive, a domain registry or the certificate log */
export interface RequestEntry {
  type: 'request';
  t: string;  // when it was sent
  session: string;
  version: string;
  tool?: string;
  call?: string;
  endpoint: Endpoint;
  url: string;
  attempt: number;
  outcome: Outcome;
  status?: number;
  ms: number;
  waitedMs: number;
  bytes?: number;
  retryAfterMs?: number;
  reply?: string;
}

/** One tool call, including those answered from the cache */
export interface ToolEntry {
  type: 'tool';
  t: string;
  session: string;
  version: string;
  tool: string;
  call: string;
  ms: number;
  requests: number;
  error?: string;
}

export type LogEntry = RequestEntry | ToolEntry;

interface CallContext {
  tool: string;
  call: string;
  requests: number;
}

/** Drop user:password@ from an address, also where the address is part of a query */
function withoutLogin(url: string): string {
  return url
    .replace(/:\/\/[^/?#\s@]{1,500}@/g, '://')
    .replace(/%3A%2F%2F(?:(?!%2F|%3F|%23|%40)[^&#\s]){1,500}%40/gi, '%3A%2F%2F');
}

/**
 * Append-only record of what this server sends out and what comes back: one JSON object per line, one file per month. It stays on this computer.
 */
export class RequestLog {
  private readonly session = randomUUID().slice(0, 8);
  private readonly context = new AsyncLocalStorage<CallContext>();
  private warned = false;

  constructor(readonly dir: string) {}

  /** Run a tool call so that every request it sends is logged under its name */
  async track<T>(tool: string, run: () => Promise<T>, errorCode: (result: T) => string | undefined): Promise<T> {
    const context: CallContext = { tool, call: randomUUID().slice(0, 8), requests: 0 };
    const started = Date.now();
    const result = await this.context.run(context, run);
    this.write({
      type: 'tool',
      ...this.stamp(started),
      tool,
      call: context.call,
      ms: Date.now() - started,
      requests: context.requests,
      error: errorCode(result)
    });
    return result;
  }

  request({ started, ...entry }: Omit<RequestEntry, 'type' | 't' | 'session' | 'version' | 'tool' | 'call'> & { started: number }): void {
    const context = this.context.getStore();
    if (context) context.requests++;
    this.write({ type: 'request', ...this.stamp(started), tool: context?.tool, call: context?.call, ...entry, url: withoutLogin(entry.url) });
  }

  /** Entries since a time, oldest first */
  read(since: number): LogEntry[] {
    const firstFile = this.fileName(new Date(since).toISOString());
    let files: string[];
    try {
      files = readdirSync(this.dir).filter(f => /^requests-\d{4}-\d{2}\.jsonl$/.test(f) && f >= firstFile);
    } catch {
      return [];
    }

    const entries: LogEntry[] = [];
    for (const file of files) {
      for (const line of readFileSync(join(this.dir, file), 'utf-8').split('\n')) {
        if (!line) continue;
        try {
          const entry = JSON.parse(line) as LogEntry;
          if (Date.parse(entry.t) >= since) entries.push(entry);
        } catch {
          // Skip a line cut short by a crash
        }
      }
    }
    return entries.sort((a, b) => a.t.localeCompare(b.t));
  }

  private stamp(started: number): { t: string; session: string; version: string } {
    return { t: new Date(started).toISOString(), session: this.session, version: VERSION };
  }

  private fileName(isoDate: string): string {
    return `requests-${isoDate.slice(0, 7)}.jsonl`;
  }

  private write(entry: LogEntry): void {
    try {
      appendFileSync(join(this.dir, this.fileName(entry.t)), JSON.stringify(entry) + '\n', { mode: 0o600 });
    } catch (error) {
      // A missing log must never break a tool call
      if (!this.warned) console.error('Request log is not being written:', error);
      this.warned = true;
    }
  }
}
