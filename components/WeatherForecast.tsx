"use client";

import { useEffect, useState, type ReactNode } from "react";
import useSWR from "swr";
import WeatherIcon from "./WeatherIcon";
import { formatShortDayLabel } from "@/lib/format";
import { describeWeatherCode } from "@/lib/weather";
import type { DailyForecast, TodayOutlookPart } from "@/types";
import styles from "./WeatherForecast.module.css";

const REFRESH_INTERVAL_MS = 30 * 60 * 1000;
// How long each view (5-day forecast vs. today's outlook) stays on screen
// before swapping to the other.
const SWITCH_INTERVAL_MS = 15 * 1000;

interface WeatherResponse {
  forecast: DailyForecast[];
  today: TodayOutlookPart[];
}

interface ForecastColumn {
  key: string;
  topLabel: string;
  weatherCode: number;
  tempDisplay: ReactNode;
}

async function fetcher(url: string): Promise<WeatherResponse> {
  const res = await fetch(url);
  if (!res.ok) throw new Error("Failed to load weather");
  return res.json();
}

export default function WeatherForecast() {
  const { data, error, isLoading } = useSWR<WeatherResponse>("/api/weather", fetcher, {
    refreshInterval: REFRESH_INTERVAL_MS,
  });

  const [showToday, setShowToday] = useState(false);

  useEffect(() => {
    const id = setInterval(() => setShowToday((v) => !v), SWITCH_INTERVAL_MS);
    return () => clearInterval(id);
  }, []);

  if (isLoading) return null;

  if (error || !data?.forecast?.length) {
    return <p className={styles.message}>Couldn&rsquo;t load the weather.</p>;
  }

  // Fall back to the 5-day view if there's nothing to show for today (e.g.
  // the hourly data didn't come through) rather than flashing an empty row.
  const useToday = showToday && data.today.length > 0;

  const columns: ForecastColumn[] = useToday
    ? data.today.map((part) => ({
        key: part.label,
        topLabel: part.label,
        weatherCode: part.weatherCode,
        tempDisplay: `${Math.round(part.tempC)}°`,
      }))
    : data.forecast.map((day) => ({
        key: day.date,
        topLabel: formatShortDayLabel(day.date),
        weatherCode: day.weatherCode,
        tempDisplay: (
          <>
            <span className={styles.high}>{Math.round(day.highC)}°</span>{" "}
            <span className={styles.low}>{Math.round(day.lowC)}°</span>
          </>
        ),
      }));

  return (
    <div className={styles.forecast}>
      {columns.map((col) => {
        const { label, icon } = describeWeatherCode(col.weatherCode);
        return (
          <div key={col.key} className={styles.day}>
            <div className={styles.dayLabel}>{col.topLabel}</div>
            <div className={styles.icon}>
              <WeatherIcon kind={icon} />
            </div>
            <div className={styles.temps}>{col.tempDisplay}</div>
            <div className={styles.conditionLabel}>{label}</div>
          </div>
        );
      })}
    </div>
  );
}
