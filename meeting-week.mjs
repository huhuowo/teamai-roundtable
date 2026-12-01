import fs from 'node:fs';
import path from 'node:path';

const DAY_MS = 86_400_000;
const FIRST_ROUNDTABLE_WEEK = Date.UTC(2026, 10, 23);

export function meetingWeekDir(date) {
  const year = date.getFullYear();
  const day = Date.UTC(year, date.getMonth(), date.getDate());
  if (!Number.isFinite(day) || day < FIRST_ROUNDTABLE_WEEK) {
    throw new RangeError('Date precedes the roundtable week calendar');
  }

  if (year === 2026) {
    const week = 1 + Math.floor((day - FIRST_ROUNDTABLE_WEEK) / (7 * DAY_MS));
    return `${year}week${week}`;
  }

  const newYear = Date.UTC(year, 0, 1);
  const mondayOffset = (new Date(newYear).getUTCDay() + 6) % 7;
  const week = 1 + Math.floor(((day - newYear) / DAY_MS + mondayOffset) / 7);
  return `${year}week${week}`;
}

export function reserveMeetingNumber(minutesRoot, startedAt) {
  const week = meetingWeekDir(startedAt);
  const reservations = path.join(minutesRoot, week, '.meeting-numbers');
  fs.mkdirSync(reservations, { recursive: true });

  for (let number = 1; ; number += 1) {
    try {
      fs.writeFileSync(path.join(reservations, String(number)), startedAt.toISOString(), { flag: 'wx' });
      return { week, number, automaticTopic: `${week}-第${number}次` };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
}