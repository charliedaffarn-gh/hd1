// Pure date helpers for Europe/London calendar days.
//
// Server code runs in UTC on Vercel, so "today" (and anything resolved
// relative to it) has to be derived explicitly from the London clock rather
// than from the process's local time. Dates here are plain "YYYY-MM-DD"
// strings; nothing in this file touches the DOM or the network.

const LONDON = "Europe/London";

const dayFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: LONDON,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const wallClockFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: LONDON,
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function part(parts: Intl.DateTimeFormatPart[], type: Intl.DateTimeFormatPartTypes): number {
  return Number(parts.find((candidate) => candidate.type === type)?.value);
}

// Today's date on the London clock, e.g. "2026-12-07".
export function londonToday(now: Date = new Date()): string {
  const parts = dayFormatter.formatToParts(now);
  const year = String(part(parts, "year")).padStart(4, "0");
  const month = String(part(parts, "month")).padStart(2, "0");
  const day = String(part(parts, "day")).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function isValidIsoDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

// 24-hour "HH:MM".
export function isValidTime(value: string): boolean {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

function toUtcMidnight(iso: string): number {
  const [year, month, day] = iso.split("-").map(Number);
  return Date.UTC(year, month - 1, day);
}

export function addDaysIso(iso: string, days: number): string {
  return new Date(toUtcMidnight(iso) + days * 86_400_000).toISOString().slice(0, 10);
}

// How many days from `from` to `to` (negative if `to` is earlier).
export function daysBetweenIso(from: string, to: string): number {
  return Math.round((toUtcMidnight(to) - toUtcMidnight(from)) / 86_400_000);
}

export function weekdayName(iso: string): string {
  return WEEKDAYS[new Date(toUtcMidnight(iso)).getUTCDay()];
}

// Minutes London is ahead of UTC at the given instant (0 in winter, 60 in BST).
function londonOffsetMinutes(at: Date): number {
  const parts = wallClockFormatter.formatToParts(at);
  const wallClockAsUtc = Date.UTC(
    part(parts, "year"),
    part(parts, "month") - 1,
    part(parts, "day"),
    part(parts, "hour"),
    part(parts, "minute"),
    part(parts, "second"),
  );
  return Math.round((wallClockAsUtc - (at.getTime() - at.getUTCMilliseconds())) / 60_000);
}

// A London wall-clock time ("2026-12-01" + "09:00") as an absolute ISO
// timestamp (UTC, "Z" suffix). The offset is looked up twice so a time just
// after a clock change still resolves correctly.
export function londonWallClockToIso(date: string, time: string): string {
  const [year, month, day] = date.split("-").map(Number);
  const [hour, minute] = time.split(":").map(Number);
  const wallClockAsUtc = Date.UTC(year, month - 1, day, hour, minute);

  const firstGuess = wallClockAsUtc - londonOffsetMinutes(new Date(wallClockAsUtc)) * 60_000;
  const settled = wallClockAsUtc - londonOffsetMinutes(new Date(firstGuess)) * 60_000;
  return new Date(settled).toISOString();
}
