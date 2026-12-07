export interface CalendarEvent {
  id: string;
  title: string;
  start: string; // ISO 8601
  end: string; // ISO 8601
  allDay?: boolean;
  calendarName?: string;
  // Set only on entries that came from a surfaced email rather than from
  // Google Calendar — the panel draws these in their own colour.
  source?: "email";
  kind?: TriageDateKind;
  emailFrom?: string;
  emailSubject?: string;
}

// "deadline": something the family has to DO by then (pay, reply, submit a
// form, post an item). "event": something that HAPPENS then (non-uniform day,
// trip, concert, appointment, early finish).
export type TriageDateKind = "deadline" | "event";

// A date the email triage lifted out of a message, for the calendar.
export interface TriageDate {
  date: string; // YYYY-MM-DD, Europe/London
  time?: string; // HH:MM (24h, London) — only when the email states one
  kind: TriageDateKind;
  label: string;
}

export interface RawEmailMessage {
  id: string;
  from: string;
  subject: string;
  snippet: string;
  receivedAt: string; // ISO 8601
  sourceEmail: string;
}

// A raw message that Claude's nightly triage flagged as needing attention.
export interface EmailMessage extends RawEmailMessage {
  reason: string;
}

// One attachment as the triage sees it. `text` / `keyLines` are only present
// for PDF and Word documents whose text could be read.
export interface TriageAttachment {
  name: string;
  type: "pdf" | "docx" | "image" | "other";
  text?: string;
  keyLines?: string[];
}

// What the triage is actually given to judge: the plain message plus
// whatever could be pulled out of its body and attachments. Everything past
// RawEmailMessage is optional context — it is never stored in the digest.
export interface TriageCandidate extends RawEmailMessage {
  // Gmail category ("Updates"), flags ("starred", "important", "unread",
  // "not in inbox") and the family's own labels, e.g. "HGS".
  labels: string[];
  // Mailing-list / promotional mail (Gmail's Promotions, Social or Forums
  // tab, or a List-Unsubscribe header).
  bulk: boolean;
  // The start of the body, or all of it when short.
  text?: string;
  // Sentences from the body that mention dates, deadlines or payments.
  keyLines?: string[];
  attachments?: TriageAttachment[];
}

export interface Task {
  id: string;
  title: string;
  done: boolean;
  // ISO 8601, present only if set in Google Tasks. Always midnight UTC —
  // Google Tasks only supports a due date, never a time of day.
  due?: string;
}

// One weekly-refreshed weekend day-trip suggestion.
export interface DayTripIdea {
  title: string;
  whyItFits: string;
  travelTime: string;
  booking: string;
  wetWeatherFallback: string;
}

// One day of a 5-day forecast. weatherCode is the raw WMO code from
// Open-Meteo — mapped to an icon/label by lib/weather.ts's
// describeWeatherCode().
export interface DailyForecast {
  date: string; // YYYY-MM-DD
  weatherCode: number;
  highC: number;
  lowC: number;
}

// One part of today's "heads up" outlook. weatherCode is the worst (most
// severe) condition seen across that window's hours, not an average or
// the most common one — so a passing afternoon shower still shows up as
// "Rain" even if most of the afternoon is otherwise clear.
export interface TodayOutlookPart {
  label: "Morning" | "Afternoon" | "Evening";
  weatherCode: number;
  tempC: number;
}
