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

test('an ordinary 429 is retried, then reported as RATE_LIMITED', async () => {
  const s = await server();
  const urls = stub(() => new Response('slow down', { status: 429 }));
  const { error } = await content(s);
  assert.equal(error.code, 'RATE_LIMITED');
  assert.match(error.message, /429/);
  assert.equal(urls.length, 3);
  assert.deepEqual(s.waits, [2000, 4000]);
});

test('Retry-After sets the wait', async () => {
  const s = await server();
  stub((_, n) => n === 0
    ? new Response('', { status: 429, headers: { 'Retry-After': '7' } })
    : new Response(PAGE, { status: 200 }));
  assert.deepEqual((await content(s)).metadata.h1, ['Main heading']);
  assert.deepEqual(s.waits, [7000]);
});

test('a long Retry-After fails at once instead of retrying early', async () => {
  const s = await server();
  const urls = stub(() => new Response('', { status: 429, headers: { 'Retry-After': '3600' } }));
  const { error } = await content(s);
  assert.equal(error.code, 'RATE_LIMITED');
  assert.match(error.message, /3600/);
  assert.equal(urls.length, 1);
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
