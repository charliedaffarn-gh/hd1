import { NextResponse } from "next/server";
import { getHitchinForecast } from "@/lib/weather";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const forecast = await getHitchinForecast();
    return NextResponse.json({ forecast });
  } catch (err) {
    console.error("Failed to fetch weather forecast:", err);
    return NextResponse.json({ error: "Failed to fetch weather forecast" }, { status: 502 });
  }
}
