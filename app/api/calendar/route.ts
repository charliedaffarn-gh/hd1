import { NextResponse } from "next/server";
import { getUpcomingEvents, CALENDAR_WINDOW_DAYS } from "@/lib/google/calendar";
import { getUpcomingEmailDates, type StoredEmailDate } from "@/lib/email-dates";
import { addDaysIso, londonToday, londonWallClockToIso } from "@/lib/london-date";
import type { CalendarEvent } from "@/types";

export const dynamic = "force-dynamic";

// Dates the email triage lifted out of surfaced messages, shaped like Google
// events so the panel can sort and group them together — flagged with
// `source: "email"` so it can draw them in their own colour.
function toCalendarEvent(entry: StoredEmailDate): CalendarEvent {
  // A time of day makes it a point in time, otherwise it's an all-day entry
  // with date-only start/end, the same shape Google uses for all-day events.
  const at = entry.time ? londonWallClockToIso(entry.date, entry.time) : null;
  return {
    id: `email:${entry.messageId}:${entry.date}:${entry.kind}`,
    title: entry.label,
    start: at ?? entry.date,
    end: at ?? addDaysIso(entry.date, 1),
    allDay: !at,
    source: "email",
    kind: entry.kind,
    emailFrom: entry.from,
    emailSubject: entry.subject,
  };
}

export async function GET() {
  try {
    const today = londonToday();
    const [events, emailDates] = await Promise.all([
      getUpcomingEvents(),
      // Nice to have: if this fails (say, the table isn't there yet) the
      // Google Calendar events must still show.
      getUpcomingEmailDates(today, addDaysIso(today, CALENDAR_WINDOW_DAYS)).catch((err) => {
        console.error("Failed to load dates from email:", err);
        return [] as StoredEmailDate[];
      }),
    ]);

    const merged = [...events, ...emailDates.map(toCalendarEvent)].sort((a, b) =>
      a.start.localeCompare(b.start),
    );
    return NextResponse.json({ events: merged });
  } catch (err) {
    console.error("Failed to fetch calendar events:", err);
    return NextResponse.json({ error: "Failed to fetch calendar events" }, { status: 502 });
  }
}
