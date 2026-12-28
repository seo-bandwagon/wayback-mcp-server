import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
export async function server(dir = tempDir()) {
  const client = new WaybackClient({ cachePath: join(dir, 'cache.json') });
  await client.initialize();
  const waits = [];
  client.sleep = async (ms) => { waits.push(ms); };
  const { handlers, tools } = createTools(client);
  const call = (name, args) => handlers.get(name)(args);
  return { dir, client, waits, tools, call, run: async (n, a) => JSON.parse((await call(n, a)).text) };
}

/** Stub fetch; returns the list of requested URLs */
export function stub(respond) {
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    return respond(String(url), urls.length - 1);
  };
  return urls;
}

export const cdx = (header, rows, resumeKey) =>
  new Response(JSON.stringify([header, ...rows, ...(resumeKey ? [[], [resumeKey]] : [])]), { status: 200 });
export const isCdx = (url) => url.includes('/cdx/');
