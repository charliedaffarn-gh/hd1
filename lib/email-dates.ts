import { getDb } from "@/lib/db";
import { entryKey, type EmailEntryRef } from "@/lib/email-entry";
import type { TriageDate, TriageDateKind } from "@/types";

// Dates the email triage lifted out of surfaced messages, persisted so the
// Calendar panel can show them for as long as they're upcoming — independent
// of whether tomorrow's triage run happens to surface the same email again.

export interface EmailDatesInput {
  messageId: string;
  from: string;
  subject: string;
  dates: TriageDate[];
}

export interface StoredEmailDate {
  messageId: string;
  date: string; // YYYY-MM-DD
  time?: string; // HH:MM, London
  kind: TriageDateKind;
  label: string;
  from: string;
  subject: string;
}

// Inserts or updates dates (never deletes: a later run that overlooks a date
// must not make a deadline vanish). The update leaves `hidden_at` alone, so an
// entry hidden from the calendar stays hidden when the same email is triaged
// again. Returns how many rows were written.
export async function saveEmailDates(entries: EmailDatesInput[]): Promise<number> {
  // One row per (message, date, kind) — the table's primary key. Duplicates
  // within a single statement would be an error, so collapse them first.
  const rows = new Map<string, Record<string, string | null>>();
  for (const entry of entries) {
    for (const date of entry.dates) {
      rows.set(`${entry.messageId}|${date.date}|${date.kind}`, {
        message_id: entry.messageId,
        event_date: date.date,
        kind: date.kind,
        event_time: date.time ?? null,
        label: date.label,
        source_from: entry.from,
        source_subject: entry.subject,
      });
    }
  }
  if (rows.size === 0) return 0;

  const sql = getDb();
  await sql`
    insert into email_dates
      (message_id, event_date, kind, event_time, label, source_from, source_subject)
    select r.message_id, r.event_date::date, r.kind, r.event_time, r.label, r.source_from, r.source_subject
    from jsonb_to_recordset(${JSON.stringify([...rows.values()])}::jsonb)
      as r(message_id text, event_date text, kind text, event_time text, label text,
           source_from text, source_subject text)
    on conflict (message_id, event_date, kind) do update
      set event_time = excluded.event_time,
          label = excluded.label,
          source_from = excluded.source_from,
          source_subject = excluded.source_subject,
          updated_at = now()
  `;

  // Housekeeping: anything long past is of no use to the calendar.
  await sql`delete from email_dates where event_date < current_date - 14`;
  return rows.size;
}

type StoredRow = Omit<StoredEmailDate, "time"> & { time: string | null; hidden: boolean };

// The same notice often reaches more than one mailbox (or arrives as several
// reminders), each triaged on its own — list it once. Keeps the first of each.
function collapseCopies(rows: StoredRow[]): StoredEmailDate[] {
  const seen = new Set<string>();
  const result: StoredEmailDate[] = [];
  for (const row of rows) {
    const key = entryKey(row);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({
      messageId: row.messageId,
      date: row.date,
      time: row.time ?? undefined,
      kind: row.kind,
      label: row.label,
      from: row.from,
      subject: row.subject,
    });
  }
  return result;
}

export interface EmailDatesInWindow {
  // What the Calendar panel shows.
  shown: StoredEmailDate[];
  // Entries ticked away with the panel's tick box. Kept, not deleted, so they
  // can be restored.
  hidden: StoredEmailDate[];
}

// Dates in [fromDate, toDate) — both "YYYY-MM-DD" London days.
//
// Dismissing an email in the Email panel means "dealt with", so its
// *deadlines* drop off the calendar too (you've paid, it's no longer
// outstanding). Its *events* stay: a non-uniform day still happens whether
// or not anyone has ticked off the email.
//
// Separately, any single entry can be hidden with its own tick box. Those come
// back in `hidden` rather than disappearing, so a mis-tick can be undone.
export async function getUpcomingEmailDates(
  fromDate: string,
  toDate: string,
): Promise<EmailDatesInWindow> {
  const sql = getDb();
  const rows = (await sql`
    select e.message_id as "messageId",
           e.event_date::text as "date",
           e.event_time as "time",
           e.kind,
           e.label,
           e.source_from as "from",
           e.source_subject as "subject",
           (e.hidden_at is not null) as "hidden"
    from email_dates e
    where e.event_date >= ${fromDate}::date
      and e.event_date < ${toDate}::date
      and not (
        e.kind = 'deadline'
        and exists (select 1 from dismissed_emails d where d.message_id = e.message_id)
      )
    order by e.event_date, e.event_time nulls first, e.label
  `) as StoredRow[];

  const shown = collapseCopies(rows.filter((row) => !row.hidden));

  // A copy that arrived after the entry was hidden still shows, so the entry
  // does too — don't also list it as hidden.
  const shownKeys = new Set(shown.map((entry) => entryKey(entry)));
  const hidden = collapseCopies(
    rows.filter((row) => row.hidden && !shownKeys.has(entryKey(row))),
  );

  return { shown, hidden };
}

// Hides (or restores) one calendar entry — and every stored copy of it, since
// the calendar shows those as a single line. The flag lives on the row, so a
// later triage run that updates the row in place never brings it back.
// Returns how many rows it applied to: 0 means there is no such entry.
export async function setEmailDateHidden(ref: EmailEntryRef, hidden: boolean): Promise<number> {
  const sql = getDb();
  const sameDay = (await sql`
    select message_id as "messageId", event_time as "time", label
    from email_dates
    where event_date = ${ref.date}::date and kind = ${ref.kind}
  `) as { messageId: string; time: string | null; label: string }[];

  const target = sameDay.find((row) => row.messageId === ref.messageId);
  if (!target) return 0;

  const key = entryKey({ date: ref.date, kind: ref.kind, time: target.time, label: target.label });
  const copies = sameDay
    .filter((row) => entryKey({ date: ref.date, kind: ref.kind, time: row.time, label: row.label }) === key)
    .map((row) => row.messageId);

  await sql`
    update email_dates
       set hidden_at = case when ${hidden}::boolean then coalesce(hidden_at, now()) else null end
     where event_date = ${ref.date}::date
       and kind = ${ref.kind}
       and message_id in (select jsonb_array_elements_text(${JSON.stringify(copies)}::jsonb))
  `;
  return copies.length;
}
