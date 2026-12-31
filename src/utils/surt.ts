// Session ids the index drops from addresses
const PATH_SESSION = [
  /^(.*?)(?:\((?:[a-z]\([0-9a-z]{24}\))+\)\/)([^?]+\.aspx.*)$/i,
  /^(.*?)(?:\([0-9a-z]{24}\)\/)([^?]+\.aspx.*)$/i,
  /^(.*?);jsessionid=[0-9a-z]{32}(.*)$/i
];
const QUERY_SESSION = [
  /^(.*)jsessionid=[0-9a-z]{32}(?:&(.*))?$/i,
  /^(.*)phpsessid=[0-9a-z]{32}(?:&(.*))?$/i,
  /^(.*)sid=[0-9a-z]{32}(?:&(.*))?$/i,
  /^(.*)aspsessionid[a-z]{8}=[a-z]{24}(?:&(.*))?$/i,
  /^(.*)cfid=[^&]+&cftoken=[^&]+(?:&(.*))?$/i
];

const dropSession = (text: string, patterns: RegExp[]) =>
  patterns.reduce((value, pattern) => value.replace(pattern, (_, before, after) => before + (after ?? '')), text);

/** Undo percent-encoding completely, then encode again only what has to be, byte by byte */
function escapeOnce(text: string): string {
  let bytes = Buffer.from(text, 'utf8').toString('latin1');
  for (let before = ''; before !== bytes;) {
    before = bytes;
    bytes = bytes.replace(/%([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  }
  return bytes.replace(/[\x00-\x20\x7f-\xff#%]/g, c => '%' + c.charCodeAt(0).toString(16).padStart(2, '0'));
}

/** Keys from `from` up to, but not including, `until` */
export interface KeyRange {
  from: string;
  until: string;
}

/** The keys of a whole site or a part of it. They follow one another: subdomains (com,example,shop) come right after com,example) */
export function siteKeys(url: string, matchType: 'exact' | 'prefix' | 'host' | 'domain'): KeyRange | null {
  const key = surtKey(url);
  if (!key) return null;
  const host = key.slice(0, key.indexOf(')')).replace(/:\d+$/, '');
  if (matchType === 'domain') return { from: `${host})`, until: `${host}-` };  // "-" sorts right after ","
  const start = matchType === 'exact' ? `${key} ` : matchType === 'host' ? key.slice(0, key.indexOf(')') + 1) : key;
  return { from: start, until: start.slice(0, -1) + String.fromCharCode(start.charCodeAt(start.length - 1) + 1) };
}

/** The index orders ?id=1&id2=3 by name first, which sorting the whole text would not: "2" comes before "=" */
function byNameThenValue(a: string, b: string): number {
  const [[nameA, valueA], [nameB, valueB]] = [a, b].map(arg => {
    const at = arg.indexOf('=');
    return at === -1 ? [arg, ''] : [arg.slice(0, at), arg.slice(at)];  // no value sorts before an empty one
  });
  if (nameA !== nameB) return nameA < nameB ? -1 : 1;
  return valueA < valueB ? -1 : valueA > valueB ? 1 : 0;
}

/**
 * The key a page has in Common Crawl's index: https://www.example.com/A?b=1 is com,example)/a?b=1.
 * Null when the address cannot be looked up.
 */
export function surtKey(input: string): string | null {
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(input) ? input : `https://${input}`);
  } catch {
    return null;
  }

  const host = url.hostname.replace(/\.$/, '').replace(/^www\d*\./, '');
  if (!host.includes('.') || /^[\d.]+$/.test(host)) return null;

  let path = escapeOnce(url.pathname).replace(/\/{2,}/g, '/').toLowerCase();
  path = dropSession(path, PATH_SESSION);
  if (path.length > 1) path = path.replace(/\/$/, '');

  let query = escapeOnce(url.search.slice(1)).toLowerCase();
  query = dropSession(query, QUERY_SESSION);
  if (query) query = '?' + query.split('&').sort(byNameThenValue).join('&');

  return `${host.split('.').reverse().join(',')}${url.port ? `:${url.port}` : ''})${path}${query}`;
}
