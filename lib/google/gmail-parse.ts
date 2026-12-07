// Walks a Gmail API message payload (nested MIME parts) and pulls out the
// text bodies and the attachment list. Deliberately free of runtime imports
// so it can be unit-tested against fixture payloads.

import type { gmail_v1 } from "googleapis";

export interface ParsedAttachment {
  filename: string;
  mimeType: string;
  size: number;
  // Present for normal attachments; fetch the bytes with
  // users.messages.attachments.get.
  attachmentId?: string;
  // Small attachments can arrive inline instead (base64url).
  data?: string;
}

export interface ParsedPayload {
  plain: string;
  html: string;
  attachments: ParsedAttachment[];
}

function headerValue(part: gmail_v1.Schema$MessagePart, name: string): string {
  const header = part.headers?.find((candidate) => candidate.name?.toLowerCase() === name);
  return header?.value ?? "";
}

// Bodies come back as base64url of the raw bytes, in whatever charset the
// sender used. Most are UTF-8, but older mail (and some school systems) still
// send windows-1252 / ISO-8859-1, where "£" would otherwise decode as "�".
function decodeBody(data: string | null | undefined, contentType: string): string {
  if (!data) return "";
  const bytes = Buffer.from(data, "base64url");
  const charset = /charset="?([\w-]+)"?/i.exec(contentType)?.[1]?.toLowerCase();
  if (charset && charset !== "utf-8" && charset !== "utf8" && charset !== "us-ascii") {
    try {
      return new TextDecoder(charset).decode(bytes);
    } catch {
      // Unknown charset label — fall through to UTF-8.
    }
  }
  return bytes.toString("utf8");
}

export function parseMessagePayload(payload: gmail_v1.Schema$MessagePart | undefined): ParsedPayload {
  const result: ParsedPayload = { plain: "", html: "", attachments: [] };

  const walk = (part: gmail_v1.Schema$MessagePart) => {
    const mimeType = (part.mimeType ?? "").toLowerCase();
    const filename = part.filename ?? "";

    if (filename) {
      result.attachments.push({
        filename,
        mimeType,
        size: part.body?.size ?? 0,
        attachmentId: part.body?.attachmentId ?? undefined,
        data: part.body?.data ?? undefined,
      });
    } else if (mimeType === "text/plain" || mimeType === "text/html") {
      const text = decodeBody(part.body?.data, headerValue(part, "content-type"));
      if (mimeType === "text/plain") result.plain += `${text}\n`;
      else result.html += `${text}\n`;
    }

    for (const child of part.parts ?? []) walk(child);
  };

  if (payload) walk(payload);
  return result;
}
