import { AsyncLocalStorage } from 'async_hooks';
import { mkdirSync } from 'fs';
import { dirname, join } from 'path';
import { RateLimiter, isArchive, type Endpoint } from '../utils/rate-limiter.js';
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
// crt.sh was seen to take 50 seconds on an ordinary day
const CERTIFICATES_TIMEOUT_MS = 90 * 1000;

// Enough of a refusal page to see the reason and any reference code
const REPLY_CHARS = 1000;
// Only this much of a failed reply is searched for those words; it can be any archived page
const REPLY_SCAN_CHARS = 30000;

// The Archive requires the tool, its version and, for AI agents, the model
// See: https://archive.org/developers/bots.html
const userAgent = (model = 'AI agent, model not given') =>
  `wayback-mcp-server/${VERSION} (${model}; SEO research; https://github.com/seo-bandwagon/wayback-mcp-server)`;

// Common Crawl: page data, and the list of crawls. Pages are never looked up on its index server.
const CRAWL_DATA = 'https://data.commoncrawl.org/';
const CRAWL_LIST = 'https://index.commoncrawl.org/collinfo.json';
const CRAWL_TIMEOUT_MS = 30 * 1000;
const CRAWL_LIST_TIMEOUT_MS = 10 * 1000;
const CRAWL_RETRY_MS = 5 * 1000;
// Overloaded (HTTP 503 or 429), and refused: its FAQ says a blocked address has to wait 24 hours
const CRAWL_BUSY_PAUSE_MS = 10 * 60 * 1000;
const CRAWL_REFUSED_PAUSE_MS = 24 * 60 * 60 * 1000;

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
  private readonly model = new AsyncLocalStorage<string | undefined>();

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

  /** Name this model in every request that `run` sends */
  asModel<T>(model: string | undefined, run: () => T): T {
    return this.model.run(model, run);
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
      const reply = await this.sendLogged(url, endpoint, attempt);
      const { outcome } = reply;

      // Retrying a refusal cannot help and adds to the traffic
      if (outcome === 'blocked') throw this.blockedError(endpoint, await this.rateLimiter.pauseAfterBlock(endpoint));
      if (outcome === 'rate_limited') throw this.rateLimitedError(await this.rateLimiter.pauseAfterRateLimit(reply.retryAfterMs));

      if (outcome === 'ok' || outcome === 'archived_error' || outcome === 'not_found') await this.rateLimiter.clearBlocks(endpoint);
      if (outcome === 'ok') return reply;
      if (!(await this.waitToRetry(reply, attempt))) throw this.toError(reply);
    }
  }

  /**
   * Ask about a domain name outside the archives: its registry, reached through rdap.org, or the
   * certificate log crt.sh. HTTP 400, 404 and 422 are answers here ("no such name"), so they are returned.
   */
  async getRecord(url: string, endpoint: 'registry' | 'certificates'): Promise<{ status: number; text: string; finalUrl: string }> {
    for (let attempt = 1; ; attempt++) {
      const reply = await this.sendLogged(url, endpoint, attempt);
      const { outcome, status, text, finalUrl } = reply;
      if (status !== undefined && (outcome === 'ok' || [400, 404, 422].includes(status))) return { status, text, finalUrl };

      if (!(await this.waitToRetry(reply, attempt))) {
        throw new WaybackApiError({
          code: outcome === 'timeout' ? ERROR_CODES.TIMEOUT : outcome === 'rate_limited' ? ERROR_CODES.RATE_LIMITED : ERROR_CODES.API_ERROR,
          message: `${endpoint === 'registry' ? 'The domain registry' : 'The certificate log crt.sh'} did not answer ` +
            `(${status ? `HTTP ${status}` : outcome.replace('_', ' ')}). Try again later.`
        });
      }
    }
  }

  private async sendLogged(url: string, endpoint: Endpoint, attempt: number): Promise<Reply> {
    const waitedMs = await this.rateLimiter.acquire(endpoint);
    this.throwIfPaused(endpoint);  // another request may have been blocked while this one waited
    const started = Date.now();
    const reply = await this.send(url, endpoint === 'certificates' ? CERTIFICATES_TIMEOUT_MS : TIMEOUT_MS);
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
    return reply;
  }

  /** Wait until a failed request may be sent again; false when that would not help */
  private async waitToRetry({ outcome, status, retryAfterMs }: Reply, attempt: number): Promise<boolean> {
    const retryable = outcome === 'rate_limited' || outcome === 'unavailable' ||
      outcome === 'network_error' || (outcome === 'http_error' && status! >= 500);
    const waitTime = retryAfterMs ?? Math.pow(2, attempt) * 1000;
    if (!retryable || attempt >= MAX_ATTEMPTS || waitTime > MAX_RETRY_AFTER_MS) return false;

    console.error(`Request failed (${status ?? outcome}). Retrying in ${waitTime}ms...`);
    await this.sleep(waitTime);
    return true;
  }

  /**
   * Read part of a Common Crawl file (both ends included), with the file's full size.
   * One request a second over all sessions; a refusal pauses them all.
   */
  async getCrawlRange(path: string, start: number, end: number): Promise<{ bytes: Buffer; size: number }> {
    const url = CRAWL_DATA + path;
    for (let attempt = 1; ; attempt++) {
      const reply = await this.sendToCrawl(url, attempt, CRAWL_TIMEOUT_MS, { start, end });
      if (reply.outcome === 'ok') return reply;

      if (reply.outcome === 'blocked') {
        const until = await this.rateLimiter.pause('commoncrawl', CRAWL_REFUSED_PAUSE_MS);
        throw this.crawlPausedError(until, ERROR_CODES.BLOCKED);
      }
      if (reply.outcome === 'unavailable' || reply.outcome === 'rate_limited') {
        if (attempt === 1) {
          await this.sleep(CRAWL_RETRY_MS);
          continue;
        }
        throw this.crawlPausedError(await this.rateLimiter.pause('commoncrawl', CRAWL_BUSY_PAUSE_MS));
      }
      throw new WaybackApiError({
        code: reply.outcome === 'timeout' ? ERROR_CODES.TIMEOUT : ERROR_CODES.API_ERROR,
        message: `Common Crawl did not send the data (${reply.status ? `HTTP ${reply.status}` : reply.outcome.replace('_', ' ')})`
      });
    }
  }

  /** Common Crawl's own list of its crawls, or null when it does not answer */
  async getCrawlList(): Promise<unknown> {
    const reply = await this.sendToCrawl(CRAWL_LIST, 1, CRAWL_LIST_TIMEOUT_MS);
    try {
      return reply.outcome === 'ok' ? JSON.parse(reply.bytes.toString('utf8')) : null;
    } catch {
      return null;
    }
  }

  private async sendToCrawl(url: string, attempt: number, timeoutMs: number, range?: { start: number; end: number }):
    Promise<{ outcome: Outcome; status?: number; bytes: Buffer; size: number }> {
    this.throwIfCrawlPaused();
    const waitedMs = await this.rateLimiter.acquire('commoncrawl');
    this.throwIfCrawlPaused();
    const started = Date.now();
    let outcome: Outcome;
    let status: number | undefined;
    let bytes: Buffer = Buffer.alloc(0);
    let size = 0;
    let problem: string | undefined;

    try {
      const response = await fetch(url, {
        headers: { 'User-Agent': userAgent(this.model.getStore()), ...(range && { Range: `bytes=${range.start}-${range.end}` }) },
        signal: AbortSignal.timeout(timeoutMs)
      });
      status = response.status;
      size = Number(response.headers.get('content-range')?.split('/')[1]);
      // Anything but a 206 with a size may be the whole file, which can be over 100 MB
      const usable = range ? status === 206 && size > 0 : status === 200;
      if (usable) {
        bytes = Buffer.from(await response.arrayBuffer());
        outcome = 'ok';
      } else {
        await response.body?.cancel().catch(() => undefined);
        outcome = status === 403 ? 'blocked'
          : status === 429 ? 'rate_limited'
          : status === 503 ? 'unavailable'
          : status === 404 ? 'not_found'
          : 'http_error';
      }
    } catch (error) {
      problem = String((error as Error).cause ?? error);
      const refused = ((error as Error).cause as NodeJS.ErrnoException | undefined)?.code === 'ECONNREFUSED';
      outcome = (error as Error).name === 'TimeoutError' ? 'timeout' : refused ? 'blocked' : 'network_error';
    }

    this.log.request({
      endpoint: 'commoncrawl',
      url,
      attempt,
      outcome,
      status,
      ms: Date.now() - started,
      waitedMs,
      started,
      bytes: outcome === 'ok' ? bytes.length : undefined,
      reply: problem?.slice(0, REPLY_CHARS)
    });
    return { outcome, status, bytes, size };
  }

  private throwIfCrawlPaused(): void {
    const until = this.rateLimiter.pausedUntil('commoncrawl');
    if (until) throw this.crawlPausedError(until);
  }

  private crawlPausedError(until: number, code: string = ERROR_CODES.RATE_LIMITED): WaybackApiError {
    return new WaybackApiError({
      code,
      message: 'Common Crawl refused requests or was overloaded, so requests to it are paused for all sessions; ' +
        `the next try is allowed after ${new Date(until).toISOString()}`
    });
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

  private async send(url: string, timeoutMs: number): Promise<Reply> {
    try {
      const response = await fetch(url, {
        headers: { 'User-Agent': userAgent(this.model.getStore()), 'Accept': 'application/json, text/html, */*' },
        signal: AbortSignal.timeout(timeoutMs)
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
    const limitedUntil = isArchive(endpoint) && this.rateLimiter.limitedUntil();
    if (limitedUntil) throw this.rateLimitedError(limitedUntil);
  }

  private rateLimitedError(nextTry: number): WaybackApiError {
    return new WaybackApiError({
      code: ERROR_CODES.RATE_LIMITED,
      message: 'The Internet Archive is rate limiting requests (HTTP 429). Everything sent to it is stopped for all sessions; ' +
        `the next try is allowed after ${new Date(nextTry).toISOString()}.`,
      details: { status: 429 }
    });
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
