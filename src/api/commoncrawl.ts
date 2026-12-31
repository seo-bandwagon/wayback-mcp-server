import { gunzipSync } from 'zlib';
import type { WaybackClient } from './client.js';
import { SHIPPED_CRAWLS, type Crawl } from './crawl-list.js';
import { CACHE_TTL } from '../cache/cache.js';
import { dayNumber, daysBetween, formatTimestamp } from '../utils/date.js';
import { surtKey, type KeyRange } from '../utils/surt.js';
import { readWarcRecord } from '../utils/warc.js';
import { WaybackApiError, ERROR_CODES } from '../types/index.js';
import type { CrawlsRead } from '../types/index.js';

const MAX_CRAWLS = 3;
// No new crawl is started after this long
const SEARCH_BUDGET_MS = 45 * 1000;

// A crawl's cluster.idx (about 150 MB) lists the first page of every index block, in order
const WINDOW_BYTES = 256 * 1024;
const PROBE_BYTES = 2 * 1024;
const MAX_BLOCK_BYTES = 10 * 1024 * 1024;
// A block holds 3000 captures. This many are read of one site in one crawl.
const MAX_SITE_BLOCKS = 5;
const MAX_RECORD_BYTES = 20 * 1024 * 1024;

/** A successful HTML capture in a crawl's index */
interface Row {
  timestamp: string;
  url: string;
  filename: string;
  offset: number;
  length: number;
}

/** Any capture of a site in a crawl's index */
export interface SiteRow {
  key: string;
  timestamp: string;
  url: string;
  status: string;
  mime: string;
}

interface SiteInCrawl {
  rows: SiteRow[];
  tooLarge: boolean;
}

export interface CrawlPage {
  html: string;
  timestamp: string;
  crawl: string;
  truncated: boolean;
  skippedCrawls?: string[];  // closer crawls that did not answer
}

interface Block {
  file: string;
  offset: number;
  length: number;
}

/** What is known of a cluster.idx: its size, and the entry found at each place looked at */
interface Probes {
  size: number;
  entries: Record<number, string>;
}

/** The last, the first, then always the middle of the widest gap, so that any number of them is spread out */
function spread<T>(items: T[]): T[] {
  const order = [...new Set([items.length - 1, 0])].filter(i => i in items);
  while (order.length < items.length) {
    const taken = [...order].sort((a, b) => a - b);
    let widest = 0;
    for (let i = 1; i < taken.length - 1; i++) {
      if (taken[i + 1] - taken[i] > taken[widest + 1] - taken[widest]) widest = i;
    }
    order.push(Math.floor((taken[widest] + taken[widest + 1]) / 2));
  }
  return order.map(i => items[i]);
}

/**
 * Common Crawl, a public archive separate from the Internet Archive. Pages are found through
 * the index files it publishes, because its lookup server refuses more than light use.
 */
export class CommonCrawl {
  constructor(private readonly client: WaybackClient) {}

  /** The copy of a page closest to a date, from the crawls closest to that date */
  async findPage(url: string, timestamp: string): Promise<CrawlPage> {
    const key = surtKey(url);
    if (!key) {
      throw new WaybackApiError({ code: ERROR_CODES.INVALID_INPUT, message: `Common Crawl cannot look up the address ${url}` });
    }

    const started = Date.now();
    const crawlsChecked: string[] = [];
    const crawlsFailed: { crawl: string; reason: string }[] = [];
    let failure: WaybackApiError | undefined;

    for (const { id } of await this.closestCrawls(timestamp)) {
      if (Date.now() - started > SEARCH_BUDGET_MS) break;
      try {
        const rows = await this.findRows(id, key);
        const row = rows.sort((a, b) => daysBetween(a.timestamp, timestamp) - daysBetween(b.timestamp, timestamp))[0];
        if (row) {
          const page = await this.readPage(id, row);
          return crawlsFailed.length > 0 ? { ...page, skippedCrawls: crawlsFailed.map(c => c.crawl) } : page;
        }
        crawlsChecked.push(id);
      } catch (error) {
        if (!(error instanceof WaybackApiError)) throw error;
        failure = error;
        crawlsFailed.push({ crawl: id, reason: error.message });
        if (this.client.getRateLimiter().pausedUntil('commoncrawl')) break;
      }
    }

    if (failure) {
      throw new WaybackApiError({
        code: failure.code,
        message: `Common Crawl could not be checked completely, so it may still hold this page. ${failure.message}.`,
        details: { crawlsChecked, crawlsFailed }
      });
    }
    throw new WaybackApiError({
      code: ERROR_CODES.NOT_FOUND,
      message: `Common Crawl holds no copy of ${url} in its crawls closest to ${formatTimestamp(timestamp)} (${crawlsChecked.join(', ')}).`,
      details: { crawlsChecked }
    });
  }

  /**
   * Every capture of a site, from crawls spread over the dates given. Reading stops after a while;
   * crawls read are remembered, so the same request again gets further.
   */
  async listSite(range: KeyRange, from = '', to?: string): Promise<SiteInCrawl & { crawls: CrawlsRead }> {
    const crawls = (await this.crawls())
      .filter(c => c.to >= from && (!to || c.from.slice(0, to.length) <= to))
      .sort((a, b) => a.from.localeCompare(b.from));
    if (crawls.length === 0) {
      throw new WaybackApiError({ code: ERROR_CODES.NOT_FOUND, message: 'Common Crawl has no crawl within these dates. Its crawls start in May 2013.' });
    }

    const cache = this.client.getCache();
    const started = Date.now();
    const read: string[] = [];
    const failed: string[] = [];
    const rows: SiteRow[] = [];
    let tooLarge = false;
    let failure: WaybackApiError | undefined;

    for (const { id } of spread(crawls)) {
      const cacheKey = cache.generateKey('crawl-site', { crawl: id, ...range });
      let site = cache.get<SiteInCrawl>(cacheKey);
      if (!site) {
        if (Date.now() - started > SEARCH_BUDGET_MS || this.client.getRateLimiter().pausedUntil('commoncrawl')) continue;
        try {
          site = await this.readSite(id, range);
          cache.set(cacheKey, site, CACHE_TTL.CRAWL_INDEX);
        } catch (error) {
          if (!(error instanceof WaybackApiError)) throw error;
          failure = error;
          failed.push(id);
          continue;
        }
      }
      read.push(id);
      for (const row of site.rows) rows.push(row);
      tooLarge ||= site.tooLarge;
    }

    if (read.length === 0) {
      const until = this.client.getRateLimiter().pausedUntil('commoncrawl');
      throw failure ?? this.client.crawlPausedError(until ?? Date.now());
    }
    return { rows, tooLarge, crawls: { read: read.sort(), available: crawls.length, ...(failed.length > 0 && { failed: failed.sort() }) } };
  }

  private async readSite(crawl: string, range: KeyRange): Promise<SiteInCrawl> {
    const { blocks, more } = await this.findBlocks(crawl, range, MAX_SITE_BLOCKS);
    const rows: SiteRow[] = [];
    for (const block of blocks) {
      for (const { key, timestamp, url, status, mime } of await this.readRows(crawl, block, range)) {
        rows.push({ key, timestamp, url: String(url), status: String(status), mime: String(mime ?? '') });
      }
    }
    return { rows, tooLarge: more };
  }

  private async closestCrawls(timestamp: string): Promise<Crawl[]> {
    const day = dayNumber(timestamp);
    const distance = (crawl: Crawl) => Math.max(0, dayNumber(crawl.from) - day, day - dayNumber(crawl.to));
    return [...await this.crawls()].sort((a, b) => distance(a) - distance(b)).slice(0, MAX_CRAWLS);
  }

  private async crawls(): Promise<Crawl[]> {
    const cache = this.client.getCache();
    const cached = cache.get<Crawl[]>('crawls');
    if (cached) return cached;

    const list = await this.client.getCrawlList();
    const crawls = (Array.isArray(list) ? list : [])
      .map(({ id, from, to }) => ({
        id: String(id),
        from: String(from).replace(/\D/g, '').slice(0, 14),
        to: String(to).replace(/\D/g, '').slice(0, 14)
      }))
      // Crawls before 2013 use an older file format
      .filter(c => /^CC-MAIN-20(1[3-9]|[2-9]\d)-\d\d$/.test(c.id) && c.from.length === 14 && c.to.length === 14);
    const result = crawls.length > 0 ? crawls : SHIPPED_CRAWLS;
    cache.set('crawls', result, CACHE_TTL.CRAWL_LIST);
    return result;
  }

  /** Every successful HTML capture of a page in one crawl. An empty answer is kept too. */
  private async findRows(crawl: string, key: string): Promise<Row[]> {
    const cache = this.client.getCache();
    const cacheKey = cache.generateKey('crawl-rows', { crawl, key });
    const cached = cache.get<Row[]>(cacheKey);
    if (cached) return cached;

    const rows: Row[] = [];
    const range = { from: `${key} `, until: `${key}!` };
    for (const block of (await this.findBlocks(crawl, range, 2)).blocks) {
      for (const { timestamp, url, status, mime, filename, offset, length, ...row } of await this.readRows(crawl, block, range)) {
        if (status !== '200' || !/html/i.test(`${mime} ${row['mime-detected']}`)) continue;
        rows.push({ timestamp, url, filename, offset: Number(offset), length: Number(length) });
      }
    }
    cache.set(cacheKey, rows, CACHE_TTL.CRAWL_INDEX);
    return rows;
  }

  /** The captures within a range of keys that one index block holds, with all the index says of them */
  private async readRows(crawl: string, { file, offset, length }: Block, { from, until }: KeyRange):
    Promise<({ key: string; timestamp: string } & Record<string, any>)[]> {
    const { bytes } = await this.client.getCrawlRange(`${this.indexPath(crawl)}${file}`, offset, offset + length - 1);
    try {
      return gunzipSync(bytes, { maxOutputLength: 50 * 1024 * 1024 }).toString('utf8').split('\n')
        .filter(line => line >= from && line < until)
        .map(line => {
          const [key, timestamp] = line.split(' ', 2);
          return { ...JSON.parse(line.slice(key.length + timestamp.length + 2)), key, timestamp };
        });
    } catch {
      throw new WaybackApiError({ code: ERROR_CODES.PARSE_ERROR, message: 'Common Crawl\'s index could not be read' });
    }
  }

  /**
   * The index blocks that can hold a range of keys: the last one starting before it, and those
   * starting within it, up to `max` in all. Binary search; places looked at are remembered,
   * because every search in a crawl starts with the same ones.
   */
  private async findBlocks(crawl: string, { from, until }: KeyRange, max: number): Promise<{ blocks: Block[]; more: boolean }> {
    const path = `${this.indexPath(crawl)}cluster.idx`;
    const cache = this.client.getCache();
    const cacheKey = cache.generateKey('crawl-probes', { crawl });
    const probes: Probes = cache.get<Probes>(cacheKey)
      ?? { size: (await this.client.getCrawlRange(path, 0, 0)).size, entries: {} };

    let low = 0;
    let high = probes.size;
    try {
      while (high - low > WINDOW_BYTES) {
        const middle = Math.floor((low + high) / 2);
        const entry = probes.entries[middle] ??= await this.entryAfter(path, middle, probes.size);
        if (entry < from) low = middle;
        else high = middle;
      }
    } finally {
      cache.set(cacheKey, probes, CACHE_TTL.CRAWL_INDEX);  // keep what was found, also when interrupted
    }

    let lines: string[];
    let first: number;
    let end: number;  // of the lines wanted
    for (let extra = PROBE_BYTES; ; extra *= 4) {
      const stop = Math.min(high + extra, probes.size);
      const { bytes } = await this.client.getCrawlRange(path, low, stop - 1);
      lines = bytes.toString('latin1').split('\n');
      if (low > 0) lines.shift();                       // starts mid-line
      if (stop < probes.size || lines.at(-1) === '') lines.pop();  // ends mid-line, or after the last line
      const next = lines.findIndex(line => line >= from);
      first = Math.max(0, (next === -1 ? lines.length : next) - 1);
      end = lines.findIndex(line => line >= until);
      // Large sites and very long addresses can need a further look
      if (end !== -1 || stop === probes.size || (next !== -1 && lines.length > first + max)) break;
    }
    if (end === -1) end = lines.length;
    return {
      more: end > first + max,
      blocks: lines.slice(first, Math.min(end, first + max)).map(line => {
        const [, file, offset, length] = line.split('\t');
        const block = { file, offset: Number(offset), length: Number(length) };
        if (!/^cdx-\d+\.gz$/.test(file) || !(block.offset >= 0) || !(block.length > 0 && block.length <= MAX_BLOCK_BYTES)) {
          throw new WaybackApiError({ code: ERROR_CODES.PARSE_ERROR, message: 'Common Crawl\'s index could not be read' });
        }
        return block;
      })
    };
  }

  /** The first complete entry after a place in cluster.idx; at the end of the file, one that sorts last */
  private async entryAfter(path: string, position: number, size: number): Promise<string> {
    for (let length = PROBE_BYTES; ; length *= 4) {
      const end = Math.min(position + length, size);
      const { bytes } = await this.client.getCrawlRange(path, position, end - 1);
      const lines = bytes.toString('latin1').split('\n');
      if (lines.length > 2) return lines[1].split('\t')[0];
      if (end === size) return '\uffff';
    }
  }

  private async readPage(crawl: string, row: Row): Promise<CrawlPage> {
    const cache = this.client.getCache();
    const cacheKey = cache.generateKey('crawl-page', { filename: row.filename, offset: row.offset });
    const cached = cache.get<CrawlPage>(cacheKey);
    if (cached) return cached;

    if (!(row.length > 0 && row.length <= MAX_RECORD_BYTES)) {
      throw new WaybackApiError({ code: ERROR_CODES.PARSE_ERROR, message: 'Common Crawl\'s copy is too large to read' });
    }
    const { bytes } = await this.client.getCrawlRange(row.filename, row.offset, row.offset + row.length - 1);
    const page: CrawlPage = { ...readWarcRecord(bytes, row.url), timestamp: row.timestamp, crawl };
    cache.set(cacheKey, page, CACHE_TTL.PAGE);
    return page;
  }

  private indexPath(crawl: string): string {
    return `cc-index/collections/${crawl}/indexes/`;
  }
}
