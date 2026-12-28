import { mkdirSync } from 'fs';
import { dirname, join } from 'path';
import { RateLimiter, type Endpoint } from '../utils/rate-limiter.js';
import { RequestLog, type Outcome } from '../utils/request-log.js';
import { VERSION } from '../utils/version.js';
import { Cache } from '../cache/cache.js';
import { WaybackApiError, ERROR_CODES } from '../types/index.js';
import type { WaybackConfig } from '../types/index.js';

const MAX_ATTEMPTS = 3;

// Longest Retry-After we wait out inside a tool call
const MAX_RETRY_AFTER_MS = 60 * 1000;

// Index queries take 20-30 seconds when the Archive is busy
const TIMEOUT_MS = 60 * 1000;

// Enough of a refusal page to see the reason and any reference code
const REPLY_CHARS = 1000;
// Only this much of a failed reply is searched for those words; it can be any archived page
const REPLY_SCAN_CHARS = 30000;

// User-Agent format: ToolName/Version (description; contact)
// See: https://archive.org/developers/bots.html
const USER_AGENT = `wayback-mcp-server/${VERSION} (MCP Server for Claude; SEO research; https://github.com/seo-bandwagon/wayback-mcp-server)`;

interface Reply {
  outcome: Outcome;
  status?: number;
  text: string;
  finalUrl: string;
  retryAfterMs: number | null;
  error?: unknown;
}

export class WaybackClient {
  readonly log: RequestLog;
  private readonly dir: string;
  private readonly rateLimiter: RateLimiter;
  private readonly cache: Cache;

  // Base URLs for different Wayback Machine APIs
  readonly AVAILABILITY_API = 'https://archive.org/wayback/available';
  readonly CDX_API = 'https://web.archive.org/cdx/search/cdx';
  readonly SNAPSHOT_BASE = 'https://web.archive.org/web';

  constructor(config: WaybackConfig) {
    this.dir = dirname(config.cachePath);
    this.log = new RequestLog(this.dir);
    this.rateLimiter = new RateLimiter(this.dir);
    this.cache = new Cache(join(this.dir, 'cache'));
  }

  async initialize(): Promise<void> {
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    } catch (error) {
      console.error(`Cannot use ${this.dir}:`, error instanceof Error ? error.message : error);
    }
    this.cache.initialize();
  }

  getCache(): Cache {
    return this.cache;
  }

  getRateLimiter(): RateLimiter {
    return this.rateLimiter;
  }

  /**
   * The one way this server talks to the Internet Archive: rate limited,
   * retried where that can help, and logged.
   */
  async get(url: string, endpoint: Endpoint): Promise<{ text: string; finalUrl: string }> {
    for (let attempt = 1; ; attempt++) {
      this.throwIfPaused(endpoint);
      const waitedMs = await this.rateLimiter.acquire(endpoint);
      this.throwIfPaused(endpoint);  // another request may have been blocked while this one waited
      const started = Date.now();
      const reply = await this.send(url);
      const { outcome, status, retryAfterMs } = reply;

      this.log.request({
        endpoint,
        url,
        attempt,
        outcome,
        status,
        ms: Date.now() - started,
        waitedMs,
        started,
        bytes: outcome === 'ok' ? Buffer.byteLength(reply.text) : undefined,
        retryAfterMs: retryAfterMs ?? undefined,
        reply: outcome === 'ok' ? undefined : this.readable(reply)
      });

      if (outcome === 'ok') return reply;

      if (outcome === 'blocked') {
        // Retrying cannot help and adds to the traffic
        throw this.blockedError(endpoint, await this.rateLimiter.pauseAfterBlock(endpoint));
      }

      const retryable = outcome === 'rate_limited' || outcome === 'unavailable' ||
        outcome === 'network_error' || (outcome === 'http_error' && status! >= 500);
      const waitTime = retryAfterMs ?? Math.pow(2, attempt) * 1000;
      if (!retryable || attempt >= MAX_ATTEMPTS || waitTime > MAX_RETRY_AFTER_MS) {
        throw this.toError(reply);
      }

      console.error(`Request failed (${status ?? outcome}). Retrying in ${waitTime}ms...`);
      await this.sleep(waitTime);
    }
  }

  /**
   * Query the CDX index. Returns the rows without the header, and the key to
   * continue with when there are more.
   */
  async getCdx(params: Record<string, string | string[] | undefined>): Promise<{ rows: string[][]; resumeKey?: string }> {
    const url = new URL(this.CDX_API);
    url.searchParams.set('output', 'json');
    for (const [name, value] of Object.entries(params)) {
      for (const v of Array.isArray(value) ? value : [value]) {
        if (v !== undefined) url.searchParams.append(name, v);
      }
    }

    const { text } = await this.get(url.toString(), 'cdx');
    if (!text.trim()) return { rows: [] };

    let result: string[][];
    try {
      result = JSON.parse(text);
      if (!Array.isArray(result)) throw new Error('not a list');
    } catch {
      throw new WaybackApiError({
        code: ERROR_CODES.PARSE_ERROR,
        message: 'The Wayback Machine index sent a reply that could not be read'
      });
    }

    // With showResumeKey, a truncated result ends with an empty row, then the key
    const end = result.findIndex(row => row.length === 0);
    return end === -1
      ? { rows: result.slice(1) }
      : { rows: result.slice(1, end), resumeKey: result[end + 1]?.[0] };
  }

  /**
   * Build a Wayback URL for a snapshot
   */
  getSnapshotUrl(timestamp: string, url: string): string {
    return `${this.SNAPSHOT_BASE}/${timestamp}/${url}`;
  }

  /**
   * Build a raw Wayback URL (without toolbar)
   */
  getRawSnapshotUrl(timestamp: string, url: string): string {
    return `${this.SNAPSHOT_BASE}/${timestamp}id_/${url}`;
  }

  private async send(url: string): Promise<Reply> {
    try {
      const response = await fetch(url, {
        headers: { 'User-Agent': USER_AGENT, 'Accept': 'application/json, text/html, */*' },
        signal: AbortSignal.timeout(TIMEOUT_MS)
      });
      // A refusal is still a refusal when its text gets lost on the way
      const text = response.ok ? await response.text() : await response.text().catch(() => '');
      return {
        outcome: this.classify(response, text),
        status: response.status,
        text,
        finalUrl: response.url,
        retryAfterMs: this.parseRetryAfter(response.headers.get('retry-after'))
      };
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'TimeoutError';
      return { outcome: timedOut ? 'timeout' : 'network_error', text: '', finalUrl: '', retryAfterMs: null, error };
    }
  }

  private classify(response: Response, text: string): Outcome {
    if (response.ok) return 'ok';
    // Wayback replays a captured error page with its original status. This header marks a replay,
    // so the error is the old site's and says nothing about the Archive.
    if (response.headers.has('memento-datetime')) return 'archived_error';
    if (response.status === 429) return /suspected abusive bot traffic/i.test(text) ? 'blocked' : 'rate_limited';
    if (response.status === 503) return 'unavailable';
    if (response.status === 404) return 'not_found';
    return 'http_error';
  }

  private throwIfPaused(endpoint: Endpoint): void {
    const pausedUntil = this.rateLimiter.pausedUntil(endpoint);
    if (pausedUntil) throw this.blockedError(endpoint, pausedUntil);
  }

  private blockedError(endpoint: Endpoint, nextTry: number): WaybackApiError {
    return new WaybackApiError({
      code: ERROR_CODES.BLOCKED,
      message: 'The Internet Archive is refusing this server\'s requests as suspected bot traffic. ' +
        `Requests of this kind are paused for all sessions; the next try is allowed after ${new Date(nextTry).toISOString()}. ` +
        'The page can still be opened in a browser; to have the block reviewed, email info@archive.org.',
      details: { status: 429, endpoint }
    });
  }

  private toError(reply: Reply): unknown {
    const { outcome, status, retryAfterMs } = reply;
    const when = retryAfterMs !== null ? `in ${Math.ceil(retryAfterMs / 1000)} seconds` : 'later';
    switch (outcome) {
      case 'rate_limited':
        return new WaybackApiError({
          code: ERROR_CODES.RATE_LIMITED,
          message: `The Wayback Machine is rate limiting requests (HTTP 429). Try again ${when}.`,
          details: { status }
        });
      case 'unavailable':
        return new WaybackApiError({
          code: ERROR_CODES.API_ERROR,
          message: `The Wayback Machine is temporarily unavailable (HTTP 503). Try again ${when}.`,
          details: { status }
        });
      case 'not_found':
        return new WaybackApiError({
          code: ERROR_CODES.NOT_FOUND,
          message: 'URL not found in Wayback Machine',
          details: { status }
        });
      case 'archived_error':
        return new WaybackApiError({
          code: ERROR_CODES.ARCHIVED_ERROR,
          message: `This capture is itself an error page: the site answered HTTP ${status} when it was archived. Try another timestamp.`,
          details: { status }
        });
      case 'timeout':
        return new WaybackApiError({
          code: ERROR_CODES.TIMEOUT,
          message: `The Wayback Machine did not answer within ${TIMEOUT_MS / 1000} seconds`
        });
      case 'network_error':
        return reply.error;
      default:
        return new WaybackApiError({
          code: ERROR_CODES.API_ERROR,
          message: `HTTP error: ${status}`,
          details: { status }
        });
    }
  }

  /** The words of a failed reply, without its markup */
  private readable(reply: Reply): string {
    const text = reply.error !== undefined
      ? String(reply.error)
      : reply.text.slice(0, REPLY_SCAN_CHARS).replace(/<(script|style)[\s\S]*?<\/\1>|<[^>]+>/gi, ' ');
    return text.replace(/\s+/g, ' ').trim().slice(0, REPLY_CHARS);
  }

  /**
   * Parse a Retry-After header (seconds or an HTTP date) to milliseconds
   */
  private parseRetryAfter(value: string | null): number | null {
    if (!value) return null;
    const ms = /^\d+$/.test(value.trim())
      ? parseInt(value, 10) * 1000
      : Date.parse(value) - Date.now();
    return Number.isNaN(ms) ? null : Math.max(0, ms);
  }

  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }
}
