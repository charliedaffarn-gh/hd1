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
// newest N". The busiest family inbox gets ~60 messages a day, so a fixed
// 40-message cap used to cover only the last ~10 hours — a school notice that
// landed mid-morning was already out of reach by the 05:00 run.
const DEFAULT_TRIAGE_WINDOW_DAYS = 3;
// The ceiling for the env var; a one-off request (?days= on the feed) may go
// further, e.g. to back-fill dates from older school letters.
const MAX_TRIAGE_WINDOW_DAYS = 14;
const MAX_REQUESTED_WINDOW_DAYS = 60;
// The inbox and the mail that skipped it are fetched separately so neither
// can crowd the other out of its cap.
const MAX_INBOX_PER_ACCOUNT = 200;
const MAX_FILTERED_PER_ACCOUNT = 300;
const MAX_TRIAGE_CANDIDATES_TOTAL = 500;
const MAX_EXTRA_QUERY_LENGTH = 300;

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

// What a run should look at, in two streams:
//   - everything in the inbox, and
//   - mail that skipped it AND is still unread. Some of the family's Gmail
//     accounts file nearly everything out of the inbox with a filter (one had
//     166 of 171 recent messages outside it), so `in:inbox` alone was blind to
//     them — that is how an eBay "dispatch by" notice was missed. Unread +
//     not in the inbox is exactly the mail nobody has looked at. Read-and-
//     archived mail is treated as handled, as before.
function buildTriageQueries(windowDays: number, extraQuery?: string): { inbox: string; filtered: string } {
  const base = `newer_than:${windowDays}d -in:sent -in:drafts -in:chats`;
  const extra = extraQuery ? ` (${extraQuery})` : "";
  return {
    inbox: `${base} in:inbox${extra}`,
    filtered: `${base} is:unread -in:inbox${extra}`,
  };
}

function createGmail(refreshToken: string): gmail_v1.Gmail {
  const client = buildOAuth2Client();
  client.setCredentials({ refresh_token: refreshToken });
  return google.gmail({ version: "v1", auth: client });
}

// A one-line, content-free description of a failed Gmail call: the HTTP status,
// Google's reason and — for quota errors — which limit was hit and its value.
function describeGmailError(err: unknown): string {
  const e = err as {
    code?: unknown;
    message?: string;
    response?: {
      status?: number;
      data?: {
        error?: {
          errors?: { reason?: string }[];
          details?: { reason?: string; metadata?: Record<string, string> }[];
        };
      };
    };
  };
  const error = e.response?.data?.error;
  const info = error?.details?.find((detail) => detail.metadata);
  const parts = [`status=${e.response?.status ?? String(e.code ?? "?")}`];
  if (info?.reason) parts.push(`reason=${info.reason}`);
  if (error?.errors?.[0]?.reason) parts.push(`gmailReason=${error.errors[0].reason}`);
  if (info?.metadata?.quota_limit) parts.push(`limit=${info.metadata.quota_limit}`);
  if (info?.metadata?.quota_limit_value) parts.push(`limitValue=${info.metadata.quota_limit_value}`);
  return parts.join(" ");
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
    console.error("Failed to fetch Gmail message metadata:", describeGmailError(err));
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
  inInbox: boolean;
  // A sender or label the family can't afford to miss (config/email-priority.json).
  priority: boolean;
  // Worth fetching the whole message (body + attachments) rather than just
  // its metadata.
  readInFull: boolean;
}

type Described =
  | { kind: "entry"; entry: PoolEntry }
  | { kind: "blocked" }
  // Promotional mail that a filter already moved out of the inbox: the family
  // chose not to see it, and it isn't from a sender that matters.
  | { kind: "filtered-promotion" };

function describeMessage(
  accountEmail: string,
  message: gmail_v1.Schema$Message,
  userLabelNames: Map<string, string>,
): Described {
  const from = getHeader(message, "From");
  const fromEmail = parseFromEmail(from);
  const labelIds = message.labelIds ?? [];
  const inInbox = labelIds.includes("INBOX");

  const userLabels = labelIds
    .map((id) => userLabelNames.get(id))
    .filter((name): name is string => Boolean(name));

  const priority =
    isPrioritySender(fromEmail) ||
    labelIds.includes("STARRED") ||
    userLabels.some((name) => PRIORITY_LABELS.has(name.toLowerCase()));
  const bulkCategory = labelIds.some((id) => BULK_CATEGORY_IDS.has(id)) && !priority;
  if (bulkCategory && !inInbox) return { kind: "filtered-promotion" };

  const bulk = !priority && (bulkCategory || Boolean(getHeader(message, "List-Unsubscribe")));

  const base = toBaseMessage(accountEmail, message, bulk ? BULK_SNIPPET_MAX : SNIPPET_MAX);
  if (matchesBlockRule(from, base.subject, base.snippet)) return { kind: "blocked" };

  // "Unread" is deliberately not a label here: it is true of ~95% of the mail
  // the family receives, so it would say nothing and cost a word per message.
  const labels: string[] = [];
  for (const id of labelIds) {
    const category = CATEGORY_NAMES[id];
    if (category) labels.push(category);
  }
  if (labelIds.includes("STARRED")) labels.push("starred");
  if (labelIds.includes("IMPORTANT")) labels.push("important");
  if (!inInbox) labels.push("not in inbox");
  labels.push(...userLabels);

  return {
    kind: "entry",
    entry: {
      candidate: { ...base, labels, bulk },
      gmailId: message.id ?? "",
      inInbox,
      priority,
      readInFull: priority || !bulkCategory,
    },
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
    console.error("Failed to read Gmail message in full:", describeGmailError(err));
    return false;
  }
}

interface AccountPool {
  email: string;
  candidates: TriageCandidate[];
  truncated: boolean;
  read: number;
  skippedBlocked: number;
  skippedFiltered: number;
}

async function fetchAccountPool(
  account: { email: string; refreshToken: string },
  queries: { inbox: string; filtered: string },
  budget: ReadBudget,
): Promise<AccountPool> {
  const gmail = createGmail(account.refreshToken);

  const [inboxList, filteredList, userLabelNames] = await Promise.all([
    withRetry(() =>
      gmail.users.messages.list({ userId: "me", q: queries.inbox, maxResults: MAX_INBOX_PER_ACCOUNT }),
    ),
    withRetry(() =>
      gmail.users.messages.list({
        userId: "me",
        q: queries.filtered,
        maxResults: MAX_FILTERED_PER_ACCOUNT,
      }),
    ),
    getUserLabelNames(gmail),
  ]);

  const idsOf = (messages: gmail_v1.Schema$Message[] | undefined) =>
    (messages ?? []).map((message) => message.id).filter((id): id is string => !!id);
  const ids = [...idsOf(inboxList.data.messages), ...idsOf(filteredList.data.messages)];
  const metadata = await mapWithConcurrency(ids, METADATA_CONCURRENCY, (id) => getMetadata(gmail, id));

  let skippedBlocked = 0;
  let skippedFiltered = 0;
  const entries: PoolEntry[] = [];
  for (const message of metadata) {
    if (!message) continue;
    const described = describeMessage(account.email, message, userLabelNames);
    if (described.kind === "entry") entries.push(described.entry);
    else if (described.kind === "blocked") skippedBlocked += 1;
    else skippedFiltered += 1;
  }

  const toRead = entries.filter((entry) => entry.readInFull);
  const outcomes = await mapWithConcurrency(toRead, READ_CONCURRENCY, (entry) =>
    readCandidateInFull(gmail, entry, budget),
  );

  // Mail a filter moved out of the inbox, that looks like a mailing list, and
  // turned out to hold no date, deadline, payment or attachment, is filtered
  // newsletter noise. (One that does — an eBay "post by 04 Dec" — stays.)
  const kept = entries.filter((entry) => {
    if (entry.inInbox || entry.priority || !entry.candidate.bulk) return true;
    const candidate = entry.candidate;
    return Boolean(candidate.keyLines?.length) || Boolean(candidate.attachments?.length);
  });
  skippedFiltered += entries.length - kept.length;

  return {
    email: account.email,
    candidates: kept.map((entry) => entry.candidate),
    truncated: Boolean(inboxList.data.nextPageToken) || Boolean(filteredList.data.nextPageToken),
    read: outcomes.filter(Boolean).length,
    skippedBlocked,
    skippedFiltered,
  };
}

export interface TriagePoolStats {
  windowDays: number;
  accounts: number;
  failedAccounts: number;
  candidates: number;
  readInFull: number;
  attachmentsRead: number;
  // Filtered-out promotional mail (and the blocklist's catches) that never
  // reached the triage.
  skippedFiltered: number;
  skippedBlocked: number;
  perAccount: Record<string, number>;
  // Accounts with more mail in the window than the per-account cap.
  cappedAccounts: string[];
}

export interface TriagePool {
  candidates: TriageCandidate[];
  stats: TriagePoolStats;
}

export interface TriageOptions {
  // Look back this many days instead of the configured window (max 60). For a
  // one-off back-fill, e.g. picking up dates from older school letters.
  windowDays?: number;
  // Extra Gmail search terms every message must also match, e.g.
  // "from:(@hgs.herts.sch.uk)".
  extraQuery?: string;
}

// Everything recent across every connected account, with bodies and
// attachments read where it is worth it, for the email triage to judge.
export async function getTriageCandidates(options: TriageOptions = {}): Promise<TriagePool> {
  const windowDays = options.windowDays
    ? Math.min(Math.max(Math.floor(options.windowDays), 1), MAX_REQUESTED_WINDOW_DAYS)
    : getTriageWindowDays();
  const extraQuery = options.extraQuery?.trim().slice(0, MAX_EXTRA_QUERY_LENGTH) || undefined;
  const queries = buildTriageQueries(windowDays, extraQuery);
  const accounts = await listAccountsWithTokens();
  const budget: ReadBudget = {
    deadline: Date.now() + READ_BUDGET_MS,
    attachmentsLeft: MAX_ATTACHMENTS_READ_PER_RUN,
  };

  const results = await Promise.allSettled(
    accounts.map((account) => fetchAccountPool(account, queries, budget)),
  );

  const stats: TriagePoolStats = {
    windowDays,
    accounts: accounts.length,
    failedAccounts: 0,
    candidates: 0,
    readInFull: 0,
    attachmentsRead: 0,
    skippedFiltered: 0,
    skippedBlocked: 0,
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
    stats.skippedFiltered += pool.skippedFiltered;
    stats.skippedBlocked += pool.skippedBlocked;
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
      `More mail than the per-account cap in the ${windowDays}-day window for ${stats.cappedAccounts.length} account(s).`,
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
