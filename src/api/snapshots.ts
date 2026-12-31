import type { WaybackClient } from './client.js';
import { CACHE_TTL } from '../cache/cache.js';
import { CommonCrawl } from './commoncrawl.js';
import { daysBetween, formatTimestamp, normalizeTimestamp } from '../utils/date.js';
import { formatError } from '../utils/errors.js';
import { parseHtml, truncateText } from '../utils/html-parser.js';
import { WaybackApiError, ERROR_CODES } from '../types/index.js';
import type {
  SnapshotContentQuery,
  SnapshotContentResponse,
  SnapshotMetadata,
  ParsedContent,
  PageOrigin,
  Page,
  PageSource,
  WaybackError
} from '../types/index.js';

export interface PagesRead {
  pages: Page[];
  /** Why the Internet Archive was not used, when Common Crawl stepped in for it */
  refusal?: { code: string; message: string };
}

/** Whether the Internet Archive is not serving pages, as opposed to not having this one */
export function isNotServing(error: unknown): boolean {
  if (!(error instanceof WaybackApiError)) return error instanceof TypeError;  // fetch() could not connect
  if (error.code === ERROR_CODES.API_ERROR) return Number(error.details?.status) >= 500;
  return error.code === ERROR_CODES.BLOCKED || error.code === ERROR_CODES.RATE_LIMITED || error.code === ERROR_CODES.TIMEOUT;
}

export class SnapshotsApi {
  private client: WaybackClient;
  private commonCrawl: CommonCrawl;

  constructor(client: WaybackClient) {
    this.client = client;
    this.commonCrawl = new CommonCrawl(client);
  }

  /**
   * Read the captures of a page closest to one or more dates. All of them come from the same
   * archive: two crawlers can be shown different pages, which would look like a change.
   * `locate` finds the Wayback captures to read, where those are not simply the dates.
   */
  async read(url: string, source: PageSource, dates: string[], locate?: () => Promise<string[]>): Promise<PagesRead> {
    let refusal: PagesRead['refusal'];

    if (source !== 'commoncrawl') {
      try {
        const pages: Page[] = [];
        for (const timestamp of locate ? await locate() : dates) pages.push(await this.getWaybackPage(url, timestamp));
        return { pages };
      } catch (error) {
        if (source === 'auto' && error instanceof WaybackApiError && error.code === ERROR_CODES.NOT_FOUND) {
          throw new WaybackApiError({ ...error, message: `${error.message}. To look in Common Crawl, set source to "commoncrawl".` });
        }
        if (source === 'wayback' || !isNotServing(error)) throw error;
        refusal = formatError(error).error;
      }
    }

    try {
      const pages: Page[] = [];
      for (const date of dates) {
        pages.push({ ...await this.commonCrawl.findPage(url, normalizeTimestamp(date)), source: 'commoncrawl' });
      }
      // When a crawl fails for one date and answers for the next, the earlier date can get the later copy
      if (dates.length === 2 && normalizeTimestamp(dates[0]) <= normalizeTimestamp(dates[1]) && pages[0].timestamp > pages[1].timestamp) {
        throw new WaybackApiError({
          code: ERROR_CODES.API_ERROR,
          message: 'A Common Crawl index did not answer for one of the dates, so the copies found are in the wrong order to compare. Try again.',
          details: { found: pages.map(p => p.timestamp) }
        });
      }
      return { pages, refusal };
    } catch (error) {
      if (!refusal) throw error;
      const { code, message, details } = formatError(error).error;
      throw new WaybackApiError({
        ...refusal,
        message: `${refusal.message.replace(/\.?$/, '.')} ${message}`,
        details: { ...(refusal as WaybackError).details, commonCrawl: { code, ...details } }
      });
    }
  }

  /** How far a page is from the date asked for and, for Common Crawl, which copy it is */
  origin(url: string, page: Page, date?: string): PageOrigin {
    const distance = date ? { daysFromRequested: daysBetween(normalizeTimestamp(date), page.timestamp) } : {};
    if (page.source === 'wayback') return distance;
    return {
      crawl: page.crawl,
      ...distance,
      ...(date && { waybackBrowserUrl: this.client.getSnapshotUrl(normalizeTimestamp(date), url) }),
      ...(page.truncated && { truncated: true })
    };
  }

  /** Say in words where pages came from, and why. Undefined for Wayback pages. */
  originNote({ pages, refusal }: PagesRead, dates: string[]): string | undefined {
    if (pages[0].source === 'wayback') return undefined;
    const what = pages.length > 1 ? 'both versions are Common Crawl\'s copies' : 'this is Common Crawl\'s copy';
    const refused = refusal && (refusal.code === ERROR_CODES.BLOCKED || refusal.code === ERROR_CODES.RATE_LIMITED);
    const skipped = [...new Set(pages.flatMap(p => p.skippedCrawls ?? []))];
    const days = dates.map((date, i) => daysBetween(normalizeTimestamp(date), pages[i].timestamp));
    const distance = days.length > 0
      ? `, ${days.join(' and ')} ${days.length === 1 && days[0] === 1 ? 'day' : 'days'} from the ${days.length > 1 ? 'dates' : 'date'} requested`
      : '';
    return (refusal ? `The Internet Archive ${refused ? 'refused this page' : 'did not answer'}, so ${what}` : what[0].toUpperCase() + what.slice(1)) +
      `${distance}.` +
      (pages.some(p => p.truncated) ? ' Common Crawl\'s copy is cut off.' : '') +
      (skipped.length > 0 ? ` A closer crawl did not answer (${skipped.join(', ')}), so there may be a closer copy.` : '');
  }

  /**
   * Fetch a page from the Wayback Machine. Captures never change, so every tool shares one cached copy.
   */
  private async getWaybackPage(url: string, requested: string): Promise<Page> {
    const timestamp = normalizeTimestamp(requested);
    const cache = this.client.getCache();
    const cacheKey = cache.generateKey('page', { url, timestamp });
    const cached = cache.get<Page>(cacheKey);
    if (cached) return { ...cached, source: 'wayback' };  // copies cached before there were two archives do not say

    let reply: { text: string; finalUrl: string };
    try {
      reply = await this.client.get(this.client.getRawSnapshotUrl(timestamp, url), 'content');
    } catch (error) {
      if (error instanceof WaybackApiError && error.code === ERROR_CODES.NOT_FOUND) {
        throw new WaybackApiError({
          code: ERROR_CODES.NOT_FOUND,
          message: `Snapshot not found for ${url} at ${timestamp}`
        });
      }
      throw error;
    }

    // Wayback redirects to the closest capture: /web/{timestamp}id_/{url} or /web/{timestamp}/{url}
    const served = reply.finalUrl.match(/\/web\/(\d{14})(?:id_)?\//);
    const page: Page = { html: reply.text, timestamp: served ? served[1] : timestamp, source: 'wayback' };
    cache.set(cacheKey, page, CACHE_TTL.PAGE);
    return page;
  }

  /**
   * Fetch the content of a specific snapshot
   */
  async getSnapshotContent(params: SnapshotContentQuery): Promise<SnapshotContentResponse> {
    const dates = [params.timestamp];
    const read = await this.read(params.url, params.source, dates);
    const [page] = read.pages;
    const { html, timestamp } = page;

    const response: SnapshotContentResponse = {
      url: params.url,
      timestamp,
      formattedDate: formatTimestamp(timestamp),
      source: page.source,
      ...(page.source === 'wayback' && { waybackUrl: this.client.getSnapshotUrl(timestamp, params.url) }),
      ...this.origin(params.url, page, params.timestamp),
      statusCode: 200,
      contentLength: html.length
    };

    if (params.extractMetadata) {
      const parsed = parseHtml(html, params.url);
      response.metadata = this.extractMetadata(parsed);
      response.textContent = truncateText(parsed.textContent, params.maxContentLength);
    }

    // Add note if timestamp differs from requested
    const note = this.originNote(read, dates);
    if (note) response.note = note;
    if (timestamp !== normalizeTimestamp(params.timestamp)) {
      response.requestedTimestamp = params.timestamp;
      response.note ??= `Closest snapshot found. Requested: ${params.timestamp}, Actual: ${timestamp}`;
    }

    if (params.includeRawHtml) {
      response.rawHtml = html;
    }

    return response;
  }

  /**
   * Extract SEO-relevant metadata from parsed content
   */
  private extractMetadata(parsed: ParsedContent): SnapshotMetadata {
    const internalLinks = parsed.links.filter(l => !l.isExternal).length;
    const externalLinks = parsed.links.filter(l => l.isExternal).length;

    return {
      title: parsed.title,
      metaDescription: parsed.metaDescription,
      metaKeywords: parsed.metaKeywords,
      canonicalUrl: parsed.canonicalUrl,
      ogTitle: parsed.ogTitle,
      ogDescription: parsed.ogDescription,
      h1: parsed.h1,
      h2: parsed.h2,
      robots: parsed.robots,
      wordCount: parsed.wordCount,
      linkCount: {
        internal: internalLinks,
        external: externalLinks
      }
    };
  }
}
