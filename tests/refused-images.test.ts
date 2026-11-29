import { expect, test } from "bun:test";
import { ChatGptAttachmentLimitError } from "../src/adapters/chatgpt-web/browser-worker";
import {
  REFUSED_IMAGE_NOTE,
  clearImageAttachmentRefusals,
  imageAttachmentRefused,
  isImageAttachmentRefusal,
  recordImageAttachmentRefusal,
  withoutRequestImages,
} from "../src/adapters/chatgpt-web/refused-images";
import type { CodexParsedRequest } from "../src/types";

test("only an attachment refusal counts, not an ordinary browser failure", () => {
  expect(isImageAttachmentRefusal(new Error("ChatGPT did not accept all prompt attachments: Yükleme başarısız"))).toBe(true);
  expect(isImageAttachmentRefusal(new ChatGptAttachmentLimitError("Dosya eki limitine ulaştın"))).toBe(true);
  expect(isImageAttachmentRefusal(new ChatGptAttachmentLimitError(undefined))).toBe(true);
  expect(isImageAttachmentRefusal(new Error("ChatGPT browser DOM observation did not respond within 1090ms"))).toBe(false);
  expect(isImageAttachmentRefusal("composer did not preserve the complete prompt")).toBe(false);
});

test("a refusal is remembered for its trace for 30 minutes", () => {
  clearImageAttachmentRefusals();
  recordImageAttachmentRefusal("trace-a", 1_000);
  expect(imageAttachmentRefused("trace-a", 1_000 + 29 * 60_000)).toBe(true);
  expect(imageAttachmentRefused("trace-b", 1_000)).toBe(false);
  expect(imageAttachmentRefused("trace-a", 1_000 + 31 * 60_000)).toBe(false);
  expect(imageAttachmentRefused("trace-a", 1_000)).toBe(false);
  clearImageAttachmentRefusals();
});

test("images become a note in user and tool messages; text, assistant turns and an imageless request stay", () => {
  const png = "data:image/png;base64,AAAA";
  const parsed = {
    modelId: "chatgpt-web/high",
    stream: true,
    options: {},
    context: {
      messages: [
        { role: "user", content: [{ type: "text", text: "Kontrol et" }, { type: "image", imageUrl: png }], timestamp: 1 },
        { role: "assistant", content: [{ type: "text", text: "Bakıyorum" }], timestamp: 2 },
        { role: "toolResult", toolCallId: "c1", toolName: "view_image", content: [{ type: "image", imageUrl: png }], isError: false, timestamp: 3 },
        { role: "user", content: "Devam", timestamp: 4 },
      ],
    },
  } as unknown as CodexParsedRequest;
  const { parsed: stripped, replaced } = withoutRequestImages(parsed);
  expect(replaced).toBe(2);
  expect(JSON.stringify(stripped)).not.toContain(png);
  expect(stripped.context.messages[0]!.content).toEqual([{ type: "text", text: "Kontrol et" }, { type: "text", text: REFUSED_IMAGE_NOTE }]);
  expect(stripped.context.messages[1]).toBe(parsed.context.messages[1]!);
  expect(stripped.context.messages[3]).toBe(parsed.context.messages[3]!);
  expect(JSON.stringify(parsed)).toContain(png);
  const textOnly = { ...parsed, context: { ...parsed.context, messages: [parsed.context.messages[3]!] } } as CodexParsedRequest;
  expect(withoutRequestImages(textOnly)).toEqual({ parsed: textOnly, replaced: 0 });
});
