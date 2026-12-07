// Talking to Gmail politely: pacing, quota errors and a time budget.
//
// Gmail gives each mailbox 6,000 quota units a minute (the error limit is
// "totalQueryCostPerMinutePerUser") and fetching one message costs 5 — about
// 1,200 fetches a minute, 20 a second. This module keeps a mailbox's requests
// inside that, and reacts properly when Google says "slow down". It has no
// imports, so it can be tested with simulated errors.

export const REQUESTS_PER_SECOND = 16;
// The first pause after a quota error; consecutive ones double up to the cap.
export const QUOTA_PAUSE_MS = 3_000;
export const MAX_QUOTA_PAUSE_MS = 12_000;
export const MAX_CALL_ATTEMPTS = 4;

export class BudgetExhausted extends Error {
  constructor() {
    super("Gmail time budget for this run is used up");
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Spaces a mailbox's requests out, and lets any caller halt them all for a
// while: a quota error means "wait for the minute to roll over", which is as
// true for the next request as for the one that failed. `wait` gives up with
// BudgetExhausted rather than sleep past the deadline it is given, so a pause
// can never push a call beyond the run's time budget.
export interface Pacer {
  wait(deadline: number): Promise<void>;
  // Gmail said "quota": hold every request for a bit. The first pause is
  // `basePauseMs`; if Gmail is still refusing straight after, each pause
  // doubles (up to MAX_QUOTA_PAUSE_MS). Several in-flight calls failing at
  // once count as one refusal, not several. Returns true when this call is
  // what started the pause.
  quotaHit(basePauseMs: number): boolean;
  // A call got through — the next quota error starts from a short pause again.
  succeeded(): void;
}

export function createPacer(requestsPerSecond: number): Pacer {
  const interval = 1000 / requestsPerSecond;
  let nextSlot = 0;
  let pausedUntil = 0;
  let streak = 0;

  return {
    async wait(deadline: number) {
      for (;;) {
        const now = Date.now();
        if (now >= deadline) throw new BudgetExhausted();
        if (now < pausedUntil) {
          if (pausedUntil >= deadline) throw new BudgetExhausted();
          await sleep(pausedUntil - now);
          continue;
        }
        const slot = Math.max(nextSlot, now);
        if (slot >= deadline) throw new BudgetExhausted();
        nextSlot = slot + interval;
        if (slot > now) await sleep(slot - now);
        // A pause may have started while this request was queued for its slot.
        if (Date.now() < pausedUntil) continue;
        return;
      }
    },
    quotaHit(basePauseMs: number) {
      const now = Date.now();
      if (now < pausedUntil) return false; // already paused: this is the same refusal
      streak += 1;
      pausedUntil = now + Math.min(basePauseMs * 2 ** (streak - 1), MAX_QUOTA_PAUSE_MS);
      return true;
    },
    succeeded() {
      streak = 0;
    },
  };
}

export interface SessionStats {
  quotaPauses: number;
  failures: number;
}

// The pacing, time budget and counters for one mailbox.
export interface ThrottleState {
  pacer: Pacer;
  deadline: number;
  stats: SessionStats;
}

export function createThrottle(
  budgetMs: number,
  requestsPerSecond: number = REQUESTS_PER_SECOND,
): ThrottleState {
  return {
    pacer: createPacer(requestsPerSecond),
    deadline: Date.now() + budgetMs,
    stats: { quotaPauses: 0, failures: 0 },
  };
}

export type GmailFailure = "quota" | "transient" | "fatal";

interface GmailErrorShape {
  code?: unknown;
  response?: {
    status?: number;
    data?: {
      error?: {
        errors?: { reason?: string }[];
        details?: { reason?: string; metadata?: Record<string, string> }[];
      };
    };
  };
}

// Gmail reports an exhausted quota as HTTP 403 `rateLimitExceeded` (what is
// seen in practice) or HTTP 429; 5xx is Google having a moment. Anything else
// — bad request, no permission, not found — won't be fixed by trying again.
export function classifyGmailError(err: unknown): GmailFailure {
  const failure = err as GmailErrorShape;
  const status = failure.response?.status ?? Number(failure.code);
  const error = failure.response?.data?.error;
  const reasons = [
    ...(error?.errors ?? []).map((entry) => entry.reason ?? ""),
    ...(error?.details ?? []).map((detail) => detail.reason ?? ""),
  ].join(" ");

  if (status === 429 || /rateLimitExceeded|RATE_LIMIT_EXCEEDED|userRateLimitExceeded/.test(reasons)) {
    return "quota";
  }
  if (status >= 500 && status < 600) return "transient";
  // A dropped or timed-out connection has no HTTP status at all.
  if (typeof failure.code === "string" && /^(ECONNRESET|ETIMEDOUT|ECONNABORTED|EPIPE|EAI_AGAIN)$/.test(failure.code)) {
    return "transient";
  }
  return "fatal";
}

// A one-line, content-free description of a failed Gmail call: the HTTP
// status, Google's reason and — for quota errors — which limit was hit.
export function describeGmailError(err: unknown): string {
  const failure = err as GmailErrorShape;
  const info = failure.response?.data?.error?.details?.find((detail) => detail.metadata);
  const parts = [`status=${failure.response?.status ?? String(failure.code ?? "?")}`];
  if (info?.reason) parts.push(`reason=${info.reason}`);
  if (info?.metadata?.quota_limit) parts.push(`limit=${info.metadata.quota_limit}`);
  if (info?.metadata?.quota_limit_value) parts.push(`limitValue=${info.metadata.quota_limit_value}`);
  return parts.join(" ");
}

export interface ThrottleOptions {
  quotaPauseMs?: number;
  maxAttempts?: number;
}

// Runs a Gmail call through the mailbox's pacer. A quota error pauses the whole
// mailbox and tries again; transient server errors back off briefly. Gives up
// (throws) when the error isn't one of those, the attempts run out, or the
// run's time budget is spent.
export async function throttled<T>(
  state: ThrottleState,
  call: () => Promise<T>,
  options: ThrottleOptions = {},
): Promise<T> {
  const quotaPauseMs = options.quotaPauseMs ?? QUOTA_PAUSE_MS;
  const maxAttempts = options.maxAttempts ?? MAX_CALL_ATTEMPTS;

  for (let attempt = 1; ; attempt += 1) {
    if (Date.now() > state.deadline) throw new BudgetExhausted();
    await state.pacer.wait(state.deadline);
    try {
      const result = await call();
      state.pacer.succeeded();
      return result;
    } catch (err) {
      const kind = classifyGmailError(err);
      if (kind === "fatal" || attempt >= maxAttempts) {
        state.stats.failures += 1;
        // The first few only — a throttled run would otherwise flood the log.
        if (state.stats.failures <= 3) {
          console.error(`Gmail call failed (${kind}, attempt ${attempt}):`, describeGmailError(err));
        }
        throw err;
      }
      if (kind === "quota") {
        if (state.pacer.quotaHit(quotaPauseMs)) state.stats.quotaPauses += 1;
      } else {
        await sleep(Math.min(400 * 2 ** (attempt - 1), quotaPauseMs));
      }
    }
  }
}
