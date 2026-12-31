import { gunzipSync } from 'zlib';
import { WaybackApiError, ERROR_CODES } from '../types/index.js';

// Largest page we unpack; a small download can unpack to far more
const MAX_BYTES = 20 * 1024 * 1024;
// Where a page has to declare its character set
const CHARSET_SCAN_BYTES = 4096;
const HEADER_SCAN_CHARS = 200;
// Bytes 80 to 9F in windows-1252. Some Node versions (20 and 25.2 among them) decode them as control characters
const WINDOWS_1252 = '€\x81‚ƒ„…†‡ˆ‰Š‹Œ\x8dŽ\x8f\x90‘’“”•–—˜™š›œ\x9džŸ';

const unreadable = (reason: string) => new WaybackApiError({
  code: ERROR_CODES.PARSE_ERROR,
  message: `Common Crawl's copy could not be read: ${reason}`
});

function unpack(data: Buffer): Buffer {
  try {
    return gunzipSync(data, { maxOutputLength: MAX_BYTES });
  } catch (error) {
    throw unreadable((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE'
      ? `it is larger than ${MAX_BYTES / 1024 / 1024} MB`
      : 'the data is damaged');
  }
}

/** Split a header block from what follows it */
function splitHead(data: Buffer): { head: string; rest: Buffer } {
  const end = data.indexOf('\r\n\r\n');
  if (end === -1) throw unreadable('its headers are incomplete');
  return { head: data.toString('latin1', 0, end), rest: data.subarray(end + 4) };
}

function header(head: string, name: string): string | undefined {
  const prefix = `${name.toLowerCase()}:`;
  return head.split('\r\n').find(line => line.toLowerCase().startsWith(prefix))?.slice(prefix.length).trim();
}

/** Decode as a browser would: byte order mark, then the server's word, then the page's own */
function decode(body: Buffer, contentType: string): string {
  if (body.length >= 2 && body[0] === 0xff && body[1] === 0xfe) return new TextDecoder('utf-16le').decode(body);
  if (body.length >= 2 && body[0] === 0xfe && body[1] === 0xff) return new TextDecoder('utf-16be').decode(body);
  if (body.length >= 3 && body[0] === 0xef && body[1] === 0xbb && body[2] === 0xbf) return new TextDecoder().decode(body);

  const served = contentType.slice(0, HEADER_SCAN_CHARS).match(/charset\s{0,9}=\s{0,9}["']?([\w-]+)/i)?.[1];
  const declared = body.toString('latin1', 0, CHARSET_SCAN_BYTES)
    .match(/<meta[^>]{1,300}?charset\s{0,9}=\s{0,9}["']?([\w-]+)/i)?.[1]
    ?.replace(/^utf-16.*$/i, 'utf-8');  // a page whose declaration can be read this way is not UTF-16
  try {
    const decoder = new TextDecoder(served ?? declared ?? 'utf-8');
    const text = decoder.decode(body);
    return decoder.encoding === 'windows-1252'
      ? text.replace(/[\x80-\x9f]/g, c => WINDOWS_1252[c.charCodeAt(0) - 0x80])
      : text;
  } catch {
    return new TextDecoder().decode(body);  // a character set that does not exist
  }
}

/** Unpack the one page in a gzipped WARC response record, after checking that it is the page asked for */
export function readWarcRecord(data: Buffer, expectedUrl: string): { html: string; truncated: boolean } {
  const { head: warc, rest } = splitHead(unpack(data));
  if (header(warc, 'WARC-Type') !== 'response') throw unreadable('it is not a page');
  const target = header(warc, 'WARC-Target-URI')?.replace(/^<|>$/g, '');
  if (target !== expectedUrl) throw unreadable('it belongs to another address');

  const length = Number(header(warc, 'Content-Length'));
  const { head: http, rest: page } = splitHead(Number.isInteger(length) ? rest.subarray(0, length) : rest);
  // Bodies are normally stored unpacked even where the headers still say gzip, so go by the bytes
  const body = page[0] === 0x1f && page[1] === 0x8b ? unpack(page) : page;

  return {
    html: decode(body, header(http, 'Content-Type') ?? ''),
    truncated: header(warc, 'WARC-Truncated') !== undefined
  };
}
