import { addDaysIso, isValidIsoDate, isValidTime } from "@/lib/london-date";
import type { TriageDate } from "@/types";

const MAX_DATES_PER_MESSAGE = 4;
const MAX_LABEL_LENGTH = 80;
const MAX_DAYS_AHEAD = 366;

// Turns whatever the triage returned for a message's "dates" into clean,
// calendar-safe entries. Deliberately forgiving: a malformed or out-of-range
// entry is dropped on its own, so one bad date never costs the family the
// rest of the digest.
export function normaliseTriageDates(input: unknown, today: string): TriageDate[] {
  if (!Array.isArray(input)) return [];

  const latest = addDaysIso(today, MAX_DAYS_AHEAD);
  const seen = new Set<string>();
  const result: TriageDate[] = [];

  for (const raw of input) {
    if (typeof raw !== "object" || raw === null) continue;
    const candidate = raw as Record<string, unknown>;

    const date = typeof candidate.date === "string" ? candidate.date.trim() : "";
    if (!isValidIsoDate(date) || date < today || date > latest) continue;

    const kind = candidate.kind === "deadline" || candidate.kind === "event" ? candidate.kind : null;
    if (!kind) continue;

    const label =
      typeof candidate.label === "string" ? candidate.label.replace(/\s+/g, " ").trim() : "";
    if (label.length < 2) continue;

    const time =
      typeof candidate.time === "string" && isValidTime(candidate.time.trim())
        ? candidate.time.trim()
        : undefined;

    // One entry per date and kind: the database keys on it too.
    const key = `${date}|${kind}`;
    if (seen.has(key)) continue;
    seen.add(key);

    result.push({
      date,
      ...(time ? { time } : {}),
      kind,
      label: label.length > MAX_LABEL_LENGTH ? `${label.slice(0, MAX_LABEL_LENGTH - 1)}…` : label,
    });
    if (result.length >= MAX_DATES_PER_MESSAGE) break;
  }

  return result.sort((a, b) => a.date.localeCompare(b.date));
}
