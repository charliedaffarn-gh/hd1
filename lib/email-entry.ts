import { isValidIsoDate } from "@/lib/london-date";
import type { TriageDateKind } from "@/types";

// What identifies one calendar entry that came from an email, and what makes
// two such entries "the same one". Pure on purpose (no database, no network)
// so the Calendar route, the hide route and the tests all share one definition.

export interface EmailEntryRef {
  // The triage's id for the message. Not a bare Gmail id: it carries the
  // mailbox too, e.g. "someone@gmail.com:18c3f2a5b6d7e8f9" — so it can contain
  // a colon.
  messageId: string;
  date: string; // YYYY-MM-DD
  kind: TriageDateKind;
}

// The id the Calendar panel sees for an entry. The date and kind are always the
// last two parts, which is how the message id (colon and all) is told apart.
export function emailEntryId({ messageId, date, kind }: EmailEntryRef): string {
  return `email:${messageId}:${date}:${kind}`;
}

const ENTRY_ID_PATTERN = /^email:(.+):(\d{4}-\d{2}-\d{2}):(deadline|event)$/;

// The reverse of emailEntryId, or null for anything that isn't one. The date
// has to be a real calendar day so it can go straight into a date cast.
export function parseEmailEntryId(id: string): EmailEntryRef | null {
  const match = ENTRY_ID_PATTERN.exec(id);
  if (!match || !isValidIsoDate(match[2])) return null;
  return { messageId: match[1], date: match[2], kind: match[3] as TriageDateKind };
}

// Entries that agree on day, kind, time and wording (ignoring case and
// punctuation) are shown as one line: the same notice often reaches several
// mailboxes, or arrives again as a reminder. Anything that acts on "this
// entry" acts on all of its copies, so it uses the same test.
export function entryKey(entry: {
  date: string;
  kind: string;
  time?: string | null;
  label: string;
}): string {
  return [
    entry.date,
    entry.kind,
    entry.time ?? "",
    entry.label.toLowerCase().replace(/\W+/g, " ").trim(),
  ].join("|");
}
