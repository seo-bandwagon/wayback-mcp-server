import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { server, stub, PAGE_URL, TS, TS2, BLOCK_PAGE, PAGE } from './helpers.mjs';

const logLines = (dir) => readdirSync(dir).filter((f) => f.startsWith('requests-'))
  .flatMap((f) => readFileSync(join(dir, f), 'utf8').trim().split('\n').map((l) => JSON.parse(l)));
const content = (s, timestamp = TS) => s.run('wayback_get_snapshot_content', { url: PAGE_URL, timestamp });

test('every request is logged with its tool, status and refusal text', async () => {
  const s = await server();
  stub((_, n) => n === 0 ? new Response(PAGE, { status: 200 }) : new Response(BLOCK_PAGE, { status: 429 }));
  await content(s);
  await content(s, TS2);
  const [ok, blocked] = logLines(s.dir).filter((l) => l.type === 'request');
  assert.equal(ok.tool, 'wayback_get_snapshot_content');
  assert.equal(ok.endpoint, 'content');
  assert.equal(ok.outcome, 'ok');
  assert.equal(ok.bytes, PAGE.length);
  assert.match(ok.url, new RegExp(TS));
  assert.equal(blocked.outcome, 'blocked');
  assert.match(blocked.reply, /N15/);
});

test('cached answers are logged as tool calls that sent nothing', async () => {
  const s = await server();
  stub(() => new Response(PAGE, { status: 200 }));
  await content(s);
  await content(s);
  const calls = logLines(s.dir).filter((l) => l.type === 'tool');
  assert.deepEqual(calls.map((c) => c.requests), [1, 0]);
});

test('a block pauses that endpoint for every session, then allows a new try', async () => {
  const a = await server();
  const b = await server(a.dir);
  const urls = stub(() => new Response(BLOCK_PAGE, { status: 429 }));
  await content(a);
  const { error } = await content(b, TS2);
  assert.equal(error.code, 'BLOCKED');
  assert.match(error.message, /next try/i);
  assert.equal(urls.length, 1);
  const real = Date.now;
  try {
    Date.now = () => real() + 61 * 60 * 1000;
    await content(b, TS2);
  } finally { Date.now = real; }
  assert.equal(urls.length, 2);
});

test('sessions share one rate limit', async () => {
  const dir = (await server()).dir;
  const sessions = await Promise.all([server(dir), server(dir), server(dir)]);
  const waits = [];
  for (const s of sessions) {
    const limiter = s.client.getRateLimiter();
    limiter.sleep = async (ms) => { waits.push(ms); throw new Error('would wait'); };
  }
  const got = await Promise.allSettled(
    Array.from({ length: 9 }, (_, i) => sessions[i % 3].client.getRateLimiter().acquire('content')));
  assert.equal(got.filter((r) => r.status === 'fulfilled').length, 5);
  assert.equal(waits.length, 4);
});

test('sessions do not erase each other\'s cache', async () => {
  const a = await server();
  const b = await server(a.dir);
  const urls = stub(() => new Response(PAGE, { status: 200 }));
  await content(a);
  await content(b, TS2);
  const c = await server(a.dir);
  await content(c);
  await content(c, TS2);
  assert.equal(urls.length, 2);
});

test('the usage report shows what happened before a refusal', async () => {
  const s = await server();
  stub((_, n) => n < 2 ? new Response(PAGE, { status: 200 }) : new Response(BLOCK_PAGE, { status: 429 }));
  await content(s);
  await content(s, TS2);
  await content(s, '20190101000000');
  const r = await s.run('wayback_usage_report', {});
  assert.equal(r.requests.total, 3);
  assert.equal(r.requests.byOutcome.blocked, 1);
  const e = r.endpoints.content;
  assert.equal(e.requests, 3);
  assert.equal(e.pausedByBlock, true);
  assert.equal(r.refusals[0].requestsInHourBefore, 2);
  assert.match(r.refusals[0].reply, /N15/);
});

test('a log that cannot be written never breaks a call', async () => {
  const s = await server();
  stub(() => new Response(PAGE, { status: 200 }));
  s.client.log.dir = '/dev/null/nope';
  assert.deepEqual((await content(s)).metadata.h1, ['Main heading']);
});

test('a lock left by a killed session does not open the limit', async () => {
  const dir = (await server()).dir;
  mkdirSync(join(dir, 'limits.lock'));
  const limiters = (await Promise.all([server(dir), server(dir)])).map((s) => s.client.getRateLimiter());
  for (const l of limiters) l.sleep = async () => { throw new Error('would wait'); };
  const got = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => limiters[i % 2].acquire('content')));
  assert.equal(got.filter((r) => r.status === 'fulfilled').length, 5);
});

test('the report counts by send time, and failed bulk checks as failures', async () => {
  const s = await server();
  const at = (sec) => Date.now() - 600000 + sec * 1000;
  for (let i = 0; i < 10; i++) s.client.log.request({ endpoint: 'cdx', url: 'u', attempt: 1, outcome: 'ok', started: at(i), ms: 60000, waitedMs: 0 });
  for (let i = 0; i < 10; i++) s.client.log.request({ endpoint: 'cdx', url: 'u', attempt: 1, outcome: 'ok', started: at(60 + i), ms: 10, waitedMs: 0 });
  stub(() => new Response(BLOCK_PAGE, { status: 429 }));
  await s.run('wayback_bulk_check', { urls: ['a.com'] });
  await s.run('wayback_bulk_check', { urls: ['a.com'] });
  await s.run('wayback_usage_report', {});
  const r = await s.run('wayback_usage_report', {});
  assert.equal(r.endpoints.cdx.busiestMinute, 10);
  assert.equal(r.tools.wayback_bulk_check.answeredFromCache, 0);
  assert.deepEqual(r.tools.wayback_bulk_check.errors, { CHECKS_FAILED: 2 });
  assert.equal(r.tools.wayback_usage_report, undefined);
});

test('the log is readable only by its owner and holds no sign-in details', async () => {
  const s = await server();
  stub(() => new Response(PAGE, { status: 200 }));
  await s.run('wayback_get_snapshot_content', { url: 'http://user:secret@example.com/', timestamp: TS });
  const file = readdirSync(s.dir).find((f) => f.startsWith('requests-'));
  assert.equal(statSync(join(s.dir, file)).mode & 0o077, 0);
  assert.doesNotMatch(readFileSync(join(s.dir, file), 'utf8'), /secret/);
});
