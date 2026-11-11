"use client";

import { useEffect, useState } from "react";
import useSWR from "swr";
import RelativeTime from "./RelativeTime";
import { formatDayLabel, formatEventTime } from "@/lib/format";
import type { CalendarEvent } from "@/types";
import styles from "./HitchinEventsButton.module.css";

interface EventsResponse {
  computedAt: string | null;
  items: CalendarEvent[];
}

async function fetcher(url: string): Promise<EventsResponse> {
  const res = await fetch(url);
  if (!res.ok) throw new Error("Failed to load Hitchin events");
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

export default function HitchinEventsButton() {
  const [open, setOpen] = useState(false);
  // Only fetched once the popup is actually opened — this doesn't need to
  // poll in the background, and the cache only changes once a month.
  const { data, error, isLoading } = useSWR<EventsResponse>(
    open ? "/api/hitchin-events" : null,
    fetcher,
  );

  useEffect(() => {
    if (!open) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") setOpen(false);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open]);

  const groups = groupByDay(data?.items ?? []);

  return (
    <>
      <button type="button" className={styles.trigger} onClick={() => setOpen(true)}>
        <span className={styles.icon} aria-hidden="true">
          <svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor">
            <path d="M12 2l2.9 6.9 7.1.6-5.4 4.6 1.6 7L12 17.6 5.8 21.1l1.6-7L2 9.5l7.1-.6L12 2z" />
          </svg>
        </span>
        <span className={styles.label}>What&rsquo;s On</span>
      </button>

      {open && (
        <div className={styles.backdrop} onClick={() => setOpen(false)}>
          <div
            className={styles.modal}
            role="dialog"
            aria-modal="true"
            aria-label="What's on in Hitchin this weekend"
            onClick={(event) => event.stopPropagation()}
          >
            <div className={styles.modalHeader}>
              <h2 className={styles.modalTitle}>What&rsquo;s On in Hitchin</h2>
              <button
                type="button"
                className={styles.closeButton}
                onClick={() => setOpen(false)}
                aria-label="Close"
              >
                ×
              </button>
            </div>

            {isLoading ? (
              <p className={styles.message}>Loading…</p>
            ) : error ? (
              <p className={styles.message}>Couldn&rsquo;t load events.</p>
            ) : groups.length === 0 ? (
              <p className={styles.message}>
                No weekend events found — check back after the next monthly refresh.
              </p>
            ) : (
              <>
                <div className={styles.events}>
                  {groups.map((group) => (
                    <div key={group.label} className={styles.group}>
                      <div className={styles.dayLabel}>{group.label}</div>
                      {group.events.map((event) => (
                        <div key={event.id} className={styles.event}>
                          <div className={styles.eventTime}>{formatEventTime(event)}</div>
                          <div className={styles.eventTitle}>{event.title}</div>
                        </div>
                      ))}
                    </div>
                  ))}
                </div>
                {data?.computedAt && (
                  <p className={styles.updatedAt}>
                    Last updated <RelativeTime iso={data.computedAt} />
                  </p>
                )}
              </>
            )}
          </div>
        </div>
      )}
    </>
  );
}
