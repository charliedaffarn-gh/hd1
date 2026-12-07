import { google, type gmail_v1 } from "googleapis";
import { listAccountsWithTokens } from "@/lib/accounts";
import {
  classifyAttachment,
  extractAttachmentText,
  MAX_ATTACHMENT_BYTES,
} from "@/lib/attachment-text";
import {
  cleanSnippet,
  extractKeySentences,
  pickBodyText,
  summariseAttachmentText,
  summariseBody,
} from "@/lib/email-content";
import { buildOAuth2Client } from "./oauth";
import { parseMessagePayload, type ParsedAttachment } from "./gmail-parse";
import {
  createThrottle,
  describeGmailError,
  throttled,
  type SessionStats,
  type ThrottleState,
} from "./gmail-throttle";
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
const MAX_EXTRA_QUERY_LENGTH = 300;
const MAX_TRIAGE_CANDIDATES_TOTAL = 500;

// Gmail gives each mailbox 6,000 quota units a minute (see gmail-throttle.ts),
// so the order things are fetched in matters: the mail most likely to matter
// goes first, and what is left unfetched when time runs out is the tail.
const METADATA_CONCURRENCY = 6;
const READ_CONCURRENCY = 4;
// No new Gmail call starts after TOTAL_BUDGET_MS, and no new full read after
// READ_BUDGET_MS, so a slow or throttled run still returns (partial, and
// flagged in the stats) inside the function's 60-second limit.
const TOTAL_BUDGET_MS = 42_000;
const READ_BUDGET_MS = 34_000;
// A mailbox that hangs outright must not take the whole run down with it.
const ACCOUNT_TIMEOUT_MS = 46_000;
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

// ---------------------------------------------------------------------------
// One mailbox's connection
// ---------------------------------------------------------------------------

// The Gmail client plus that mailbox's pacing, time budget and failure
// counters (see gmail-throttle.ts for why each mailbox is paced separately).
interface GmailSession extends ThrottleState {
  api: gmail_v1.Gmail;
}

function createSession(refreshToken: string, budgetMs: number): GmailSession {
  const client = buildOAuth2Client();
  client.setCredentials({ refresh_token: refreshToken });
  return { api: google.gmail({ version: "v1", auth: client }), ...createThrottle(budgetMs) };
}

function callGmail<T>(session: GmailSession, call: () => Promise<T>): Promise<T> {
  return throttled(session, call);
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
  session: GmailSession,
  id: string,
): Promise<gmail_v1.Schema$Message | null> {
  try {
    const { data } = await callGmail(session, () =>
      session.api.users.messages.get({
        userId: "me",
        id,
        format: "metadata",
        metadataHeaders: ["From", "Subject", "List-Unsubscribe"],
      }),
    );
    return data;
  } catch {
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

async function getUserLabelNames(session: GmailSession): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  try {
    const { data } = await callGmail(session, () => session.api.users.labels.list({ userId: "me" }));
    for (const label of data.labels ?? []) {
      if (label.type === "user" && label.id && label.name) names.set(label.id, label.name);
    }
  } catch {
    // Labels are context, not essential — carry on without them.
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
  // A full read has been tried (successful or not).
  attempted: boolean;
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

  // Mailing-list mail that a filter moved out of the inbox is overwhelmingly
  // newsletters the family chose not to see — and reading each one in full
  // just to find that out would burn the Gmail quota. It is worth a look only
  // if what we already have (subject + snippet) mentions a date or a deadline:
  // an eBay seller notice's preview reads "Use the prepaid label to post it by
  // 04 Dec, 2026", a newsletter's does not.
  const filteredMailingList = !inInbox && bulk;
  if (filteredMailingList) {
    const preview = `${getHeader(message, "Subject")}. ${cleanSnippet(message.snippet ?? "", 300)}`;
    if (extractKeySentences(preview, { max: 1 }).length === 0) return { kind: "filtered-promotion" };
  }

  const base = toBaseMessage(
    accountEmail,
    message,
    bulk && !filteredMailingList ? BULK_SNIPPET_MAX : SNIPPET_MAX,
  );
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
      attempted: false,
    },
  };
}

interface ReadBudget {
  deadline: number;
  attachmentsLeft: number;
}

async function downloadAttachment(
  session: GmailSession,
  messageId: string,
  attachment: ParsedAttachment,
): Promise<Uint8Array | null> {
  try {
    let encoded = attachment.data;
    if (!encoded && attachment.attachmentId) {
      const attachmentId = attachment.attachmentId;
      const { data } = await callGmail(session, () =>
        session.api.users.messages.attachments.get({ userId: "me", messageId, id: attachmentId }),
      );
      encoded = data.data ?? undefined;
    }
    if (!encoded) return null;
    // Copied into a fresh Uint8Array: the PDF parser takes ownership of (and
    // detaches) the buffer it is handed, which must not be Node's shared
    // Buffer pool.
    return new Uint8Array(Buffer.from(encoded, "base64url"));
  } catch {
    return null;
  }
}

async function readAttachments(
  session: GmailSession,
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
      const bytes = await downloadAttachment(session, messageId, attachment);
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
  session: GmailSession,
  entry: PoolEntry,
  budget: ReadBudget,
): Promise<boolean> {
  if (Date.now() > budget.deadline) return false;

  try {
    const { data } = await callGmail(session, () =>
      session.api.users.messages.get({ userId: "me", id: entry.gmailId, format: "full" }),
    );
    const parsed = parseMessagePayload(data.payload ?? undefined);

    const bodyText = pickBodyText(parsed.plain, parsed.html);
    if (bodyText) {
      const summary = summariseBody(bodyText, { bulk: entry.candidate.bulk });
      if (summary.excerpt) entry.candidate.text = summary.excerpt;
      if (summary.keyLines.length > 0) entry.candidate.keyLines = summary.keyLines;
    }

    const attachments = await readAttachments(session, entry.gmailId, parsed.attachments, budget);
    if (attachments.length > 0) entry.candidate.attachments = attachments;
    return true;
  } catch {
    return false;
  }
}

interface StreamSpec {
  query: string;
  max: number;
  // Fetched after everything else, with whatever time is left.
  deferred?: boolean;
}

const NOT_PROMOTIONAL = "-category:promotions -category:social -category:forums";
const PROMOTIONAL = "(category:promotions OR category:social OR category:forums)";

// What a run should look at, in priority order — the order matters, because
// when time or quota runs short it is the tail that goes unfetched:
//   1. the inbox, minus Gmail's promotional tabs;
//   2. mail a filter moved OUT of the inbox that is still unread, minus the
//      promotional tabs. Some of the family's accounts file nearly everything
//      out of the inbox (one had 166 of 171 recent messages outside it), so
//      `in:inbox` alone was blind to them — which is how an eBay "dispatch by"
//      notice was missed. Unread + not in the inbox is exactly the mail nobody
//      has looked at; read-and-archived mail is treated as handled;
//   3. priority senders (schools, the NHS...) that Gmail put in a promotional
//      tab and a filter moved out of the inbox — rare, but costly to miss;
//   4. the promotional inbox, last: a safety net for the odd real message that
//      Gmail misfiled, read as sender + subject only.
// Fetching Gmail's own promotional tabs out of the filtered streams, rather
// than fetching them to discard them, is what keeps a run inside the quota.
function buildTriageStreams(windowDays: number, extraQuery?: string): StreamSpec[] {
  const base = `newer_than:${windowDays}d -in:sent -in:drafts -in:chats`;
  const extra = extraQuery ? ` (${extraQuery})` : "";

  const streams: StreamSpec[] = [
    { query: `${base} in:inbox ${NOT_PROMOTIONAL}${extra}`, max: 200 },
    { query: `${base} is:unread -in:inbox ${NOT_PROMOTIONAL}${extra}`, max: 200 },
  ];
  if (PRIORITY_DOMAINS.length > 0) {
    streams.push({
      query: `${base} is:unread -in:inbox ${PROMOTIONAL} from:(${PRIORITY_DOMAINS.join(" OR ")})${extra}`,
      max: 50,
    });
  }
  streams.push({ query: `${base} in:inbox ${PROMOTIONAL}${extra}`, max: 150, deferred: true });
  return streams;
}

interface AccountPool {
  email: string;
  candidates: TriageCandidate[];
  truncated: boolean;
  read: number;
  skippedBlocked: number;
  skippedFiltered: number;
  stats: SessionStats;
}

async function fetchAccountPool(
  account: { email: string; refreshToken: string },
  streams: StreamSpec[],
  budget: ReadBudget,
): Promise<AccountPool> {
  const session = createSession(account.refreshToken, TOTAL_BUDGET_MS);

  const [lists, userLabelNames] = await Promise.all([
    Promise.all(
      streams.map((stream) =>
        callGmail(session, () =>
          session.api.users.messages.list({ userId: "me", q: stream.query, maxResults: stream.max }),
        ).catch(() => null),
      ),
    ),
    getUserLabelNames(session),
  ]);

  // Stream order is priority order, and a message can only be in one stream.
  let truncated = false;
  const idsWhere = (deferred: boolean): string[] => {
    const ids: string[] = [];
    lists.forEach((list, index) => {
      if (!list || Boolean(streams[index].deferred) !== deferred) return;
      if (list.data.nextPageToken) truncated = true;
      for (const message of list.data.messages ?? []) {
        if (message.id) ids.push(message.id);
      }
    });
    return ids;
  };

  let skippedBlocked = 0;
  let skippedFiltered = 0;
  let read = 0;
  const entries: PoolEntry[] = [];

  const loadMetadata = async (ids: string[]) => {
    const metadata = await mapWithConcurrency(ids, METADATA_CONCURRENCY, (id) => getMetadata(session, id));
    for (const message of metadata) {
      if (!message) continue;
      const described = describeMessage(account.email, message, userLabelNames);
      if (described.kind === "entry") entries.push(described.entry);
      else if (described.kind === "blocked") skippedBlocked += 1;
      else skippedFiltered += 1;
    }
  };

  // Priority senders first, so that if time runs out it is the least
  // important reads that are left undone.
  const readPending = async () => {
    const pending = entries
      .filter((entry) => entry.readInFull && !entry.attempted)
      .sort((a, b) => Number(b.priority) - Number(a.priority));
    const outcomes = await mapWithConcurrency(pending, READ_CONCURRENCY, (entry) => {
      entry.attempted = true;
      return readCandidateInFull(session, entry, budget);
    });
    read += outcomes.filter(Boolean).length;
  };

  // The order is the point. The mail most likely to matter is described and
  // read first; the promotional inbox — a safety net for the odd misfiled
  // message — is described last, with whatever time and quota are left.
  await loadMetadata(idsWhere(false));
  await readPending();
  await loadMetadata(idsWhere(true));
  await readPending();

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
    truncated,
    read,
    skippedBlocked,
    skippedFiltered,
    stats: session.stats,
  };
}

// Rejects if `work` takes longer than `ms`. The work itself keeps running
// (there is no cancelling a Gmail call in flight), but the run no longer
// waits for it.
function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms`)), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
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
  // Gmail calls that failed even after retrying. Each one is a message that
  // fell back to sender/subject/snippet — or is missing — so anything above
  // zero means this run saw less than it should have.
  gmailFailures: number;
  // How many times a mailbox hit Gmail's quota and had to wait.
  quotaPauses: number;
  perAccount: Record<string, number>;
  // Accounts with more mail in the window than the per-stream caps.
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
  const streams = buildTriageStreams(windowDays, extraQuery);
  const accounts = await listAccountsWithTokens();
  const budget: ReadBudget = {
    deadline: Date.now() + READ_BUDGET_MS,
    attachmentsLeft: MAX_ATTACHMENTS_READ_PER_RUN,
  };

  const results = await Promise.allSettled(
    accounts.map((account) =>
      withTimeout(fetchAccountPool(account, streams, budget), ACCOUNT_TIMEOUT_MS),
    ),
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
    gmailFailures: 0,
    quotaPauses: 0,
    perAccount: {},
    cappedAccounts: [],
  };

  let candidates: TriageCandidate[] = [];
  results.forEach((result, index) => {
    if (result.status !== "fulfilled") {
      stats.failedAccounts += 1;
      console.error(`Failed to fetch Gmail for account ${index + 1}:`, describeGmailError(result.reason));
      return;
    }
    const pool = result.value;
    candidates.push(...pool.candidates);
    stats.perAccount[pool.email] = pool.candidates.length;
    stats.readInFull += pool.read;
    stats.skippedFiltered += pool.skippedFiltered;
    stats.skippedBlocked += pool.skippedBlocked;
    stats.gmailFailures += pool.stats.failures;
    stats.quotaPauses += pool.stats.quotaPauses;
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
      const session = createSession(account.refreshToken, 20_000);
      const list = await callGmail(session, () =>
        session.api.users.messages.list({ userId: "me", q: query, maxResults: MAX_FLAGGED_PER_ACCOUNT }),
      );
      const ids = (list.data.messages ?? [])
        .map((message) => message.id)
        .filter((id): id is string => !!id);
      const metadata = await mapWithConcurrency(ids, METADATA_CONCURRENCY, (id) =>
        getMetadata(session, id),
      );
      return metadata
        .filter((message): message is gmail_v1.Schema$Message => message !== null)
        .map((message) => toBaseMessage(account.email, message));
    }),
  );

  const messages: RawEmailMessage[] = [];
  results.forEach((result, index) => {
    if (result.status !== "fulfilled") {
      console.error(`Failed to fetch flagged Gmail for account ${index + 1}:`, describeGmailError(result.reason));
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
        const session = createSession(account.refreshToken, 30_000);
        const messages = await mapWithConcurrency(
          byAccount.get(account.email) ?? [],
          METADATA_CONCURRENCY,
          (gmailId) => getMetadata(session, gmailId),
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
