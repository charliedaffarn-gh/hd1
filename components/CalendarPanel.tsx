"use client";

import useSWR, { mutate } from "swr";
import Panel from "./Panel";
import { formatDayLabel, formatEventTime } from "@/lib/format";
import type { CalendarEvent } from "@/types";
import styles from "./CalendarPanel.module.css";

const REFRESH_INTERVAL_MS = 5 * 60 * 1000;
const CALENDAR_KEY = "/api/calendar";
const EMAIL_ENTRIES_URL = "/api/calendar/email-dates";

interface CalendarData {
  events: CalendarEvent[];
  // Email entries that have been ticked away, kept so they can be brought
  // back. Absent from an older server's reply, hence optional.
  hidden?: CalendarEvent[];
}

async function fetcher(url: string): Promise<CalendarData> {
  const res = await fetch(url);
  if (!res.ok) throw new Error("Failed to load calendar");
  return res.json();
}

function groupByDay(events: CalendarEvent[]) {
  const sorted = [...events].sort((a, b) => a.start.localeCompare(b.start));
  const groups: { label: string; events: CalendarEvent[] }[] = [];

  for (const event of sorted) {
    const label = formatDayLabel(event.start);
    const last = groups[groups.length - 1];
    if (last && last.label === label) {
      last.events.push(event);
    } else {
      groups.push({ label, events: [event] });
    }
  }

  return groups;
}

// The panel's data with one email entry moved out of the calendar and into the
// hidden list (hide) or back again (restore).
function withEntryMoved(data: CalendarData | undefined, id: string, hide: boolean): CalendarData {
  const events = data?.events ?? [];
  const hidden = data?.hidden ?? [];
  const entry = (hide ? events : hidden).find((candidate) => candidate.id === id);
  if (!entry) return { events, hidden };

  const byStart = (a: CalendarEvent, b: CalendarEvent) => a.start.localeCompare(b.start);
  return hide
    ? { events: events.filter((e) => e.id !== id), hidden: [...hidden, entry].sort(byStart) }
    : { events: [...events, entry].sort(byStart), hidden: hidden.filter((e) => e.id !== id) };
}

export default function CalendarPanel() {
  const { data, error, isLoading } = useSWR<CalendarData>(CALENDAR_KEY, fetcher, {
    refreshInterval: REFRESH_INTERVAL_MS,
  });

  // The tick box on an entry from an email hides it; the matching box in the
  // "hidden" list brings it back. Shown straight away, then rolled back if the
  // save fails (and re-read from the server, so the panel can't drift).
  function setEntryHidden(id: string, hide: boolean) {
    const next = withEntryMoved(data, id, hide);

    mutate(
      CALENDAR_KEY,
      async () => {
        const res = await fetch(EMAIL_ENTRIES_URL, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id, hidden: hide }),
        });
        if (!res.ok) throw new Error("Failed to update the calendar");
        return next;
      },
      { optimisticData: next, rollbackOnError: true, revalidate: false },
    ).catch(() => mutate(CALENDAR_KEY));
  }

  if (isLoading) {
    return (
      <Panel title="Calendar" accent="var(--panel-calendar)" tint="var(--panel-calendar-tint)">
        <p className={styles.message}>Loading…</p>
      </Panel>
    );
  }

  if (error) {
    return (
      <Panel title="Calendar" accent="var(--panel-calendar)" tint="var(--panel-calendar-tint)">
        <p className={styles.message}>Couldn&rsquo;t load the calendar.</p>
      </Panel>
    );
  }

  const groups = groupByDay(data?.events ?? []);
  const hidden = data?.hidden ?? [];

  return (
    <Panel
      title="Calendar"
      accent="var(--panel-calendar)"
      tint="var(--panel-calendar-tint)"
      footer={
        hidden.length > 0 ? (
          <details className={styles.hiddenEntries}>
            <summary className={styles.hiddenSummary}>Hidden email dates ({hidden.length})</summary>
            <ul className={styles.hiddenList}>
              {hidden.map((event) => (
                <li key={event.id}>
                  <label className={styles.restoreLabel}>
                    <input
                      type="checkbox"
                      checked
                      onChange={() => setEntryHidden(event.id, false)}
                      className={styles.restoreCheckbox}
                      aria-label={`Show again: ${event.title}`}
                    />
                    <span className={styles.restoreText}>
                      <span className={styles.restoreDay}>{formatDayLabel(event.start)}</span>{" "}
                      {event.title}
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          </details>
        ) : undefined
      }
    >
      {groups.length === 0 ? (
        <p className={styles.message}>No upcoming events.</p>
      ) : (
        groups.map((group) => (
          <div key={group.label} className={styles.group}>
            <div className={styles.dayLabel}>{group.label}</div>
            {group.events.map((event) =>
              event.source === "email" ? (
                // A date the email triage lifted out of a message — its own
                // colour, so it's clear this didn't come from Google Calendar.
                <div
                  key={event.id}
                  className={`${styles.event} ${styles.emailEvent}`}
                  title={event.emailSubject ? `From email: ${event.emailSubject}` : undefined}
                >
                  <div className={`${styles.eventTime} ${styles.emailEventTime}`}>
                    {formatEventTime(event)}
                  </div>
                  <div className={styles.eventBody}>
                    <div className={styles.eventTitle}>{event.title}</div>
                    {event.emailFrom && (
                      <div className={styles.emailMeta}>
                        <svg
                          className={styles.emailIcon}
                          viewBox="0 0 16 16"
                          aria-hidden="true"
                          focusable="false"
                        >
                          <path
                            d="M2 3h12a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H2a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zm.6 1.5L8 8.6l5.4-4.1"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="1.4"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                        </svg>
                        <span className={styles.visuallyHidden}>From email: </span>
                        {event.emailFrom}
                      </div>
                    )}
                  </div>
                  {/* Hides just this entry from the calendar. The email itself
                      stays in the Email panel until it's dismissed there. */}
                  <label className={styles.hideLabel} title="Hide from the calendar">
                    <input
                      type="checkbox"
                      onChange={() => setEntryHidden(event.id, true)}
                      className={styles.hideCheckbox}
                      aria-label={`Hide from the calendar: ${event.title}`}
                    />
                  </label>
                </div>
              ) : (
                <div key={event.id} className={styles.event}>
                  <div className={styles.eventTime}>{formatEventTime(event)}</div>
                  <div className={styles.eventTitle}>{event.title}</div>
                </div>
              ),
            )}
          </div>
        ))
      )}
    </Panel>
  );
}
