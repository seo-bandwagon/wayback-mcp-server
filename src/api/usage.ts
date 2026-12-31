import type { WaybackClient } from './client.js';
import type { RequestEntry, ToolEntry } from '../utils/request-log.js';
import type { Endpoint } from '../utils/rate-limiter.js';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const isRefusal = (r: RequestEntry) => r.outcome === 'blocked' || r.outcome === 'rate_limited';
/** Who received it. Everything but the Internet Archive's own endpoints is a service by itself. */
const receiver = ({ endpoint }: RequestEntry) =>
  endpoint === 'availability' || endpoint === 'cdx' || endpoint === 'content' ? 'archive' : endpoint;
const time = (r: { t: string }) => Date.parse(r.t);

function countBy<T>(items: T[], key: (item: T) => string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of items) counts[key(item)] = (counts[key(item)] || 0) + 1;
  return counts;
}

/** The most requests sent within any window of this length */
function busiest(requests: RequestEntry[], windowMs: number): number {
  let most = 0;
  let start = 0;
  requests.forEach((r, i) => {
    while (time(requests[start]) <= time(r) - windowMs) start++;
    most = Math.max(most, i - start + 1);
  });
  return most;
}

/**
 * Summarize the request log: how much was sent, what was refused, and how busy
 * we were just before each refusal began. Sends nothing.
 */
export function usageReport(client: WaybackClient, days: number) {
  const since = Date.now() - days * DAY;
  // One day more, to count what came before a refusal at the start of the period
  const entries = client.log.read(since - DAY);
  const all = entries.filter((e): e is RequestEntry => e.type === 'request');
  const recent = all.filter(r => time(r) >= since);
  const requests = recent.filter(r => receiver(r) === 'archive');
  const calls = entries.filter((e): e is ToolEntry =>
    e.type === 'tool' && time(e) >= since && e.tool !== 'wayback_usage_report');

  const endpoints: Record<string, unknown> = {};
  for (const endpoint of ['availability', 'cdx', 'content', 'commoncrawl', 'registry', 'certificates'] as Endpoint[]) {
    const own = recent.filter(r => r.endpoint === endpoint);
    const pausedUntil = client.getRateLimiter().pausedUntil(endpoint);
    if (own.length === 0 && !pausedUntil) continue;
    endpoints[endpoint] = {
      requests: own.length,
      byOutcome: countBy(own, r => r.outcome),
      busiestMinute: busiest(own, MINUTE),
      busiestHour: busiest(own, HOUR),
      lastSuccess: own.filter(r => r.outcome === 'ok').at(-1)?.t ?? null,
      lastRefusal: own.filter(isRefusal).at(-1)?.t ?? null,
      pausedByBlock: pausedUntil !== null,
      nextTry: pausedUntil ? new Date(pausedUntil).toISOString() : undefined
    };
  }

  // A refusal begins where the request before it on that endpoint was not refused
  const previous = new Map<string, RequestEntry>();
  const refusals = [];
  for (const r of all) {
    const before = previous.get(r.endpoint);
    previous.set(r.endpoint, r);
    if (!isRefusal(r) || (before && isRefusal(before)) || time(r) < since) continue;
    // Only what the same service received
    const sentWithin = (ms: number) => all.filter(o => o !== r && receiver(o) === receiver(r) && time(o) <= time(r) && time(o) > time(r) - ms).length;
    refusals.push({
      time: r.t,
      endpoint: r.endpoint,
      outcome: r.outcome,
      tool: r.tool,
      url: r.url,
      requestsInMinuteBefore: sentWithin(MINUTE),
      requestsInHourBefore: sentWithin(HOUR),
      requestsInDayBefore: sentWithin(DAY),
      reply: r.reply
    });
  }

  const tools: Record<string, { calls: number; requests: number; answeredFromCache: number; errors: Record<string, number> }> = {};
  for (const call of calls) {
    const tool = tools[call.tool] ??= { calls: 0, requests: 0, answeredFromCache: 0, errors: {} };
    tool.calls++;
    tool.requests += call.requests;
    if (call.error) tool.errors[call.error] = (tool.errors[call.error] || 0) + 1;
    else if (call.requests === 0) tool.answeredFromCache++;
  }

  return {
    period: { days, from: new Date(since).toISOString(), to: new Date().toISOString() },
    requests: {
      total: requests.length,
      byOutcome: countBy(requests, r => r.outcome),
      byDay: countBy(requests, r => r.t.slice(0, 10)),
      sessions: new Set(requests.map(r => r.session)).size
    },
    endpoints,
    refusals: refusals.slice(-10),
    tools,
    logFolder: client.log.dir,
    note: 'The totals under requests are for the Internet Archive; Common Crawl, the domain registries and the certificate log have their own lines under endpoints, and the counts per tool include all of them. Counts only requests sent by this server. Browsers, curl and other scripts on the same network also reach these services and are not included. Times are UTC.'
  };
}
