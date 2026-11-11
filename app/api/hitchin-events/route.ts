import { NextResponse } from "next/server";
import { getCachedHitchinEvents } from "@/lib/hitchin-events";
import type { CalendarEvent } from "@/types";

export const dynamic = "force-dynamic";

function ukDateString(iso: string): string {
  // en-CA formats as YYYY-MM-DD, which sorts/compares correctly as a
  // plain string — avoids the UTC-vs-local-day pitfalls of comparing
  // Date objects directly across a timezone offset.
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(iso));
}

// The Routine itself only scrapes weekend events, but this never trusted
// that alone when it was feeding the Calendar panel, and there's no reason
// to start now that it's its own popup.
function isWeekendEvent(event: CalendarEvent): boolean {
  const weekday = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    weekday: "short",
  }).format(new Date(event.start));
  return weekday === "Sat" || weekday === "Sun";
}

// The cache only refreshes monthly, so it can hold events from earlier in
// the month that have already happened by the time someone opens this.
function isUpcoming(event: CalendarEvent): boolean {
  return ukDateString(event.start) >= ukDateString(new Date().toISOString());
}

// Passcode-gated like the rest of the app (proxy.ts's default matcher
// covers this route). Only fetched when the popup opens, not polled — the
// cache only changes once a month.
export async function GET() {
  try {
    const cache = await getCachedHitchinEvents();
    const items = (cache?.items ?? []).filter(isUpcoming).filter(isWeekendEvent);
    return NextResponse.json({ computedAt: cache?.computedAt ?? null, items });
  } catch (err) {
    console.error("Failed to load Hitchin events:", err);
    return NextResponse.json({ error: "Failed to load Hitchin events" }, { status: 502 });
  }
}
