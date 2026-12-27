import { RateLimiter } from '../utils/rate-limiter.js';
import { Cache } from '../cache/cache.js';
import { WaybackApiError, ERROR_CODES } from '../types/index.js';
import type { WaybackConfig } from '../types/index.js';

// Longest Retry-After we wait out inside a tool call
const MAX_RETRY_AFTER_MS = 60 * 1000;

class HttpError extends Error {
  constructor(
    readonly status: number,
    statusText: string,
    readonly retryAfterMs: number | null,
    readonly blocked: boolean
  ) {
    super(`HTTP error: ${status}${statusText ? ` ${statusText}` : ''}`);
    this.name = 'HttpError';
  }
}

export class WaybackClient {
  private rateLimiter: RateLimiter;
  private cache: Cache;
  private config: WaybackConfig;

  // Base URLs for different Wayback Machine APIs
  readonly AVAILABILITY_API = 'https://archive.org/wayback/available';
  readonly CDX_API = 'https://web.archive.org/cdx/search/cdx';
  readonly SNAPSHOT_BASE = 'https://web.archive.org/web';

  constructor(config: WaybackConfig) {
    this.config = config;
    this.rateLimiter = new RateLimiter();
    this.cache = new Cache(config.cachePath);
  }

  async initialize(): Promise<void> {
    this.cache.initialize();
  }

  async close(): Promise<void> {
    this.cache.close();
  }

  getCache(): Cache {
    return this.cache;
  }

  getRateLimiter(): RateLimiter {
    return this.rateLimiter;
  }

  /**
   * Execute an operation with retry logic and rate limiting
   */
  async withRetry<T>(
    operation: () => Promise<T>,
    endpoint: string,
    maxRetries = 3
  ): Promise<T> {
    let lastError: Error | null = null;

    for (let attempt = 0; attempt < maxRetries; attempt++) {
      try {
        await this.rateLimiter.acquire(endpoint);
        return await operation();
      } catch (error: unknown) {
        lastError = error as Error;

        // Handle HTTP errors
        if (error instanceof HttpError) {
          const status = error.status;

          // Flagged as bot traffic - retrying cannot help and adds to the traffic
          if (error.blocked) {
            throw new WaybackApiError({
              code: ERROR_CODES.BLOCKED,
              message: 'The Internet Archive is refusing this server\'s requests as suspected bot traffic. ' +
                'Retrying will not help. The page can still be opened in a browser; to have the block ' +
                'reviewed, email info@archive.org.',
              details: { status }
            });
          }

          // Rate limit (429) or Service Unavailable (503) - wait and retry
          if (status === 429 || status === 503) {
            const waitTime = error.retryAfterMs ?? Math.pow(2, attempt) * 2000;
            if (attempt < maxRetries - 1 && waitTime <= MAX_RETRY_AFTER_MS) {
              console.error(`Rate limited/unavailable (${status}). Waiting ${waitTime}ms...`);
              await this.sleep(waitTime);
              continue;
            }

            const when = error.retryAfterMs !== null
              ? `in ${Math.ceil(error.retryAfterMs / 1000)} seconds`
              : 'later';
            throw new WaybackApiError({
              code: status === 429 ? ERROR_CODES.RATE_LIMITED : ERROR_CODES.API_ERROR,
              message: status === 429
                ? `The Wayback Machine is rate limiting requests (HTTP 429). Try again ${when}.`
                : `The Wayback Machine is temporarily unavailable (HTTP 503). Try again ${when}.`,
              details: { status }
            });
          }

          // Not found - no retry needed
          if (status === 404) {
            throw new WaybackApiError({
              code: ERROR_CODES.NOT_FOUND,
              message: 'URL not found in Wayback Machine',
              details: { status }
            });
          }

          // Server error - retry with backoff
          if (status >= 500) {
            if (attempt < maxRetries - 1) {
              const waitTime = Math.pow(2, attempt) * 1000;
              console.error(`Server error (${status}). Retrying in ${waitTime}ms...`);
              await this.sleep(waitTime);
              continue;
            }
          }

          // Other HTTP errors
          throw new WaybackApiError({
            code: ERROR_CODES.API_ERROR,
            message: `HTTP error: ${status}`,
            details: { status }
          });
        }

        // Network or unknown errors - retry with backoff
        if (attempt < maxRetries - 1) {
          const waitTime = Math.pow(2, attempt) * 1000;
          console.error(`Request failed. Retrying in ${waitTime}ms...`);
          await this.sleep(waitTime);
          continue;
        }
      }
    }

    throw lastError || new Error('Unknown error occurred');
  }

  /**
   * Fetch with proper User-Agent header per Internet Archive requirements
   * See: https://archive.org/developers/bots.html
   */
  async fetch(url: string, options: RequestInit = {}): Promise<Response> {
    const response = await fetch(url, {
      ...options,
      headers: {
        // User-Agent format: ToolName/Version (description; contact)
        // Per IA requirements: include tool name, version, and purpose
        'User-Agent': 'wayback-mcp-server/1.1.1 (MCP Server for Claude; SEO research; https://github.com/seo-bandwagon/wayback-mcp-server)',
        'Accept': 'application/json, text/html, */*',
        ...options.headers
      }
    });

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new HttpError(
        response.status,
        response.statusText,
        this.parseRetryAfter(response.headers.get('retry-after')),
        response.status === 429 && /suspected abusive bot traffic/i.test(body)
      );
    }

    return response;
  }

  /**
   * Fetch JSON from an endpoint
   */
  async fetchJson<T>(url: string): Promise<T> {
    const response = await this.fetch(url);
    return response.json() as Promise<T>;
  }

  /**
   * Fetch text/HTML from an endpoint
   */
  async fetchText(url: string): Promise<string> {
    const response = await this.fetch(url);
    return response.text();
  }

  /**
   * Fetch text/HTML and return the final URL (after redirects)
   * Useful for detecting which timestamp Wayback Machine actually served
   */
  async fetchTextWithFinalUrl(url: string): Promise<{ text: string; finalUrl: string }> {
    const response = await this.fetch(url);
    return {
      text: await response.text(),
      finalUrl: response.url
    };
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
