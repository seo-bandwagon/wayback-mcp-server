import { isIP } from 'net';
import type { WaybackClient } from './client.js';
import { CdxApi } from './cdx.js';
import { CACHE_TTL } from '../cache/cache.js';
import { WaybackApiError, ERROR_CODES } from '../types/index.js';
import { formatError } from '../utils/errors.js';

const REGISTRY = 'https://rdap.org/domain/';
const CERTIFICATES = 'https://crt.sh/';

// First parts of endings such as co.uk and net.au, under which names are registered
const ENDINGS = new Set(['ac', 'asn', 'co', 'com', 'edu', 'go', 'gob', 'gov', 'id', 'ltd', 'me', 'mil', 'ne', 'net', 'nom', 'or', 'org', 'plc', 'sch']);

// Large sites have thousands of names; the oldest come first
const MAX_NAMES = 200;

interface Failure {
  error: string;
}

export interface Registration {
  /** no_public_lookup: the registry of this ending has none, so nothing is known either way */
  status: 'registered' | 'not_registered' | 'no_public_lookup';
  domain?: string;
  registered?: string;
  expires?: string;
  lastChanged?: string;
  registrar?: string;
  nameServers?: string[];
  registryStatus?: string[];
}

export interface Certificates {
  total: number;
  firstIssued?: string;
  lastIssued?: string;
  names: { name: string; firstIssued: string; lastExpires: string }[];
  namesOmitted?: number;
}

export interface FirstCapture {
  timestamp: string;
  date: string;
  waybackUrl: string;
}

export interface DomainHistory {
  domain: string;
  registration: Registration | Failure;
  certificates: Certificates | Failure;
  /** Of the homepage; null when it was never archived */
  firstCapture: FirstCapture | Failure | null;
  notes: string[];
  failedCount: number;
}

/** The parts used of a registry's reply (RDAP, RFC 9083) */
interface RdapDomain {
  status?: string[];
  events?: { eventAction?: string; eventDate?: string }[];
  nameservers?: { ldhName?: string }[];
  entities?: { roles?: string[]; vcardArray?: [string, [string, unknown, string, unknown][]] }[];
}

interface CertificateRow {
  name_value: string;
  not_before: string;
  not_after: string;
}

const day = (date?: string) => date?.slice(0, 10);

function parse<T>(text: string, name: string, isValid: (value: any) => boolean): T {
  try {
    const value = JSON.parse(text);
    if (isValid(value)) return value;
  } catch { /* reported below */ }
  throw new WaybackApiError({ code: ERROR_CODES.PARSE_ERROR, message: `${name} sent a reply that could not be read` });
}

/** The host name in an address or a bare name, in ASCII and without www */
function hostName(input: string): string {
  let host = '';
  try {
    host = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(input) ? input : `http://${input}`).hostname;
  } catch { /* reported below */ }
  host = host.replace(/\.$/, '').replace(/^www\.(?=.*\.)/, '');
  if (!host.includes('.') || isIP(host)) {
    throw new WaybackApiError({ code: ERROR_CODES.INVALID_INPUT, message: `"${input}" is not a domain name such as example.com` });
  }
  return host;
}

/** What is known of a domain name itself: its registration, its certificates and its first capture */
export class DomainApi {
  private readonly cdxApi: CdxApi;

  constructor(private readonly client: WaybackClient) {
    this.cdxApi = new CdxApi(client);
  }

  async getHistory(input: string): Promise<DomainHistory> {
    const domain = hostName(input);
    let failedCount = 0;
    const orFailure = <T>(lookup: Promise<T>): Promise<T | Failure> => lookup.catch(error => {
      failedCount++;
      return { error: formatError(error).error.message };
    });

    const [registration, certificates, firstCapture] = await Promise.all([
      orFailure(this.cached('registration', domain, CACHE_TTL.REGISTRATION, () => this.registration(domain))),
      orFailure(this.cached('certificates', domain, CACHE_TTL.CERTIFICATES, () => this.certificates(domain))),
      orFailure(this.firstCapture(domain))
    ]);

    if (failedCount === 3) {
      const reasons = [registration, certificates, firstCapture].map(part => (part as Failure).error);
      throw new WaybackApiError({ code: ERROR_CODES.API_ERROR, message: `No source answered for ${domain}. ${reasons.join(' ')}` });
    }
    const notes = this.notes(domain, registration, certificates, firstCapture);
    return { domain, registration, certificates, firstCapture, notes, failedCount };
  }

  /**
   * Registries know only the name that was registered, which can sit under an ending of two
   * parts (co.uk). So start from the right. Some registries also answer for the ending itself,
   * without a registration date.
   */
  private async registration(host: string): Promise<Registration> {
    const labels = host.split('.');
    for (let parts = 2; parts <= labels.length; parts++) {
      const domain = labels.slice(-parts).join('.');
      const { status, text, finalUrl } = await this.client.getRecord(REGISTRY + domain, 'registry');
      if (status !== 200) {
        // rdap.org passes every lookup on, unless the ending has no registry it knows of
        if (URL.canParse(finalUrl) && new URL(finalUrl).hostname === new URL(REGISTRY).hostname) return { status: 'no_public_lookup' };
        continue;
      }
      const record = parse<RdapDomain>(text, 'The domain registry', v => typeof v === 'object' && v !== null && !Array.isArray(v));
      const date = (action: string) => day(record.events?.find(e => e.eventAction === action)?.eventDate);
      const registered = date('registration');
      if (!registered && parts === 2 && labels.length > 2 && ENDINGS.has(labels.at(-2)!)) continue;
      const registrar = record.entities?.find(e => e.roles?.includes('registrar'))?.vcardArray?.[1]?.find(([field]) => field === 'fn')?.[3];
      return {
        status: 'registered',
        domain,
        registered,
        expires: date('expiration'),
        lastChanged: date('last changed'),
        registrar: typeof registrar === 'string' ? registrar : undefined,
        nameServers: record.nameservers?.flatMap(n => n.ldhName ? [n.ldhName.toLowerCase().replace(/\.$/, '')] : []),
        registryStatus: record.status
      };
    }
    return { status: 'not_registered' };
  }

  private async certificates(domain: string): Promise<Certificates> {
    const { status, text } = await this.client.getRecord(
      `${CERTIFICATES}?${new URLSearchParams({ q: domain, output: 'json', deduplicate: 'Y' })}`, 'certificates');
    if (status !== 200) {
      throw new WaybackApiError({ code: ERROR_CODES.API_ERROR, message: `The certificate log crt.sh did not answer (HTTP ${status})` });
    }
    const rows = parse<CertificateRow[]>(text, 'The certificate log crt.sh',
      v => Array.isArray(v) && v.every(row => [row?.name_value, row?.not_before, row?.not_after].every(x => typeof x === 'string')));

    const names = new Map<string, { name: string; firstIssued: string; lastExpires: string }>();
    for (const row of rows) {
      const issued = day(row.not_before)!;
      const expires = day(row.not_after)!;
      for (const name of new Set(row.name_value.toLowerCase().split('\n'))) {
        // A certificate can also carry e-mail addresses and other sites' names
        if (name.includes('@') || (name !== domain && !name.endsWith(`.${domain}`))) continue;
        const seen = names.get(name);
        names.set(name, {
          name,
          firstIssued: seen && seen.firstIssued < issued ? seen.firstIssued : issued,
          lastExpires: seen && seen.lastExpires > expires ? seen.lastExpires : expires
        });
      }
    }
    const sorted = [...names.values()].sort((a, b) => a.firstIssued.localeCompare(b.firstIssued) || a.name.localeCompare(b.name));
    const issued = rows.map(row => day(row.not_before)!).sort();
    return {
      total: rows.length,
      firstIssued: issued[0],
      lastIssued: issued.at(-1),
      names: sorted.slice(0, MAX_NAMES),
      namesOmitted: sorted.length > MAX_NAMES ? sorted.length - MAX_NAMES : undefined
    };
  }

  private async firstCapture(domain: string): Promise<FirstCapture | null> {
    const { snapshots: [first] } = await this.cdxApi.getSnapshots({
      url: domain, matchType: 'exact', statusFilter: 'all', collapse: 'none', limit: 1
    });
    return first ? { timestamp: first.timestamp, date: first.formattedDate, waybackUrl: first.waybackUrl } : null;
  }

  private notes(domain: string, registration: Registration | Failure, certificates: Certificates | Failure,
    capture: FirstCapture | Failure | null): string[] {
    if (!('status' in registration) || registration.status !== 'registered') return [];
    const notes: string[] = [];
    if (registration.domain !== domain) {
      notes.push(`The registration is for ${registration.domain}; ${domain} is a name under it.`);
    }
    const { registered } = registration;
    const earlier = registered ? [
      capture && 'date' in capture && capture.date < registered && `the first capture (${capture.date})`,
      'firstIssued' in certificates && certificates.firstIssued! < registered && `the first certificate (${certificates.firstIssued})`
    ].filter(Boolean) : [];
    if (earlier.length > 0) {
      notes.push(`Seen earlier than the registration date (${registered}): ${earlier.join(' and ')}. ` +
        'The name was probably registered before, lapsed and was registered again, possibly by someone else.');
    }
    return notes;
  }

  /** Only answers are kept; a failure throws and is asked again next time */
  private async cached<T>(kind: string, domain: string, ttl: number, load: () => Promise<T>): Promise<T> {
    const cache = this.client.getCache();
    const key = cache.generateKey(kind, { domain });
    const hit = cache.get<T>(key);
    if (hit) return hit;
    const value = await load();
    cache.set(key, value, ttl);
    return value;
  }
}
