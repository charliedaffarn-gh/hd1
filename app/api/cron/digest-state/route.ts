import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { getUpcomingEmailDates } from "@/lib/email-dates";
import { getCachedDigest } from "@/lib/email-digest";
import { addDaysIso, londonToday } from "@/lib/london-date";

export const dynamic = "force-dynamic";

const DATES_AHEAD_DAYS = 60;

// Read-only snapshot of what the email triage has put on the dashboard: the
// messages in the Email panel (sender, subject, reason — no body text) and the
// dates heading for the Calendar panel. Handy for checking a triage run
// without the dashboard passcode. Same DIGEST_IMPORT_SECRET bearer auth as the
// other /api/cron routes, which proxy.ts leaves outside the passcode gate.
//
// Unlike the Calendar panel it looks 60 days ahead, not 7, and — like the
// panel — leaves out the deadlines of emails that have been dismissed. Entries
// someone has hidden with the Calendar panel's tick box are listed apart, as
// `hiddenDates`, rather than mixed in with `dates`.
export async function GET(request: NextRequest) {
  const secret = process.env.DIGEST_IMPORT_SECRET;
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const today = londonToday();
    const [digest, dates] = await Promise.all([
      getCachedDigest(),
      getUpcomingEmailDates(today, addDaysIso(today, DATES_AHEAD_DAYS)),
    ]);

    return NextResponse.json({
      today,
      computedAt: digest?.computedAt ?? null,
      emails: (digest?.items ?? []).map(({ id, from, subject, reason, receivedAt }) => ({
        id,
        from,
        subject,
        reason,
        receivedAt,
      })),
      dates: dates.shown,
      hiddenDates: dates.hidden,
    });
  } catch (err) {
    console.error("Failed to read digest state:", err);
    return NextResponse.json({ error: "Failed to read digest state" }, { status: 500 });
  }
}
