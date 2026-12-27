import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WaybackClient } from '../dist/api/client.js';
import { createTools } from '../dist/tools/index.js';
import { formatError } from '../dist/utils/errors.js';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const URL_ = 'http://example.com/page';
const TS = '20180203180122';
const BLOCK_PAGE = '<h1>Too many requests</h1><p>Your request is being blocked because our system has flagged it as suspected abusive bot traffic that is degrading the performance of the Wayback Machine.</p>';
const PAGE = '<html><head><title>T</title></head><body><h1>Main heading</h1><h2>Sub</h2><p>Body text.</p></body></html>';

// Handlers over a stubbed fetch; waits are recorded, not slept
function setup(respond) {
  const state = { calls: 0, waits: [] };
  globalThis.fetch = async () => respond(state.calls++);
  const client = new WaybackClient({ cachePath: join(tmpdir(), `wb-test-${process.pid}-${Math.random()}.json`) });
  client.getCache().initialize();
  client.sleep = async (ms) => { state.waits.push(ms); };
  const { handlers } = createTools(client);
  state.run = async (name, args) => JSON.parse(await handlers.get(name)(args));
  return state;
}
const content = (s) => s.run('wayback_get_snapshot_content', { url: URL_, timestamp: TS });

test('a block is reported as BLOCKED and not retried', async () => {
  const s = setup(() => new Response(BLOCK_PAGE, { status: 429 }));
  const { error } = await content(s);
  assert.equal(error.code, 'BLOCKED');
  assert.match(error.message, /info@archive\.org/);
  assert.equal(s.calls, 1);
});

test('compare reports a block the same way', async () => {
  const s = setup(() => new Response(BLOCK_PAGE, { status: 429 }));
  const { error } = await s.run('wayback_compare_snapshots', { url: URL_, timestamp1: TS, timestamp2: '20180310221022' });
  assert.equal(error.code, 'BLOCKED');
});

test('research stops at the first block and says so', async () => {
  const cdx = JSON.stringify([
    ['urlkey', 'timestamp', 'original', 'mimetype', 'statuscode', 'digest'],
    ...['a', 'b', 'c'].map((x) => [`com,example)/${x}`, TS, `http://example.com/${x}`, 'text/html', '200', x])
  ]);
  let captures = 0;
  const s = setup(() => { throw new Error('unused'); });
  globalThis.fetch = async (url) => {
    if (String(url).includes('/cdx/')) return new Response(cdx, { status: 200 });
    captures++;
    return new Response(BLOCK_PAGE, { status: 429 });
  };
  const r = await s.run('wayback_research_domain', { domain: 'example.com' });
  assert.equal(captures, 1);
  assert.match(r.notes.join(' '), /suspected bot traffic/);
});

test('an ordinary 429 is retried, then reported as RATE_LIMITED', async () => {
  const s = setup(() => new Response('slow down', { status: 429 }));
  const { error } = await content(s);
  assert.equal(error.code, 'RATE_LIMITED');
  assert.match(error.message, /429/);
  assert.equal(s.calls, 3);
  assert.deepEqual(s.waits, [2000, 4000]);
});

test('Retry-After sets the wait', async () => {
  const s = setup((n) => n === 0
    ? new Response('', { status: 429, headers: { 'Retry-After': '7' } })
    : new Response(PAGE, { status: 200 }));
  const r = await content(s);
  assert.deepEqual(r.metadata.h1, ['Main heading']);
  assert.deepEqual(s.waits, [7000]);
});

test('a long Retry-After fails at once instead of retrying early', async () => {
  const s = setup(() => new Response('', { status: 429, headers: { 'Retry-After': '3600' } }));
  const { error } = await content(s);
  assert.equal(error.code, 'RATE_LIMITED');
  assert.match(error.message, /3600/);
  assert.equal(s.calls, 1);
});

test('a served page returns its text and headings', async () => {
  const r = await content(setup(() => new Response(PAGE, { status: 200 })));
  assert.deepEqual(r.metadata.h1, ['Main heading']);
  assert.deepEqual(r.metadata.h2, ['Sub']);
  assert.match(r.textContent, /Body text\./);
});

test('unknown errors always get a readable message', () => {
  const msg = (e) => formatError(e).error.message;
  assert.equal(msg({ status: 418, message: 'teapot' }), 'teapot');
  assert.equal(msg({ status: 418 }), '{"status":418}');
  assert.equal(msg('plain'), 'plain');
  assert.equal(msg(new TypeError('fetch failed', { cause: new Error('ENOTFOUND host') })), 'fetch failed: ENOTFOUND host');
  const loop = {}; loop.self = loop;
  assert.doesNotMatch(msg(loop), /\[object Object\]/);
});
