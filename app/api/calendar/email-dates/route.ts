import { NextResponse } from "next/server";
import { setEmailDateHidden } from "@/lib/email-dates";
import { parseEmailEntryId } from "@/lib/email-entry";

export const dynamic = "force-dynamic";

// Hides — or, with `hidden: false`, restores — one calendar entry that came
// from an email, using the id the Calendar route gave it. Dashboard-side only:
// it never touches the message, Gmail, or Google Calendar, and the entry stays
// hidden when the same email is triaged again.
export async function PATCH(request: Request) {
  const body = await request.json().catch(() => null);

  const entry = typeof body?.id === "string" ? parseEmailEntryId(body.id) : null;
  if (!entry) {
    return NextResponse.json({ error: "id must be a calendar entry from an email" }, { status: 400 });
  }
  if (typeof body.hidden !== "boolean") {
    return NextResponse.json({ error: "hidden must be true or false" }, { status: 400 });
  }

  try {
    const changed = await setEmailDateHidden(entry, body.hidden);
    if (changed === 0) {
      return NextResponse.json({ error: "No such calendar entry" }, { status: 404 });
    }
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error(`Failed to ${body.hidden ? "hide" : "restore"} a calendar entry:`, err);
    return NextResponse.json({ error: "Failed to update the calendar entry" }, { status: 500 });
  }
}
