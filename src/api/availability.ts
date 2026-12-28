import type { WaybackClient } from './client.js';
import { CdxApi } from './cdx.js';
import { CACHE_TTL } from '../cache/cache.js';
import { normalizeTimestamp, formatTimestamp } from '../utils/date.js';
import { formatError } from '../utils/errors.js';
import type { AvailabilityQuery, AvailabilityResponse } from '../types/index.js';
import { WaybackApiError, ERROR_CODES } from '../types/index.js';

// After the service fails, how long to use only the index
const SERVICE_DOWN_MS = 5 * 60 * 1000;

interface WaybackAvailabilityApiResponse {
  archived_snapshots?: {
    closest?: {
      available: boolean;
      url: string;
      timestamp: string;
      status: string;
    };
  };
}

export class AvailabilityApi {
  private client: WaybackClient;
  private cdxApi: CdxApi;
  private serviceDownUntil = 0;

  constructor(client: WaybackClient) {
    this.client = client;
    this.cdxApi = new CdxApi(client);
  }

  /**
   * Check if a URL is archived in the Wayback Machine
   */
  async checkAvailability(params: AvailabilityQuery): Promise<AvailabilityResponse> {
    // First, check the primary URL
    const response = await this.checkOne(params.url, params.timestamp);

    // If not found and checkWwwVariant is enabled (default: true), try alternate
    if (!response.isArchived && params.checkWwwVariant) {
      const alternateUrl = this.getWwwVariant(params.url);
      if (alternateUrl) {
        const alternateResult = await this.checkOne(alternateUrl, params.timestamp);
        if (alternateResult.isArchived) {
          // Return result with original URL but indicate which variant was found
          return {
            ...alternateResult,
            url: params.url,
            archiveOrgUrl: response.archiveOrgUrl,
            checkedVariant: alternateUrl
          };
        }
      }
    }

    return response;
  }

  /**
   * Check availability for multiple URLs. A URL that could not be checked gets
   * its error, which is not the same as "not archived".
   */
  async checkBulkAvailability(
    urls: string[],
    timestamp: string | undefined,
    checkWwwVariant: boolean
  ): Promise<Map<string, AvailabilityResponse | { error: string }>> {
    const results = new Map<string, AvailabilityResponse | { error: string }>();
    let stopped: string | undefined;

    for (const url of urls) {
      if (stopped) {
        results.set(url, { error: `Not checked: ${stopped}` });
        continue;
      }
      try {
        results.set(url, await this.checkAvailability({ url, timestamp, checkWwwVariant }));
      } catch (error) {
        const { message } = formatError(error).error;
        results.set(url, { error: message });
        // Stop when the rest would be refused too. A block on the index alone still
        // leaves the availability service, and the pause keeps the index quiet.
        if (error instanceof WaybackApiError && (error.code === ERROR_CODES.RATE_LIMITED ||
            (error.code === ERROR_CODES.BLOCKED && error.details?.endpoint === 'availability'))) {
          stopped = message;
        }
      }
    }

    return results;
  }

  /**
   * Check a single URL (no www variant checking)
   */
  private async checkOne(url: string, timestamp?: string): Promise<AvailabilityResponse> {
    const target = timestamp ? normalizeTimestamp(timestamp) : undefined;
    const cache = this.client.getCache();
    const cacheKey = cache.generateKey('availability', { url, timestamp: target });
    const cached = cache.get<AvailabilityResponse>(cacheKey);
    if (cached) return cached;

    const apiUrl = new URL(this.client.AVAILABILITY_API);
    apiUrl.searchParams.set('url', url);
    if (target) apiUrl.searchParams.set('timestamp', target);

    const response: AvailabilityResponse = {
      url,
      isArchived: false,
      archiveOrgUrl: `https://web.archive.org/web/*/${url}`
    };

    const closest = await this.askService(apiUrl.toString());
    if (closest?.available) {
      response.isArchived = true;
      response.closestSnapshot = {
        url: closest.url,
        timestamp: closest.timestamp,
        formattedDate: formatTimestamp(closest.timestamp),
        status: closest.status
      };
    } else {
      // The service misses some older sites, and is down at times, so ask the index too
      const capture = await this.cdxApi.findCapture(url, target);
      if (capture) {
        response.isArchived = true;
        response.closestSnapshot = {
          url: this.client.getSnapshotUrl(capture.timestamp, capture.originalUrl),
          timestamp: capture.timestamp,
          formattedDate: formatTimestamp(capture.timestamp),
          status: '200'
        };
      }
    }

    cache.set(cacheKey, response, CACHE_TTL.AVAILABILITY);

    return response;
  }

  /**
   * Ask the Availability API. Returns nothing when it knows no capture or is out of order.
   */
  private async askService(url: string) {
    if (Date.now() < this.serviceDownUntil) return undefined;
    try {
      const { text } = await this.client.get(url, 'availability');
      return (JSON.parse(text) as WaybackAvailabilityApiResponse).archived_snapshots?.closest;
    } catch (error) {
      const refused = error instanceof WaybackApiError &&
        (error.code === ERROR_CODES.BLOCKED || error.code === ERROR_CODES.RATE_LIMITED);
      if (refused) throw error;
      this.serviceDownUntil = Date.now() + SERVICE_DOWN_MS;
      return undefined;
    }
  }

  /**
   * Get the www variant of a URL (add or remove www prefix)
   */
  private getWwwVariant(url: string): string | null {
    try {
      const parsed = new URL(/^https?:\/\//i.test(url) ? url : `http://${url}`);
      parsed.hostname = parsed.hostname.startsWith('www.')
        ? parsed.hostname.slice(4)
        : `www.${parsed.hostname}`;
      return parsed.toString();
    } catch {
      return null;
    }
  }
}
