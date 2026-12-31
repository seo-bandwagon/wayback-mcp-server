import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { after, afterEach } from 'node:test';
import { WaybackClient } from '../dist/api/client.js';
import { createTools } from '../dist/tools/index.js';

export const PAGE_URL = 'http://example.com/page';
export const TS = '20180203180122';
export const TS2 = '20180310221022';
export const BLOCK_PAGE = '<h1>Too many requests</h1><p>Your request is being blocked because our system has flagged it as suspected abusive bot traffic that is degrading the performance of the Wayback Machine. Use the code N15.</p>';
export const PAGE = '<html><head><title>T</title></head><body><h1>Main heading</h1><h2>Sub</h2><p>Body text.</p><a href="http://other.org/">o</a></body></html>';

const realFetch = globalThis.fetch;
const dirs = [];
afterEach(() => { globalThis.fetch = realFetch; });
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

export function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'wb-test-'));
  dirs.push(dir);
  return dir;
}

/** A server instance over a data folder; pass the same dir twice for two sessions */
export async function server(dir = tempDir(), { spacing = false } = {}) {
  const client = new WaybackClient({ cachePath: join(dir, 'cache.json') });
  await client.initialize();
  const waits = [];
  client.sleep = async (ms) => { waits.push(ms); };
  if (!spacing) {
    // Common Crawl gets one request a second; only the test of that rule waits for it
    const limiter = client.getRateLimiter();
    const acquire = limiter.acquire.bind(limiter);
    limiter.acquire = async (endpoint) => endpoint === 'commoncrawl' ? 0 : acquire(endpoint);
  }
  const { handlers, tools } = createTools(client);
  const call = (name, args) => handlers.get(name)(args);
  return { dir, client, waits, tools, call, run: async (n, a) => JSON.parse((await call(n, a)).text) };
}

/**
 * Stub fetch; returns the list of URLs requested from the Internet Archive.
 * Common Crawl has nothing unless a test hands in a fake of it.
 */
export function stub(respond, crawl = () => new Response('', { status: 404 })) {
  const urls = [];
  globalThis.fetch = async (url, init) => {
    if (new URL(url).hostname.endsWith('commoncrawl.org')) return crawl(String(url), init);
    urls.push(String(url));
    return respond(String(url), urls.length - 1);
  };
  return urls;
}

export const cdx = (header, rows, resumeKey) =>
  new Response(JSON.stringify([header, ...rows, ...(resumeKey ? [[], [resumeKey]] : [])]), { status: 200 });
export const isCdx = (url) => url.includes('/cdx/');

const HTML = (title) => `<html><head><title>${title}</title></head><body><h1>${title}</h1></body></html>`;

/** One gzipped WARC response record */
export function warc(url, body, { http = 'Content-Type: text/html; charset=utf-8', extra = '', type = 'response' } = {}) {
  const page = Buffer.concat([Buffer.from(`HTTP/1.1 200 OK\r\n${http}\r\n\r\n`), Buffer.from(body)]);
  const head = `WARC/1.0\r\nWARC-Type: ${type}\r\nWARC-Target-URI: ${url}\r\n${extra}Content-Length: ${page.length}\r\n\r\n`;
  return gzipSync(Buffer.concat([Buffer.from(head), page, Buffer.from('\r\n\r\n')]));
}

/**
 * A fake Common Crawl. `crawls` maps a crawl id to its captures: { key, timestamp, url, title, ... }.
 * `blockLines` sets how many captures share an index block, `days` how long a crawl lasts.
 */
export function fakeCrawl(crawls, { blockLines = 2, days = 0, fail = () => undefined } = {}) {
  const files = new Map();
  const requests = [];
  for (const [id, captures] of Object.entries(crawls)) {
    const lines = captures.map(({ key, timestamp, url = PAGE_URL, title = timestamp, status = '200', mime = 'text/html', record, length }) => {
      const filename = `crawl-data/${id}/${files.size}.warc.gz`;
      const data = record ?? warc(url, HTML(title));
      files.set(filename, Buffer.concat([Buffer.alloc(7), data]));
      return `${key} ${timestamp} ${JSON.stringify({ url, mime, 'mime-detected': mime, status, length: String(length ?? data.length), offset: '7', filename })}`;
    }).sort();
    const dir = `cc-index/collections/${id}/indexes/`;
    const blocks = [];
    const cluster = [];
    let offset = 0;
    for (let i = 0; i < lines.length; i += blockLines) {
      const block = gzipSync(lines.slice(i, i + blockLines).join('\n') + '\n');
      cluster.push(`${lines[i].split(' ', 2).join(' ')}\tcdx-00000.gz\t${offset}\t${block.length}\t${blocks.length + 1}\n`);
      blocks.push(block);
      offset += block.length;
    }
    files.set(`${dir}cluster.idx`, Buffer.from(cluster.join('')));
    files.set(`${dir}cdx-00000.gz`, Buffer.concat(blocks));
  }

  const respond = (url, init) => {
    const path = new URL(url).pathname.slice(1);
    requests.push({ path, time: Date.now(), userAgent: init.headers['User-Agent'] });
    const failure = fail(path, requests.length);
    if (failure) return failure;
    if (path === 'collinfo.json') {
      return Response.json(Object.keys(crawls).map((id) => {
        const [, year, week] = id.match(/(\d{4})-(\d\d)$/);
        const day = (after) => new Date(Date.UTC(year, 0, 1 + (week - 1) * 7 + after)).toISOString().slice(0, 19);
        return { id, from: day(0), to: day(days) };
      }));
    }
    const file = files.get(path);
    if (!file) return new Response('', { status: 404 });
    const [, start, end] = init.headers.Range.match(/^bytes=(\d+)-(\d+)$/).map(Number);
    return new Response(file.subarray(start, end + 1), {
      status: 206, headers: { 'Content-Range': `bytes ${start}-${Math.min(end, file.length - 1)}/${file.length}` }
    });
  };
  return { respond, requests };
}
