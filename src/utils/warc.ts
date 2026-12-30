import { gunzipSync } from 'zlib';
import { WaybackApiError, ERROR_CODES } from '../types/index.js';

// Largest page we unpack; a small download can unpack to far more
const MAX_BYTES = 20 * 1024 * 1024;
// Where a page has to declare its character set
const CHARSET_SCAN_BYTES = 4096;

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

function decode(body: Buffer, contentType: string): string {
  const declared = /charset\s*=\s*["']?\s*([\w-]+)/i;
  const label = contentType.match(declared)?.[1]
    ?? body.toString('latin1', 0, CHARSET_SCAN_BYTES).match(/<meta[^>]+charset\s*=\s*["']?\s*([\w-]+)/i)?.[1]
    ?? 'utf-8';
  try {
    return new TextDecoder(label).decode(body);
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
