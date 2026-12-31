import { test } from 'node:test';
import assert from 'node:assert/strict';
import { server, stub, cdx, isCdx, PAGE_URL, TS, TS2, PAGE, BLOCK_PAGE } from './helpers.mjs';

const SITE_HEADER = ['original', 'timestamp', 'statuscode', 'mimetype', 'digest'];
const SNAP_HEADER = ['timestamp', 'original', 'mimetype', 'statuscode', 'digest', 'length'];
const param = (url, name) => new URL(url).searchParams.get(name);

test('truncated site URLs: no bogus rows, truncated is set, and the key resumes', async () => {
  const s = await server();
  const urls = stub(() => cdx(SITE_HEADER, [['http://example.com/a', TS, '200', 'text/html', 'x']], 'KEY1'));
  const r = await s.run('wayback_get_site_urls', { url: 'example.com', limit: 1 });
  assert.deepEqual(r.urls.map((u) => u.url), ['http://example.com/a']);
  assert.equal(r.truncated, true);
  assert.equal(r.resumeKey, 'KEY1');
  await s.run('wayback_get_site_urls', { url: 'example.com', limit: 1, resumeKey: 'KEY1' });
  assert.equal(param(urls[1], 'resumeKey'), 'KEY1');
});

test('site URLs do not invent capture counts', async () => {
  const s = await server();
  stub(() => cdx(SITE_HEADER, [['http://example.com/a', TS, '200', 'text/html', 'x']]));
  const r = await s.run('wayback_get_site_urls', { url: 'example.com' });
  assert.equal(r.urls[0].captureCount, undefined);
});

test('research works on a site large enough to be truncated', async () => {
  const s = await server();
  stub((url) => isCdx(url)
    ? cdx(SITE_HEADER, [['http://example.com/a', TS, '200', 'text/html', 'x']], 'KEY1')
    : new Response(PAGE, { status: 200 }));
  const r = await s.run('wayback_research_domain', { domain: 'example.com' });
  assert.equal(r.error, undefined);
  assert.equal(r.processed, 1);
  assert.deepEqual(r.externalDomains, ['other.org']);
});

test('an end date includes that whole day', async () => {
  const s = await server();
  const urls = stub(() => cdx(SNAP_HEADER, []));
  await s.run('wayback_get_snapshots', { url: PAGE_URL, from: '2018-02-03', to: '2018-02-08' });
  assert.equal(param(urls[0], 'to'), '20180208');
});

test('an unreadable date is refused, not sent', async () => {
  const s = await server();
  const urls = stub(() => cdx(SNAP_HEADER, []));
  const { error } = await s.run('wayback_get_snapshots', { url: PAGE_URL, from: 'last spring' });
  assert.equal(error.code, 'INVALID_TIMESTAMP');
  assert.equal(urls.length, 0);
});

test('extract links uses the latest capture when no timestamp is given', async () => {
  const s = await server();
  const urls = stub((url) => isCdx(url)
    ? cdx(['timestamp', 'original', 'statuscode'], [[TS2, PAGE_URL, '200']])
    : new Response(PAGE, { status: 200 }));
  const r = await s.run('wayback_extract_links', { url: PAGE_URL });
  assert.equal(param(urls[0], 'limit'), '-1');
  assert.deepEqual(r.externalDomains, ['other.org']);
});

test('analyze asks the index for the capture closest to each date', async () => {
  const s = await server();
  const urls = stub((url) => isCdx(url)
    ? cdx(['timestamp', 'original', 'statuscode'], [[param(url, 'closest')?.startsWith('201801') ? TS : TS2, PAGE_URL, '200']])
    : new Response(PAGE, { status: 200 }));
  const r = await s.run('wayback_analyze_changes', { url: PAGE_URL, beforeDate: '2018-01-01', afterDate: '2018-04-01' });
  assert.ok(urls.filter(isCdx).every((u) => param(u, 'sort') === 'closest'));
  assert.equal(r.beforeSnapshot.timestamp, TS);
  assert.equal(r.afterSnapshot.timestamp, TS2);
});

test('bulk check reports a failed lookup as an error, not as "not archived"', async () => {
  const s = await server();
  stub(() => new Response('down', { status: 500 }));
  const r = await s.run('wayback_bulk_check', { urls: ['http://example.com/'] });
  assert.equal(r.notArchivedCount, 0);
  assert.equal(r.failedCount, 1);
  assert.ok(r.results[0].error);
  assert.equal(r.results[0].isArchived, null);
});

test('availability accepts a bare domain, as bulk check does', async () => {
  const s = await server();
  stub(() => Response.json({ archived_snapshots: { closest: { available: true, url: 'u', timestamp: TS, status: '200' } } }));
  assert.equal((await s.run('wayback_check_availability', { url: 'example.com' })).isArchived, true);
});

test('one page is fetched once across content, compare and any text length', async () => {
  const s = await server();
  const urls = stub(() => new Response(PAGE, { status: 200 }));
  const at = { url: PAGE_URL, timestamp: TS };
  const short = await s.run('wayback_get_snapshot_content', { ...at, maxContentLength: 5 });
  const long = await s.run('wayback_get_snapshot_content', at);
  await s.run('wayback_get_snapshot_content', { ...at, includeRawHtml: true });
  await s.run('wayback_compare_snapshots', { url: PAGE_URL, timestamp1: TS, timestamp2: TS });
  assert.ok(short.textContent.length < long.textContent.length);
  assert.equal(urls.length, 1);
});

test('compare reports the captures actually served', async () => {
  const s = await server();
  stub(() => {
    const r = new Response(PAGE, { status: 200 });
    Object.defineProperty(r, 'url', { value: `https://web.archive.org/web/${TS}id_/${PAGE_URL}` });
    return r;
  });
  const r = await s.run('wayback_compare_snapshots', { url: PAGE_URL, timestamp1: TS, timestamp2: '20200101000000' });
  assert.equal(r.snapshot2.timestamp, TS);
  assert.equal(r.snapshot2.requestedTimestamp, '20200101000000');
  assert.match(r.note, /same capture/);
});

test('a weekly timeline compares one capture a week', async () => {
  const s = await server();
  const day = (d, digest) => [`201801${d}000000`, PAGE_URL, 'text/html', '200', digest, '1'];
  stub(() => cdx(SNAP_HEADER, [day('01', 'a'), day('02', 'b'), day('03', 'a'), day('09', 'c'), day('10', 'd')]));
  const r = await s.run('wayback_get_changes_timeline', { url: PAGE_URL, granularity: 'weekly' });
  assert.deepEqual(r.changeEvents.map((e) => e.formattedDate), ['2018-01-09']);
});

test('failed calls are flagged as errors to the client', async () => {
  const s = await server();
  stub(() => new Response('', { status: 404 }));
  assert.equal((await s.call('wayback_get_snapshot_content', { url: PAGE_URL, timestamp: TS })).isError, true);
});

test('no tool offers an option that does nothing', async () => {
  const props = (await server()).tools.flatMap((t) => Object.keys(t.inputSchema.properties));
  assert.ok(!props.includes('includeMetadataChanges'));
  assert.ok(!props.includes('analysisDepth'));
});

const available = (yes) => Response.json({ archived_snapshots: yes ? { closest: { available: true, url: 'u', timestamp: TS, status: '200' } } : {} });

test('snapshot counts stop at the first refusal', async () => {
  const s = await server();
  const urls = stub((url) => isCdx(url) ? new Response('slow down', { status: 429 }) : available(true));
  const r = await s.run('wayback_bulk_check', { urls: ['a.com', 'b.com', 'c.com'], includeSnapshotCount: true });
  assert.equal(urls.filter(isCdx).length, 1);
  assert.equal(r.archivedCount, 3);
  assert.ok(r.results.every((x) => /count/i.test(x.error)));
});

test('a bulk check goes on while only the index is blocked', async () => {
  const s = await server();
  stub((url) => isCdx(url) ? new Response(BLOCK_PAGE, { status: 429 }) : available(!url.includes('none')));
  const r = await s.run('wayback_bulk_check', { urls: ['none.com', 'a.com', 'b.com'] });
  assert.deepEqual(r.results.map((x) => x.isArchived), [null, true, true]);
});

test('the index answers when the availability service is down, without asking it again', async () => {
  const s = await server();
  const urls = stub((url) => isCdx(url)
    ? cdx(['timestamp', 'original', 'statuscode'], [[TS, PAGE_URL, '200']])
    : new Response('offline', { status: 503 }));
  const r = await s.run('wayback_bulk_check', { urls: ['a.com', 'b.com'] });
  assert.equal(r.archivedCount, 2);
  assert.equal(urls.filter((u) => !isCdx(u)).length, 3);
});

test('hosts that start with "http" keep their URLs, and subdomains are still listed', async () => {
  const s = await server();
  const row = (u) => [u, TS, '200', 'text/html', 'x'];
  stub(() => cdx(SITE_HEADER, [row('http://httpbin.org/a'), row('http://www.httpbin.org/b'), row('http://eu.httpbin.org/c')]));
  const r = await s.run('wayback_get_site_urls', { url: 'httpbin.org', includeSubdomains: false });
  assert.equal(r.totalUrls, 2);
  assert.ok(r.subdomains.includes('eu'));
});

test('a refusal whose body is lost still counts as a refusal', async () => {
  const s = await server();
  stub(() => new Response(new ReadableStream({ start(c) { c.error(new Error('cut')); } }), { status: 429 }));
  const { error } = await s.run('wayback_get_snapshot_content', { url: PAGE_URL, timestamp: TS });
  assert.equal(error.code, 'RATE_LIMITED');
});

test('dates with slashes keep their day in every time zone', async () => {
  const s = await server();
  const urls = stub(() => cdx(SNAP_HEADER, []));
  await s.run('wayback_get_snapshots', { url: PAGE_URL, from: 'Feb 3, 2018', to: '2018/02/08' });
  assert.equal(param(urls[0], 'from').slice(0, 8), '20180203');
  assert.equal(param(urls[0], 'to'), '20180208');
});

test('cut-off snapshot lists and timelines say so', async () => {
  const s = await server();
  stub(() => cdx(SNAP_HEADER, [[TS, PAGE_URL, 'text/html', '200', 'a', '1']], 'KEY1'));
  assert.equal((await s.run('wayback_get_snapshots', { url: PAGE_URL })).truncated, true);
  assert.equal((await s.run('wayback_get_changes_timeline', { url: PAGE_URL })).truncated, true);
});

test('extract links reports the capture actually served', async () => {
  const s = await server();
  stub(() => {
    const r = new Response(PAGE, { status: 200 });
    Object.defineProperty(r, 'url', { value: `https://web.archive.org/web/${TS}id_/${PAGE_URL}` });
    return r;
  });
  assert.equal((await s.run('wayback_extract_links', { url: PAGE_URL, timestamp: '2015-01-01' })).timestamp, TS);
});

test('incomplete capture counts say so, and offer no key that would skip URLs', async () => {
  const s = await server();
  stub(() => cdx(SITE_HEADER, ['a', 'b', 'c'].map((p) => [`http://example.com/${p}`, TS, '200', 'text/html', 'x']), 'KEY1'));
  const r = await s.run('wayback_get_site_urls', { url: 'example.com', limit: 2, sortBy: 'captures' });
  assert.equal(r.totalUrls, 2);
  assert.equal(r.truncated, true);
  assert.equal(r.resumeKey, undefined);
  assert.match(r.note, /counts/);
});
