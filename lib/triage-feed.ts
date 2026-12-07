import type { TriageAttachment, TriageCandidate } from "@/types";

// The shape in which candidates are handed to the triage (the Routine's feed
// and the Anthropic-API prompt). Leaner than TriageCandidate on purpose: the
// triage reads every one of these each run, so fields that carry nothing are
// left out.
//   - sourceEmail is dropped (the id already starts with it);
//   - the snippet is dropped when the body text is there, since it is just the
//     start of it, and for promotional mail, where it is mostly padding;
//   - `bulk` appears only when true, `labels` only when there are some.
export interface FeedMessage {
  id: string;
  from: string;
  subject: string;
  receivedAt: string;
  snippet?: string;
  labels?: string[];
  bulk?: true;
  text?: string;
  keyLines?: string[];
  attachments?: TriageAttachment[];
}

const PROMOTIONAL_TABS = new Set(["Promotions", "Social", "Forums"]);

export function toFeedMessage(candidate: TriageCandidate): FeedMessage {
  const promotional = candidate.labels.some((label) => PROMOTIONAL_TABS.has(label));
  const hasBody = Boolean(candidate.text) || Boolean(candidate.keyLines?.length);

  const message: FeedMessage = {
    id: candidate.id,
    from: candidate.from,
    subject: candidate.subject,
    receivedAt: candidate.receivedAt,
  };
  if (candidate.snippet && !hasBody && !promotional) message.snippet = candidate.snippet;
  if (candidate.labels.length > 0) message.labels = candidate.labels;
  if (candidate.bulk) message.bulk = true;
  if (candidate.text) message.text = candidate.text;
  if (candidate.keyLines?.length) message.keyLines = candidate.keyLines;
  if (candidate.attachments?.length) message.attachments = candidate.attachments;
  return message;
}
