import type { WaybackClient } from './client.js';
import { CdxApi } from './cdx.js';
import { CommonCrawl, type SiteRow } from './commoncrawl.js';
import { isNotServing } from './snapshots.js';
import { toDateDigits } from '../utils/date.js';
import { formatError } from '../utils/errors.js';
import { siteKeys, surtKey } from '../utils/surt.js';
import { WaybackApiError, ERROR_CODES } from '../types/index.js';
import type { SiteUrl, SiteUrlsQuery, SiteUrlsResponse, SiteUrlsSource } from '../types/index.js';

const invalid = (message: string) => new WaybackApiError({ code: ERROR_CODES.INVALID_INPUT, message });
const join = (...notes: (string | false | undefined)[]) => notes.filter(Boolean).join(' ') || undefined;

/**
 * Types such as text/html, image/.* or text/html|application/pdf. The Wayback Machine takes any regular
 * expression; run here, one could hang on a type that a crawled site made up.
 */
function mimeMatcher(filter: string): (mime: string) => boolean {
  const types = filter.split('|').map(type => type.split('.*'));
  if (types.some(parts => parts.length > 2 || parts.some(part => !/^[\w.+/-]*$/.test(part)))) {
    throw invalid(`Common Crawl's list can be filtered by types such as text/html, image/.* or text/html|application/pdf, not by ${filter}`);
  }
  return mime => types.some(([start, end]) => end === undefined
    ? mime === start
    : mime.length >= start.length + end.length && mime.startsWith(start) && mime.endsWith(end));
}

/** The URLs of a site: from the Wayback Machine, from Common Crawl, or from both */
export class SiteUrlsApi {
  private readonly cdxApi: CdxApi;
  private readonly commonCrawl: CommonCrawl;

  constructor(client: WaybackClient) {
    this.cdxApi = new CdxApi(client);
    this.commonCrawl = new CommonCrawl(client);
  }

  async getSiteUrls({ source, ...params }: SiteUrlsQuery & { source: SiteUrlsSource }): Promise<SiteUrlsResponse> {
    if (params.resumeKey && (source === 'commoncrawl' || source === 'both')) {
      throw invalid('resumeKey continues a list of the Wayback Machine. Set source to "wayback" to use it.');
    }
    if (source === 'commoncrawl') return this.fromCommonCrawl(params);

    let wayback: SiteUrlsResponse;
    try {
      wayback = { ...await this.cdxApi.getSiteUrls(params), source: 'wayback' };
    } catch (error) {
      if (source === 'wayback' || params.resumeKey || !isNotServing(error)) throw error;
      return this.insteadOfWayback(params, formatError(error).error);
    }
    return source === 'both' ? this.withCommonCrawl(params, wayback) : wayback;
  }

  private async insteadOfWayback(params: SiteUrlsQuery, refusal: ReturnType<typeof formatError>['error']): Promise<SiteUrlsResponse> {
    try {
      const list = await this.fromCommonCrawl(params);
      const refused = refusal.code === ERROR_CODES.BLOCKED || refusal.code === ERROR_CODES.RATE_LIMITED;
      return { ...list, note: join(`The Internet Archive ${refused ? 'refused this lookup' : 'did not answer'}, so this is Common Crawl's list.`, list.note) };
    } catch (error) {
      const { code, message, details } = formatError(error).error;
      throw new WaybackApiError({
        ...refusal,
        message: `${refusal.message.replace(/\.?$/, '.')} ${message}`,
        details: { ...refusal.details, commonCrawl: { code, ...details } }
      });
    }
  }

  /** Wayback's list, followed by the URLs only Common Crawl has. The limit holds for each part. */
  private async withCommonCrawl(params: SiteUrlsQuery, wayback: SiteUrlsResponse): Promise<SiteUrlsResponse> {
    const known = new Set(wayback.urls.map(u => surtKey(u.url)));
    let list: SiteUrlsResponse;
    try {
      list = await this.fromCommonCrawl(params, known);
    } catch (error) {
      return { ...wayback, note: join(wayback.note, `Common Crawl could not be added: ${formatError(error).error.message}`) };
    }
    const urls = [...wayback.urls, ...list.urls.map(u => ({ ...u, source: 'commoncrawl' as const }))];
    return {
      ...wayback,
      ...this.cdxApi.describeUrls(urls),
      subdomains: [...new Set([...wayback.subdomains, ...list.subdomains])].sort(),
      source: 'both',
      onlyInCommonCrawl: list.urls.length,
      crawls: list.crawls,
      truncated: wayback.truncated || list.truncated,
      note: join(wayback.note, wayback.truncated && 'The Wayback list is incomplete, so some URLs shown as only in Common Crawl may be in the Wayback Machine too.', list.note)
    };
  }

  private async fromCommonCrawl(params: SiteUrlsQuery, except?: Set<string | null>): Promise<SiteUrlsResponse> {
    const range = siteKeys(params.url, params.matchType);
    if (!range) throw invalid(`Common Crawl cannot look up the address ${params.url}`);
    const from = params.from && toDateDigits(params.from);
    const to = params.to && toDateDigits(params.to);
    const wanted = this.filter(params, from, to);

    const site = await this.commonCrawl.listSite(range, from, to);
    const byKey = new Map<string, SiteRow[]>();
    for (const row of site.rows) {
      if (!wanted(row) || except?.has(row.key)) continue;
      const rows = byKey.get(row.key);
      if (rows) rows.push(row);
      else byKey.set(row.key, [row]);
    }

    const counted = params.includeCaptureCounts || params.sortBy === 'newest' || params.sortBy === 'captures';
    const urls = [...byKey].sort(([a], [b]) => a < b ? -1 : 1).map(([, rows]): SiteUrl => {
      rows.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
      const [first] = rows;
      return {
        url: first.url,
        firstCapture: first.timestamp,
        ...(counted && { lastCapture: rows.at(-1)!.timestamp, captureCount: rows.length }),
        statusCode: first.status,
        mimeType: first.mime
      };
    });
    const { urls: listed, subdomains, cut } = this.cdxApi.arrangeUrls(urls, params);

    const { read, available, failed } = site.crawls;
    return {
      url: params.url,
      matchType: params.matchType,
      dateRange: { from: params.from || '', to: params.to || '', specified: !!(params.from || params.to) },
      ...this.cdxApi.describeUrls(listed),
      subdomains,
      source: 'commoncrawl',
      crawls: site.crawls,
      truncated: cut || site.tooLarge,
      note: join(
        site.tooLarge && 'The site is too large for Common Crawl\'s part to be complete. Narrow it with a path and matchType "prefix".',
        cut && `Common Crawl's part is cut at the limit of ${params.limit}.`,
        failed && `These crawls did not answer: ${failed.join(', ')}.`,
        read.length + (failed?.length ?? 0) < available &&
          `Common Crawl: ${read.length} of ${available} crawls read, spread over the years, so more URLs may exist. The same lookup again reads further ones.`
      )
    };
  }

  /** The filters the Wayback Machine's index applies itself */
  private filter({ statusFilter, mimeTypeFilter }: SiteUrlsQuery, from = '', to?: string): (row: SiteRow) => boolean {
    const isType = mimeTypeFilter ? mimeMatcher(mimeTypeFilter) : () => true;
    const status = statusFilter === 'all' ? '' : statusFilter.replace('xx', '');
    return row => row.status.startsWith(status) && isType(row.mime) &&
      row.timestamp >= from && (!to || row.timestamp.slice(0, to.length) <= to);
  }
}
