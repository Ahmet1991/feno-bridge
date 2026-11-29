import type { CodexParsedRequest } from "../../types";
import { ChatGptWebAdapterError } from "./adapter-error";

/**
 * 28.11: a resumed Codex turn carried the screenshot its previous turn had
 * opened. ChatGPT did not accept that attachment, so the browser turn failed. Codex then retried the
 * identical request, image included, five times. The last attempt also ran out of time ("DOM
 * observation did not respond within 1090ms"), and the task ended with exit code 1. Image
 * follow-up messages already continue without an image ChatGPT refuses; the main turn did not.
 *
 * A refusal is remembered per browser trace, and Codex's retry of that same turn reuses the trace.
 * That retry is sent with each image replaced by a short note, so the turn goes on and the model is
 * told what it has not seen.
 */
const REFUSAL_TTL_MS = 30 * 60_000;
const MAX_REFUSALS = 200;
const refusals = new Map<string, number>();

export const REFUSED_IMAGE_NOTE = "[Feno Bridge] Bu görüntü ChatGPT'ye eklenemedi; görsel olarak incelenmedi."
  + " Görsel inceleme gerekiyorsa görüntüyü yeniden aç ve sonucu doğrulanmamış say.";

/** ChatGPT refused the turn's attachments: an unaccepted file or its attachment limit. */
export function isImageAttachmentRefusal(error: unknown): boolean {
  if (error instanceof ChatGptWebAdapterError && error.code === "chatgpt_attachment_limit") return true;
  const message = error instanceof Error ? error.message : String(error);
  return /did not accept all prompt attachments|file attachment limit is reached|accepted none of the attachments/i
    .test(message);
}

export function recordImageAttachmentRefusal(traceId: string, now: number = Date.now()): void {
  refusals.delete(traceId);
  refusals.set(traceId, now + REFUSAL_TTL_MS);
  while (refusals.size > MAX_REFUSALS) {
    const oldest = refusals.keys().next();
    if (oldest.done) break;
    refusals.delete(oldest.value);
  }
}

export function imageAttachmentRefused(traceId: string, now: number = Date.now()): boolean {
  const expires = refusals.get(traceId);
  if (expires === undefined) return false;
  if (expires > now) return true;
  refusals.delete(traceId);
  return false;
}

/** For tests only. */
export function clearImageAttachmentRefusals(): void {
  refusals.clear();
}

/** The request with every image replaced by REFUSED_IMAGE_NOTE, and how many were replaced. */
export function withoutRequestImages(parsed: CodexParsedRequest): { parsed: CodexParsedRequest; replaced: number } {
  let replaced = 0;
  const messages = parsed.context.messages.map(message => {
    if (message.role === "assistant" || typeof message.content === "string") return message;
    if (!message.content.some(part => part.type === "image")) return message;
    return {
      ...message,
      content: message.content.map(part => {
        if (part.type !== "image") return part;
        replaced += 1;
        return { type: "text" as const, text: REFUSED_IMAGE_NOTE };
      }),
    };
  });
  if (replaced === 0) return { parsed, replaced };
  return { parsed: { ...parsed, context: { ...parsed.context, messages } as typeof parsed.context }, replaced };
}
