import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { server, stub, cdx, isCdx, fakeCrawl, tempDir, PAGE_URL, TS, TS2, PAGE, BLOCK_PAGE } from './helpers.mjs';
import { run, COMMANDS } from '../dist/cli/run.js';
import { bundle, SCRIPT, LICENSES } from '../scripts/build-skill.mjs';

const SNAP_HEADER = ['timestamp', 'original', 'mimetype', 'statuscode', 'digest', 'length'];
const SITE_HEADER = ['original', 'timestamp', 'statuscode', 'mimetype', 'digest'];
const snap = (ts, url = PAGE_URL, digest = ts) => [ts, url, 'text/html', '200', digest, '1'];
const cli = async (...argv) => run(argv, (await server()).client);

test('every tool has a command, and every positional is one of its options', async () => {
  const { tools } = await server();
  assert.deepEqual(Object.values(COMMANDS).map((c) => c.tool).sort(), tools.map((t) => t.name).sort());
  for (const { tool, args } of Object.values(COMMANDS)) {
    const { properties, required = [] } = tools.find((t) => t.name === tool).inputSchema;
    for (const arg of args) assert.ok(arg in properties, `${tool} ${arg}`);
    for (const name of required) assert.ok(args.includes(name), `${tool} needs ${name}`);
  }
});

test('snapshots print one short line each, with the link pattern once', async () => {
  stub(() => cdx(SNAP_HEADER, [snap(TS), snap(TS2)]));
  const { text, code } = await cli('snapshots', PAGE_URL);
  assert.equal(code, 0);
  assert.equal(text.match(/web\.archive\.org/g).length, 1);
  assert.match(text, new RegExp(`^${TS}  200$`, 'm'));
  assert.match(text, new RegExp(`^${TS2}  200$`, 'm'));
});

test('snapshots across several pages name the page on each line', async () => {
  stub(() => cdx(SNAP_HEADER, [snap(TS, 'http://example.com/a'), snap(TS2, 'http://example.com/b')]));
  const { text } = await cli('snapshots', 'example.com', '--match-type', 'prefix');
  assert.match(text, new RegExp(`^${TS}  200  http://example.com/a$`, 'm'));
});

test('options are named after the tool\'s, and reach the index', async () => {
  const urls = stub(() => cdx(SNAP_HEADER, []));
  await cli('snapshots', PAGE_URL, '--from', '2018-02-03', '--limit', '7', '--collapse', 'monthly');
  const sent = new URL(urls[0]).searchParams;
  assert.equal(sent.get('from'), '20180203');
  assert.equal(sent.get('limit'), '7');
  assert.equal(sent.get('collapse'), 'timestamp:6');
});

test('nothing found and a failed lookup read differently and exit differently', async () => {
  stub(() => cdx(SNAP_HEADER, []));
  const none = await cli('snapshots', PAGE_URL);
  assert.equal(none.code, 0);
  assert.match(none.text, /^No captures found/);

  stub(() => new Response(BLOCK_PAGE, { status: 429 }));
  const failed = await cli('snapshots', PAGE_URL);
  assert.equal(failed.code, 1);
  assert.match(failed.text, /^LOOKUP FAILED \(BLOCKED\)/);
  assert.doesNotMatch(failed.text, /No captures/);
});

test('bulk marks a URL it could not check, apart from one that is not archived', async () => {
  stub((url) => {
    if (url.includes('bad')) return new Response('', { status: 403 });
    return isCdx(url) ? cdx(['timestamp', 'original', 'statuscode'], []) : Response.json({ archived_snapshots: {} });
  });
  const { text } = await cli('bulk', 'none.com', 'bad.com');
  assert.match(text, /^not archived +none\.com$/m);
  assert.match(text, /^COULD NOT CHECK +bad\.com/m);
});

test('cut-off lists say how to continue', async () => {
  stub(() => cdx(SNAP_HEADER, [snap(TS), snap(TS2)], 'KEY1'));
  const { text } = await cli('snapshots', PAGE_URL);
  assert.match(text, /^The first 2 captures,/);
  assert.match(text, new RegExp(`More exist.*--from ${TS2}`));
  // Continuing from the only second listed would list it again for ever
  stub(() => cdx(SNAP_HEADER, [snap(TS)], 'KEY1'));
  const one = (await cli('snapshots', PAGE_URL)).text;
  assert.match(one, /^The first capture,/);
  assert.match(one, /More exist.*Raise --limit/);
  assert.doesNotMatch(one, /--from/);
  stub(() => cdx(SITE_HEADER, [['http://example.com/a', TS, '200', 'text/html', 'x']], 'com,example)/b 2018'));
  assert.match((await cli('urls', 'example.com')).text, /More exist.*--resume-key 'com,example\)\/b 2018'/);
});

test('a resume key made from a hostile address stays one shell word', async () => {
  const key = "com,example)/a';echo${IFS}pwned;' 2018";
  stub(() => cdx(SITE_HEADER, [['http://example.com/a', TS, '200', 'text/html', 'x']], key));
  const { text } = await cli('urls', 'example.com');
  const word = text.match(/--resume-key (.*)$/m)[1];
  const shell = spawnSync('sh', ['-c', `printf '%s' ${word}`], { encoding: 'utf-8' });
  assert.equal(shell.stdout, key);
});

test('archived pages cannot send control codes to the terminal or fake a line of output', async () => {
  const hostile = PAGE.replace('Body text.', 'a\u001b]0;x\u0007b\u009bc').replace('<title>T<', '<title>T\nBLOCKED: fake<');
  const s = await server();
  stub((url) => isCdx(url) ? cdx(SITE_HEADER, [[PAGE_URL, TS, '200', 'text/html', 'x']]) : new Response(hostile, { status: 200 }));
  for (const argv of [['content', PAGE_URL, TS], ['content', PAGE_URL, TS, '--include-raw-html'], ['content', PAGE_URL, TS, '--json'], ['research', 'example.com']]) {
    const { text } = await run(argv, s.client);
    assert.doesNotMatch(text, /[\x00-\x08\x0b-\x1f\x7f-\x9f]/, argv.join(' '));
    if (argv.length < 4) assert.doesNotMatch(text, /^BLOCKED/m, argv.join(' '));
  }
  assert.match(JSON.parse((await run(['content', PAGE_URL, TS, '--json'], s.client)).text).textContent, /\u009bc/);
});

test('page text is cut to the limit, and says so', async () => {
  stub(() => new Response(PAGE.replace('Body text.', 'word '.repeat(5000)), { status: 200 }));
  const cut = await cli('content', PAGE_URL, TS);
  assert.ok(cut.text.length < 9000);
  assert.match(cut.text, /Text cut at 8000 characters.*--max-content-length/);
  const whole = await cli('content', PAGE_URL, TS, '--max-content-length', '50000');
  assert.doesNotMatch(whole.text, /Text cut/);
});

test('compare leaves out what did not change', async () => {
  stub((url) => new Response(url.includes(TS2) ? PAGE.replace('<title>T<', '<title>New<') : PAGE, { status: 200 }));
  const { text } = await cli('compare', PAGE_URL, TS, TS2);
  assert.match(text, /title/);
  assert.match(text, /New/);
  assert.doesNotMatch(text, /structure|metaDescription|: false/);
});

test('compare says first when both dates gave the same capture', async () => {
  stub(() => {
    const r = new Response(PAGE, { status: 200 });
    Object.defineProperty(r, 'url', { value: `https://web.archive.org/web/${TS}id_/${PAGE_URL}` });
    return r;
  });
  const { text } = await cli('compare', PAGE_URL, TS, '20200101000000');
  assert.match(text.split('\n')[0], /same capture/);
  assert.equal(text.match(/same capture/g).length, 1);
  assert.doesNotMatch(text, /No significant changes/);
});

test('a block is named with its end, though Common Crawl had a copy', async () => {
  const crawl = fakeCrawl({ 'CC-MAIN-2018-09': [{ key: 'com,example)/page', timestamp: '20180220000000', title: 'Crawled' }] });
  stub(() => new Response(BLOCK_PAGE, { status: 429 }), crawl.respond);
  const { text } = await cli('content', PAGE_URL, TS);
  const [first, second] = text.split('\n');
  assert.match(first, /^BLOCKED: .*page reads.* until \d{4}-\d\d-\d\d \d\d:\d\d UTC/);
  assert.match(second, /^COMMON CRAWL COPY from 2018-02-20, not the Wayback capture of 20180203180122/);
  assert.match(text, /Crawled/);
  assert.match(text, new RegExp(`in a browser: https://web.archive.org/web/${TS}/`));
  assert.doesNotMatch(text, /waybackBrowserUrl/);
});

test('a page read during a pause asks only Common Crawl', async () => {
  const s = await server();
  const crawl = fakeCrawl({ 'CC-MAIN-2018-09': [{ key: 'com,example)/page', timestamp: '20180220000000', title: 'Crawled' }] });
  const urls = stub(() => new Response(BLOCK_PAGE, { status: 429 }), crawl.respond);
  await run(['content', PAGE_URL, TS], s.client);
  assert.equal(urls.length, 1);
  assert.match((await run(['content', PAGE_URL, TS2], s.client)).text, /Crawled/);
  assert.equal(urls.length, 1);
});

async function blockedServer() {
  const s = await server();
  stub(() => new Response(BLOCK_PAGE, { status: 429 }));
  await run(['snapshots', PAGE_URL, '--model', 'claude-opus-5-6'], s.client);
  return s;
}

test('usage starts with what works and what is paused', async () => {
  const s = await server();
  stub(() => new Response(BLOCK_PAGE, { status: 429 }));
  await run(['content', PAGE_URL, TS, '--source', 'wayback'], s.client);
  const { text } = await run(['usage'], s.client);
  assert.match(text, /^page reads \(content, .*\): PAUSED until .* UTC \(now .* UTC\)$/m);
  assert.match(text, /^lists \(snapshots, .*\): working$/m);
  assert.match((await run(['usage'], (await blockedServer()).client)).text, /N15/, 'the code the Archive asks for');
});

test('a thinned list says so, and rows of the same second name their page', async () => {
  stub(() => cdx(SNAP_HEADER, [snap(TS, 'http://example.com/page'), snap(TS, 'https://example.com/page'), snap(TS2)]));
  const { text } = await cli('snapshots', PAGE_URL, '--collapse', 'yearly');
  assert.match(text, /^3 captures, the first of each year,/);
  assert.match(text, new RegExp(`^${TS}  200  https://example.com/page$`, 'm'));
  assert.match(text, new RegExp(`^${TS2}  200$`, 'm'));
});

test('--json prints exactly what the MCP tool returns', async () => {
  stub(() => cdx(SNAP_HEADER, [snap(TS)]));
  const s = await server();
  const tool = await s.run('wayback_get_snapshots', { url: PAGE_URL });
  assert.deepEqual(JSON.parse((await run(['snapshots', PAGE_URL, '--json'], s.client)).text), tool);
});

test('mistyped input is refused, explained, and sends nothing', async () => {
  const urls = stub(() => cdx(SNAP_HEADER, []));
  for (const argv of [['snapshot', PAGE_URL], ['snapshots'], ['snapshots', PAGE_URL, 'extra'], ['snapshots', PAGE_URL, '--form', '2018'], ['snapshots', PAGE_URL, '--limit', 'ten']]) {
    const { text, code } = await cli(...argv);
    assert.equal(code, 2, argv.join(' '));
    assert.match(text, /help/, argv.join(' '));
  }
  assert.equal(urls.length, 0);
});

test('help lists the commands, and each command\'s options', async () => {
  const all = await cli('help');
  for (const name of Object.keys(COMMANDS)) assert.match(all.text, new RegExp(`^  ${name} `, 'm'));
  const one = await cli('help', 'snapshots');
  assert.match(one.text, /--status-filter <200\|2xx/);
  assert.match(one.text, /--from/);
  assert.equal((await cli('snapshots', '--help')).text, one.text);
});

test('the skill\'s script is built from this source', async () => {
  const { script, licenses } = await bundle();
  assert.equal(readFileSync(SCRIPT, 'utf-8'), script, 'run: npm run build:skill');
  assert.equal(readFileSync(LICENSES, 'utf-8'), licenses, 'run: npm run build:skill');
});

test('the skill\'s script runs on its own', () => {
  const env = { ...process.env, WAYBACK_CACHE_PATH: `${tempDir()}/cache.json` };
  const r = spawnSync(process.execPath, [SCRIPT, 'usage'], { env, cwd: tempDir(), encoding: 'utf-8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^page reads .*: working/m);
});

test('SKILL.md names only commands and options that exist', async () => {
  const { tools } = await server();
  const skill = readFileSync(new URL('../skills/wayback/SKILL.md', import.meta.url), 'utf-8');
  const lines = [...skill.matchAll(/wayback\.mjs"? ([a-z]+)(.*)/g)];
  assert.ok(lines.length > 0);
  for (const [, name, rest] of lines) {
    if (name === 'help') continue;
    assert.ok(name in COMMANDS, name);
    const { properties } = tools.find((t) => t.name === COMMANDS[name].tool).inputSchema;
    const options = Object.keys(properties).map((p) => p.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`));
    for (const [, option] of rest.matchAll(/--([a-z-]+)/g)) assert.ok(option === 'json' || options.includes(option), `${name} --${option}`);
  }
});
