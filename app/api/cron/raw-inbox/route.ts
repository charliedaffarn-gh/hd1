import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { getTriageCandidates } from "@/lib/google/gmail";
import { londonToday, weekdayName } from "@/lib/london-date";
import { buildTriageInstructions } from "@/lib/triage-criteria";
import { toFeedMessage } from "@/lib/triage-feed";

export const dynamic = "force-dynamic";
// Reading bodies and PDF attachments across four mailboxes takes noticeably
// longer than the old metadata-only fetch.
export const maxDuration = 60;

// Read-only feed of recent mail (read or unread) across every connected
// account, for an external triage actor (currently: a Claude Code Routine) to
// read and judge itself, then POST the curated result to
// POST /api/cron/email-digest.
//
// Besides the messages it returns the triage criteria ("instructions") and
// today's date, so that actor works from the same rules as the API-based
// path in lib/claude.ts and tuning them never means editing the Routine.
//
// Optional query parameters, for one-off runs such as back-filling dates from
// older school letters:
//   ?days=30                      look back this far (1-60) instead of the usual window
//   ?q=from:(@hgs.herts.sch.uk)   extra Gmail search terms every message must match
//
// Same DIGEST_IMPORT_SECRET bearer auth as that route; excluded from the
// passcode-gate matcher in proxy.ts (grouped under /api/cron) since the
// caller can't carry a session cookie.
export async function GET(request: NextRequest) {
  const secret = process.env.DIGEST_IMPORT_SECRET;
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const params = request.nextUrl.searchParams;
  const requestedDays = Number(params.get("days"));
  const windowDays = Number.isFinite(requestedDays) && requestedDays >= 1 ? requestedDays : undefined;
  const extraQuery = params.get("q") ?? undefined;

  try {
    const today = londonToday();
    const { candidates, stats } = await getTriageCandidates({ windowDays, extraQuery });
    // Counts only — never message content or addresses — so a run can be
    // checked from the runtime logs.
    console.info(
      `Raw inbox served: ${stats.candidates} message(s) from ${stats.accounts - stats.failedAccounts}/${stats.accounts} account(s), ` +
        `${stats.readInFull} read in full, ${stats.attachmentsRead} attachment(s) read, ` +
        `${stats.skippedFiltered} filtered promotion(s) skipped, ` +
        `${stats.gmailFailures} Gmail failure(s), ${stats.quotaPauses} quota pause(s), ` +
        `${stats.cappedAccounts.length} account(s) over the per-stream caps, ${stats.windowDays}-day window` +
        `${extraQuery ? ", with an extra query" : ""}`,
    );
    return NextResponse.json({
      today,
      weekday: weekdayName(today),
      timezone: "Europe/London",
      instructions: buildTriageInstructions(today),
      stats,
      messages: candidates.map(toFeedMessage),
    });
  } catch (err) {
    console.error("Failed to fetch raw inbox for digest import:", err);
    return NextResponse.json({ error: "Failed to fetch inbox" }, { status: 502 });
  }
}
