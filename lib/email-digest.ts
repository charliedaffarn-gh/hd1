import { getDb } from "@/lib/db";
import { saveEmailDates } from "@/lib/email-dates";
import { getTriageCandidates } from "@/lib/google/gmail";
import { triageEmails } from "@/lib/claude";
import type { EmailMessage, RawEmailMessage, TriageDate } from "@/types";

export interface EmailDigest {
  computedAt: string;
  items: EmailMessage[];
}

// The dashboard's live poll only ever reads this cached row — the actual
// Gmail fetch + Claude triage runs once a night from the cron route below.
export async function getCachedDigest(): Promise<EmailDigest | null> {
  const sql = getDb();
  const rows = await sql`
    select computed_at as "computedAt", items
    from email_digest
    where id = 1
  `;
  const row = rows[0] as { computedAt: string; items: EmailMessage[] } | undefined;
  return row ? { computedAt: row.computedAt, items: row.items } : null;
}

// Shared by both digest sources: the Anthropic-API cron path below, and the
// Routine-based path (see app/api/cron/email-digest/route.ts POST handler)
// that does the same triage judgment inside a Claude Code agent turn instead
// of a metered API call.
export async function storeDigest(items: EmailMessage[]): Promise<EmailDigest> {
  const sql = getDb();
  const rows = await sql`
    insert into email_digest (id, computed_at, items)
    values (1, now(), ${JSON.stringify(items)}::jsonb)
    on conflict (id) do update
      set computed_at = excluded.computed_at,
          items = excluded.items
    returning computed_at as "computedAt"
  `;

  const computedAt = rows[0]?.computedAt as string;
  return { computedAt, items };
}

// Only the plain message fields belong in the stored digest. The triage reads
// bodies and attachment text too, but none of that is ever persisted.
export function toRawMessage(message: RawEmailMessage): RawEmailMessage {
  return {
    id: message.id,
    from: message.from,
    subject: message.subject,
    snippet: message.snippet,
    receivedAt: message.receivedAt,
    sourceEmail: message.sourceEmail,
  };
}

export interface TriagedMessage {
  message: RawEmailMessage;
  reason: string;
  dates: TriageDate[];
}

// Saves the dates a triage found, for the Calendar panel. Best-effort: a
// failure here is logged, never allowed to lose the digest.
async function saveDates(triaged: TriagedMessage[]): Promise<number> {
  try {
    return await saveEmailDates(
      triaged.map(({ message, dates }) => ({
        messageId: message.id,
        from: message.from,
        subject: message.subject,
        dates,
      })),
    );
  } catch (err) {
    console.error("Failed to save dates from email:", err);
    return 0;
  }
}

// Stores a finished triage from either path: the digest the Email panel
// reads, plus the dates the Calendar panel reads. The dates are best-effort —
// if saving them fails the digest is still stored, since that's the part the
// family looks at first.
export async function storeTriageResult(
  triaged: TriagedMessage[],
): Promise<{ digest: EmailDigest; datesSaved: number }> {
  const digest = await storeDigest(
    triaged.map(({ message, reason }) => ({ ...toRawMessage(message), reason })),
  );
  return { digest, datesSaved: await saveDates(triaged) };
}

// For a one-off back-fill (dates from older school letters): saves the dates
// only and leaves the Email panel's digest exactly as it was.
export async function storeDatesOnly(triaged: TriagedMessage[]): Promise<number> {
  return saveDates(triaged);
}

export async function computeAndStoreDigest(): Promise<EmailDigest> {
  const { candidates } = await getTriageCandidates();
  const triaged = await triageEmails(candidates);

  const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]));
  const items: TriagedMessage[] = [];
  for (const { id, reason, dates } of triaged) {
    const message = byId.get(id);
    if (message) items.push({ message, reason, dates });
  }

  const { digest } = await storeTriageResult(items);
  return digest;
}
