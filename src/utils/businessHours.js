import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc.js';
import timezone from 'dayjs/plugin/timezone.js';

import { DEFAULT_TIMEZONE, DISTRIBUTION_QUIET_HOURS } from '../config/constants.js';

dayjs.extend(utc);
dayjs.extend(timezone);

/**
 * When the branch is awake.
 *
 * Every question here is asked in Dubai time, never the server's. Railway
 * runs in UTC, so "is it 3am?" answered from the process clock would pause
 * distribution at 7am local and resume it at 1pm — precisely inverted, and
 * the kind of bug that looks like the feature simply not working.
 */

/**
 * True while distribution is paused.
 *
 * @param {Date} [at] defaults to now
 */
export function isQuietHours(at = new Date()) {
  const hour = dayjs(at).tz(DEFAULT_TIMEZONE).hour();
  const { startHour, endHour } = DISTRIBUTION_QUIET_HOURS;

  // Written to survive a window that crosses midnight, which this one does
  // not today but would the moment someone set it to 22–06.
  return startHour <= endHour
    ? hour >= startHour && hour < endHour
    : hour >= startHour || hour < endHour;
}

/**
 * The moment distribution resumes, for telling someone when to expect it.
 *
 * @param {Date} [at]
 * @returns {Date}
 */
export function nextDistributionTime(at = new Date()) {
  const local = dayjs(at).tz(DEFAULT_TIMEZONE);
  const { endHour } = DISTRIBUTION_QUIET_HOURS;

  const today = local.hour(endHour).minute(0).second(0).millisecond(0);
  return (local.isBefore(today) ? today : today.add(1, 'day')).toDate();
}

/** For logs and the admin screen: "01:30 Asia/Dubai". */
export function localTimeLabel(at = new Date()) {
  return `${dayjs(at).tz(DEFAULT_TIMEZONE).format('HH:mm')} ${DEFAULT_TIMEZONE}`;
}
