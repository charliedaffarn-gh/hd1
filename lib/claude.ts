import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import { londonToday } from "@/lib/london-date";
import { buildTriageInstructions } from "@/lib/triage-criteria";
import { toFeedMessage } from "@/lib/triage-feed";
import { normaliseTriageDates } from "@/lib/triage-dates";
import type { TriageCandidate, TriageDate } from "@/types";

let cachedClient: Anthropic | undefined;

// Lazy on purpose — see lib/db.ts for why: importing this module must never
// require ANTHROPIC_API_KEY to be set, since Next.js evaluates route modules
// at build time just to read their config exports.
function getClient(): Anthropic {
  if (!cachedClient) {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) {
      throw new Error("ANTHROPIC_API_KEY is not set");
    }
    cachedClient = new Anthropic({ apiKey });
  }
  return cachedClient;
}

// Structured output wants every field present, so "no time" is an explicit
// null rather than a missing key. Dates are re-validated on the way out
// (normaliseTriageDates) — the schema only guarantees their shape.
const TriageResultSchema = z.object({
  items: z.array(
    z.object({
      id: z.string(),
      reason: z.string(),
      dates: z.array(
        z.object({
          date: z.string(),
          time: z.string().nullable(),
          kind: z.enum(["deadline", "event"]),
          label: z.string(),
        }),
      ),
    }),
  ),
});

export interface TriageItem {
  id: string;
  reason: string;
  dates: TriageDate[];
}

// The criteria themselves live in lib/triage-criteria.ts, shared with the
// Routine-based triage path so the two can't drift apart.
export async function triageEmails(messages: TriageCandidate[]): Promise<TriageItem[]> {
  if (messages.length === 0) return [];

  const today = londonToday();
  const client = getClient();
  const response = await client.messages.parse({
    model: "claude-haiku-4-5",
    max_tokens: 6144,
    system: `${buildTriageInstructions(today)}

Return every kept message as an item with its id (copied exactly), its reason and its dates. Return an empty list only if nothing qualifies.`,
    messages: [
      {
        role: "user",
        content: `Candidate messages (JSON):\n${JSON.stringify(messages.map(toFeedMessage))}`,
      },
    ],
    output_config: { format: zodOutputFormat(TriageResultSchema) },
  });

  return (response.parsed_output?.items ?? []).map((item) => ({
    id: item.id,
    reason: item.reason,
    dates: normaliseTriageDates(item.dates, today),
  }));
}
