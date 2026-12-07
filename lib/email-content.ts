// Pure helpers that turn raw email content — Gmail snippets, HTML/plain-text
// bodies, text pulled out of attachments — into the compact, readable form
// the email triage works from.
//
// Why this exists: the triage used to see only the sender, subject and the
// ~200-character Gmail snippet, which is mostly invisible padding for
// marketing mail and never reaches the deadline buried in the body or in a
// PDF letter. Everything here is deterministic, dependency-free and has no
// I/O, so it can be unit-tested directly.

const MAX_HTML_CHARS = 300_000;

// ---------------------------------------------------------------------------
// Low-level cleaning
// ---------------------------------------------------------------------------

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  pound: "£",
  euro: "€",
  yen: "¥",
  cent: "¢",
  copy: "©",
  reg: "®",
  trade: "™",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  bull: "•",
  middot: "·",
  deg: "°",
  times: "×",
  laquo: "«",
  raquo: "»",
  eacute: "é",
  egrave: "è",
  agrave: "à",
  ouml: "ö",
  uuml: "ü",
  auml: "ä",
  // Invisible / spacing entities used to pad marketing preheaders; the
  // invisible ones are stripped straight after decoding.
  zwnj: "‌",
  zwj: "‍",
  shy: "­",
  lrm: "‎",
  rlm: "‏",
  thinsp: " ",
  ensp: " ",
  emsp: " ",
};

// Gmail snippets and HTML bodies arrive HTML-escaped ("Here&#39;s", "&amp;").
// One pass only, so "&amp;lt;" correctly becomes "&lt;" rather than "<".
export function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (match, body: string) => {
    if (body.startsWith("#")) {
      const isHex = body[1] === "x" || body[1] === "X";
      const code = isHex ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return match;
      try {
        return String.fromCodePoint(code);
      } catch {
        return match;
      }
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? match;
  });
}

// Zero-width and other invisible formatting characters. Marketing email pads
// its preview text with hundreds of these ("͏ ‌ ͏ ‌ …"), which would otherwise
// eat the whole snippet.
const INVISIBLE_RE =
  /[­͏؜ᅟᅠ឴឵᠋-᠏​-‏‪-‮⁠-⁯ㅤ︀-️﻿ﾠ]/g;

export function stripInvisible(input: string): string {
  return input.replace(INVISIBLE_RE, "");
}

export function collapseWhitespace(input: string): string {
  return input.replace(/\s+/g, " ").trim();
}

// Shortens to at most `max` characters, preferring a word boundary.
export function truncate(input: string, max: number): string {
  if (input.length <= max) return input;
  const cut = input.slice(0, Math.max(0, max - 1));
  const lastSpace = cut.lastIndexOf(" ");
  const base = lastSpace > max * 0.6 ? cut.slice(0, lastSpace) : cut;
  return `${base.trimEnd()}…`;
}

export function cleanSnippet(snippet: string, max = 220): string {
  return truncate(collapseWhitespace(stripInvisible(decodeHtmlEntities(snippet))), max);
}

const URL_RE = /<?\b(?:https?:\/\/|www\.)[^\s<>"')\]]+>?/gi;
const IMAGE_TOKEN_RE = /\[(?:image|cid):[^\]]*\]/gi;

// Footer / tracking boilerplate that never carries a date the family cares
// about. Only applied to short lines, so a long paragraph that merely ends
// with "unsubscribe" is left alone.
const BOILERPLATE_RE =
  /\b(?:unsubscribe|privacy\s+(?:policy|notice)|view\s+(?:this\s+)?(?:email\s+)?in\s+(?:your\s+)?browser|terms\s+(?:of\s+(?:use|service)|and\s+conditions)|all\s+rights\s+reserved|registered\s+(?:in\s+england|office)|company\s+(?:no|number)|authori[sz]ed\s+by\s+the\s+financial|if\s+you\s+are\s+not\s+the\s+intended\s+recipient|confidential|email\s+preferences|manage\s+(?:your\s+)?(?:preferences|subscription)|update\s+your\s+(?:email\s+)?preferences)\b|©/i;

// "From: / To: / Date: / Sent:" lines at the top of a forwarded message. Their
// dates describe when the *original* was sent, never something upcoming.
const FORWARD_HEADER_RE = /^(?:from|to|cc|bcc|date|sent|subject|reply-to)\s*:/i;

function stripUrls(input: string): string {
  return input.replace(URL_RE, " ");
}

// Normalises a block of text line by line: invisible characters, URLs and
// image placeholders removed, whitespace collapsed, footer boilerplate
// dropped. Keeps single blank lines so paragraph boundaries survive.
function normaliseLines(text: string): string {
  const out: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = collapseWhitespace(stripUrls(stripInvisible(raw)).replace(IMAGE_TOKEN_RE, " "));
    if (!line) {
      if (out.length > 0 && out[out.length - 1] !== "") out.push("");
      continue;
    }
    if (line.length < 200 && BOILERPLATE_RE.test(line)) continue;
    out.push(line);
  }
  while (out.length > 0 && out[out.length - 1] === "") out.pop();
  return out.join("\n");
}

export function htmlToText(html: string): string {
  let s = html.length > MAX_HTML_CHARS ? html.slice(0, MAX_HTML_CHARS) : html;
  s = s.replace(/<!--[\s\S]*?-->/g, " ");
  s = s.replace(/<(script|style|head|title|svg|noscript)\b[\s\S]*?<\/\1\s*>/gi, " ");
  s = s.replace(/<img\b[^>]*>/gi, " ");
  s = s.replace(/<br\s*\/?>/gi, "\n");
  const BLOCKS = "p|div|tr|li|ul|ol|table|h[1-6]|blockquote|section|article|header|footer|pre";
  s = s.replace(new RegExp(`</(?:${BLOCKS})\\s*>`, "gi"), "\n");
  s = s.replace(new RegExp(`<(?:${BLOCKS})\\b[^>]*>`, "gi"), "\n");
  s = s.replace(/<\/t[dh]\s*>/gi, " ");
  s = s.replace(/<[^>]+>/g, "");
  return normaliseLines(decodeHtmlEntities(s));
}

// A text/plain body. Quoted reply lines ("> …") are older conversation and
// are dropped.
export function cleanPlainText(text: string): string {
  const lines = text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .filter((line) => !/^\s*>/.test(line));
  return normaliseLines(lines.join("\n"));
}

// Text extracted from a PDF/DOCX attachment: same normalisation as a body.
export function cleanExtractedText(text: string): string {
  return normaliseLines(text.replace(/\r\n?/g, "\n"));
}

// Picks the better of a message's text/plain and text/html bodies. The plain
// part wins unless it is a stub ("your email client can't show this message")
// that is much shorter than what the HTML actually says.
export function pickBodyText(plainBody: string, htmlBody: string): string {
  const plain = plainBody ? cleanPlainText(plainBody) : "";
  const html = htmlBody ? htmlToText(htmlBody) : "";
  if (plain.length >= 120 && plain.length >= html.length * 0.5) return plain;
  return html.length > plain.length ? html : plain;
}

// ---------------------------------------------------------------------------
// Sentences that mention dates, deadlines or payments
// ---------------------------------------------------------------------------

const MONTH =
  "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const DAY_NUMBER = "(?:0?[1-9]|[12]\\d|3[01])(?:st|nd|rd|th)?";
const WEEKDAY =
  "(?:mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)";

// A date that names the day: "15th December", "Dec 3", "27/11", "the 21st".
const STRONG_DATE_RES: RegExp[] = [
  new RegExp(`\\b${DAY_NUMBER}\\s+(?:of\\s+)?${MONTH}\\b`, "i"),
  new RegExp(`\\b${MONTH}\\.?\\s+${DAY_NUMBER}\\b`, "i"),
  /(?<![\d£$€.,/-])(?:0?[1-9]|[12]\d|3[01])\/(?:0?[1-9]|1[0-2])(?:\/(?:\d{2}|\d{4}))?(?![\d/])/,
  /(?<![\d£$€.,/-])(?:0?[1-9]|[12]\d|3[01])\.(?:0?[1-9]|1[0-2])\.(?:\d{2}|\d{4})(?!\d)/,
  /\bthe\s+(?:[1-9]|[12]\d|3[01])(?:st|nd|rd|th)\b/i,
];

// Weaker hints: a weekday, a relative day, a bare ordinal ("by 10th").
const WEAK_DATE_RES: RegExp[] = [
  new RegExp(`\\b${WEEKDAY}\\b`, "i"),
  /\b(?:today|tomorrow|tonight|this\s+(?:week|weekend|morning|afternoon|evening)|next\s+(?:week|weekend|month)|end\s+of\s+(?:the\s+)?(?:day|week|month|term))\b/i,
  /\b(?:[1-9]|[12]\d|3[01])(?:st|nd|rd|th)\b/i,
];

// Words and phrases that make a sentence about something to *do* by a date.
const DEADLINE_PHRASES = [
  "deadline",
  "due(?:\\s+(?:by|on|date))?",
  "must\\s+be",
  "need(?:s)?\\s+to\\s+be",
  "no\\s+later\\s+than",
  "at\\s+the\\s+latest",
  "last\\s+(?:day|date|chance)",
  "closes?",
  "closing",
  "cut-?off",
  "expires?",
  "expiry",
  `(?:by|before|until)\\s+(?:midday|noon|midnight|tomorrow|today|end\\s+of|${WEEKDAY})`,
  "submit(?:ted)?",
  "payments?",
  "pay(?:able)?",
  "dispatch",
  "post\\s+(?:it\\s+)?by",
  "return(?:ed)?\\s+by",
  "rsvp",
  "reply\\s+by",
  "respond",
  "register",
  "sign\\s*up",
  "book(?:ing)?",
  "remind(?:er)?",
  "please\\s+(?:bring|send|return|complete|ensure|note|remember)",
  "compulsory",
  "mandatory",
  "required",
  "consent",
  "permission",
  "non[-\\s]?uniform",
  "collect(?:ion)?",
  "appointment",
  "attend",
];

// The second branch is "by 9am" / "before 4" / "by 04 Dec" — it ends in a
// digit that can run straight into letters, so it can't share the word
// boundary the phrases above end with.
const DEADLINE_RE = new RegExp(
  `\\b(?:${DEADLINE_PHRASES.join("|")})\\b|\\b(?:by|before|until)\\s+(?:the\\s+)?\\d`,
  "i",
);

const TIME_RE = /\b(?:[01]?\d|2[0-3])(?:[:.][0-5]\d)?\s?(?:am|pm)\b|\b(?:[01]?\d|2[0-3]):[0-5]\d\b/i;
const MONEY_RE = /[£€$]\s?\d/;

function scoreSentence(sentence: string): number {
  let score = 0;
  if (STRONG_DATE_RES.some((re) => re.test(sentence))) score += 4;
  else if (WEAK_DATE_RES.some((re) => re.test(sentence))) score += 2;
  if (DEADLINE_RE.test(sentence)) score += 3;
  if (TIME_RE.test(sentence)) score += 1;
  if (MONEY_RE.test(sentence)) score += 1;
  return score;
}

// Rebuilds sentences from text whose line breaks are layout, not meaning:
// PDFs and hard-wrapped plain text break mid-sentence, while "Dispatch by:" /
// "04 Dec, 2026" pairs arrive as separate lines. Blank lines are paragraph
// boundaries; a line only continues the previous one when that one has no
// closing punctuation (a wrap) or is a short "Label:" waiting for its value.
function buildSegments(text: string): string[] {
  const segments: string[] = [];
  let buffer = "";
  let lastLine = "";
  const flush = () => {
    if (buffer) segments.push(buffer);
    buffer = "";
    lastLine = "";
  };

  for (const raw of text.split(/\r?\n/)) {
    const line = collapseWhitespace(raw);

    if (!line) {
      const isOpenLabel = buffer.endsWith(":") && buffer.length <= 48;
      if (!isOpenLabel) flush();
      continue;
    }
    if (!buffer) {
      buffer = line;
      lastLine = line;
      continue;
    }

    const isLabelWaitingForValue = buffer.endsWith(":") && buffer.length <= 48 && line.length <= 90;
    // A wrapped line is long (it ran to the edge of the page) or is visibly
    // continued by a lowercase start. Short lines with no closing punctuation
    // are headings, dates and salutations ("Ref: 058", "Dear Parent/Carer,")
    // and must not be glued onto the sentence that follows.
    const endsSentence = /[.!?:;]["')”’]?$/.test(buffer);
    const looksWrapped =
      !endsSentence && (lastLine.length >= 40 || /^[a-z(]/.test(line)) && !/^[-•*–]\s/.test(line);

    if (isLabelWaitingForValue || looksWrapped) {
      buffer = `${buffer} ${line}`;
      lastLine = line;
    } else {
      flush();
      buffer = line;
      lastLine = line;
    }
  }
  flush();
  return segments;
}

function splitSentences(segment: string): string[] {
  return segment
    .split(/(?<=[.!?])\s+(?=[A-Z0-9£"'“‘(\[])/)
    .map((sentence) => sentence.trim())
    .filter(Boolean);
}

// Shortens an over-long sentence to the stretch of it that scores best —
// i.e. the clause with the date in it — rather than just chopping the tail.
function clipToBestWindow(sentence: string, max: number): string {
  if (sentence.length <= max) return sentence;

  const windows: string[] = [];
  let current = "";
  for (const clause of sentence.split(/(?<=[,;])\s+/)) {
    if (current && current.length + 1 + clause.length > max) {
      windows.push(current);
      current = clause;
    } else {
      current = current ? `${current} ${clause}` : clause;
    }
  }
  if (current) windows.push(current);

  let best = windows[0];
  let bestScore = -1;
  for (const window of windows) {
    const score = scoreSentence(window);
    if (score > bestScore) {
      best = window;
      bestScore = score;
    }
  }

  const body = best.length > max ? truncate(best, max) : best;
  const prefix = best === windows[0] ? "" : "…";
  const suffix = best === windows[windows.length - 1] ? "" : "…";
  return `${prefix}${body}${suffix}`;
}

export interface KeySentenceOptions {
  max?: number;
  maxLength?: number;
}

// The sentences most likely to carry a date, deadline, payment or action —
// in their original order. This is what lets the triage see "All meal
// choices must be submitted and payments made by 9am Tuesday 1st December
// at the latest" from a long letter or marketing-heavy HTML email.
export function extractKeySentences(text: string, options: KeySentenceOptions = {}): string[] {
  const max = options.max ?? 6;
  const maxLength = options.maxLength ?? 240;

  const candidates: { sentence: string; score: number; index: number }[] = [];
  let index = 0;
  for (const segment of buildSegments(text)) {
    for (const sentence of splitSentences(segment)) {
      index += 1;
      if (sentence.length < 8) continue;
      if (FORWARD_HEADER_RE.test(sentence)) continue;
      if (sentence.length < 200 && BOILERPLATE_RE.test(sentence)) continue;
      // A bare date on its own line ("10th November 2026" — the letter's own
      // date) says nothing about what to do; "Due: 5 Dec" still passes.
      const wordCount = sentence.split(/\s+/).length;
      if (wordCount < 4 && !DEADLINE_RE.test(sentence)) continue;
      const score = scoreSentence(sentence);
      if (score >= 4) candidates.push({ sentence, score, index });
    }
  }

  const chosen = [...candidates]
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, max)
    .sort((a, b) => a.index - b.index);

  const seen = new Set<string>();
  const result: string[] = [];
  for (const { sentence } of chosen) {
    const clipped = clipToBestWindow(sentence, maxLength);
    const key = clipped.toLowerCase();
    if (seen.has(key)) continue;
    // Skip near-duplicates already covered by a longer chosen sentence.
    if (result.some((existing) => existing.toLowerCase().includes(key))) continue;
    seen.add(key);
    result.push(clipped);
  }
  return result;
}

// ---------------------------------------------------------------------------
// What the triage actually receives for a message / attachment
// ---------------------------------------------------------------------------

const SHORT_BODY_MAX = 600;
const EXCERPT_MAX = 320;
const SHORT_ATTACHMENT_MAX = 2400;

export interface BodySummary {
  // The start of the body (or all of it, when short). Omitted for bulk mail,
  // where the keyLines and subject are enough.
  excerpt?: string;
  // Sentences mentioning dates, deadlines, payments or actions.
  keyLines: string[];
}

export function summariseBody(text: string, options: { bulk: boolean }): BodySummary {
  const flat = buildSegments(text).join(" ");
  if (!flat) return { keyLines: [] };

  if (!options.bulk && flat.length <= SHORT_BODY_MAX) {
    return { excerpt: flat, keyLines: [] };
  }

  const excerpt = options.bulk ? undefined : truncate(flat, EXCERPT_MAX);
  const keyLines = extractKeySentences(text, { max: options.bulk ? 4 : 6 }).filter(
    (line) => !excerpt || !excerpt.includes(line),
  );
  return excerpt ? { excerpt, keyLines } : { keyLines };
}

export interface AttachmentTextSummary {
  // Whole text when the document is short (a one-page school letter);
  // otherwise just its opening.
  text?: string;
  keyLines: string[];
}

export function summariseAttachmentText(text: string): AttachmentTextSummary {
  const segments = buildSegments(text);
  const flat = segments.join("\n");
  if (!flat) return { keyLines: [] };

  if (flat.length <= SHORT_ATTACHMENT_MAX) {
    return { text: flat, keyLines: [] };
  }
  return {
    text: truncate(segments.join(" "), 500),
    keyLines: extractKeySentences(text, { max: 8 }),
  };
}
