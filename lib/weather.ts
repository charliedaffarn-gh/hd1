import type { DailyForecast } from "@/types";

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
}

// No API key needed — Open-Meteo's free tier is keyless. No caching/Routine
// involved either, unlike the Hitchin-events/day-trip-ideas features: this
// is a clean JSON API, not a page that needs an LLM to extract structure
// from, so a direct live fetch is simplest.
export async function getHitchinForecast(): Promise<DailyForecast[]> {
  const url = new URL("https://api.open-meteo.com/v1/forecast");
  url.searchParams.set("latitude", String(HITCHIN_LAT));
  url.searchParams.set("longitude", String(HITCHIN_LON));
  url.searchParams.set("daily", "weather_code,temperature_2m_max,temperature_2m_min");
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

  return time.map((date, i) => ({
    date,
    weatherCode: weatherCode[i],
    highC: highs[i],
    lowC: lows[i],
  }));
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
