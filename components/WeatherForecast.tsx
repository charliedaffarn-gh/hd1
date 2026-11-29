"use client";

import useSWR from "swr";
import WeatherIcon from "./WeatherIcon";
import { formatShortDayLabel } from "@/lib/format";
import { describeWeatherCode } from "@/lib/weather";
import type { DailyForecast } from "@/types";
import styles from "./WeatherForecast.module.css";

const REFRESH_INTERVAL_MS = 30 * 60 * 1000;

async function fetcher(url: string): Promise<{ forecast: DailyForecast[] }> {
  const res = await fetch(url);
  if (!res.ok) throw new Error("Failed to load weather");
  return res.json();
}

export default function WeatherForecast() {
  const { data, error, isLoading } = useSWR<{ forecast: DailyForecast[] }>(
    "/api/weather",
    fetcher,
    { refreshInterval: REFRESH_INTERVAL_MS },
  );

  if (isLoading) return null;

  if (error || !data?.forecast?.length) {
    return <p className={styles.message}>Couldn&rsquo;t load the weather.</p>;
  }

  return (
    <div className={styles.forecast}>
      {data.forecast.map((day) => {
        const { label, icon } = describeWeatherCode(day.weatherCode);
        return (
          <div key={day.date} className={styles.day}>
            <div className={styles.dayLabel}>{formatShortDayLabel(day.date)}</div>
            <div className={styles.icon}>
              <WeatherIcon kind={icon} />
            </div>
            <div className={styles.temps}>
              <span className={styles.high}>{Math.round(day.highC)}°</span>
              <span className={styles.low}>{Math.round(day.lowC)}°</span>
            </div>
            <div className={styles.conditionLabel}>{label}</div>
          </div>
        );
      })}
    </div>
  );
}
