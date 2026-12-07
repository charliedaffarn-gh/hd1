import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { getTriageCandidates } from "@/lib/google/gmail";
import { londonToday, weekdayName } from "@/lib/london-date";
import { buildTriageInstructions } from "@/lib/triage-criteria";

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
// Same DIGEST_IMPORT_SECRET bearer auth as that route; excluded from the
// passcode-gate matcher in proxy.ts (grouped under /api/cron) since the
// caller can't carry a session cookie.
export async function GET(request: NextRequest) {
  const secret = process.env.DIGEST_IMPORT_SECRET;
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const today = londonToday();
    const { candidates, stats } = await getTriageCandidates();
    return NextResponse.json({
      today,
      weekday: weekdayName(today),
      timezone: "Europe/London",
      instructions: buildTriageInstructions(today),
      stats,
      messages: candidates,
    });
  } catch (err) {
    console.error("Failed to fetch raw inbox for digest import:", err);
    return NextResponse.json({ error: "Failed to fetch inbox" }, { status: 502 });
  }
}
