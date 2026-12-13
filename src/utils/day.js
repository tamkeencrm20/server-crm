import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc.js';
import timezone from 'dayjs/plugin/timezone.js';
import { DEFAULT_TIMEZONE } from '../config/constants.js';

dayjs.extend(utc);
dayjs.extend(timezone);

/**
 * A day, as the centre reckons one.
 *
 * Everything here exists because a day is not twenty-four hours starting at
 * UTC midnight, and the server is the one place that believed it was. Railway
 * runs in UTC, so `new Date().setHours(0,0,0,0)` meant 04:00 in Dubai: a lead
 * that arrived at 01:00 was filed under yesterday, and "today's leads" missed
 * the first four hours of every day. Two charts on the same page disagreed,
 * because one passed a timezone to $dateToString and the other did not.
 *
 * The browser was no better: it reckoned a day by wherever the laptop was.
 * The person reading the numbers may be anywhere; the business is not.
 *
 * So: one timezone, named once, used on both sides.
 */
export const APP_TIMEZONE = process.env.APP_TIMEZONE || DEFAULT_TIMEZONE;

/**
 * The first instant of the day a moment falls in, in the centre's timezone.
 * @param {string|Date|undefined} value
 * @returns {Date}
 */
export function startOfDay(value = new Date()) {
  return dayjs(value).tz(APP_TIMEZONE).startOf('day').toDate();
}

/**
 * The last instant of that day, inclusive — 23:59:59.999 local.
 *
 * Inclusive because the filters compare with $lte and a range the user chose
 * as "the 3rd to the 5th" has to contain everything that happened on the 5th.
 *
 * @param {string|Date|undefined} value
 * @returns {Date}
 */
export function endOfDay(value = new Date()) {
  return dayjs(value).tz(APP_TIMEZONE).endOf('day').toDate();
}

/** Midnight tonight-just-gone, in the centre's timezone. */
export function startOfToday() {
  return startOfDay(new Date());
}

/**
 * Read a filter bound the client sent.
 *
 * A full timestamp is honoured as given — the browser already worked out
 * which instant it meant. A bare "2026-12-13" is a date, not an instant, and
 * is read as that whole day here rather than as UTC midnight, which is the
 * previous evening and shifts the answer by a day.
 *
 * @param {string|Date|undefined} value
 * @param {'start'|'end'} edge
 * @returns {Date|undefined}
 */
export function boundary(value, edge) {
  if (!value) return undefined;
  const text = value instanceof Date ? value.toISOString() : String(value);
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(text.trim());
  if (!dateOnly) return new Date(text);
  return edge === 'end' ? endOfDay(text.trim()) : startOfDay(text.trim());
}
