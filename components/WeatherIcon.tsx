import type { WeatherIconKind } from "@/lib/weather";

export default function WeatherIcon({ kind }: { kind: WeatherIconKind }) {
  switch (kind) {
    case "sunny":
      return (
        <svg viewBox="0 0 24 24" width="28" height="28">
          <circle cx="12" cy="12" r="5" fill="currentColor" />
          <g stroke="currentColor" strokeWidth="2" strokeLinecap="round">
            <line x1="12" y1="1" x2="12" y2="3" />
            <line x1="12" y1="21" x2="12" y2="23" />
            <line x1="1" y1="12" x2="3" y2="12" />
            <line x1="21" y1="12" x2="23" y2="12" />
            <line x1="4.2" y1="4.2" x2="5.6" y2="5.6" />
            <line x1="18.4" y1="18.4" x2="19.8" y2="19.8" />
            <line x1="4.2" y1="19.8" x2="5.6" y2="18.4" />
            <line x1="18.4" y1="5.6" x2="19.8" y2="4.2" />
          </g>
        </svg>
      );
    case "partly-cloudy":
      return (
        <svg viewBox="0 0 24 24" width="28" height="28">
          <circle cx="8" cy="9" r="3.5" fill="currentColor" />
          <path
            d="M18.5 18a3.5 3.5 0 0 0 0-7 5 5 0 0 0-8.3-2.8 4 4 0 0 0-3.2 6.6A4 4 0 0 0 8 18h10.5z"
            fill="currentColor"
          />
        </svg>
      );
    case "cloudy":
      return (
        <svg viewBox="0 0 24 24" width="28" height="28">
          <path
            d="M18.5 18a3.5 3.5 0 0 0 0-7 5 5 0 0 0-9.8-1.4A4 4 0 0 0 6 18h12.5z"
            fill="currentColor"
          />
        </svg>
      );
    case "fog":
      return (
        <svg viewBox="0 0 24 24" width="28" height="28">
          <path
            d="M18 11.5a3 3 0 0 0 0-6 4.5 4.5 0 0 0-8.7-1A3.5 3.5 0 0 0 6.5 11h11.5z"
            fill="currentColor"
            opacity="0.7"
          />
          <g stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
            <line x1="4" y1="16" x2="20" y2="16" />
            <line x1="4" y1="19.5" x2="20" y2="19.5" />
          </g>
        </svg>
      );
    case "drizzle":
    case "rain":
      return (
        <svg viewBox="0 0 24 24" width="28" height="28">
          <path
            d="M18.5 14.5a3.5 3.5 0 0 0 0-7 5 5 0 0 0-9.8-1.4A4 4 0 0 0 6 14.5h12.5z"
            fill="currentColor"
          />
          <g stroke="currentColor" strokeWidth="2" strokeLinecap="round">
            <line x1="9" y1="18" x2="8" y2="21.5" />
            <line x1="13" y1="18" x2="12" y2="21.5" />
            <line x1="17" y1="18" x2="16" y2="21.5" />
          </g>
        </svg>
      );
    case "snow":
      return (
        <svg viewBox="0 0 24 24" width="28" height="28">
          <path
            d="M18.5 14.5a3.5 3.5 0 0 0 0-7 5 5 0 0 0-9.8-1.4A4 4 0 0 0 6 14.5h12.5z"
            fill="currentColor"
          />
          <g fill="currentColor">
            <circle cx="8.5" cy="19" r="1.1" />
            <circle cx="12.5" cy="20.5" r="1.1" />
            <circle cx="16.5" cy="19" r="1.1" />
          </g>
        </svg>
      );
    case "thunderstorm":
      return (
        <svg viewBox="0 0 24 24" width="28" height="28">
          <path
            d="M18.5 13.5a3.5 3.5 0 0 0 0-7 5 5 0 0 0-9.8-1.4A4 4 0 0 0 6 13.5h12.5z"
            fill="currentColor"
          />
          <path d="M13.5 13l-3.2 5.2h2.6l-1.6 4 4.8-6h-2.6l1.8-3.2z" fill="currentColor" />
        </svg>
      );
    default:
      return null;
  }
}
