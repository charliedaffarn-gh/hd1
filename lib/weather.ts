import type { DailyForecast, TodayOutlookPart } from "@/types";

// Hitchin, Hertfordshire, UK — single hardcoded location, same as the
// other Hitchin-specific features in this app.
const HITCHIN_LAT = 51.9469;
const HITCHIN_LON = -0.277;

interface OpenMeteoResponse {
  daily?: {
    time?: string[];
    weather_code?: number[];
    temperature_2m_max?: number[];
    temperature_2m_min?: number[];
  };
  hourly?: {
    time?: string[];
    weather_code?: number[];
    temperature_2m?: number[];
  };
}

export interface HitchinWeather {
  forecast: DailyForecast[];
  today: TodayOutlookPart[];
}

// No API key needed — Open-Meteo's free tier is keyless. No caching/Routine
// involved either, unlike the Hitchin-events/day-trip-ideas features: this
// is a clean JSON API, not a page that needs an LLM to extract structure
// from, so a direct live fetch is simplest.
export async function getHitchinWeather(): Promise<HitchinWeather> {
  const url = new URL("https://api.open-meteo.com/v1/forecast");
  url.searchParams.set("latitude", String(HITCHIN_LAT));
  url.searchParams.set("longitude", String(HITCHIN_LON));
  url.searchParams.set("daily", "weather_code,temperature_2m_max,temperature_2m_min");
  url.searchParams.set("hourly", "weather_code,temperature_2m");
  url.searchParams.set("timezone", "Europe/London");
  url.searchParams.set("forecast_days", "5");
  url.searchParams.set("temperature_unit", "celsius");

  const res = await fetch(url, { next: { revalidate: 0 } });
  if (!res.ok) {
    throw new Error(`Open-Meteo request failed: ${res.status}`);
  }

  const data = (await res.json()) as OpenMeteoResponse;
  const { time, weather_code: weatherCode, temperature_2m_max: highs, temperature_2m_min: lows } =
    data.daily ?? {};

  if (!time || !weatherCode || !highs || !lows) {
    throw new Error("Open-Meteo response missing expected daily fields");
  }

  const forecast: DailyForecast[] = time.map((date, i) => ({
    date,
    weatherCode: weatherCode[i],
    highC: highs[i],
    lowC: lows[i],
  }));

  // The "today" heads-up outlook is a nice-to-have on top of the forecast
  // above — if the hourly block is missing or malformed, degrade to an
  // empty outlook rather than failing the whole request over it.
  const { time: hourlyTime, weather_code: hourlyCode, temperature_2m: hourlyTemp } =
    data.hourly ?? {};
  const today =
    hourlyTime && hourlyCode && hourlyTemp
      ? buildTodayOutlook(hourlyTime, hourlyCode, hourlyTemp)
      : [];

  return { forecast, today };
}

const DAY_PARTS: Array<TodayOutlookPart["label"]> = ["Morning", "Afternoon", "Evening"];

// Open-Meteo's hourly time strings (with timezone=Europe/London set) are
// already local, e.g. "2026-11-29T14:00" — no offset suffix. Extracting
// the hour via string slicing avoids the trap of handing that string to
// `new Date()` and asking it for the hour, which would silently apply
// whatever timezone the server happens to execute in (UTC on Vercel, not
// Europe/London) rather than the hour Open-Meteo actually means.
function hourOf(timeStr: string): number {
  return parseInt(timeStr.slice(11, 13), 10);
}

function dayPartForHour(hour: number): TodayOutlookPart["label"] | null {
  if (hour >= 6 && hour < 12) return "Morning";
  if (hour >= 12 && hour < 18) return "Afternoon";
  if (hour >= 18 && hour < 24) return "Evening";
  return null;
}

function buildTodayOutlook(
  times: string[],
  codes: number[],
  temps: number[],
): TodayOutlookPart[] {
  const buckets: Record<TodayOutlookPart["label"], { codes: number[]; temps: number[] }> = {
    Morning: { codes: [], temps: [] },
    Afternoon: { codes: [], temps: [] },
    Evening: { codes: [], temps: [] },
  };

  // The hourly arrays start at midnight of the first forecast day
  // regardless of the current time, so the first 24 entries are always
  // today — never "the next 24 hours from now".
  const todayHourCount = Math.min(24, times.length);
  for (let i = 0; i < todayHourCount; i++) {
    const part = dayPartForHour(hourOf(times[i]));
    if (!part) continue;
    buckets[part].codes.push(codes[i]);
    buckets[part].temps.push(temps[i]);
  }

  return DAY_PARTS.filter((label) => buckets[label].codes.length > 0).map((label) => {
    const { codes: bucketCodes, temps: bucketTemps } = buckets[label];
    const weatherCode = bucketCodes.reduce((worst, code) => worseOf(worst, code));
    const tempC = bucketTemps.reduce((sum, t) => sum + t, 0) / bucketTemps.length;
    return { label, weatherCode, tempC };
  });
}

function worseOf(a: number, b: number): number {
  return ICON_SEVERITY[describeWeatherCode(b).icon] > ICON_SEVERITY[describeWeatherCode(a).icon]
    ? b
    : a;
}

export type WeatherIconKind =
  | "sunny"
  | "partly-cloudy"
  | "cloudy"
  | "fog"
  | "drizzle"
  | "rain"
  | "snow"
  | "thunderstorm";

const ICON_SEVERITY: Record<WeatherIconKind, number> = {
  sunny: 0,
  "partly-cloudy": 1,
  cloudy: 2,
  fog: 3,
  drizzle: 4,
  rain: 5,
  snow: 6,
  thunderstorm: 7,
};

// WMO weather interpretation codes (the standard Open-Meteo/weather.gov
// table) mapped down to a small icon set + short label.
export function describeWeatherCode(code: number): { label: string; icon: WeatherIconKind } {
  switch (code) {
    case 0:
    case 1:
      return { label: "Clear", icon: "sunny" };
    case 2:
      return { label: "Clouds", icon: "partly-cloudy" };
    case 3:
      return { label: "Overcast", icon: "cloudy" };
    case 45:
    case 48:
      return { label: "Foggy", icon: "fog" };
    case 51:
    case 53:
    case 55:
    case 56:
    case 57:
      return { label: "Drizzle", icon: "drizzle" };
    case 61:
    case 63:
    case 65:
    case 66:
    case 67:
    case 80:
    case 81:
    case 82:
      return { label: "Rain", icon: "rain" };
    case 71:
    case 73:
    case 75:
    case 77:
    case 85:
    case 86:
      return { label: "Snow", icon: "snow" };
    case 95:
    case 96:
    case 99:
      return { label: "Storms", icon: "thunderstorm" };
    default:
      return { label: "—", icon: "cloudy" };
  }
}
