import type { WaybackClient } from './client.js';
import { CACHE_TTL } from '../cache/cache.js';
import { formatTimestamp, normalizeTimestamp } from '../utils/date.js';
import { parseHtml, truncateText } from '../utils/html-parser.js';
import { WaybackApiError, ERROR_CODES } from '../types/index.js';
import type {
  SnapshotContentQuery,
  SnapshotContentResponse,
  SnapshotMetadata,
  ParsedContent
} from '../types/index.js';

interface Page {
  html: string;
  timestamp: string;  // of the capture served, which can differ from the one asked for
}

export class SnapshotsApi {
  private client: WaybackClient;

  constructor(client: WaybackClient) {
    this.client = client;
  }

  /**
   * Fetch an archived page. Captures never change, so every tool shares one cached copy.
   */
  async getPage(url: string, requested: string): Promise<Page> {
    const timestamp = normalizeTimestamp(requested);
    const cache = this.client.getCache();
    const cacheKey = cache.generateKey('page', { url, timestamp });
    const cached = cache.get<Page>(cacheKey);
    if (cached) return cached;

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
    const page: Page = { html: reply.text, timestamp: served ? served[1] : timestamp };
    cache.set(cacheKey, page, CACHE_TTL.PAGE);
    return page;
  }

  /**
   * Fetch the content of a specific snapshot
   */
  async getSnapshotContent(params: SnapshotContentQuery): Promise<SnapshotContentResponse> {
    const { html, timestamp } = await this.getPage(params.url, params.timestamp);

    const response: SnapshotContentResponse = {
      url: params.url,
      timestamp,
      formattedDate: formatTimestamp(timestamp),
      waybackUrl: this.client.getSnapshotUrl(timestamp, params.url),
      statusCode: 200,
      contentLength: html.length
    };

    if (params.extractMetadata) {
      const parsed = parseHtml(html, params.url);
      response.metadata = this.extractMetadata(parsed);
      response.textContent = truncateText(parsed.textContent, params.maxContentLength);
    }

    // Add note if timestamp differs from requested
    if (timestamp !== normalizeTimestamp(params.timestamp)) {
      response.requestedTimestamp = params.timestamp;
      response.note = `Closest snapshot found. Requested: ${params.timestamp}, Actual: ${timestamp}`;
    }

    if (params.includeRawHtml) {
      response.rawHtml = html;
    }

    return response;
  }

  /**
   * Get parsed content for a snapshot, with the timestamp of the capture served
   */
  async getParsedContent(url: string, requested: string): Promise<ParsedContent & { timestamp: string }> {
    const { html, timestamp } = await this.getPage(url, requested);
    return { ...parseHtml(html, url), timestamp };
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
