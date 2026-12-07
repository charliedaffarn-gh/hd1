import { google, type gmail_v1 } from "googleapis";
import { listAccountsWithTokens } from "@/lib/accounts";
import {
  classifyAttachment,
  extractAttachmentText,
  MAX_ATTACHMENT_BYTES,
} from "@/lib/attachment-text";
import {
  cleanSnippet,
  pickBodyText,
  summariseAttachmentText,
  summariseBody,
} from "@/lib/email-content";
import { buildOAuth2Client } from "./oauth";
import { parseMessagePayload, type ParsedAttachment } from "./gmail-parse";
import type { RawEmailMessage, TriageAttachment, TriageCandidate } from "@/types";
// Imported (not read via fs at request time) so Vercel's build always
// bundles them correctly — a runtime fs.readFileSync on a repo file is not
// reliably included in the serverless function's deployment.
import blockRulesList from "@/config/email-blocklist.json";
import priorityRulesList from "@/config/email-priority.json";

const DEFAULT_ATTENTION_LABEL = "NeedsAttention";
const MAX_FLAGGED_PER_ACCOUNT = 20;

// The triage looks at *everything* that arrived in a recent window, not "the
// newest N". The busiest family inbox gets ~50 messages a day, so a fixed
// 40-message cap used to cover only the last ~10 hours — a school notice that
// landed mid-morning was already out of reach by the 05:00 run.
const DEFAULT_TRIAGE_WINDOW_DAYS = 3;
const MAX_TRIAGE_WINDOW_DAYS = 14;
const MAX_TRIAGE_CANDIDATES_PER_ACCOUNT = 200;
const MAX_TRIAGE_CANDIDATES_TOTAL = 400;

// Gmail allows ~250 quota units per user per second and a message fetch costs
// 5, so ~50 fetches a second per mailbox. Stay comfortably under that.
const METADATA_CONCURRENCY = 6;
const READ_CONCURRENCY = 4;
// Reading bodies and attachments is best-effort: past this point remaining
// messages are passed on with just their sender/subject/snippet.
const READ_BUDGET_MS = 40_000;
const MAX_ATTACHMENTS_READ_PER_RUN = 15;
const MAX_ATTACHMENTS_READ_PER_MESSAGE = 2;
const MAX_ATTACHMENTS_LISTED_PER_MESSAGE = 5;
// Smaller images are signature logos and tracking pixels.
const MIN_LISTED_IMAGE_BYTES = 30_000;

const SNIPPET_MAX = 220;
const BULK_SNIPPET_MAX = 110;

interface BlockLists {
  sender?: string[];
  subjectContains?: string[];
  other?: string[];
}

interface PriorityLists {
  senderDomains?: string[];
  labels?: string[];
}

// Cast for safety regardless of the file's exact contents at any given
// time (an empty array literal, in particular, infers as never[]).
const blockLists = blockRulesList as BlockLists;
const priorityLists = priorityRulesList as PriorityLists;

function cleanList(values: string[] | undefined): string[] {
  return (values ?? []).map((value) => value.trim().toLowerCase()).filter(Boolean);
}

const BLOCKED_SENDERS = new Set(cleanList(blockLists.sender));
const BLOCKED_SUBJECT_WORDS = cleanList(blockLists.subjectContains);
const BLOCKED_OTHER_WORDS = cleanList(blockLists.other);

const PRIORITY_DOMAINS = cleanList(priorityLists.senderDomains);
const PRIORITY_LABELS = new Set(cleanList(priorityLists.labels));

function getHeader(message: gmail_v1.Schema$Message, name: string): string {
  const header = message.payload?.headers?.find(
    (candidate) => candidate.name?.toLowerCase() === name.toLowerCase(),
  );
  return header?.value ?? "";
}

function parseFromName(from: string): string {
  const match = from.match(/^"?([^"<]+)"?\s*<.*>$/);
  return (match ? match[1] : from).trim();
}

function parseFromEmail(from: string): string {
  const match = from.match(/<([^<>]+)>/);
  return (match ? match[1] : from).trim().toLowerCase();
}

// A message is blocked if it matches an entry in any of the three lists.
// "sender" is an exact address match; "subjectContains" and "other" are
// case-insensitive substring matches — "other" checks sender, subject, and
// snippet together, a broader catch-all for anything the first two don't
// neatly cover.
function matchesBlockRule(from: string, subject: string, snippet: string): boolean {
  const fromEmail = parseFromEmail(from);
  if (BLOCKED_SENDERS.has(fromEmail)) return true;

  const subjectLower = subject.toLowerCase();
  if (BLOCKED_SUBJECT_WORDS.some((needle) => subjectLower.includes(needle))) return true;

  const fromLower = from.toLowerCase();
  const snippetLower = snippet.toLowerCase();
  return BLOCKED_OTHER_WORDS.some(
    (needle) =>
      fromLower.includes(needle) || subjectLower.includes(needle) || snippetLower.includes(needle),
  );
}

// Senders whose mail the family can't afford to miss (schools, the NHS, the
// school payment systems — see config/email-priority.json). Always read in
// full, whatever tab Gmail filed them under.
function isPrioritySender(fromEmail: string): boolean {
  const domain = fromEmail.split("@")[1] ?? "";
  return PRIORITY_DOMAINS.some((suffix) => domain === suffix || domain.endsWith(`.${suffix}`));
}

function getAttentionLabel(): string {
  return process.env.GMAIL_ATTENTION_LABEL?.trim() || DEFAULT_ATTENTION_LABEL;
}

function getTriageWindowDays(): number {
  const parsed = Number(process.env.GMAIL_TRIAGE_WINDOW_DAYS);
  if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_TRIAGE_WINDOW_DAYS;
  return Math.min(Math.floor(parsed), MAX_TRIAGE_WINDOW_DAYS);
}

// Everything recent that a person could still act on: mail in the inbox, plus
// anything *unread* that skipped it. A Gmail filter that archives a sender
// (an eBay seller notice, say) takes it out of `in:inbox` but not out of
// sight of the people who need to read it — unread + not in the inbox is
// exactly the mail nobody has looked at. Read-and-archived mail is treated as
// handled, as before.
function buildTriageQuery(windowDays: number): string {
  return `newer_than:${windowDays}d -in:sent -in:drafts -in:chats (in:inbox OR is:unread)`;
}

function createGmail(refreshToken: string): gmail_v1.Gmail {
  const client = buildOAuth2Client();
  client.setCredentials({ refresh_token: refreshToken });
  return google.gmail({ version: "v1", auth: client });
}

// Retries a Gmail call a couple of times when it fails with a rate-limit or
// transient server error, backing off between attempts. A single throttled
// request must not cost a whole mailbox its place in the triage.
async function withRetry<T>(call: () => Promise<T>, attempts = 3): Promise<T> {
  let delayMs = 400;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await call();
    } catch (err) {
      const failure = err as { code?: unknown; response?: { status?: number } };
      const status = failure.response?.status ?? Number(failure.code);
      const retryable = [429, 500, 502, 503, 504].includes(status);
      if (!retryable || attempt >= attempts) throw err;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      delayMs *= 3;
    }
  }
}

// Runs `fn` over `items` with at most `limit` in flight. `fn` must handle its
// own errors — a throw would end that worker's share of the queue.
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

async function getMetadata(
  gmail: gmail_v1.Gmail,
  id: string,
): Promise<gmail_v1.Schema$Message | null> {
  try {
    const { data } = await withRetry(() =>
      gmail.users.messages.get({
        userId: "me",
        id,
        format: "metadata",
        metadataHeaders: ["From", "Subject", "List-Unsubscribe"],
      }),
    );
    return data;
  } catch (err) {
    console.error("Failed to fetch Gmail message metadata:", err instanceof Error ? err.message : err);
    return null;
  }
}

function toBaseMessage(
  accountEmail: string,
  message: gmail_v1.Schema$Message,
  snippetMax: number = SNIPPET_MAX,
): RawEmailMessage {
  return {
    id: `${accountEmail}:${message.id}`,
    from: parseFromName(getHeader(message, "From")),
    subject: getHeader(message, "Subject") || "(no subject)",
    snippet: cleanSnippet(message.snippet ?? "", snippetMax),
    receivedAt: message.internalDate
      ? new Date(Number(message.internalDate)).toISOString()
      : new Date().toISOString(),
    sourceEmail: accountEmail,
  };
}

// ---------------------------------------------------------------------------
// The triage pool
// ---------------------------------------------------------------------------

const CATEGORY_NAMES: Record<string, string> = {
  CATEGORY_PERSONAL: "Primary",
  CATEGORY_UPDATES: "Updates",
  CATEGORY_PROMOTIONS: "Promotions",
  CATEGORY_SOCIAL: "Social",
  CATEGORY_FORUMS: "Forums",
};
const BULK_CATEGORY_IDS = new Set(["CATEGORY_PROMOTIONS", "CATEGORY_SOCIAL", "CATEGORY_FORUMS"]);

async function getUserLabelNames(gmail: gmail_v1.Gmail): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  try {
    const { data } = await withRetry(() => gmail.users.labels.list({ userId: "me" }));
    for (const label of data.labels ?? []) {
      if (label.type === "user" && label.id && label.name) names.set(label.id, label.name);
    }
  } catch (err) {
    console.error("Failed to list Gmail labels:", err instanceof Error ? err.message : err);
  }
  return names;
}

interface PoolEntry {
  candidate: TriageCandidate;
  gmailId: string;
  // Worth fetching the whole message (body + attachments) rather than just
  // its metadata.
  readInFull: boolean;
}

function describeMessage(
  accountEmail: string,
  message: gmail_v1.Schema$Message,
  userLabelNames: Map<string, string>,
): PoolEntry | null {
  const from = getHeader(message, "From");
  const fromEmail = parseFromEmail(from);
  const labelIds = message.labelIds ?? [];

  const userLabels = labelIds
    .map((id) => userLabelNames.get(id))
    .filter((name): name is string => Boolean(name));

  const priority =
    isPrioritySender(fromEmail) ||
    labelIds.includes("STARRED") ||
    userLabels.some((name) => PRIORITY_LABELS.has(name.toLowerCase()));
  const bulkCategory = labelIds.some((id) => BULK_CATEGORY_IDS.has(id)) && !priority;
  const bulk = !priority && (bulkCategory || Boolean(getHeader(message, "List-Unsubscribe")));

  const base = toBaseMessage(accountEmail, message, bulkCategory ? BULK_SNIPPET_MAX : SNIPPET_MAX);
  if (matchesBlockRule(from, base.subject, base.snippet)) return null;

  const labels: string[] = [];
  for (const id of labelIds) {
    const category = CATEGORY_NAMES[id];
    if (category) labels.push(category);
  }
  if (labelIds.includes("STARRED")) labels.push("starred");
  if (labelIds.includes("IMPORTANT")) labels.push("important");
  if (labelIds.includes("UNREAD")) labels.push("unread");
  if (!labelIds.includes("INBOX")) labels.push("not in inbox");
  labels.push(...userLabels);

  return {
    candidate: { ...base, labels, bulk },
    gmailId: message.id ?? "",
    readInFull: priority || !bulkCategory,
  };
}

interface ReadBudget {
  deadline: number;
  attachmentsLeft: number;
}

async function downloadAttachment(
  gmail: gmail_v1.Gmail,
  messageId: string,
  attachment: ParsedAttachment,
): Promise<Uint8Array | null> {
  try {
    let encoded = attachment.data;
    if (!encoded && attachment.attachmentId) {
      const attachmentId = attachment.attachmentId;
      const { data } = await withRetry(() =>
        gmail.users.messages.attachments.get({ userId: "me", messageId, id: attachmentId }),
      );
      encoded = data.data ?? undefined;
    }
    if (!encoded) return null;
    // Copied into a fresh Uint8Array: the PDF parser takes ownership of (and
    // detaches) the buffer it is handed, which must not be Node's shared
    // Buffer pool.
    return new Uint8Array(Buffer.from(encoded, "base64url"));
  } catch (err) {
    console.error("Failed to download Gmail attachment:", err instanceof Error ? err.message : err);
    return null;
  }
}

async function readAttachments(
  gmail: gmail_v1.Gmail,
  messageId: string,
  attachments: ParsedAttachment[],
  budget: ReadBudget,
): Promise<TriageAttachment[]> {
  const result: TriageAttachment[] = [];
  let readForMessage = 0;

  for (const attachment of attachments) {
    const type = classifyAttachment(attachment.filename, attachment.mimeType);
    if (type === "image" && attachment.size < MIN_LISTED_IMAGE_BYTES) continue;

    const entry: TriageAttachment = { name: attachment.filename, type };

    const readable =
      (type === "pdf" || type === "docx") &&
      attachment.size <= MAX_ATTACHMENT_BYTES &&
      readForMessage < MAX_ATTACHMENTS_READ_PER_MESSAGE &&
      budget.attachmentsLeft > 0 &&
      Date.now() < budget.deadline;

    if (readable) {
      readForMessage += 1;
      budget.attachmentsLeft -= 1;
      const bytes = await downloadAttachment(gmail, messageId, attachment);
      const text = bytes
        ? await extractAttachmentText({
            filename: attachment.filename,
            mimeType: attachment.mimeType,
            data: bytes,
          })
        : null;
      if (text) {
        const summary = summariseAttachmentText(text);
        if (summary.text) entry.text = summary.text;
        if (summary.keyLines.length > 0) entry.keyLines = summary.keyLines;
      }
    }

    result.push(entry);
    if (result.length >= MAX_ATTACHMENTS_LISTED_PER_MESSAGE) break;
  }
  return result;
}

// Fills in the body text, the key sentences and any attachment text. Mutates
// `candidate`; on any failure the candidate simply stays metadata-only.
async function readCandidateInFull(
  gmail: gmail_v1.Gmail,
  entry: PoolEntry,
  budget: ReadBudget,
): Promise<boolean> {
  if (Date.now() > budget.deadline) return false;

  try {
    const { data } = await withRetry(() =>
      gmail.users.messages.get({ userId: "me", id: entry.gmailId, format: "full" }),
    );
    const parsed = parseMessagePayload(data.payload ?? undefined);

    const bodyText = pickBodyText(parsed.plain, parsed.html);
    if (bodyText) {
      const summary = summariseBody(bodyText, { bulk: entry.candidate.bulk });
      if (summary.excerpt) entry.candidate.text = summary.excerpt;
      if (summary.keyLines.length > 0) entry.candidate.keyLines = summary.keyLines;
    }

    const attachments = await readAttachments(gmail, entry.gmailId, parsed.attachments, budget);
    if (attachments.length > 0) entry.candidate.attachments = attachments;
    return true;
  } catch (err) {
    console.error("Failed to read Gmail message in full:", err instanceof Error ? err.message : err);
    return false;
  }
}

interface AccountPool {
  email: string;
  candidates: TriageCandidate[];
  listed: number;
  truncated: boolean;
  read: number;
}

async function fetchAccountPool(
  account: { email: string; refreshToken: string },
  query: string,
  budget: ReadBudget,
): Promise<AccountPool> {
  const gmail = createGmail(account.refreshToken);

  const [list, userLabelNames] = await Promise.all([
    withRetry(() =>
      gmail.users.messages.list({
        userId: "me",
        q: query,
        maxResults: MAX_TRIAGE_CANDIDATES_PER_ACCOUNT,
      }),
    ),
    getUserLabelNames(gmail),
  ]);

  const ids = (list.data.messages ?? []).map((message) => message.id).filter((id): id is string => !!id);
  const metadata = await mapWithConcurrency(ids, METADATA_CONCURRENCY, (id) => getMetadata(gmail, id));

  const entries: PoolEntry[] = [];
  for (const message of metadata) {
    if (!message) continue;
    const entry = describeMessage(account.email, message, userLabelNames);
    if (entry) entries.push(entry);
  }

  const toRead = entries.filter((entry) => entry.readInFull);
  const outcomes = await mapWithConcurrency(toRead, READ_CONCURRENCY, (entry) =>
    readCandidateInFull(gmail, entry, budget),
  );

  return {
    email: account.email,
    candidates: entries.map((entry) => entry.candidate),
    listed: ids.length,
    truncated: Boolean(list.data.nextPageToken),
    read: outcomes.filter(Boolean).length,
  };
}

export interface TriagePoolStats {
  windowDays: number;
  accounts: number;
  failedAccounts: number;
  candidates: number;
  readInFull: number;
  attachmentsRead: number;
  perAccount: Record<string, number>;
  // Accounts with more mail in the window than the per-account cap.
  cappedAccounts: string[];
}

export interface TriagePool {
  candidates: TriageCandidate[];
  stats: TriagePoolStats;
}

// Everything recent across every connected account, with bodies and
// attachments read where it is worth it, for the email triage to judge.
export async function getTriageCandidates(): Promise<TriagePool> {
  const windowDays = getTriageWindowDays();
  const query = buildTriageQuery(windowDays);
  const accounts = await listAccountsWithTokens();
  const budget: ReadBudget = {
    deadline: Date.now() + READ_BUDGET_MS,
    attachmentsLeft: MAX_ATTACHMENTS_READ_PER_RUN,
  };

  const results = await Promise.allSettled(
    accounts.map((account) => fetchAccountPool(account, query, budget)),
  );

  const stats: TriagePoolStats = {
    windowDays,
    accounts: accounts.length,
    failedAccounts: 0,
    candidates: 0,
    readInFull: 0,
    attachmentsRead: 0,
    perAccount: {},
    cappedAccounts: [],
  };

  let candidates: TriageCandidate[] = [];
  results.forEach((result, index) => {
    if (result.status !== "fulfilled") {
      stats.failedAccounts += 1;
      console.error(`Failed to fetch Gmail for "${accounts[index].email}":`, result.reason);
      return;
    }
    const pool = result.value;
    candidates.push(...pool.candidates);
    stats.perAccount[pool.email] = pool.candidates.length;
    stats.readInFull += pool.read;
    if (pool.truncated) stats.cappedAccounts.push(pool.email);
  });
  // The attachment budget is shared by every account running at once, so it
  // can only be totalled here rather than attributed per account.
  stats.attachmentsRead = MAX_ATTACHMENTS_READ_PER_RUN - budget.attachmentsLeft;

  candidates.sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
  if (candidates.length > MAX_TRIAGE_CANDIDATES_TOTAL) {
    console.warn(
      `Triage pool has ${candidates.length} messages; keeping the newest ${MAX_TRIAGE_CANDIDATES_TOTAL}.`,
    );
    candidates = candidates.slice(0, MAX_TRIAGE_CANDIDATES_TOTAL);
  }
  if (stats.cappedAccounts.length > 0) {
    console.warn(
      `More than ${MAX_TRIAGE_CANDIDATES_PER_ACCOUNT} messages in the ${windowDays}-day window for: ${stats.cappedAccounts.join(", ")}`,
    );
  }

  stats.candidates = candidates.length;
  return { candidates, stats };
}

// ---------------------------------------------------------------------------
// Manually flagged mail, and lookups by id
// ---------------------------------------------------------------------------

// Mail any family member has manually labeled as needing attention, across
// every connected account, regardless of read state or whether it's still
// in the inbox. Checked live on every dashboard poll (cheap, no LLM call)
// rather than waiting on the nightly triage, since a manual flag is by
// definition something that matters right now. The sender blocklist does
// NOT apply here — a manual label is a deliberate, specific override that
// should win even for a generally-blocked sender.
export async function getFlaggedMessages(): Promise<RawEmailMessage[]> {
  const accounts = await listAccountsWithTokens();
  const query = `label:"${getAttentionLabel()}"`;

  const results = await Promise.allSettled(
    accounts.map(async (account) => {
      const gmail = createGmail(account.refreshToken);
      const list = await withRetry(() =>
        gmail.users.messages.list({
          userId: "me",
          q: query,
          maxResults: MAX_FLAGGED_PER_ACCOUNT,
        }),
      );
      const ids = (list.data.messages ?? [])
        .map((message) => message.id)
        .filter((id): id is string => !!id);
      const metadata = await mapWithConcurrency(ids, METADATA_CONCURRENCY, (id) =>
        getMetadata(gmail, id),
      );
      return metadata
        .filter((message): message is gmail_v1.Schema$Message => message !== null)
        .map((message) => toBaseMessage(account.email, message));
    }),
  );

  const messages: RawEmailMessage[] = [];
  results.forEach((result, index) => {
    if (result.status !== "fulfilled") {
      console.error(`Failed to fetch Gmail for "${accounts[index].email}":`, result.reason);
      return;
    }
    messages.push(...result.value);
  });

  messages.sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
  return messages;
}

// Looks messages up by the dashboard's id format ("<account email>:<gmail
// message id>") — used to fill in sender, subject and so on when the triage
// only reports which messages it kept. Ids that can't be resolved are simply
// absent from the result.
export async function getMessageSummaries(ids: string[]): Promise<Map<string, RawEmailMessage>> {
  const byAccount = new Map<string, string[]>();
  for (const id of ids) {
    const split = id.lastIndexOf(":");
    if (split <= 0) continue;
    const email = id.slice(0, split);
    const gmailId = id.slice(split + 1);
    byAccount.set(email, [...(byAccount.get(email) ?? []), gmailId]);
  }

  const accounts = await listAccountsWithTokens();
  const found = new Map<string, RawEmailMessage>();

  await Promise.all(
    accounts
      .filter((account) => byAccount.has(account.email))
      .map(async (account) => {
        const gmail = createGmail(account.refreshToken);
        const messages = await mapWithConcurrency(
          byAccount.get(account.email) ?? [],
          METADATA_CONCURRENCY,
          (gmailId) => getMetadata(gmail, gmailId),
        );
        for (const message of messages) {
          if (!message?.id) continue;
          const base = toBaseMessage(account.email, message);
          found.set(base.id, base);
        }
      }),
  );

  return found;
}
