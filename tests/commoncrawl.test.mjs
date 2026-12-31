import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { surtKey } from '../dist/utils/surt.js';
import { readWarcRecord } from '../dist/utils/warc.js';
import { server, stub, cdx, isCdx, tempDir, warc, fakeCrawl, PAGE_URL, TS, TS2, BLOCK_PAGE, PAGE } from './helpers.mjs';

const KEY = 'com,example)/page';
const at = (timestamp, more) => ({ key: KEY, timestamp, ...more });
const near = (n) => ({ key: `com,example)/${n}`, timestamp: '20180101000000', url: `http://example.com/${n}` });
// Week 5 of 2018 starts on 29 January, week 10 on 5 March; TS is 3 February, TS2 10 March
const TWO = { 'CC-MAIN-2018-05': [at('20180130000000')], 'CC-MAIN-2018-10': [at('20180306000000')] };
const blocked = () => new Response(BLOCK_PAGE, { status: 429 });
const nothing = () => assert.fail('the Internet Archive was asked');
const content = (s, more) => s.run('wayback_get_snapshot_content', { url: PAGE_URL, timestamp: TS, ...more });

for (const [name, reply] of Object.entries({
  'a block': blocked,
  'a rate limit': () => new Response('slow down', { status: 429 }),
  'an outage': () => new Response('', { status: 503 }),
  'a server error': () => new Response('', { status: 502 }),
  'a timeout': () => { throw new DOMException('late', 'TimeoutError'); },
  'no connection': () => { throw new TypeError('fetch failed'); }
})) {
  test(`${name} at the Internet Archive falls back to Common Crawl, and the result says so`, async () => {
    const s = await server();
    stub(reply, fakeCrawl(TWO).respond);
    const r = await content(s);
    assert.equal(r.source, 'commoncrawl');
    assert.equal(r.crawl, 'CC-MAIN-2018-05');
    assert.equal(r.timestamp, '20180130000000');
    assert.equal(r.daysFromRequested, 4);
    assert.equal(r.metadata.title, '20180130000000');
    assert.match(r.note, /^The Internet Archive (refused this page|did not answer), so this is Common Crawl's copy, 4 days from the date requested\.$/);
    assert.equal(r.waybackUrl, undefined);
    assert.equal(r.waybackBrowserUrl, `https://web.archive.org/web/${TS}/${PAGE_URL}`);
  });
}

test('a page the Archive serves never touches Common Crawl', async () => {
  const s = await server();
  const crawl = fakeCrawl(TWO);
  stub(() => new Response(PAGE, { status: 200 }), crawl.respond);
  assert.equal((await content(s)).source, 'wayback');
  assert.equal(crawl.requests.length, 0);
});

test('a page the Archive does not hold, or was told to leave out, is not looked up elsewhere', async () => {
  for (const [status, hint] of [[404, /source to "commoncrawl"/], [403, /403/]]) {
    const s = await server();
    const crawl = fakeCrawl(TWO);
    stub(() => new Response('', { status }), crawl.respond);
    assert.match((await content(s)).error.message, hint);
    assert.equal(crawl.requests.length, 0);
  }
});

test('source picks one archive', async () => {
  const s = await server();
  const crawl = fakeCrawl(TWO);
  stub(nothing, crawl.respond);
  const r = await content(s, { source: 'commoncrawl' });
  assert.equal(r.source, 'commoncrawl');
  assert.match(r.note, /^This is Common Crawl's copy/);
  const asked = crawl.requests.length;
  stub(blocked, crawl.respond);
  assert.equal((await content(s, { source: 'wayback' })).error.code, 'BLOCKED');
  assert.equal(crawl.requests.length, asked);
});

test('the nearest crawls are tried first, three at most, and not held is said plainly', async () => {
  const s = await server();
  const crawl = fakeCrawl(Object.fromEntries(['2018-30', '2018-10', '2017-51', '2018-05', '2013-20']
    .map((id) => [`CC-MAIN-${id}`, [near('a'), near('z')]])));
  stub(nothing, crawl.respond);
  const { error } = await content(s, { source: 'commoncrawl' });
  assert.equal(error.code, 'NOT_FOUND');
  assert.deepEqual(error.details.crawlsChecked, ['CC-MAIN-2018-05', 'CC-MAIN-2018-10', 'CC-MAIN-2017-51']);
});

test('no new crawl is started after 45 seconds', async (t) => {
  const s = await server();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const crawl = fakeCrawl({ 'CC-MAIN-2018-05': [near('a')], 'CC-MAIN-2018-10': [near('a')] }, { fail: () => { now += 20000; } });
  stub(nothing, crawl.respond);
  const { error } = await content(s, { source: 'commoncrawl' });
  assert.deepEqual(error.details.crawlsChecked, ['CC-MAIN-2018-05']);
});

test('a crawl that did not answer is not reported as "not held"', async () => {
  const s = await server();
  const crawl = fakeCrawl({ 'CC-MAIN-2018-05': [near('a')], 'CC-MAIN-2018-10': [near('a')] },
    { fail: (path) => path.includes('2018-10') ? new Response('', { status: 500 }) : undefined });
  stub(nothing, crawl.respond);
  const { error } = await content(s, { source: 'commoncrawl' });
  assert.equal(error.code, 'API_ERROR');
  assert.deepEqual(error.details.crawlsChecked, ['CC-MAIN-2018-05']);
  assert.equal(error.details.crawlsFailed[0].crawl, 'CC-MAIN-2018-10');
});

test('when both archives fail, the Archive\'s refusal comes first and both are described', async () => {
  const s = await server();
  stub(blocked, fakeCrawl({ 'CC-MAIN-2018-05': [near('a')] }).respond);
  const { error } = await content(s);
  assert.equal(error.code, 'BLOCKED');
  assert.match(error.message, /info@archive\.org.*Common Crawl holds no copy/);
  assert.deepEqual(error.details.commonCrawl, { code: 'NOT_FOUND', crawlsChecked: ['CC-MAIN-2018-05'] });
});

test('compare takes both versions from one archive, also when only the second is refused', async () => {
  const s = await server();
  stub((_, n) => n === 0 ? new Response(PAGE, { status: 200 }) : blocked(), fakeCrawl(TWO).respond);
  const r = await s.run('wayback_compare_snapshots', { url: PAGE_URL, timestamp1: TS, timestamp2: TS2 });
  assert.equal(r.source, 'commoncrawl');
  assert.equal(r.snapshot1.crawl, 'CC-MAIN-2018-05');
  assert.equal(r.snapshot2.crawl, 'CC-MAIN-2018-10');
  assert.deepEqual(r.changes.title, { changed: true, before: '20180130000000', after: '20180306000000' });
  assert.match(r.note, /both versions are Common Crawl's copies, 4 and 4 days/);
});

test('compare says so when Common Crawl leads both dates to one capture', async () => {
  const s = await server();
  stub(blocked, fakeCrawl({ 'CC-MAIN-2018-05': [at('20180130000000')] }).respond);
  const r = await s.run('wayback_compare_snapshots', { url: PAGE_URL, timestamp1: TS, timestamp2: TS2 });
  assert.equal(r.hasChanges, false);
  assert.match(r.note, /same capture/);
});

test('analyze reports the dates of the pages it read', async () => {
  const s = await server();
  const args = { url: PAGE_URL, beforeDate: '2018-02-03', afterDate: '2018-03-10' };
  const index = (url) => cdx(['timestamp', 'original', 'statuscode'], [[TS, PAGE_URL, '200']]);
  stub((url) => isCdx(url) ? index() : blocked(), fakeCrawl(TWO).respond);
  const r = await s.run('wayback_analyze_changes', args);
  assert.equal(r.source, 'commoncrawl');
  assert.equal(r.beforeSnapshot.timestamp, '20180130000000');
  assert.equal(r.beforeSnapshot.daysFromRequested, 4);
  assert.equal(r.afterSnapshot.timestamp, '20180306000000');

  // Wayback can serve another capture than the one its index named
  const other = await server();
  stub((url) => {
    if (isCdx(url)) return index();
    const reply = new Response(PAGE, { status: 200 });
    Object.defineProperty(reply, 'url', { value: `https://web.archive.org/web/${TS2}id_/${PAGE_URL}` });
    return reply;
  });
  assert.equal((await other.run('wayback_analyze_changes', args)).beforeSnapshot.timestamp, TS2);
});

test('extract links works without a date and without the Archive\'s index', async () => {
  const s = await server();
  const record = warc(PAGE_URL, PAGE);
  stub(blocked, fakeCrawl({ ...TWO, 'CC-MAIN-2026-51': [at('20261205000000', { record })] }).respond);
  const r = await s.run('wayback_extract_links', { url: PAGE_URL });
  assert.equal(r.source, 'commoncrawl');
  assert.equal(r.timestamp, '20261205000000');
  assert.deepEqual(r.externalDomains, ['other.org']);
  assert.equal(r.daysFromRequested, undefined);
});

test('research does not use Common Crawl', async () => {
  const s = await server();
  const crawl = fakeCrawl(TWO);
  stub((url) => isCdx(url)
    ? cdx(['original', 'timestamp', 'statuscode', 'mimetype', 'digest'], [[PAGE_URL, TS, '200', 'text/html', 'x']])
    : blocked(), crawl.respond);
  await s.run('wayback_research_domain', { domain: 'example.com' });
  assert.equal(crawl.requests.length, 0);
});

test('only successful HTML captures count, the closest one wins', async () => {
  const s = await server();
  stub(nothing, fakeCrawl({ 'CC-MAIN-2018-05': [
    at('20180203000000', { status: '301' }), at('20180203000001', { mime: 'application/pdf' }),
    at('20180129000000'), at('20180201000000'), { ...at('20180203000002'), key: `${KEY}s` }
  ] }, { blockLines: 10 }).respond);
  assert.equal((await content(s, { source: 'commoncrawl' })).timestamp, '20180201000000');
});

test('captures that begin in one index block and run on into the next are found', async () => {
  const s = await server();
  stub(nothing, fakeCrawl({ 'CC-MAIN-2018-05': [near('a'), at('20180129000000', { status: '301' }), at('20180201000000'), near('z')] }).respond);
  assert.equal((await content(s, { source: 'commoncrawl' })).timestamp, '20180201000000');
});

test('a page is found anywhere in a large index, and places looked at are remembered', async () => {
  const many = Array.from({ length: 9000 }, (_, i) => near(`${String(i).padStart(5, '0')}-${'x'.repeat(60)}`));
  const s = await server();
  const crawl = fakeCrawl({ 'CC-MAIN-2018-05': many }, { blockLines: 1 });
  stub(nothing, crawl.respond);
  const counts = [];
  for (const i of [0, 4321, 4322, 8999]) {
    const before = crawl.requests.length;
    const r = await content(s, { url: many[i].url, source: 'commoncrawl' });
    assert.equal(r.source, 'commoncrawl', `capture ${i}: ${r.error?.message}`);
    counts.push(crawl.requests.length - before);
  }
  // The neighbour needs no search at all: the last window, the two blocks around the page's start, the page
  assert.equal(counts[2], 4, `requests per page: ${counts}`);
  assert.equal((await content(s, { url: 'http://example.com/04321-nope', source: 'commoncrawl' })).error.code, 'NOT_FOUND');
});

test('repeats are answered from the cache, and the two archives are kept apart in it', async () => {
  const s = await server();
  const crawl = fakeCrawl(TWO);
  stub(blocked, crawl.respond);
  await content(s);
  const asked = crawl.requests.length;
  assert.equal((await content(s, { source: 'commoncrawl' })).source, 'commoncrawl');
  assert.equal(crawl.requests.length, asked);

  s.client.getRateLimiter().pausedUntil = () => null;
  stub(() => new Response(PAGE, { status: 200 }), crawl.respond);
  const r = await content(s);
  assert.equal(r.source, 'wayback');
  assert.equal(r.metadata.title, 'T');
});

test('"not held" is remembered too', async () => {
  const s = await server();
  const crawl = fakeCrawl({ 'CC-MAIN-2018-05': [near('a')] });
  stub(nothing, crawl.respond);
  await content(s, { source: 'commoncrawl' });
  const asked = crawl.requests.length;
  assert.equal((await content(s, { source: 'commoncrawl' })).error.code, 'NOT_FOUND');
  assert.equal(crawl.requests.length, asked);
});

test('503 is retried once after 5 seconds, then pauses every session for 10 minutes', async () => {
  const dir = tempDir();
  const s = await server(dir);
  const crawl = fakeCrawl(TWO, { fail: (path) => path === 'collinfo.json' ? undefined : new Response('', { status: 503 }) });
  stub(nothing, crawl.respond);
  assert.equal((await content(s, { source: 'commoncrawl' })).error.code, 'RATE_LIMITED');
  assert.deepEqual(s.waits, [5000]);
  assert.equal(crawl.requests.length, 3);
  const other = await server(dir);
  assert.match((await content(other, { source: 'commoncrawl' })).error.message, /paused for all sessions/);
  assert.equal(crawl.requests.length, 3);
  const left = other.client.getRateLimiter().pausedUntil('commoncrawl') - Date.now();
  assert.ok(left > 9 * 60e3 && left <= 10 * 60e3);
  assert.equal(other.client.getRateLimiter().pausedUntil('content'), null);
});

test('a refusal pauses Common Crawl for 24 hours without a retry', async () => {
  const refusals = [
    () => new Response('', { status: 403 }),
    () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }) }); }
  ];
  for (const refuse of refusals) {
    const s = await server();
    const crawl = fakeCrawl(TWO, { fail: (path) => path === 'collinfo.json' ? undefined : refuse() });
    stub(nothing, crawl.respond);
    assert.equal((await content(s, { source: 'commoncrawl' })).error.code, 'BLOCKED');
    assert.equal(crawl.requests.length, 2);
    assert.ok(s.client.getRateLimiter().pausedUntil('commoncrawl') - Date.now() > 23.9 * 3600e3);
  }
});

test('sessions together send Common Crawl one request a second, under the same honest name', async () => {
  const dir = tempDir();
  const crawl = fakeCrawl({ 'CC-MAIN-2018-05': [at('20180130000000')] });
  stub(nothing, crawl.respond);
  const sessions = [await server(dir, { spacing: true }), await server(dir, { spacing: true })];
  await Promise.all(sessions.map((s) => content(s, { source: 'commoncrawl' })));
  const times = crawl.requests.map((r) => r.time);
  assert.ok(times.length >= 5);
  for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] >= 990, `gap of ${times[i] - times[i - 1]} ms`);
  assert.ok(crawl.requests.every((r) => /^wayback-mcp-server\/.*github\.com/.test(r.userAgent)));
});

test('the crawl list that ships with the server is used when Common Crawl\'s is not to be had', async () => {
  const s = await server();
  const crawl = fakeCrawl({ 'CC-MAIN-2018-05': [at('20180130000000')] }, { fail: (path) => path === 'collinfo.json' ? new Response('', { status: 504 }) : undefined });
  stub(nothing, crawl.respond);
  assert.equal((await content(s, { source: 'commoncrawl' })).crawl, 'CC-MAIN-2018-05');
});

test('a server that ignores the range is not downloaded from', async () => {
  const s = await server();
  let read = false;
  const body = new ReadableStream({ pull(c) { read = true; c.enqueue(new Uint8Array(1024)); c.close(); } }, { highWaterMark: 0 });
  const crawl = fakeCrawl({ 'CC-MAIN-2018-05': [] }, { fail: (path) => path === 'collinfo.json' ? undefined : new Response(body, { status: 200 }) });
  stub(nothing, crawl.respond);
  assert.equal((await content(s, { source: 'commoncrawl' })).error.code, 'API_ERROR');
  assert.equal(read, false);
});

test('a date before the first crawl says how far away the copy is', async () => {
  const s = await server();
  stub(nothing, fakeCrawl(TWO).respond);
  assert.equal((await content(s, { timestamp: '2008-01-30', source: 'commoncrawl' })).daysFromRequested, 3653);
});

test('the usage report counts Common Crawl on its own line', async () => {
  const s = await server();
  const crawl = fakeCrawl(TWO);
  stub(blocked, crawl.respond);
  await content(s);
  const r = await s.run('wayback_usage_report', {});
  assert.equal(r.requests.total, 1);
  assert.equal(r.endpoints.commoncrawl.requests, crawl.requests.length);
  assert.equal(r.endpoints.commoncrawl.pausedByBlock, false);
});

test('index keys match real rows of Common Crawl\'s index', () => {
  for (const [url, key] of JSON.parse(readFileSync(new URL('./surt-rows.json', import.meta.url), 'utf8'))) assert.equal(surtKey(url), key);
  assert.equal(surtKey('seobandwagon.com'), 'com,seobandwagon)/');
  assert.equal(surtKey('https://WWW.Example.com:443/#top'), 'com,example)/');
  assert.equal(surtKey('not a url'), null);
  // Ordered by name, then value, as the index's own library does
  assert.equal(surtKey('http://example.com/list?id2=3&id=1'), 'com,example)/list?id=1&id2=3');
  assert.equal(surtKey('http://example.com/?p-size=2&p=2&p=1&p'), 'com,example)/?p&p=1&p=2&p-size=2');
  const session = '0123456789abcdef0123456789abcdef';
  assert.equal(surtKey(`http://example.com/a;jsessionid=${session}?b=1`), 'com,example)/a?b=1');
  assert.equal(surtKey(`http://example.com/a?b=1&PHPSESSID=${session}&c=2`), 'com,example)/a?b=1&c=2');
  assert.equal(surtKey('http://example.com//a///b/'), 'com,example)/a/b');
});

test('a page is decoded by its declared character set', () => {
  const read = (body, http) => readWarcRecord(warc(PAGE_URL, body, { http }), PAGE_URL).html;
  assert.equal(read(Buffer.from('caf\xe9', 'latin1'), 'Content-Type: text/html; charset=iso-8859-1'), 'café');
  assert.match(read(Buffer.from('<meta charset="windows-1252">\x93caf\xe9\x94', 'latin1'), 'Content-Type: text/html'), /“café”/);
  // All 32 bytes that Latin-1 and windows-1252 read differently, under the label most old pages use
  assert.equal(read(Buffer.from(Array.from({ length: 32 }, (_, i) => 0x80 + i)), 'Content-Type: text/html; charset=iso-8859-1'),
    '€\x81‚ƒ„…†‡ˆ‰Š‹Œ\x8dŽ\x8f\x90‘’“”•–—˜™š›œ\x9džŸ');
  assert.equal(read('café', 'Content-Type: text/html; charset=nonsense'), 'café');
  assert.match(read('<meta charset="utf-16">café', 'Content-Type: text/html'), /café$/);
  assert.equal(read('\ufeffcafé', 'Content-Type: text/html; charset=iso-8859-1'), 'café');
  assert.equal(read(Buffer.from('\ufeffcafé', 'utf16le'), 'Content-Type: text/html'), 'café');

  const started = performance.now();
  read('<meta charset='.repeat(20) + ' '.repeat(4000), 'Content-Type: text/html');
  read('x', `Content-Type: text/html; charset=${' '.repeat(200000)};`);
  assert.ok(performance.now() - started < 300, 'hostile text must not stall the server');
});

test('records: packed bodies are unpacked, cut-off pages marked, wrong or damaged ones refused', async () => {
  assert.equal(readWarcRecord(warc(PAGE_URL, gzipSync('hello'), { http: 'Content-Encoding: gzip' }), PAGE_URL).html, 'hello');
  assert.equal(readWarcRecord(warc(PAGE_URL, 'x'), PAGE_URL).truncated, false);
  assert.throws(() => readWarcRecord(warc('http://other.org/', 'x'), PAGE_URL), /another address/);
  assert.throws(() => readWarcRecord(warc(PAGE_URL, 'x', { type: 'request' }), PAGE_URL), /not a page/);
  assert.throws(() => readWarcRecord(Buffer.from('nope'), PAGE_URL), /damaged/);
  assert.throws(() => readWarcRecord(warc(PAGE_URL, Buffer.alloc(21 * 1024 * 1024)), PAGE_URL), /larger than 20 MB/);

  const s = await server();
  const record = warc(PAGE_URL, PAGE, { extra: 'WARC-Truncated: length\r\n' });
  stub(nothing, fakeCrawl({ 'CC-MAIN-2018-05': [at('20180130000000', { record })] }).respond);
  const r = await content(s, { source: 'commoncrawl' });
  assert.equal(r.truncated, true);
  assert.match(r.note, /cut off/);
});

test('source is honoured by compare, analyze and extract links', async () => {
  const calls = {
    wayback_compare_snapshots: { url: PAGE_URL, timestamp1: TS, timestamp2: TS2 },
    wayback_analyze_changes: { url: PAGE_URL, beforeDate: '2018-02-03', afterDate: '2018-03-10' },
    wayback_extract_links: { url: PAGE_URL, timestamp: TS }
  };
  for (const [tool, args] of Object.entries(calls)) {
    const s = await server();
    const crawl = fakeCrawl(TWO);
    stub(nothing, crawl.respond);
    assert.equal((await s.run(tool, { ...args, source: 'commoncrawl' })).source, 'commoncrawl', tool);

    const asked = crawl.requests.length;
    stub((url) => isCdx(url) ? cdx(['timestamp', 'original', 'statuscode'], [[TS, PAGE_URL, '200']]) : blocked(), crawl.respond);
    assert.equal((await s.run(tool, { ...args, source: 'wayback' })).error.code, 'BLOCKED', tool);
    assert.equal(crawl.requests.length, asked, tool);
  }
});

test('versions are never returned in reverse order after a crawl fails once', async () => {
  const s = await server();
  let failures = 0;
  const crawl = fakeCrawl(TWO, { fail: (path) => path.includes('2018-05') && failures++ === 0 ? new Response('', { status: 500 }) : undefined });
  stub(nothing, crawl.respond);
  const args = { url: PAGE_URL, beforeDate: '2018-02-01', afterDate: '2018-02-05', source: 'commoncrawl' };
  assert.match((await s.run('wayback_analyze_changes', args)).error.message, /wrong order/);
  assert.equal((await s.run('wayback_analyze_changes', args)).beforeSnapshot.timestamp, '20180130000000');
});

test('a result from a further crawl says that a closer one did not answer', async () => {
  const s = await server();
  stub(nothing, fakeCrawl(TWO, { fail: (path) => path.includes('2018-05') ? new Response('', { status: 500 }) : undefined }).respond);
  const r = await content(s, { source: 'commoncrawl' });
  assert.equal(r.crawl, 'CC-MAIN-2018-10');
  assert.match(r.note, /closer crawl did not answer \(CC-MAIN-2018-05\)/);
});

test('compare does not go ahead when Common Crawl lacks one version', async () => {
  const s = await server();
  const crawls = { 'CC-MAIN-2018-05': [at('20180130000000')] };
  for (const id of ['2020-05', '2020-10', '2020-16']) crawls[`CC-MAIN-${id}`] = [near('a')];
  stub(blocked, fakeCrawl(crawls).respond);
  const { error } = await s.run('wayback_compare_snapshots', { url: PAGE_URL, timestamp1: TS, timestamp2: '20200301000000' });
  assert.equal(error.code, 'BLOCKED');
  assert.equal(error.details.commonCrawl.code, 'NOT_FOUND');
});

test('the closest capture wins across two index blocks', async () => {
  const s = await server();
  stub(nothing, fakeCrawl({ 'CC-MAIN-2018-05': [near('a'), at('20180127000000'), at('20180203000000'), near('z')] }).respond);
  assert.equal((await content(s, { source: 'commoncrawl' })).timestamp, '20180203000000');
});

test('pages with very long addresses are found', async () => {
  const many = Array.from({ length: 300 }, (_, i) => near(`${String(i).padStart(5, '0')}-${'x'.repeat(2500)}`));
  const s = await server();
  stub(nothing, fakeCrawl({ 'CC-MAIN-2018-05': many }, { blockLines: 1 }).respond);
  for (const { url } of many) assert.equal((await content(s, { url, source: 'commoncrawl' })).source, 'commoncrawl', url.slice(0, 30));
});

test('a 429 from Common Crawl is handled like a 503; a dropped connection pauses nothing', async () => {
  const run = async (reply) => {
    const s = await server();
    const crawl = fakeCrawl(TWO, { fail: (path) => path === 'collinfo.json' ? undefined : reply() });
    stub(nothing, crawl.respond);
    const { error } = await content(s, { source: 'commoncrawl' });
    return { s, code: error.code, pause: s.client.getRateLimiter().pausedUntil('commoncrawl') };
  };
  const busy = await run(() => new Response('', { status: 429 }));
  assert.deepEqual(busy.s.waits, [5000]);
  assert.ok(busy.pause - Date.now() <= 10 * 60e3);
  const dropped = await run(() => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) }); });
  assert.equal(dropped.code, 'API_ERROR');
  assert.equal(dropped.pause, null);
});

test('replies without a size, and pages listed as over 20 MB, are not read', async () => {
  const s = await server();
  stub(nothing, fakeCrawl(TWO, { fail: (path) => path === 'collinfo.json' ? undefined : new Response('x', { status: 206 }) }).respond);
  assert.equal((await content(s, { source: 'commoncrawl' })).error.code, 'API_ERROR');

  const other = await server();
  const crawl = fakeCrawl({ 'CC-MAIN-2018-05': [at('20180130000000', { length: 21 * 1024 * 1024 })] });
  stub(nothing, crawl.respond);
  assert.match((await content(other, { source: 'commoncrawl' })).error.message, /too large/);
  assert.ok(crawl.requests.every((r) => !r.path.startsWith('crawl-data/')));
});

test('Wayback results give their distance from the date too', async () => {
  const s = await server();
  stub(() => {
    const reply = new Response(PAGE, { status: 200 });
    Object.defineProperty(reply, 'url', { value: `https://web.archive.org/web/${TS2}id_/${PAGE_URL}` });
    return reply;
  });
  assert.equal((await content(s)).daysFromRequested, 35);
  assert.equal((await s.run('wayback_extract_links', { url: PAGE_URL, timestamp: TS })).daysFromRequested, 35);
});

test('how busy we were before a refusal counts only the archive that refused', async () => {
  const s = await server();
  stub(blocked, fakeCrawl(TWO).respond);
  await content(s, { source: 'commoncrawl' });
  await content(s, { timestamp: TS2 });
  const [refusal] = (await s.run('wayback_usage_report', {})).refusals;
  assert.equal(refusal.endpoint, 'content');
  assert.equal(refusal.requestsInMinuteBefore, 0);
});
