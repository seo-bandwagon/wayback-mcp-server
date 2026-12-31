import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatError } from '../dist/utils/errors.js';
import { server, stub, cdx, isCdx, PAGE_URL, TS, TS2, BLOCK_PAGE, PAGE } from './helpers.mjs';

const content = (s) => s.run('wayback_get_snapshot_content', { url: PAGE_URL, timestamp: TS });

test('a block is reported as BLOCKED and not retried', async () => {
  const s = await server();
  const urls = stub(() => new Response(BLOCK_PAGE, { status: 429 }));
  const { error } = await content(s);
  assert.equal(error.code, 'BLOCKED');
  assert.match(error.message, /info@archive\.org/);
  assert.equal(urls.length, 1);
});

test('compare reports a block the same way', async () => {
  const s = await server();
  const urls = stub(() => new Response(BLOCK_PAGE, { status: 429 }));
  const { error } = await s.run('wayback_compare_snapshots', { url: PAGE_URL, timestamp1: TS, timestamp2: TS2 });
  assert.equal(error.code, 'BLOCKED');
  assert.equal(urls.length, 1);
});

test('research stops at the first block and says so', async () => {
  const s = await server();
  const urls = stub((url) => isCdx(url)
    ? cdx(['original', 'timestamp', 'statuscode', 'mimetype', 'digest'],
      ['a', 'b', 'c'].map((x) => [`http://example.com/${x}`, TS, '200', 'text/html', x]))
    : new Response(BLOCK_PAGE, { status: 429 }));
  const r = await s.run('wayback_research_domain', { domain: 'example.com' });
  assert.equal(urls.filter((u) => !isCdx(u)).length, 1);
  assert.match(r.notes.join(' '), /suspected bot traffic/);
});

/** Run with the clock moved on */
async function later(ms, run) {
  const real = Date.now;
  Date.now = () => real() + ms;
  try { return await run(); } finally { Date.now = real; }
}
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

test('an ordinary 429 stops every session and every kind of request for a minute, without a retry', async () => {
  const s = await server();
  const other = await server(s.dir);
  const urls = stub((_, n) => n === 0 ? new Response('slow down', { status: 429 }) : new Response(PAGE, { status: 200 }));
  const { error } = await content(s);
  assert.equal(error.code, 'RATE_LIMITED');
  assert.match(error.message, /429.*next try is allowed after \d{4}-/);
  assert.deepEqual(s.waits, []);

  for (const [name, args] of [['wayback_get_snapshots', { url: PAGE_URL }], ['wayback_check_availability', { url: PAGE_URL }]]) {
    assert.equal((await other.run(name, args)).error.code, 'RATE_LIMITED', name);
  }
  await later(59 * 1000, () => content(other));
  assert.equal(urls.length, 1);
  await later(61 * 1000, async () => assert.deepEqual((await content(other)).metadata.h1, ['Main heading']));
  assert.equal(urls.length, 2);
});

test('Retry-After lengthens the stop, but never shortens it', async () => {
  for (const [header, seconds] of [['7', 60], ['3600', 3600], ['99999999', 24 * 3600]]) {
    const s = await server();
    stub(() => new Response('', { status: 429, headers: { 'Retry-After': header } }));
    const started = Date.now();
    await content(s);
    const stop = (s.client.getRateLimiter().limitedUntil() - started) / 1000;
    assert.ok(stop >= seconds && stop < seconds + 5, `${header}: ${stop}`);
  }
});

test('the usage report names a rate limit\'s end, and does not call it a block', async () => {
  const s = await server();
  stub(() => new Response('slow down', { status: 429 }));
  await content(s);
  const { content: reads } = (await s.run('wayback_usage_report', {})).endpoints;
  assert.equal(reads.pausedByBlock, false);
  assert.ok(Date.parse(reads.nextTry) > Date.now());
});

test('each block in a row doubles the pause, up to a day; an answer starts it over', async () => {
  const s = await server();
  let answer = false;
  stub(() => answer ? new Response(PAGE, { status: 200 }) : new Response(BLOCK_PAGE, { status: 429 }));
  let now = 0;
  const pauseAfterNext = () => later(now, async () => {
    await content(s);
    const pause = s.client.getRateLimiter().pausedUntil('content') - Date.now();
    now += pause + MINUTE;
    return Math.round(pause / HOUR);
  });
  const pauses = [];
  for (let i = 0; i < 7; i++) pauses.push(await pauseAfterNext());
  assert.deepEqual(pauses, [1, 2, 4, 8, 16, 24, 24]);

  answer = true;
  await later(now, () => content(s));
  answer = false;
  await later(now + MINUTE, async () => {
    await s.run('wayback_get_snapshot_content', { url: PAGE_URL, timestamp: TS2 });
    assert.equal(Math.round((s.client.getRateLimiter().pausedUntil('content') - Date.now()) / HOUR), 1);
  });
});

test('two requests refused at the same time count as one block', async () => {
  const s = await server();
  let bothSent;
  const sent = new Promise((resolve) => { bothSent = resolve; });
  const urls = stub(async (_, n) => { if (n === 1) bothSent(); await sent; return new Response(BLOCK_PAGE, { status: 429 }); });
  await Promise.all([content(s), s.run('wayback_get_snapshot_content', { url: PAGE_URL, timestamp: TS2 })]);
  assert.equal(urls.length, 2);
  assert.equal(Math.round((s.client.getRateLimiter().pausedUntil('content') - Date.now()) / HOUR), 1);
});

test('requests name the model that asked, as the Archive requires', async () => {
  const s = await server();
  const agents = [];
  globalThis.fetch = async (_, init) => { agents.push(init.headers['User-Agent']); await new Promise((r) => setTimeout(r, 5)); return new Response(PAGE, { status: 200 }); };
  const read = (timestamp, model) => s.run('wayback_get_snapshot_content', { url: PAGE_URL, timestamp, model });
  await Promise.all([read(TS, 'claude-opus-5-6'), read(TS2, 'claude-haiku-5-5')]);
  await read('20190101000000');
  assert.match(agents[0], /^wayback-mcp-server\/[\d.]+ \(claude-opus-5-6; .*https:\/\/github\.com\//);
  assert.match(agents[1], /\(claude-haiku-5-5; /);
  assert.match(agents[2], /model not given/);

  const bad = await read('20200101000000', 'x\r\nCookie: a');
  assert.equal(bad.error.code, 'INVALID_INPUT');
  assert.equal(agents.length, 3);
  for (const t of s.tools) assert.equal('model' in t.inputSchema.properties, t.name !== 'wayback_usage_report', t.name);
});

test('a served page returns its text and headings', async () => {
  const s = await server();
  stub(() => new Response(PAGE, { status: 200 }));
  const r = await content(s);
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

test('an archived error page is not mistaken for a refusal by the Archive', async () => {
  const s = await server();
  const urls = stub(() => new Response(BLOCK_PAGE, { status: 429, headers: { 'Memento-Datetime': 'Sat, 03 Feb 2018 18:01:22 GMT' } }));
  const { error } = await content(s);
  assert.equal(error.code, 'ARCHIVED_ERROR');
  assert.equal(urls.length, 1);
  assert.equal(s.client.getRateLimiter().pausedUntil('content'), null);
});

test('a hostile error page cannot stall the log', async () => {
  const s = await server();
  stub(() => new Response('<script'.repeat(300000), { status: 404 }));
  const started = performance.now();
  await content(s);
  assert.ok(performance.now() - started < 2000);
});
