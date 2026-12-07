import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { z } from "zod";
import {
  computeAndStoreDigest,
  storeDatesOnly,
  storeTriageResult,
  type TriagedMessage,
} from "@/lib/email-digest";
import { getMessageSummaries } from "@/lib/google/gmail";
import { londonToday } from "@/lib/london-date";
import { normaliseTriageDates } from "@/lib/triage-dates";
import type { RawEmailMessage } from "@/types";

export const dynamic = "force-dynamic";
// The nightly run reads bodies and attachments before calling Claude.
export const maxDuration = 60;

// Triggered once nightly by Vercel Cron (see vercel.json). Vercel attaches
// `Authorization: Bearer ${CRON_SECRET}` automatically on its own
// invocations; this route is excluded from the passcode-gate matcher in
// proxy.ts since that cookie can't be present on a cron-triggered request.
export async function GET(request: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret || request.headers.get("authorization") !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const digest = await computeAndStoreDigest();
    return NextResponse.json({ ok: true, computedAt: digest.computedAt, count: digest.items.length });
  } catch (err) {
    console.error("Email digest cron failed:", err);
    return NextResponse.json({ error: "Failed to compute digest" }, { status: 500 });
  }
}

// The Routine only has to say which messages it kept and why: { id, reason,
// dates }. Sender, subject and the rest are looked up from Gmail by id, so the
// agent never has to transcribe them (and can't get them wrong). The
// full-field form the Routine originally posted is still accepted.
//
// `dates` is validated leniently in normaliseTriageDates, so one malformed
// date never rejects the whole import.
const ImportItemSchema = z.object({
  id: z.string(),
  reason: z.string(),
  dates: z.unknown().optional(),
  from: z.string().optional(),
  subject: z.string().optional(),
  snippet: z.string().optional(),
  receivedAt: z.string().optional(),
  sourceEmail: z.string().optional(),
});

// `datesOnly` is for one-off back-fills: save the calendar dates but leave
// the Email panel's digest untouched.
const ImportBodySchema = z.object({
  items: z.array(ImportItemSchema),
  datesOnly: z.boolean().optional(),
});

type ImportItem = z.infer<typeof ImportItemSchema>;

function fullMessage(item: ImportItem): RawEmailMessage | null {
  if (
    item.from === undefined ||
    item.subject === undefined ||
    item.snippet === undefined ||
    item.receivedAt === undefined ||
    item.sourceEmail === undefined
  ) {
    return null;
  }
  return {
    id: item.id,
    from: item.from,
    subject: item.subject,
    snippet: item.snippet,
    receivedAt: item.receivedAt,
    sourceEmail: item.sourceEmail,
  };
}

// Alternate path for the same nightly digest: a Claude Code Routine reads
// GET /api/cron/raw-inbox, does the triage judgment itself (no metered API
// call), and POSTs the curated result here to store — same
// DIGEST_IMPORT_SECRET bearer auth, same email_digest row as the GET path
// above. Whichever of the two runs writes last wins; both are harmless to
// run side by side.
export async function POST(request: NextRequest) {
  const secret = process.env.DIGEST_IMPORT_SECRET;
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const body = await request.json().catch(() => null);
  const parsed = ImportBodySchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid digest payload" }, { status: 400 });
  }

  // The same message can't be kept twice.
  const items = [...new Map(parsed.data.items.map((item) => [item.id, item])).values()];

  try {
    const needLookup = items.filter((item) => fullMessage(item) === null).map((item) => item.id);
    const looked =
      needLookup.length > 0
        ? await getMessageSummaries(needLookup).catch((err) => {
            console.error("Failed to look up kept messages in Gmail:", err);
            return new Map<string, RawEmailMessage>();
          })
        : new Map<string, RawEmailMessage>();

    const today = londonToday();
    const triaged: TriagedMessage[] = [];
    let skipped = 0;
    for (const item of items) {
      const message = fullMessage(item) ?? looked.get(item.id);
      if (!message) {
        skipped += 1;
        continue;
      }
      triaged.push({
        message,
        reason: item.reason,
        dates: normaliseTriageDates(item.dates, today),
      });
    }

    // Never replace a good digest with an empty one just because Gmail
    // couldn't be reached to identify what was kept.
    if (items.length > 0 && triaged.length === 0) {
      return NextResponse.json({ error: "Could not identify any of the kept messages" }, { status: 502 });
    }

    if (parsed.data.datesOnly) {
      const datesSaved = await storeDatesOnly(triaged);
      console.info(`Email dates import (digest untouched): ${datesSaved} date(s) saved, ${skipped} skipped`);
      return NextResponse.json({ ok: true, datesOnly: true, datesSaved, skipped });
    }

    const { digest, datesSaved } = await storeTriageResult(triaged);
    console.info(
      `Email digest import: ${digest.items.length} kept, ${datesSaved} date(s) saved, ${skipped} skipped`,
    );
    return NextResponse.json({
      ok: true,
      computedAt: digest.computedAt,
      count: digest.items.length,
      datesSaved,
      skipped,
    });
  } catch (err) {
    console.error("Email digest import failed:", err);
    return NextResponse.json({ error: "Failed to store digest" }, { status: 500 });
  }
}
