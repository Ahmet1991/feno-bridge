import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CHATGPT_STREAM_ERROR_CONFIRM_MS,
  ChatGptStreamErrorWatch,
  chatGptStreamErrorAlertVisible,
} from "../src/adapters/chatgpt-web/browser-worker";

/** A page whose alerts are plain {text, visible} rows; locator().filter() mimics Playwright's hasText. */
function alertPage(alerts: Array<{ text: string; visible: boolean }>) {
  const selectors: string[] = [];
  return {
    selectors,
    page: {
      locator(selector: string) {
        selectors.push(selector);
        let rows = selector === '[role="alert"]' ? alerts : [];
        const chain = {
          filter({ hasText }: { hasText: RegExp }) { rows = rows.filter(row => hasText.test(row.text)); return chain; },
          last() { rows = rows.slice(-1); return chain; },
          isVisible: async () => rows.length === 1 && rows[0]!.visible,
        };
        return chain;
      },
    },
  };
}

test("the Turkish and English stream-error alerts are recognized, other alerts are not", async () => {
  // 30.11: the captured overlay was an aside role=alert with 31 characters:
  // "Mesaj akışında hata" (19) + "Yeniden dene" (12).
  expect(await chatGptStreamErrorAlertVisible(alertPage([{ text: "Mesaj akışında hataYeniden dene", visible: true }]).page as never)).toBe(true);
  expect(await chatGptStreamErrorAlertVisible(alertPage([{ text: "Error in message streamRetry", visible: true }]).page as never)).toBe(true);
  expect(await chatGptStreamErrorAlertVisible(alertPage([{ text: "Failed to load subscription", visible: true }]).page as never)).toBe(false);
  expect(await chatGptStreamErrorAlertVisible(alertPage([{ text: "Mesaj akışında hata", visible: false }]).page as never)).toBe(false);
  expect(await chatGptStreamErrorAlertVisible(alertPage([]).page as never)).toBe(false);
});

test("a stream-error alert ends the turn only after it stays visible for the confirmation window", () => {
  const watch = new ChatGptStreamErrorWatch(15_000);
  expect(watch.observe(true, 1_000)).toBeUndefined();
  expect(watch.observe(true, 15_999)).toBeUndefined();
  const error = watch.observe(true, 16_000);
  expect(error).toMatchObject({ name: "ChatGptWebAdapterError", status: 502, code: "upstream_server_error", retryable: true });
  expect(error!.message).toContain("Error in message stream");
});

test("an alert that disappears restarts the confirmation window", () => {
  const watch = new ChatGptStreamErrorWatch(15_000);
  expect(watch.observe(true, 0)).toBeUndefined();
  expect(watch.observe(false, 10_000)).toBeUndefined();
  expect(watch.observe(true, 12_000)).toBeUndefined();
  expect(watch.observe(true, 26_999)).toBeUndefined();
  expect(watch.observe(true, 27_000)).toBeDefined();
});

test("the confirmation window is far below the 900 s no-progress limit", () => {
  expect(CHATGPT_STREAM_ERROR_CONFIRM_MS).toBe(15_000);
});

test("the response loop checks the stream-error alert next to the terminal-error check", () => {
  const source = readFileSync(join(import.meta.dir, "..", "src", "adapters", "chatgpt-web", "browser-worker.ts"), "utf8");
  expect(source).toContain("const streamErrorWatch = new ChatGptStreamErrorWatch();");
  expect(source).toMatch(/throwIfChatGptTerminalErrorAlert\(responseTurn\.locator\);\s*const streamError = streamErrorWatch\.observe\(await chatGptStreamErrorAlertVisible\(page\)\);/);
});
