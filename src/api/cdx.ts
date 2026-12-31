import type { WaybackClient } from './client.js';
import { CACHE_TTL } from '../cache/cache.js';
import { normalizeTimestamp, toDateDigits, dayNumber, daysBetween, formatTimestamp } from '../utils/date.js';
import type {
  SnapshotsQuery,
  SnapshotsResponse,
  Snapshot,
  ChangesTimelineQuery,
  ChangesTimelineResponse,
  ChangeEvent,
  ChangeFrequency,
  StatusFilter,
  SiteUrlsQuery,
  SiteUrlsResponse,
  SiteUrl
} from '../types/index.js';

export class CdxApi {
  private client: WaybackClient;

  constructor(client: WaybackClient) {
    this.client = client;
  }

  /**
   * Get all snapshots for a URL with filtering options
   */
  async getSnapshots(params: SnapshotsQuery): Promise<SnapshotsResponse> {
    const cache = this.client.getCache();
    const cacheKey = cache.generateKey('cdx', params);

    const cached = cache.get<SnapshotsResponse>(cacheKey);
    if (cached) return cached;

    const collapse = {
      none: undefined,
      daily: 'timestamp:8',
      monthly: 'timestamp:6',
      yearly: 'timestamp:4',
      digest: 'digest'
    }[params.collapse];

    const { rows, resumeKey } = await this.client.getCdx({
      url: params.url,
      fl: 'timestamp,original,mimetype,statuscode,digest,length',
      matchType: params.matchType,
      from: params.from && toDateDigits(params.from),
      to: params.to && toDateDigits(params.to),
      filter: this.statusFilter(params.statusFilter),
      collapse,
      showResumeKey: 'true',
      limit: String(params.limit)
    });

    const snapshots: Snapshot[] = rows.map(row => ({
      timestamp: row[0],
      formattedDate: formatTimestamp(row[0]),
      originalUrl: row[1],
      mimeType: row[2] || 'text/html',
      statusCode: parseInt(row[3], 10) || 200,
      digest: row[4] || '',
      length: parseInt(row[5], 10) || 0,
      waybackUrl: this.client.getSnapshotUrl(row[0], row[1]),
      rawUrl: this.client.getRawSnapshotUrl(row[0], row[1])
    }));

    const response: SnapshotsResponse = {
      url: params.url,
      totalSnapshots: snapshots.length,
      truncated: !!resumeKey,
      dateRange: {
        first: snapshots.length > 0 ? snapshots[0].formattedDate : '',
        last: snapshots.length > 0 ? snapshots[snapshots.length - 1].formattedDate : ''
      },
      snapshots
    };

    cache.set(cacheKey, response, CACHE_TTL.SNAPSHOTS);

    return response;
  }

  /**
   * Get the snapshot count for a URL (quick query)
   */
  async getSnapshotCount(url: string): Promise<number> {
    const { rows } = await this.client.getCdx({ url, fl: 'timestamp', filter: 'statuscode:200' });
    return rows.length;
  }

  /**
   * Find the good capture closest to a date, or the latest one when no date is given
   */
  async findCapture(url: string, target?: string): Promise<{ timestamp: string; originalUrl: string } | null> {
    const timestamp = target && normalizeTimestamp(target);
    const cache = this.client.getCache();
    const cacheKey = cache.generateKey('capture', { url, timestamp });
    const cached = cache.get<{ timestamp: string; originalUrl: string }>(cacheKey);
    if (cached) return cached;

    const { rows } = await this.client.getCdx({
      url,
      fl: 'timestamp,original,statuscode',
      filter: 'statuscode:200',
      ...(timestamp ? { closest: timestamp, sort: 'closest', limit: '1' } : { limit: '-1' })
    });
    if (rows.length === 0) return null;

    const capture = { timestamp: rows[0][0], originalUrl: rows[0][1] };
    cache.set(cacheKey, capture, CACHE_TTL.CDX_QUERIES);
    return capture;
  }

  private statusFilter(status: StatusFilter): string | undefined {
    return status === 'all' ? undefined : `statuscode:${status.replace('xx', '..')}`;
  }

  /**
   * Get a timeline of content changes based on digest changes
   */
  async getChangesTimeline(params: ChangesTimelineQuery): Promise<ChangesTimelineResponse> {
    const cache = this.client.getCache();
    const cacheKey = cache.generateKey('timeline', params);

    const cached = cache.get<ChangesTimelineResponse>(cacheKey);
    if (cached) return cached;

    // One capture per day or month
    const snapshots = await this.getSnapshots({
      url: params.url,
      from: params.from,
      to: params.to,
      matchType: 'exact',
      statusFilter: '200',
      collapse: params.granularity === 'monthly' ? 'monthly' : 'daily',
      limit: 1000
    });

    // Detect changes by comparing consecutive digest values
    const changeEvents: ChangeEvent[] = [];
    let previousSnapshot: Snapshot | null = null;

    const compared = params.granularity === 'weekly'
      ? this.firstOfEachWeek(snapshots.snapshots)
      : snapshots.snapshots;

    for (const snapshot of compared) {
      if (previousSnapshot && previousSnapshot.digest !== snapshot.digest) {
        const daysDiff = daysBetween(previousSnapshot.timestamp, snapshot.timestamp);

        changeEvents.push({
          timestamp: snapshot.timestamp,
          formattedDate: snapshot.formattedDate,
          previousTimestamp: previousSnapshot.timestamp,
          daysSincePrevious: daysDiff,
          changeType: 'content',
          digestBefore: previousSnapshot.digest,
          digestAfter: snapshot.digest,
          waybackUrl: snapshot.waybackUrl
        });
      }
      previousSnapshot = snapshot;
    }

    // Calculate summary statistics
    const avgDays = changeEvents.length > 0
      ? changeEvents.reduce((sum, e) => sum + e.daysSincePrevious, 0) / changeEvents.length
      : 0;

    const response: ChangesTimelineResponse = {
      url: params.url,
      dateRange: {
        from: snapshots.dateRange.first,
        to: snapshots.dateRange.last
      },
      totalSnapshots: snapshots.totalSnapshots,
      truncated: snapshots.truncated,
      totalChanges: changeEvents.length,
      changeEvents,
      summary: {
        averageTimeBetweenChanges: this.formatDaysToHuman(avgDays),
        mostActiveMonth: this.findMostActiveMonth(changeEvents),
        changeFrequency: this.calculateFrequency(avgDays)
      }
    };

    cache.set(cacheKey, response, CACHE_TTL.CDX_QUERIES);

    return response;
  }

  private firstOfEachWeek(snapshots: Snapshot[]): Snapshot[] {
    const weeks = new Map<number, Snapshot>();
    for (const snapshot of snapshots) {
      // Day 0 (1970-01-01) was a Thursday; +3 starts weeks on Monday
      const week = Math.floor((dayNumber(snapshot.timestamp) + 3) / 7);
      if (!weeks.has(week)) weeks.set(week, snapshot);
    }
    return [...weeks.values()];
  }

  private formatDaysToHuman(days: number): string {
    if (days < 1) return 'less than a day';
    if (days < 7) return `${Math.round(days)} days`;
    if (days < 30) return `${Math.round(days / 7)} weeks`;
    if (days < 365) return `${Math.round(days / 30)} months`;
    return `${Math.round(days / 365)} years`;
  }

  private findMostActiveMonth(events: ChangeEvent[]): string {
    if (events.length === 0) return 'N/A';

    const monthCounts: Record<string, number> = {};
    for (const event of events) {
      const month = event.timestamp.slice(0, 6);
      monthCounts[month] = (monthCounts[month] || 0) + 1;
    }

    let maxMonth = '';
    let maxCount = 0;
    for (const [month, count] of Object.entries(monthCounts)) {
      if (count > maxCount) {
        maxMonth = month;
        maxCount = count;
      }
    }

    // Format YYYYMM to YYYY-MM
    return `${maxMonth.slice(0, 4)}-${maxMonth.slice(4, 6)}`;
  }

  private calculateFrequency(avgDays: number): ChangeFrequency {
    if (avgDays < 7) return 'very_frequent';
    if (avgDays < 30) return 'frequent';
    if (avgDays < 90) return 'moderate';
    if (avgDays < 180) return 'infrequent';
    return 'rare';
  }

  /**
   * Get all unique URLs archived for a domain or URL prefix
   */
  async getSiteUrls(params: SiteUrlsQuery): Promise<SiteUrlsResponse> {
    const cache = this.client.getCache();
    const cacheKey = cache.generateKey('site-urls', params);

    const cached = cache.get<SiteUrlsResponse>(cacheKey);
    if (cached) return cached;

    // Normalize URL - strip protocol
    const normalizedUrl = this.normalizeUrlForCdx(params.url);

    // Newest and most-captured can only be sorted with counts
    const countCaptures = params.includeCaptureCounts ||
      params.sortBy === 'newest' || params.sortBy === 'captures';

    const filters = [
      this.statusFilter(params.statusFilter),
      params.mimeTypeFilter && `mimetype:${params.mimeTypeFilter}`
    ].filter((f): f is string => !!f);

    const { rows, resumeKey } = await this.client.getCdx({
      url: normalizedUrl,
      fl: 'original,timestamp,statuscode,mimetype,digest',
      matchType: params.matchType,
      from: params.from && toDateDigits(params.from),
      to: params.to && toDateDigits(params.to),
      filter: filters,
      // One row per URL, unless captures are being counted
      collapse: countCaptures ? undefined : 'urlkey',
      showResumeKey: 'true',
      resumeKey: params.resumeKey,
      limit: String(countCaptures ? Math.min(params.limit * 10, 100000) : params.limit)
    });

    const found: SiteUrl[] = countCaptures
      ? this.aggregateByUrl(rows)
      : rows.map(row => ({
          url: row[0],
          firstCapture: row[1],
          statusCode: row[2] || '200',
          mimeType: row[3] || 'text/html'
        }));

    const { urls, subdomains, cut } = this.arrangeUrls(found, params);
    const truncated = !!resumeKey || cut;

    const response: SiteUrlsResponse = {
      url: params.url,
      matchType: params.matchType,
      dateRange: {
        from: params.from || '',
        to: params.to || '',
        specified: !!(params.from || params.to)
      },
      ...this.describeUrls(urls),
      subdomains,
      totalCaptures: countCaptures ? rows.length : undefined,
      truncated,
      // After counting, the key continues past rows whose URLs were cut from this result
      resumeKey: countCaptures ? undefined : resumeKey,
      note: truncated && countCaptures
        ? `Incomplete: captures were counted in the first ${rows.length} index rows, so URLs are missing and some counts may be too low. ` +
          'Narrow the search with a path prefix or dates, or leave out capture counts to page through every URL.'
        : undefined
    };

    cache.set(cacheKey, response, CACHE_TTL.CDX_QUERIES);

    return response;
  }

  /** Put a site's URLs, given in alphabetical order, into the order and number asked for */
  arrangeUrls(found: SiteUrl[], params: SiteUrlsQuery): { urls: SiteUrl[]; subdomains: string[]; cut: boolean } {
    const site = this.normalizeUrlForCdx(params.url);
    const subdomains = params.matchType === 'domain' ? this.extractSubdomains(found.map(u => u.url), site) : [];

    let urls = [...found];
    if (params.matchType === 'domain' && !params.includeSubdomains) {
      const baseDomain = this.hostOf(site).replace(/^www\./, '');
      urls = urls.filter(u => this.hostOf(u.url).replace(/^www\./, '') === baseDomain);
    }

    switch (params.sortBy) {
      case 'oldest':
        urls.sort((a, b) => a.firstCapture.localeCompare(b.firstCapture));
        break;
      case 'newest':
        urls.sort((a, b) => b.lastCapture!.localeCompare(a.lastCapture!));
        break;
      case 'captures':
        urls.sort((a, b) => b.captureCount! - a.captureCount!);
        break;
    }
    return { urls: urls.slice(0, params.limit), subdomains, cut: urls.length > params.limit };
  }

  describeUrls(urls: SiteUrl[]): Pick<SiteUrlsResponse, 'totalUrls' | 'urls' | 'pathStructure' | 'mimeTypeSummary'> {
    return {
      totalUrls: urls.length,
      urls,
      pathStructure: this.analyzePathStructure(urls.map(u => u.url)),
      mimeTypeSummary: this.summarizeMimeTypes(urls)
    };
  }

  /**
   * Normalize URL for CDX API (strip protocol)
   */
  private normalizeUrlForCdx(url: string): string {
    let normalized = url.replace(/^https?:\/\//, '');
    normalized = normalized.replace(/\/$/, '');
    return normalized;
  }

  private hostOf(url: string): string {
    try {
      return new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`).hostname;
    } catch {
      return '';
    }
  }

  /**
   * Aggregate CDX rows by URL to get capture counts
   */
  private aggregateByUrl(rows: string[][]): SiteUrl[] {
    interface UrlAggregation {
      timestamps: string[];
      statusCode: string;
      mimeType: string;
    }

    const urlMap = new Map<string, UrlAggregation>();

    for (const row of rows) {
      const [original, timestamp, statuscode, mimetype] = row;
      if (!urlMap.has(original)) {
        urlMap.set(original, {
          timestamps: [],
          statusCode: statuscode || '200',
          mimeType: mimetype || 'text/html'
        });
      }
      urlMap.get(original)!.timestamps.push(timestamp);
    }

    const urls: SiteUrl[] = [];

    for (const [url, agg] of urlMap) {
      agg.timestamps.sort();
      urls.push({
        url,
        firstCapture: agg.timestamps[0],
        lastCapture: agg.timestamps[agg.timestamps.length - 1],
        captureCount: agg.timestamps.length,
        statusCode: agg.statusCode,
        mimeType: agg.mimeType
      });
    }

    return urls;
  }

  /**
   * Extract unique subdomains from URLs
   */
  private extractSubdomains(urls: string[], baseDomain: string): string[] {
    const subdomains = new Set<string>();
    const normalizedBase = baseDomain.replace(/^www\./, '');

    for (const urlStr of urls) {
      try {
        const url = new URL(urlStr.startsWith('http') ? urlStr : `https://${urlStr}`);
        const host = url.hostname;

        if (host === normalizedBase) {
          continue; // Root domain
        }

        if (host.endsWith('.' + normalizedBase)) {
          const subdomain = host.slice(0, -(normalizedBase.length + 1));
          // Handle nested subdomains (e.g., "a.b" from "a.b.example.com")
          const parts = subdomain.split('.');
          subdomains.add(parts[parts.length - 1]); // Add the immediate subdomain
        }
      } catch {
        // Skip invalid URLs
      }
    }

    return Array.from(subdomains).sort();
  }

  /**
   * Analyze path structure from URLs
   */
  private analyzePathStructure(urls: string[]): Record<string, number> {
    const structure: Record<string, number> = {};

    for (const urlStr of urls) {
      try {
        const url = new URL(urlStr.startsWith('http') ? urlStr : `https://${urlStr}`);
        const pathParts = url.pathname.split('/').filter(Boolean);
        const topPath = pathParts.length > 0 ? `/${pathParts[0]}/` : '/';
        structure[topPath] = (structure[topPath] || 0) + 1;
      } catch {
        structure['/'] = (structure['/'] || 0) + 1;
      }
    }

    // Sort by count descending
    const sorted = Object.entries(structure)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 20); // Top 20 paths

    return Object.fromEntries(sorted);
  }

  /**
   * Summarize MIME types from URLs
   */
  private summarizeMimeTypes(urls: SiteUrl[]): Record<string, number> {
    const summary: Record<string, number> = {};

    for (const url of urls) {
      const mimeType = url.mimeType || 'unknown';
      summary[mimeType] = (summary[mimeType] || 0) + 1;
    }

    // Sort by count descending
    const sorted = Object.entries(summary)
      .sort((a, b) => b[1] - a[1]);

    return Object.fromEntries(sorted);
  }
}
