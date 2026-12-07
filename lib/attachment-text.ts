import { strFromU8, unzipSync } from "fflate";
import { cleanExtractedText, decodeHtmlEntities } from "@/lib/email-content";

// Reads the text out of PDF and Word attachments so the triage can see a
// deadline that only appears in "the attached letter". Text-based documents
// only: a scanned (image-only) PDF has no text layer to read, and comes back
// empty rather than being OCR'd.

// Skip anything bigger than this rather than pull it into a serverless
// function's memory — school letters are small even with a logo or two.
export const MAX_ATTACHMENT_BYTES = 6 * 1024 * 1024;

const MAX_PDF_PAGES = 6;
const MAX_EXTRACTED_CHARS = 40_000;
const MAX_DOCX_XML_BYTES = 8 * 1024 * 1024;

const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

export type AttachmentKind = "pdf" | "docx" | "image" | "other";

export function classifyAttachment(filename: string, mimeType: string): AttachmentKind {
  const name = filename.toLowerCase();
  const mime = mimeType.toLowerCase();
  if (mime === "application/pdf" || name.endsWith(".pdf")) return "pdf";
  if (mime === DOCX_MIME || name.endsWith(".docx")) return "docx";
  if (mime.startsWith("image/")) return "image";
  return "other";
}

async function extractPdfText(data: Uint8Array): Promise<string> {
  // Loaded on demand rather than at the top of the file: the PDF library
  // needs a recent JavaScript runtime, and if it ever fails to load it must
  // only cost us PDF text — not take down every route that imports Gmail.
  const { extractText, getDocumentProxy } = await import("unpdf");

  // maxImageSize guards against a PDF declaring an enormous image; we only
  // read text, so nothing here should ever be decoded anyway.
  const pdf = await getDocumentProxy(data, { maxImageSize: 16_777_216 });
  try {
    const pages = Array.from({ length: Math.min(pdf.numPages, MAX_PDF_PAGES) }, (_, i) => i + 1);
    const { text } = await extractText(pdf, { pages, mergePages: true });
    return text;
  } finally {
    await pdf.loadingTask.destroy();
  }
}

// A .docx is a zip; the visible text lives in word/document.xml.
function extractDocxText(data: Uint8Array): string {
  const files = unzipSync(data, {
    filter: (file) => file.name === "word/document.xml" && file.originalSize <= MAX_DOCX_XML_BYTES,
  });
  const xml = files["word/document.xml"];
  if (!xml) return "";

  const text = strFromU8(xml)
    .replace(/<w:tab\b[^>]*\/>/g, " ")
    .replace(/<w:br\b[^>]*\/>/g, "\n")
    .replace(/<\/w:p>/g, "\n")
    .replace(/<[^>]+>/g, "");
  return decodeHtmlEntities(text);
}

// Cleaned text of a PDF/DOCX attachment, or null when it isn't one of those,
// has no text layer, or can't be parsed. Never throws — a bad attachment must
// not take the rest of the triage run down with it.
export async function extractAttachmentText(input: {
  filename: string;
  mimeType: string;
  data: Uint8Array;
}): Promise<string | null> {
  const kind = classifyAttachment(input.filename, input.mimeType);
  if (kind !== "pdf" && kind !== "docx") return null;
  if (input.data.byteLength > MAX_ATTACHMENT_BYTES) return null;

  try {
    const raw = kind === "pdf" ? await extractPdfText(input.data) : extractDocxText(input.data);
    const cleaned = cleanExtractedText(raw.slice(0, MAX_EXTRACTED_CHARS));
    return cleaned || null;
  } catch (err) {
    console.error(
      `Attachment text extraction failed (${kind}):`,
      err instanceof Error ? err.message : err,
    );
    return null;
  }
}
