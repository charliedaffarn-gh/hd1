import { NextResponse } from "next/server";
import { getHitchinWeather } from "@/lib/weather";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const { forecast, today } = await getHitchinWeather();
    return NextResponse.json({ forecast, today });
  } catch (err) {
    console.error("Failed to fetch weather forecast:", err);
    return NextResponse.json({ error: "Failed to fetch weather forecast" }, { status: 502 });
  }
}
