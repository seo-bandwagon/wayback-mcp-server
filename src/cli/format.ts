import type {
  AvailabilityResponse,
  BulkCheckResponse,
  ChangesTimelineResponse,
  CompareSnapshotsResponse,
  SiteUrl,
  SiteUrlsResponse,
  SnapshotContentResponse,
  SnapshotsResponse,
  WaybackError
} from '../types/index.js';
import type { DomainHistory } from '../api/domain.js';
import type { ResearchResult } from '../api/research.js';
import type { usageReport } from '../api/usage.js';
import type { Endpoint } from '../utils/rate-limiter.js';

const ARCHIVE = 'https://web.archive.org/web';
const BY_HAND = 'The date requested can be opened in a browser';
const secure = (url: string) => url.replace(/^http:/, 'https:');
/** Quoted for a shell: the key holds an archived address, which anyone can choose */
const shellWord = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
const lines = (...parts: (string | false | undefined)[]) => parts.filter(p => typeof p === 'string').join('\n');

// Everything but tab and newline: archived pages could use the rest to control a terminal
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;
export const printable = (text: string) => text.replace(CONTROL, '');
/** JSON already escapes the lower ones; escape the others the same way, so the value is unchanged */
export const printableJson = (json: string) => json.replace(CONTROL, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

export function failure({ code, message, details }: WaybackError): string {
  return lines(`LOOKUP FAILED (${code}): ${message}`, details && outline(details));
}

const KINDS: Record<Endpoint, string> = {
  availability: 'checks (check, bulk)',
  cdx: 'lists (snapshots, timeline, urls)',
  content: 'page reads (content, compare, analyze, links, research)',
  commoncrawl: 'Common Crawl',
  registry: 'domain registrations (domain)',
  certificates: 'certificate log (domain)'
};
const minute = (time: number | string) => `${new Date(time).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

export function blocked(endpoint: Endpoint, until: number): string {
  return `BLOCKED: the Internet Archive refused this network. Its ${KINDS[endpoint]} are paused until ${minute(until)} (now ${minute(Date.now())}). The other commands still work.`;
}

export function usage(r: ReturnType<typeof usageReport>): string {
  const endpoints = r.endpoints as Record<string, { nextTry?: string } | undefined>;
  const outcomes = (counts: Record<string, number>) => Object.entries(counts).map(([outcome, n]) => `${n} ${outcome}`).join(', ');
  return lines(
    ...(Object.keys(KINDS) as Endpoint[]).map(e => {
      const until = endpoints[e]?.nextTry;
      return `${KINDS[e]}: ${until ? `PAUSED until ${minute(until)} (now ${minute(Date.now())})` : 'working'}`;
    }),
    `${r.requests.total} requests to the Internet Archive in ${r.period.days} days${r.requests.total > 0 ? `: ${outcomes(r.requests.byOutcome)}` : ''}`,
    ...r.refusals.map(x => `${x.outcome} from ${minute(x.time)}: ${x.url}\n  before it: ${x.requestsInMinuteBefore} requests in a minute, ${x.requestsInHourBefore} in an hour, ${x.requestsInDayBefore} in a day\n  ${x.reply ?? ''}`)
  );
}

export function check(r: AvailabilityResponse): string {
  const c = r.closestSnapshot;
  if (!c) return `No captures found: ${r.url} is not archived.`;
  return lines(`${c.timestamp}  ${c.status}  ${secure(c.url)}`, r.checkedVariant && `Found as ${r.checkedVariant}`);
}

export function bulk(r: BulkCheckResponse): string {
  return lines(
    `${r.archivedCount} archived, ${r.notArchivedCount} not archived, ${r.failedCount} could not be checked`,
    ...r.results.map(x => {
      if (x.isArchived === null) return `COULD NOT CHECK  ${x.url}  ${x.error}`;
      if (!x.closestSnapshot) return `not archived     ${x.url}`;
      const count = x.snapshotCount === undefined ? '' : `  ${x.snapshotCount} captures`;
      return `${x.closestSnapshot.timestamp}   ${x.url}${count}${x.error ? `  ${x.error}` : ''}`;
    }),
    r.archivedCount > 0 && `Links: ${ARCHIVE}/<timestamp>/<url>`
  );
}

/** What a thinned list is made of */
const KEPT: Record<string, string> = {
  daily: 'the first of each day',
  monthly: 'the first of each month',
  yearly: 'the first of each year',
  digest: 'one for each run of identical ones'
};

export function snapshots(r: SnapshotsResponse, args: Record<string, unknown>): string {
  if (r.snapshots.length === 0) {
    const status = args.statusFilter ?? '200';
    return `No captures found for ${r.url}` + (status === 'all' ? '.' : ` with status ${status}. --status-filter all includes redirects and errors.`);
  }
  const onePage = (args.matchType ?? 'exact') === 'exact';
  const kept = KEPT[String(args.collapse)];
  const n = r.totalSnapshots;
  const count = r.truncated && onePage ? `The first ${n === 1 ? 'capture' : `${n} captures`}` : n === 1 ? '1 capture' : `${n} captures`;
  const last = r.snapshots.at(-1)!.timestamp;
  // http, https and www count as one page, and are often captured in the same second
  const perSecond = new Map<string, number>();
  for (const s of r.snapshots) perSecond.set(s.timestamp, (perSecond.get(s.timestamp) ?? 0) + 1);
  return lines(
    `${count}${kept ? `, ${kept}` : ''}, ${r.dateRange.first} to ${r.dateRange.last}. Links: ${ARCHIVE}/<timestamp>/${onePage ? r.url : '<url>'}`,
    ...r.snapshots.map(s => `${s.timestamp}  ${s.statusCode}${onePage && perSecond.get(s.timestamp) === 1 ? '' : `  ${s.originalUrl}`}`),
    r.truncated && (onePage && last !== r.snapshots[0].timestamp
      ? `More exist after these. Continue with --from ${last} (it lists the last one again)`
      : 'More exist than are listed. Raise --limit, or narrow the URL or dates.')
  );
}

export function timeline(r: ChangesTimelineResponse): string {
  if (r.totalSnapshots === 0) return `No captures found for ${r.url}.`;
  return lines(
    `${r.totalChanges} changes in ${r.totalSnapshots} captures compared, ${r.dateRange.from} to ${r.dateRange.to}. Links: ${ARCHIVE}/<timestamp>/${r.url}`,
    ...r.changeEvents.map(e => `${e.timestamp}  changed since ${e.previousTimestamp}`),
    r.truncated && 'More captures exist after these. Continue with a later --from.'
  );
}

export function urls(r: SiteUrlsResponse): string {
  if (r.urls.length === 0) {
    return lines(`No captures found under ${r.url} ${r.source === 'commoncrawl' ? 'in the Common Crawl crawls read,' : ''} with these filters.`.replace(/ +/g, ' '), r.note);
  }
  const crawlOnly = r.source === 'commoncrawl';
  const extra = r.urls.filter(u => u.source === 'commoncrawl');
  const row = (u: SiteUrl) => [
    u.firstCapture,
    u.url,
    u.captureCount !== undefined && `${u.captureCount} captures to ${u.lastCapture}`,
    u.statusCode !== '200' && u.statusCode,
    u.mimeType !== 'text/html' && u.mimeType
  ].filter(Boolean).join('  ');
  const read = 'Read one with: content <url> <timestamp> --source commoncrawl';
  return lines(
    `${r.totalUrls} URLs${crawlOnly ? ' in Common Crawl' : ''}${r.subdomains.length > 0 ? `, subdomains: ${r.subdomains.join(', ')}` : ''}. ` +
      `First capture, then URL. ${crawlOnly ? read : `Links: ${ARCHIVE}/<timestamp>/<url>`}`,
    ...r.urls.filter(u => u.source !== 'commoncrawl').map(row),
    extra.length > 0 && `\nOnly in Common Crawl (${extra.length}), so without a web.archive.org link. ${read}`,
    ...extra.map(row),
    r.note && `\n${r.note}`,
    r.truncated && r.resumeKey && `More exist. Continue with the same options and ${r.source === 'both' ? '--source wayback ' : ''}--resume-key ${shellWord(r.resumeKey)}`
  );
}

export function content(r: SnapshotContentResponse, args: Record<string, unknown>): string {
  const { textContent, rawHtml, note, url, timestamp, waybackUrl, metadata, source, crawl, waybackBrowserUrl } = r;
  const limit = Number(args.maxContentLength);
  // The tool adds three dots where it cuts
  const cut = textContent !== undefined && textContent.length > limit;
  return lines(
    source === 'wayback'
      ? `${timestamp}  ${secure(waybackUrl ?? url)}`
      : `COMMON CRAWL COPY from ${r.formattedDate}, not the Wayback capture of ${args.timestamp}: ${url} (${crawl})`,
    note,
    waybackBrowserUrl && `${BY_HAND}: ${waybackBrowserUrl}`,
    metadata && outline(metadata),
    textContent !== undefined && `\n${textContent}`,
    cut && `\nText cut at ${limit} characters. --max-content-length raises the limit.`,
    rawHtml !== undefined && `\n${rawHtml}`
  );
}

export function research(r: ResearchResult): string {
  return lines(
    ...r.notes,
    ...r.urls.map(u => `${u.timestamp}  ${u.url}${u.title ? `  ${u.title.replace(/\s+/g, ' ')}` : ''}`),
    r.urls.length > 0 && `Links: ${ARCHIVE}/<timestamp>/<url>`,
    ...r.findings.map(f => `mentions ${f.type}: ${f.timestamp}  ${f.url}`),
    r.externalDomains.length > 0 && `Links out to: ${r.externalDomains.join(', ')}`
  );
}

export function domain(r: DomainHistory): string {
  const { registration: reg, certificates: certs, firstCapture: capture } = r;
  const unchecked = (part: string, { error }: { error: string }) => `COULD NOT CHECK ${part}: ${error}`;
  return lines(
    'error' in reg ? unchecked('registration', reg)
      : reg.status === 'not_registered' ? `${r.domain}: not registered now`
      : reg.status === 'no_public_lookup' ? `${r.domain}: no public registration lookup for this ending, so its registration is unknown`
      : [
          `${reg.domain}: registered ${reg.registered ?? '(date not given)'}`,
          reg.expires && `expires ${reg.expires}`,
          reg.lastChanged && `last changed ${reg.lastChanged}`,
          reg.registrar && `registrar ${reg.registrar}`,
          reg.nameServers?.length && `name servers ${reg.nameServers.join(' ')}`
        ].filter(Boolean).join(', '),
    capture === null ? 'No capture of the homepage in the Wayback Machine'
      : 'error' in capture ? unchecked('first capture', capture)
      : `Homepage first captured ${capture.date}: ${secure(capture.waybackUrl)}`,
    ...r.notes,
    'error' in certs ? unchecked('certificates', certs)
      : certs.total === 0 ? 'No public certificates found'
      : `${certs.total} certificates, issued ${certs.firstIssued} to ${certs.lastIssued}. First issued, last expiry, name:`,
    ...('names' in certs ? certs.names.map(n => `${n.firstIssued}  ${n.lastExpires}  ${n.name}`) : []),
    'namesOmitted' in certs && certs.namesOmitted !== undefined && `${certs.namesOmitted} newer names not listed`
  );
}

/** The note first: it says which archive or capture the rest is about */
export function noted(r: { note?: string }): string {
  const { note, ...rest } = r;
  return lines(note, outline(rest));
}

export function compare(r: CompareSnapshotsResponse): string {
  if (r.snapshot1.timestamp !== r.snapshot2.timestamp) return noted(r);
  // "No changes" would read as a finding, where only one capture was looked at
  const { summary, daysBetween, hasChanges, changes, ...rest } = r;
  return noted(rest);
}

/** Nothing worth a line: empty, or a part that says it did not change */
function isEmpty(value: unknown): boolean {
  if (value === null || value === undefined || value === '' || value === false) return true;
  if (typeof value !== 'object') return false;
  if ('changed' in value && value.changed === false) return true;
  return Object.values(value).every(isEmpty);
}

/** Any result as indented "name: value" lines, without the parts that say nothing */
export function outline(value: object, _args?: unknown, indent = ''): string {
  return Object.entries(value).filter(([, v]) => !isEmpty(v)).map(([key, v]) => {
    const label = Array.isArray(value) ? `${indent}-` : `${indent}${key === 'waybackBrowserUrl' ? BY_HAND : key}:`;
    if (typeof v !== 'object') return `${label} ${String(v).replace(/\n/g, `\n${indent}  `)}`;
    if (Array.isArray(v) && v.every(item => typeof item !== 'object') && v.join(', ').length <= 100) return `${label} ${v.join(', ')}`;
    return `${label}\n${outline(v, undefined, `${indent}  `)}`;
  }).join('\n');
}
