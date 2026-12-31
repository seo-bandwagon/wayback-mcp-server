import test from 'node:test';
import assert from 'node:assert/strict';
import { server, stub, cdx, isCdx, tempDir } from './helpers.mjs';
import { run } from '../dist/cli/run.js';

const TOOL = 'wayback_domain_history';
const HEADER = ['timestamp', 'original', 'mimetype', 'statuscode', 'digest', 'length'];
const capture = (timestamp) => cdx(HEADER, [[timestamp, 'http://example.com/', 'text/html', '200', 'A', '10']]);

/** A reply that came from this address, after any redirect */
const from = (url, body, status = 200) =>
  Object.defineProperty(new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }), 'url', { value: url });
const registered = (name, date, more = {}) => from(`https://registry.test/domain/${name}`, {
  ldhName: name.toUpperCase(),
  status: ['client transfer prohibited'],
  events: [{ eventAction: 'registration', eventDate: date }, { eventAction: 'expiration', eventDate: '2030-06-08T04:00:00Z' },
    { eventAction: 'last changed', eventDate: '2021-10-14T01:02:03Z' }, { eventAction: 'last update of RDAP database', eventDate: '2026-12-31T00:00:00Z' }],
  nameservers: [{ ldhName: 'NS1.EXAMPLE.NET.' }],
  entities: [{ roles: ['abuse'] }, { roles: ['registrar'], vcardArray: ['vcard', [['version', {}, 'text', '4.0'], ['fn', {}, 'text', 'Some Registrar']]] }],
  ...more
});
const notFound = (name) => from(`https://registry.test/domain/${name}`, '', 404);
const noService = (name) => from(`https://rdap.org/domain/${name}`, { errorCode: 404 }, 404);
const cert = (names, not_before, not_after) => ({ name_value: names, not_before, not_after });
const CERTS = [
  cert('example.com\nwww.example.com', '2018-02-01T00:00:00', '2018-05-01T00:00:00'),
  cert('shop.example.com', '2012-03-04T00:00:00', '2013-03-04T00:00:00'),
  cert('example.com', '2024-01-01T00:00:00', '2024-03-31T00:00:00')
];

/** Each source answers from its own function; the name asked for is its argument */
const sources = ({ registry = (n) => registered(n, '1998-06-09T04:00:00Z'), certs = () => Response.json(CERTS), index = () => capture('19990125000000') } = {}) =>
  stub((url) => {
    if (isCdx(url)) return index(url);
    const { hostname, pathname, searchParams } = new URL(url);
    if (hostname === 'rdap.org') return registry(pathname.split('/').at(-1));
    assert.equal(hostname, 'crt.sh');
    return certs(searchParams.get('q'));
  });

test('domain history puts registration, certificates and the first capture together', async () => {
  const s = await server();
  const urls = sources();
  const r = await s.run(TOOL, { domain: 'https://www.Example.com/some/page?x=1' });
  assert.equal(r.domain, 'example.com');
  assert.deepEqual(r.registration, {
    status: 'registered', domain: 'example.com', registered: '1998-06-09', expires: '2030-06-08', lastChanged: '2021-10-14',
    registrar: 'Some Registrar', nameServers: ['ns1.example.net'], registryStatus: ['client transfer prohibited']
  });
  assert.deepEqual(r.certificates, {
    total: 3, firstIssued: '2012-03-04', lastIssued: '2024-01-01',
    names: [
      { name: 'shop.example.com', firstIssued: '2012-03-04', lastExpires: '2013-03-04' },
      { name: 'example.com', firstIssued: '2018-02-01', lastExpires: '2024-03-31' },
      { name: 'www.example.com', firstIssued: '2018-02-01', lastExpires: '2018-05-01' }
    ]
  });
  assert.equal(r.firstCapture.timestamp, '19990125000000');
  assert.equal(r.failedCount, 0);
  assert.deepEqual(r.notes, []);
  assert.equal(urls.length, 3);
});

test('a second call is answered from the cache', async () => {
  const s = await server();
  const urls = sources();
  const first = await s.run(TOOL, { domain: 'example.com' });
  assert.deepEqual(await s.run(TOOL, { domain: 'example.com' }), first);
  assert.equal(urls.length, 3);
});

test('a subdomain gets the registration of the name above it, and the result says so', async () => {
  const s = await server();
  sources();
  const r = await s.run(TOOL, { domain: 'shop.example.com' });
  assert.equal(r.registration.domain, 'example.com');
  assert.match(r.notes.join(), /registration is for example\.com/);
});

test('an ending such as co.uk is not taken for the registered name', async () => {
  const s = await server();
  const asked = [];
  sources({ registry: (n) => { asked.push(n); return n === 'co.uk' ? registered(n, undefined, { events: [] }) : registered(n, '1994-12-13T00:00:00Z'); } });
  const r = await s.run(TOOL, { domain: 'news.bbc.co.uk' });
  assert.deepEqual(asked, ['co.uk', 'bbc.co.uk']);
  assert.equal(r.registration.domain, 'bbc.co.uk');
});

test('not registered and no public lookup are different answers', async () => {
  const s = await server();
  sources({ registry: (n) => n === 'co.uk' ? registered(n, undefined, { events: [] }) : notFound(n) });
  assert.deepEqual((await s.run(TOOL, { domain: 'gone.com' })).registration, { status: 'not_registered' });
  assert.deepEqual((await s.run(TOOL, { domain: 'gone.co.uk' })).registration, { status: 'not_registered' });
  sources({ registry: noService });
  assert.deepEqual((await s.run(TOOL, { domain: 'example.de' })).registration, { status: 'no_public_lookup' });
});

test('a subdomain is found where the registry gives no dates, as in Australia', async () => {
  const s = await server();
  const known = ['net.au', 'abc.net.au', 'example.au'];
  sources({ registry: (n) => known.includes(n) ? registered(n, undefined, { events: [] }) : from(`https://registry.test/${n}`, '', 400) });
  assert.equal((await s.run(TOOL, { domain: 'news.abc.net.au' })).registration.domain, 'abc.net.au');
  assert.equal((await s.run(TOOL, { domain: 'shop.example.au' })).registration.domain, 'example.au');
  assert.deepEqual((await s.run(TOOL, { domain: 'gone.net.au' })).registration, { status: 'not_registered' });
});

test('a registry that gives no date is still a registration', async () => {
  const s = await server();
  sources({ registry: (n) => registered(n, undefined, { events: [] }) });
  const r = await s.run(TOOL, { domain: 'example.com' });
  assert.equal(r.registration.status, 'registered');
  assert.equal(r.registration.registered, undefined);
});

test('signs of life before the registration date are pointed out', async () => {
  const s = await server();
  sources({ registry: (n) => registered(n, '2015-06-09T00:00:00Z') });
  const { notes } = await s.run(TOOL, { domain: 'example.com' });
  assert.equal(notes.length, 1);
  assert.match(notes[0], /first capture \(1999-01-25\)/);
  assert.match(notes[0], /certificate \(2012-03-04\)/);
  assert.match(notes[0], /earlier than the registration date/);
});

test('names outside the domain and duplicate wildcard rows are handled', async () => {
  const s = await server();
  sources({ certs: () => Response.json([cert('*.example.com\nExample.com\nother.org\nnotexample.com\nme@example.com', '2020-01-01T00:00:00', '2020-04-01T00:00:00')]) });
  const r = await s.run(TOOL, { domain: 'example.com' });
  assert.deepEqual(r.certificates.names.map(n => n.name), ['*.example.com', 'example.com']);
});

test('a long list of names is cut and counted', async () => {
  const s = await server();
  sources({ certs: () => Response.json(Array.from({ length: 250 }, (_, i) => cert(`s${i}.example.com`, '2020-01-01T00:00:00', '2020-04-01T00:00:00'))) });
  const { certificates } = await s.run(TOOL, { domain: 'example.com' });
  assert.equal(certificates.names.length, 200);
  assert.equal(certificates.namesOmitted, 50);
});

test('no certificates is an answer, not a failure', async () => {
  const s = await server();
  sources({ certs: () => Response.json([]) });
  const r = await s.run(TOOL, { domain: 'example.com' });
  assert.deepEqual(r.certificates, { total: 0, names: [] });
  assert.equal(r.failedCount, 0);
});

test('one failed source is named and the others still answer', async () => {
  const s = await server();
  let tries = 0;
  sources({ certs: () => { tries++; return new Response('<h1>502 Bad Gateway</h1>', { status: 502 }); } });
  const r = await s.run(TOOL, { domain: 'example.com' });
  assert.equal(tries, 3);
  assert.equal(r.failedCount, 1);
  assert.match(r.certificates.error, /crt\.sh.*HTTP 502/);
  assert.equal(r.registration.registered, '1998-06-09');
  // Not cached: the next call asks again
  sources();
  assert.equal((await s.run(TOOL, { domain: 'example.com' })).certificates.total, 3);
});

test('an unreadable reply is a failure, not an empty history', async () => {
  const s = await server();
  sources({ certs: () => new Response('<html>busy</html>'), registry: (n) => from('https://registry.test/', '<html>') });
  const r = await s.run(TOOL, { domain: 'example.com' });
  assert.match(r.certificates.error, /could not be read/);
  assert.match(r.registration.error, /could not be read/);
  assert.equal(r.failedCount, 2);
});

test('Retry-After is honoured, and a block at the Archive leaves the rest working', async () => {
  const s = await server();
  let n = 0;
  sources({
    registry: (name) => n++ ? registered(name, '1998-06-09T04:00:00Z') : new Response('', { status: 429, headers: { 'Retry-After': '10' } }),
    index: () => new Response('suspected abusive bot traffic', { status: 429 })
  });
  const r = await s.run(TOOL, { domain: 'example.com' });
  assert.deepEqual(s.waits, [10000]);
  assert.equal(r.registration.registered, '1998-06-09');
  assert.match(r.firstCapture.error, /suspected bot traffic/);
  assert.equal(s.client.getRateLimiter().pausedUntil('registry'), null);
});

test('a rate limit at the Archive does not stop the registry or the certificate log', async () => {
  const s = await server();
  stub(() => new Response('slow down', { status: 429 }));
  assert.equal((await s.run('wayback_get_snapshots', { url: 'other.com' })).error.code, 'RATE_LIMITED');
  const asked = [];
  stub((url) => {
    asked.push(new URL(url).hostname);
    return url.includes('rdap.org') ? registered('example.com', '2015-01-01T00:00:00Z') : from(url, CERTS);
  });
  const r = await s.run(TOOL, { domain: 'example.com', model: 'claude-opus-5-6' });
  assert.deepEqual(asked.sort(), ['crt.sh', 'rdap.org']);
  assert.equal(r.registration.registered, '2015-01-01');
  assert.match(r.firstCapture.error, /rate limiting/);
  const { endpoints } = await s.run('wayback_usage_report', {});
  assert.equal(endpoints.registry.nextTry, undefined);
  assert.ok(endpoints.cdx.nextTry);
});

test('when every source fails the call is an error', async () => {
  const s = await server();
  const down = () => new Response('', { status: 400 + 3 });
  sources({ registry: down, certs: down, index: down });
  const result = await s.call(TOOL, { domain: 'example.com' });
  assert.equal(result.isError, true);
  assert.match(result.text, /registry/);
  assert.match(result.text, /crt\.sh/);
});

test('what is not a domain name is refused before anything is sent', async () => {
  const s = await server();
  const urls = sources();
  for (const domain of ['', 'localhost', '192.168.1.1', 'http://[::1]/', 'two words.com']) {
    const result = await s.call(TOOL, { domain });
    assert.equal(result.code, 'INVALID_INPUT', domain);
  }
  assert.equal(urls.length, 0);
});

test('international names are looked up in their ASCII form', async () => {
  const s = await server();
  const urls = sources();
  await s.run(TOOL, { domain: 'münchen.com' });
  assert.ok(urls.includes('https://rdap.org/domain/xn--mnchen-3ya.com'));
});

test('the usage report keeps these requests out of the Archive\'s totals', async () => {
  const s = await server();
  sources();
  await s.run(TOOL, { domain: 'example.com' });
  const r = await s.run('wayback_usage_report', {});
  assert.equal(r.requests.total, 1);
  assert.equal(r.endpoints.registry.requests, 1);
  assert.equal(r.endpoints.certificates.requests, 1);
});

test('the domain command prints a short history and names what failed', async () => {
  const s = await server();
  sources({ registry: (n) => registered(n, '2015-06-09T00:00:00Z') });
  const { text, code } = await run(['domain', 'example.com'], s.client);
  assert.equal(code, 0);
  assert.match(text, /^example\.com: registered 2015-06-09, expires 2030-06-08/);
  assert.match(text, /https:\/\/web\.archive\.org\/web\/19990125000000\/http:\/\/example\.com\//);
  assert.match(text, /2012-03-04 {2}2013-03-04 {2}shop\.example\.com/);
  assert.match(text, /earlier than the registration date/);

  const other = await server(tempDir());
  sources({ certs: () => new Response('', { status: 403 }), registry: noService, index: () => cdx(HEADER, []) });
  const failed = await run(['domain', 'example.de'], other.client);
  assert.match(failed.text, /COULD NOT CHECK certificates: /);
  assert.match(failed.text, /no public registration lookup/i);
  assert.match(failed.text, /No capture of the homepage/);
});
