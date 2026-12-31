import { test } from 'node:test';
import assert from 'node:assert/strict';
import { run } from '../dist/cli/run.js';
import { server, stub, cdx, fakeCrawl, TS, BLOCK_PAGE } from './helpers.mjs';

const TOOL = 'wayback_get_site_urls';
const HEADER = ['original', 'timestamp', 'statuscode', 'mimetype', 'digest'];
const wayback = (...paths) => () => cdx(HEADER, paths.map(p => [`http://www.example.com:80/${p}`, TS, '200', 'text/html', 'x']));
const nothing = () => assert.fail('the Internet Archive was asked');
const blocked = () => new Response(BLOCK_PAGE, { status: 429 });

/** One capture: "a" on the main host, "shop:a" on a subdomain */
const at = (name, timestamp, more) => {
  const [path, sub] = name.split(':').reverse();
  return { key: `com,example${sub ? `,${sub}` : ''})/${path}`, timestamp, url: `https://${sub ? `${sub}.` : ''}example.com/${path}`, ...more };
};
// Names that sort right before and after the site's own
const NEIGHBOURS = [
  { key: 'com,exampld)/', timestamp: '20180101000000', url: 'http://exampld.com/' },
  { key: 'com,example-shop)/', timestamp: '20180101000000', url: 'http://example-shop.com/' },
  { key: 'com,examplez)/', timestamp: '20180101000000', url: 'http://examplez.com/' }
];
const CRAWLS = {
  'CC-MAIN-2014-10': [...NEIGHBOURS, at('old', '20140310000000'), at('a', '20140310000000')],
  'CC-MAIN-2018-05': [...NEIGHBOURS, at('a', '20180130000000'), at('b', '20180131000000'), at('shop:c', '20180131000000'), at('gone', '20180131000000', { status: '404' }), at('x.pdf', '20180131000000', { mime: 'application/pdf' })]
};
const paths = (r) => r.urls.map(u => u.url.replace(/^https?:\/\/(www\.)?/, '')).sort();

test('by default only the Wayback Machine is asked', async () => {
  const s = await server();
  stub(wayback('a'), () => assert.fail('Common Crawl was asked'));
  const r = await s.run(TOOL, { url: 'example.com' });
  assert.equal(r.source, 'wayback');
  assert.equal(r.urls.length, 1);
});

test('Common Crawl lists a site from several crawls, without its neighbours', async () => {
  const s = await server();
  stub(nothing, fakeCrawl(CRAWLS).respond);
  const r = await s.run(TOOL, { url: 'https://www.example.com/', source: 'commoncrawl' });
  assert.equal(r.source, 'commoncrawl');
  assert.deepEqual(paths(r), ['example.com/a', 'example.com/b', 'example.com/old', 'example.com/x.pdf', 'shop.example.com/c']);
  assert.equal(r.urls.find(u => u.url.endsWith('/a')).firstCapture, '20140310000000');
  assert.equal(r.urls[0].captureCount, undefined);
  assert.deepEqual(r.subdomains, ['shop']);
  assert.deepEqual(r.crawls, { read: ['CC-MAIN-2014-10', 'CC-MAIN-2018-05'], available: 2 });
  assert.equal(r.truncated, false);
});

test('the filters work on Common Crawl too', async () => {
  const s = await server();
  stub(nothing, fakeCrawl(CRAWLS, { days: 13 }).respond);
  const list = async (more) => paths(await s.run(TOOL, { url: 'example.com', source: 'commoncrawl', ...more }));
  assert.deepEqual(await list({ statusFilter: '4xx' }), ['example.com/gone']);
  assert.equal((await list({ statusFilter: 'all' })).length, 6);
  assert.deepEqual(await list({ mimeTypeFilter: 'application/pdf' }), ['example.com/x.pdf']);
  assert.deepEqual(await list({ includeSubdomains: false, mimeTypeFilter: 'text/html' }), ['example.com/a', 'example.com/b', 'example.com/old']);
  assert.deepEqual(await list({ matchType: 'host', mimeTypeFilter: 'text/.*' }), ['example.com/a', 'example.com/b', 'example.com/old']);
  assert.deepEqual(await list({ matchType: 'prefix', url: 'example.com/o' }), ['example.com/old']);
  assert.deepEqual(await list({ matchType: 'exact', url: 'http://example.com/a' }), ['example.com/a']);
  assert.deepEqual(await list({ from: '2018-01-31' }), ['example.com/b', 'example.com/x.pdf', 'shop.example.com/c']);
  assert.deepEqual(await list({ to: '2014' }), ['example.com/a', 'example.com/old']);
  const { error } = await s.run(TOOL, { url: 'example.com', source: 'commoncrawl', mimeTypeFilter: '(' });
  assert.equal(error.code, 'INVALID_INPUT');
});

test('a MIME filter is matched without running it as a pattern', async () => {
  const s = await server();
  const slow = 'a'.repeat(40) + '!';
  stub(nothing, fakeCrawl({ 'CC-MAIN-2018-05': [at('a', '20180130000000', { mime: slow }), at('b', '20180130000000', { mime: 'image/svg+xml' }), at('c', '20180130000000', { mime: 'text/html' })] }).respond);
  const list = (mimeTypeFilter) => s.run(TOOL, { url: 'example.com', source: 'commoncrawl', mimeTypeFilter });
  for (const pattern of ['(a+)+', '(a|a)*', 'a.*a.*a.*b', '[a-z]+']) {
    assert.equal((await list(pattern)).error.code, 'INVALID_INPUT', pattern);
  }
  assert.deepEqual(paths(await list('image/svg+xml')), ['example.com/b']);
  assert.deepEqual(paths(await list('text/html|image/.*')), ['example.com/b', 'example.com/c']);
  assert.deepEqual(paths(await list('.*html')), ['example.com/c']);
  assert.deepEqual(paths(await list('text')), []);
});

test('only crawls within the dates are read', async () => {
  const s = await server();
  const crawl = fakeCrawl(CRAWLS);
  stub(nothing, crawl.respond);
  const r = await s.run(TOOL, { url: 'example.com', source: 'commoncrawl', to: '2015-01-01' });
  assert.deepEqual(r.crawls, { read: ['CC-MAIN-2014-10'], available: 1 });
  assert.ok(!crawl.requests.some(x => x.path.includes('2018-05')));
  const none = await s.run(TOOL, { url: 'example.com', source: 'commoncrawl', to: '2010-01-01' });
  assert.equal(none.error.code, 'NOT_FOUND');
  assert.match(none.error.message, /no crawl/i);
});

test('captures are counted and sorted when asked', async () => {
  const s = await server();
  stub(nothing, fakeCrawl(CRAWLS).respond);
  const r = await s.run(TOOL, { url: 'example.com', source: 'commoncrawl', sortBy: 'captures' });
  const [first] = r.urls;
  assert.deepEqual([first.url, first.captureCount, first.firstCapture, first.lastCapture], ['https://example.com/a', 2, '20140310000000', '20180130000000']);
});

test('both: Wayback\'s list first, then what only Common Crawl has', async () => {
  const s = await server();
  stub(wayback('a', 'only-wayback'), fakeCrawl(CRAWLS).respond);
  const r = await s.run(TOOL, { url: 'example.com', source: 'both', mimeTypeFilter: 'text/html' });
  assert.equal(r.source, 'both');
  assert.deepEqual(r.urls.map(u => [u.url, u.source]), [
    ['http://www.example.com:80/a', undefined],
    ['http://www.example.com:80/only-wayback', undefined],
    ['https://example.com/b', 'commoncrawl'],
    ['https://example.com/old', 'commoncrawl'],
    ['https://shop.example.com/c', 'commoncrawl']
  ]);
  assert.equal(r.totalUrls, 5);
  assert.equal(r.onlyInCommonCrawl, 3);
  assert.deepEqual(r.subdomains, ['shop', 'www']);
});

test('both: a full Wayback list does not push out Common Crawl\'s, and says it is incomplete', async () => {
  const s = await server();
  stub(() => cdx(HEADER, [['http://example.com/a', TS, '200', 'text/html', 'x']], 'KEY1'), fakeCrawl(CRAWLS).respond);
  const r = await s.run(TOOL, { url: 'example.com', source: 'both', limit: 1 });
  assert.equal(r.urls.length, 2);
  assert.equal(r.truncated, true);
  assert.equal(r.resumeKey, 'KEY1');
  assert.match(r.note, /Wayback list is incomplete/);
});

test('when the Archive refuses, the list comes from Common Crawl and says so', async () => {
  for (const source of [undefined, 'both']) {
    const s = await server();
    stub(blocked, fakeCrawl(CRAWLS).respond);
    const r = await s.run(TOOL, { url: 'example.com', source });
    assert.equal(r.source, 'commoncrawl');
    assert.equal(r.urls.length, 5);
    assert.match(r.note, /^The Internet Archive refused/);
  }
  const s = await server();
  stub(blocked, () => assert.fail('Common Crawl was asked'));
  assert.equal((await s.run(TOOL, { url: 'example.com', source: 'wayback' })).error.code, 'BLOCKED');
  // The rest of a Wayback list cannot come from another archive
  assert.equal((await s.run(TOOL, { url: 'example.com', resumeKey: 'KEY1' })).error.code, 'BLOCKED');
});

test('an empty Wayback list is an answer, not a reason to look elsewhere', async () => {
  const s = await server();
  stub(() => cdx(HEADER, []), () => assert.fail('Common Crawl was asked'));
  assert.equal((await s.run(TOOL, { url: 'example.com' })).totalUrls, 0);
});

test('a key to continue belongs to the Wayback list only', async () => {
  const s = await server();
  stub(nothing, nothing);
  for (const source of ['commoncrawl', 'both']) {
    assert.equal((await s.run(TOOL, { url: 'example.com', source, resumeKey: 'K' })).error.code, 'INVALID_INPUT');
  }
});

test('crawls are spread over the years, and the same lookup again reads further ones', async (t) => {
  const s = await server();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const ids = [2014, 2015, 2016, 2017, 2018].map(y => `CC-MAIN-${y}-10`);
  const crawl = fakeCrawl(Object.fromEntries(ids.map((id, i) => [id, [at(`p${i}`, `${2014 + i}0310000000`)]])), { fail: () => { now += 8000; } });
  stub(nothing, crawl.respond);
  const list = () => s.run(TOOL, { url: 'example.com', source: 'commoncrawl' });
  const first = await list();
  assert.deepEqual(first.crawls.read, ['CC-MAIN-2014-10', 'CC-MAIN-2018-10']);
  assert.equal(first.crawls.available, 5);
  assert.match(first.note, /2 of 5 crawls/);
  assert.match(first.note, /again/);
  const second = await list();
  assert.ok(second.crawls.read.length > 2 && second.crawls.read.includes('CC-MAIN-2016-10'));
  await list();
  const before = crawl.requests.length;
  const last = await list();
  assert.equal(last.urls.length, 5);
  assert.equal(last.note, undefined);
  assert.equal(crawl.requests.length, before);
});

test('a crawl that did not answer is named; when none answers the lookup fails', async () => {
  const s = await server();
  stub(nothing, fakeCrawl(CRAWLS, { fail: (path) => path.includes('2014-10') ? new Response('', { status: 500 }) : undefined }).respond);
  const r = await s.run(TOOL, { url: 'example.com', source: 'commoncrawl' });
  assert.deepEqual(r.crawls, { read: ['CC-MAIN-2018-05'], available: 2, failed: ['CC-MAIN-2014-10'] });
  assert.match(r.note, /did not answer.*CC-MAIN-2014-10/);

  const other = await server();
  stub(wayback('a'), () => new Response('', { status: 403 }));
  assert.equal((await other.run(TOOL, { url: 'example.com', source: 'commoncrawl' })).error.code, 'BLOCKED');
  // Wayback's half is not lost with it
  const both = await other.run(TOOL, { url: 'example.com', source: 'both' });
  assert.equal(both.urls.length, 1);
  assert.equal(both.source, 'wayback');
  assert.match(both.note, /Common Crawl could not be added/);
});

test('when both archives fail, the Archive\'s refusal comes first', async () => {
  const s = await server();
  stub(blocked, () => new Response('', { status: 403 }));
  const { error } = await s.run(TOOL, { url: 'example.com' });
  assert.equal(error.code, 'BLOCKED');
  assert.match(error.message, /^The Internet Archive.*Common Crawl refused/);
});

test('a site over many index blocks is read across them, up to a limit that is reported', async () => {
  const many = (n) => Array.from({ length: n }, (_, i) => at(`p${String(i).padStart(3, '0')}`, '20180130000000'));
  const s = await server();
  stub(nothing, fakeCrawl({ 'CC-MAIN-2018-05': [...NEIGHBOURS, ...many(7)] }).respond);
  assert.equal((await s.run(TOOL, { url: 'example.com', source: 'commoncrawl' })).urls.length, 7);

  const large = await server();
  stub(nothing, fakeCrawl({ 'CC-MAIN-2018-05': [...NEIGHBOURS, ...many(60)] }).respond);
  const r = await large.run(TOOL, { url: 'example.com', source: 'commoncrawl' });
  assert.ok(r.urls.length >= 8 && r.urls.length < 60);
  assert.equal(r.truncated, true);
  assert.match(r.note, /too large/);
});

test('a site no crawl holds gives an empty list', async () => {
  const s = await server();
  stub(nothing, fakeCrawl({ 'CC-MAIN-2018-05': NEIGHBOURS }).respond);
  const r = await s.run(TOOL, { url: 'example.com', source: 'commoncrawl' });
  assert.equal(r.totalUrls, 0);
  assert.equal(r.crawls.read.length, 1);
});

test('the urls command keeps the two archives apart', async () => {
  const s = await server();
  stub(wayback('a'), fakeCrawl(CRAWLS).respond);
  const { text } = await run(['urls', 'example.com', '--source', 'both', '--mime-type-filter', 'text/html'], s.client);
  assert.match(text, /^4 URLs/);
  assert.match(text, /http:\/\/www\.example\.com:80\/a\n+Only in Common Crawl \(3\)[^\n]*--source commoncrawl[^\n]*\n20180131000000 {2}https:\/\/example\.com\/b/);

  const crawlOnly = await run(['urls', 'example.com', '--source', 'commoncrawl'], s.client);
  assert.match(crawlOnly.text, /^5 URLs in Common Crawl/);
  assert.doesNotMatch(crawlOnly.text, /web\.archive\.org/);

  const down = await server();
  stub(blocked, fakeCrawl(CRAWLS).respond);
  const refused = await run(['urls', 'example.com'], down.client);
  assert.match(refused.text, /^BLOCKED: .*lists \(snapshots, timeline, urls\) are paused until/);

  stub(nothing, fakeCrawl({ 'CC-MAIN-2018-05': NEIGHBOURS }).respond);
  const none = await run(['urls', 'example.com', '--source', 'commoncrawl'], (await server()).client);
  assert.match(none.text, /^No captures found under example\.com in the Common Crawl crawls read/);
});
