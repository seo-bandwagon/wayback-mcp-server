import { WaybackApiError, ERROR_CODES } from '../types/index.js';

/**
 * Digits of a date in Wayback order, as precise as the input: 2018, 20180203, 20180203180122.
 * As a range limit the index reads a short date as that whole year, month or day.
 */
export function toDateDigits(input: string): string {
  const value = input.trim();
  if (/^\d{4,14}$/.test(value)) return value;

  // YYYY-MM, YYYY-MM-DD, YYYY-MM-DD HH:MM:SS
  if (/^\d{4}[-/]\d{2}([-/]\d{2}([ T]\d{2}:\d{2}:\d{2}Z?)?)?$/.test(value)) return value.replace(/\D/g, '');

  const date = new Date(value);
  if (!isNaN(date.getTime())) {
    // Written without a time zone, it was read as local time; take the same day back out
    return String(date.getFullYear()).padStart(4, '0') +
      String(date.getMonth() + 1).padStart(2, '0') +
      String(date.getDate()).padStart(2, '0');
  }

  throw new WaybackApiError({
    code: ERROR_CODES.INVALID_TIMESTAMP,
    message: `Cannot read the date "${input}". Use YYYY-MM-DD or YYYYMMDDhhmmss.`
  });
}

/**
 * Normalize various date formats to a full Wayback timestamp (YYYYMMDDhhmmss)
 */
export function normalizeTimestamp(input: string): string {
  const digits = toDateDigits(input);
  // Fill in the first month and day; there is no month or day 00
  return digits + '00000101000000'.slice(digits.length);
}

/**
 * Format a Wayback timestamp to human-readable date (YYYY-MM-DD)
 */
export function formatTimestamp(timestamp: string): string {
  if (timestamp.length < 8) {
    return timestamp;
  }

  const year = timestamp.slice(0, 4);
  const month = timestamp.slice(4, 6);
  const day = timestamp.slice(6, 8);

  return `${year}-${month}-${day}`;
}

/**
 * Whole days since 1970 for a Wayback timestamp (UTC)
 */
export function dayNumber(timestamp: string): number {
  return Date.UTC(
    parseInt(timestamp.slice(0, 4), 10),
    parseInt(timestamp.slice(4, 6), 10) - 1,
    parseInt(timestamp.slice(6, 8), 10)
  ) / (1000 * 60 * 60 * 24);
}

/**
 * Calculate days between two timestamps
 */
export function daysBetween(timestamp1: string, timestamp2: string): number {
  return Math.abs(dayNumber(timestamp2) - dayNumber(timestamp1));
}
