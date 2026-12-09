# Family Dashboard

An always-on dashboard for the kitchen: today's calendar, email that needs
attention, and a shared family to-do list, built for a wall-mounted tablet.

## Status

- [x] Static dashboard layout with mock data (Calendar / Email / Family To-Do
      panels, clock)
- [x] Passcode gate
- [x] Google Cloud project + OAuth connection (Calendar, Gmail, Tasks)
- [x] Real calendar data
- [x] Real email data (collated across multiple connected inboxes)
- [x] Claude-based email triage (replaces Gmail's native "Important"
      label with an LLM-curated "needs attention" list + one-line reason) that
      reads message bodies and PDF/Word attachments, not just the subject
- [x] Dates found in surfaced emails (deadlines, school events) are added to
      the Calendar panel in their own colour, each with a tick box to hide it
- [x] Real to-do list (Google Tasks-backed, dedicated "Family" list)
- [x] Local "What's On in Hitchin" weekend events, shown via a header
      popup (monthly import, no API key)
- [x] Weekly family day-trip suggestions, shown via a header popup
- [x] 5-day Hitchin weather forecast in the header, alternating with a
      morning/afternoon/evening outlook for today (no API key)
- [ ] Kitchen-tablet polish (kiosk mode, resilience, final setup docs)

The full manual setup checklist (Google Cloud Console, Vercel, Neon) will
land in this README as those pieces are built.

Once deployed with the env vars below set, visit `/settings` (behind the
passcode gate) and click "Connect Google Account" to link the family Google
account — this powers Calendar, Tasks, and one Email source. From the same
page, "Connect another Gmail inbox" links additional personal inboxes
(Gmail-only access) into the same collated Email panel.

The Calendar panel shows the connected Google Calendar(s)
(`GOOGLE_CALENDAR_IDS`) for the next 7 days.

The **What's On** button in the header pops up local weekend events in
Hitchin — only Saturday/Sunday listings, since most weekday ones (markets,
toddler groups, midweek talks) aren't relevant to the family. It used to be
merged into the Calendar panel itself, color-coded to tell it apart from
the family's own events, but that still drew the eye more than intended —
a separate popup, shown only when asked for, solves that more directly
than any amount of color-tuning could. That listing barely changes week to
week, so it's refreshed monthly rather than live — a Claude Code Routine
reads the public listings once a month and posts the result to `POST
/api/cron/hitchin-events`, reusing the same `DIGEST_IMPORT_SECRET` bearer
secret as the email Routine (no separate API key or new env var needed).
If that Routine hasn't run yet, or there's nothing upcoming, the popup
just says so.

The **Weekend Ideas** button next to it (then the app shortcuts after that)
pops up 3 family day-trip suggestions — why each fits, approximate travel time,
anything that needs booking, and a wet-weather fallback. Originally a
ChatGPT scheduled task the user ran by hand; migrated to the same
Routine-import pattern as the other two features above, on a weekly
schedule, reusing `DIGEST_IMPORT_SECRET` again (still no new env var). It's
a popup rather than a fourth panel since the three main panels already fill
the tablet screen. Only fetched when the button is tapped, not polled in
the background, since it only changes once a week.

Between the clock and those two buttons, the weather widget alternates
every 15 seconds between a 5-day Hitchin forecast (day/icon/high°/low°)
and a morning/afternoon/evening outlook for today — a heads-up for
anything coming later in the day that the daily summary alone wouldn't
show (a clear morning with rain moving in by afternoon, say). Each part of
today shows the *worst* (most severe) condition seen across its hours, not
an average or the most common one, so a passing shower isn't quietly
averaged away into "mostly cloudy." Both views pull from
[Open-Meteo](https://open-meteo.com/) — free, no API key or account
needed, unlike every other external source this app talks to. Unlike the
Hitchin events and day-trip ideas above, it's a live fetch on every poll
(`GET /api/weather`, refreshed every 30 minutes) rather than a cached
Routine import: Open-Meteo already returns clean structured JSON, so
there's no HTML page needing an LLM to make sense of it. The Hitchin
coordinates are hardcoded (`lib/weather.ts`) — this app has always been
single-location, same as the other Hitchin features.

The Family To-Do panel reads and writes a dedicated Google Tasks list (name
set by `GOOGLE_TASKLIST_NAME`, default "Family") on the primary account,
created automatically the first time the app looks for it. Checking a task
off on the tablet updates Google Tasks directly, so it stays in sync with
the Google Tasks app on everyone's phone too. Due dates set from the Tasks
app on any phone are picked up automatically: due-dated tasks sort above
everything else (soonest/most overdue first), and anything due today or
overdue is highlighted. There's no way to set a due date from the tablet
itself — add one from the Tasks app instead.

Recent mail across every connected account is triaged by Claude and cached
in Postgres; the Email panel just reads that cached digest on every poll.
Anything that needs attention (school notices, deadlines, appointments,
deliveries, bills, RSVPs, money and safety alerts) gets a short reason;
marketing, newsletters, receipts and calendar notifications are filtered
out, and unread status plays no part in the judgment — a read-but-unactioned
notice is exactly what this should still catch.

**What the triage looks at.** Two streams per account, over the last
`GMAIL_TRIAGE_WINDOW_DAYS` (default 3, max 14): everything **in the inbox**,
and everything **unread that a Gmail filter moved out of the inbox**. The
second matters: some family accounts file nearly all their mail out of the
inbox (one had 166 of 171 recent messages outside it), so an inbox-only
triage was blind to them — which is how an eBay "dispatch by" notice was
missed. Filtered mailing-list mail (newsletters the family chose not to see)
is only looked at if its subject or preview already mentions a date or
deadline — an eBay seller notice's preview is literally "post it by 04 Dec,
2026" — and is dropped again if reading it finds nothing. The pool is not "the
newest N": one inbox receives ~60 messages a day, so a fixed cap used to push
a mid-morning school email out of reach before the next run. Mail that has
been read *and* archived is treated as handled.

Gmail gives each mailbox 6,000 quota units a minute (about 1,200 message
fetches), and a run has to fit inside that and inside the function's
60-second limit. So each mailbox is paced, fetched in priority order
(non-promotional mail first; Gmail's promotional tab last, as a
sender-and-subject safety net), and Gmail's promotional tabs are excluded
from the filtered-mail stream by the search itself rather than fetched and
thrown away. The feed's `stats` say whether a run saw everything:
`gmailFailures` or `quotaPauses` above zero mean Gmail pushed back, and
`cappedAccounts` lists mailboxes with more mail than the per-stream caps.

It doesn't judge from the subject and Gmail's 200-character snippet alone,
because the deadline is rarely there. For anything not filed under Gmail's
Promotions / Social / Forums tabs — and always for the senders in
[`config/email-priority.json`](config/email-priority.json) (schools, the
NHS, ParentPay and so on) — the server also reads the message body, picks
out the sentences that mention dates, deadlines or payments, and reads the
text of **PDF and Word attachments**. So "Please see attached letter…" no
longer hides "payments made by 9am Tuesday 1st December at the latest".
Scanned (image-only) PDFs have no text layer and are listed by name only.
The body and attachment text is only ever passed to the triage — it is not
stored; the digest keeps the sender, subject and snippet as before.

**What counts as important** is written down once, in
[`lib/triage-criteria.ts`](lib/triage-criteria.ts), and shared by both ways
of running the triage below — edit it there (a normal deploy; the Routine
picks it up on its next run, since the feed returns it as `instructions`).

There are two independent ways this digest gets computed, and either
(or both) can be running at once — whichever last wrote the `email_digest`
row is what the panel shows:

1. **Vercel Cron + Anthropic API** (`vercel.json`, `GET /api/cron/email-digest`,
   `CRON_SECRET`-protected): the original path, fires nightly, calls Claude
   Haiku directly via `ANTHROPIC_API_KEY`. Small ongoing API cost.
2. **A Claude Code Routine, no API key needed**: a scheduled Routine reads
   `GET /api/cron/raw-inbox` (the same candidates, plus today's date and the
   criteria as `instructions`, exposed read-only), does the same triage
   judgment itself as part of an agent turn instead of a metered API call,
   then writes the result via `POST /api/cron/email-digest`. It only has to
   send `{ id, reason, dates }` for each message it keeps — sender, subject
   and the rest are looked up from Gmail by id. Both routes share one
   `DIGEST_IMPORT_SECRET` bearer secret. Costs nothing beyond your existing
   Claude usage; the tradeoff is it depends on that Routine continuing to
   fire reliably, rather than Vercel's fully self-contained cron.

`GET /api/cron/digest-state` (same bearer token) shows what the last run left
on the dashboard — the kept emails with their reasons, and the upcoming dates
over the next 60 days — which is the easy way to check a run without the
dashboard passcode.

For a one-off **back-fill** — say, picking up dates from school letters sent
weeks ago — `GET /api/cron/raw-inbox?days=30&q=from:(@hgs.herts.sch.uk)` looks
further back (up to 60 days) at just the mail matching the extra Gmail search,
and posting `{"datesOnly": true, "items": [...]}` saves those calendar dates
without replacing the Email panel's digest.

**Dates from email → Calendar.** Alongside each kept message the triage
returns the concrete dates in it ("non-uniform day on the 21st", "payment
due by 10th", "Dispatch by: 04 Dec"). They are saved in the `email_dates`
table and shown in the **Calendar panel in the Email panel's terracotta
colour**, with a small envelope and the sender's name, as either a
*deadline* ("Due" / "By 9:00 AM") or an *event*. Like everything else on
that panel they appear for the next 7 days, and they stay put whatever the
next triage run decides — they don't depend on the email being surfaced
again. Ticking an email off in the Email panel also removes its
*deadlines* from the calendar (it's dealt with), but not its *events* (the
non-uniform day is still happening). Dates are never invented: the triage is
told to leave a date out rather than guess the day or month.

Each of these entries has a **tick box** at its right edge to hide just that
date from the calendar — handy for one the triage shouldn't have picked up. It
disappears at once and stays hidden: the flag is stored on the `email_dates`
row (`hidden_at`), so the same email being triaged again, even with different
wording, doesn't bring it back, and identical copies from other mailboxes go
with it. Nothing is deleted, so a **Hidden email dates (n)** line appears at
the foot of the panel, and unticking an entry in that list puts it back. It
only affects the calendar: the email itself stays in the Email panel until it's
dismissed there, and nothing in Gmail or Google Calendar is touched. (A brand
new email about the same thing counts as a new entry.) Behind the tick box is
`PATCH /api/calendar/email-dates` with `{ "id": <the entry's id>, "hidden":
true | false }`, behind the dashboard passcode like the other panel routes.

Alongside the nightly triage, any message manually labeled
**`NeedsAttention`** (name configurable via `GMAIL_ATTENTION_LABEL`) in any
connected Gmail account is checked live on every poll and shown
immediately — no need to wait for the next overnight run. This is a plain
Gmail label, so create it once in each connected account's Gmail (Settings
→ Labels, or just "Create new" from the label list while viewing an email)
and apply it to anything that should show up on the dashboard right away.
Removing the label drops it off the dashboard on the next refresh. This
path needs no Anthropic API key — it works even before `ANTHROPIC_API_KEY`
is set up.

Each item in the Email panel has a checkbox to dismiss it once you've
dealt with it. This is dashboard-side only — it hides the message from
future polls (even if the triage or a label would otherwise keep
resurfacing it) but never modifies Gmail itself, since the app only ever
has read-only Gmail access by design. If you want it gone from Gmail too,
archive or unlabel it there separately.

To permanently exclude something from the nightly triage — a repeat
false-positive that keeps getting flagged — add it to
[`config/email-blocklist.json`](config/email-blocklist.json): three
separate lists (three "columns"), one per way of matching. A message is
blocked if it turns up in any of them:

| Column | Blocks when... | Example entry |
|---|---|---|
| `sender` | the message's exact email address matches | `"noreply@example.com"` |
| `subjectContains` | the subject line contains this text | `"unsubscribe"` |
| `other` | this text appears anywhere — sender, subject, or snippet | `"black friday"` |

To add one, find the right list and add a new quoted line, comma-separated
from the one above it:

```json
"sender": [
  "noreply@example.com",
  "another-sender@example.com"
]
```

Matching is case-insensitive. Each list starts with one placeholder
example (obviously-fake values like `EXAMPLE_KEYWORD_DELETE_ME`) so the
syntax is easy to copy — replace or remove them and add real entries the
same way. Edit the file directly in GitHub's web UI (or locally) and
push/merge — the next Vercel deploy picks it up automatically, no other
setup needed. This only filters the automated triage's candidate pool; it
does *not* apply to `NeedsAttention`-labeled mail, since a manual label is
a deliberate override that should still win even for a generally-blocked
sender.

## Stack

Next.js (App Router) + TypeScript, deployed on Vercel. Calendar, email, and
the family to-do list are all backed by the connected Google account
(Calendar API, Gmail API, Tasks API); Neon Postgres stores just the one
refresh token.

## Local development

Copy `.env.example` to `.env.local` and fill in at least `DASHBOARD_PASSCODE`
and `SESSION_SECRET` (generate the latter with `openssl rand -base64 32`) to
run the dashboard and gate locally. The Google/`DATABASE_URL` variables are
only needed once you want `/settings` and the OAuth flow working locally too
— without them the rest of the app still runs, `/settings` just errors.
`ANTHROPIC_API_KEY` and `CRON_SECRET` are only needed to run the
Anthropic-API digest path locally (`curl -H "Authorization: Bearer
$CRON_SECRET" http://localhost:3000/api/cron/email-digest`); `DIGEST_IMPORT_SECRET`
is only needed for the Routine-based path's two routes. Without any of
them the Email panel still renders, it just shows "No digest yet."

```bash
npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000) — you'll land on the
passcode gate first.
