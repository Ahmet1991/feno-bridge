import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { skillFileTokens, validateSkillFiles } from "./skill-attachments";
import { formatBrowserTurnReactionLog } from "./reaction-timing";
import { chatGptWebContextOverflowWarning } from "./usage";
import { ChatGptPersonalizationProofCache } from "./personalization-proof-cache";
import { sameEffortLabel, selectedEffortAttributeMatches, selectedEffortMatches } from "./selected-effort";
import { chromium, type Browser, type BrowserContext, type Locator, type Page, type Request, type Response } from "playwright-core";
import {
  atomicWriteFile,
  CHATGPT_CONNECTOR_NAME,
  defaultChromeExecutable,
  DEV_CHATGPT_CONNECTOR_NAME,
  expandUserPath,
  getConfigDir,
  isLegacyChatGptConnectorName,
  legacyChatGptConnectorMigrationMessage,
  LEGACY_CHATGPT_CONNECTOR_NAMES,
} from "../../config";
import { estimateTokens } from "../../lib/token-estimate";
import { CHATGPT_STOPPED_THINKING_LABELS } from "./ui-labels";
import type { CodexProviderConfig } from "../../types";
import { parseDataUrl } from "../image";
import {
  ChatGptMarkdownBuffer,
  ChatGptMarkdownConsistencyError,
  type ChatGptMarkdownSegment,
} from "./markdown";
import {
  CHATGPT_WEB_LUNA_MODEL_ID,
  CHATGPT_WEB_MODEL_ID,
  resolveChatGptWebModelMode,
  type ChatGptWebCapabilities,
  type ChatGptWebModelMode,
} from "./model";
import {
  CHATGPT_LUNA_BROWSER_INPUT_TOKEN_BUDGET,
  compiledChatGptWebMaxMessageChars,
  estimateChatGptWebImageTokens,
  estimateCompiledChatGptWebInputTokens,
  estimateCompiledChatGptWebMessageTokens,
} from "./input-tokens";
import {
  CHATGPT_MAX_INPUT_IMAGES,
  CHATGPT_WEB_MULTIPART_MAX_PARTS,
  formatChatGptWebMultipartCommit,
  formatChatGptWebMultipartStage,
  type CompiledChatGptWebPrompt,
  type ChatGptWebPromptImage,
  type ChatGptWebMultipartStage,
} from "./prompt";
import {
  assertAuthenticatedChatGptPage,
  assertNewChatPage,
  CHATGPT_ASSISTANT_TURN_SELECTOR,
  CHATGPT_COMPLETION_ACTION_SELECTOR,
  CHATGPT_COMPOSER_SELECTOR,
  CHATGPT_EFFORT_CONTROL_SELECTOR,
  CHATGPT_EFFORT_ITEM_SELECTOR,
  CHATGPT_EFFORT_SLIDER_CONTAINER_SELECTOR,
  CHATGPT_FILE_UPLOAD_INPUT_SELECTOR,
  CHATGPT_SEND_BUTTON_SELECTOR,
  CHATGPT_STOP_BUTTON_SELECTOR,
  CHATGPT_USER_TURN_SELECTOR,
  activateChatGptEffortMenu,
  chatGptNewChatUrl,
  detectChatGptAccountCapabilities,
  parseChatGptEffortSliderState,
  readChatGptEffortSnapshot,
} from "../../chatgpt-session";
import { loginVerificationMarkerPath } from "../../browser-login";
import {
  connectLauncherBrowserHost,
  LauncherBrowserTurnCancelledError,
  LauncherRetainedConversationUnavailableError,
  LAUNCHER_TURN_HEARTBEAT_INTERVAL_MS,
  LAUNCHER_TURN_HEARTBEAT_TIMEOUT_MS,
  notifyLauncherTurn,
} from "../../launcher-browser-host";
import {
  CHATGPT_WEB_BIGGER_CONTEXT_MULTIPLIER,
  resolveChatGptWebContextLimits,
  resolveChatGptWebMessageTokenBudget,
  resolveChatGptWebTransportLimits,
} from "../../chatgpt-web-models";
import { LauncherBrowserHelperClient } from "./launcher-helper-client";
import { MAX_CHATGPT_BROWSER_TABS } from "./concurrency";
import {
  ChatGptCompactionHandoffAccepted,
  ChatGptTurnSupersededError,
  ChatGptWebAdapterError,
  chatGptBrowserTabClosedError,
  chatGptRetainedConversationLostError,
  chatGptSignInRequiredError,
  chatGptRetainedConversationUnavailableError,
  chatGptStoppedThinkingError,
} from "./adapter-error";
import {
  ChatGptLunaCheckpointStream,
  type CapturedChatGptLunaCheckpoint,
} from "./rolling-checkpoint";
import {
  chatGptExternalProgressIsLive,
  chatGptExternalToolCallsAreInFlight,
  chatGptMcpContinuationIsPossible,
} from "./turn-progress";
import type {
  ChatGptExternalTurnProgressSnapshot,
  ChatGptTurnProgressReader,
} from "./turn-progress";

export { MAX_CHATGPT_BROWSER_TABS } from "./concurrency";

const workers = new Map<string, ChatGptBrowserWorker>();

export async function closeChatGptBrowserWorkers(): Promise<void> {
  const active = [...workers.values()];
  workers.clear();
  const results = await Promise.allSettled(active.map(worker => worker.close()));
  const failures = results
    .filter((result): result is PromiseRejectedResult => result.status === "rejected")
    .map(result => result.reason);
  if (failures.length > 0) {
    throw new AggregateError(failures, `${failures.length} ChatGPT browser worker(s) failed to close`);
  }
}

export const CHATGPT_RESPONSE_DOM_GRACE_MS = 60_000;
/**
 * How long a staged Bigger Context part may take to produce its assistant turn. A staged part is two
 * orders of magnitude larger than an ordinary prompt and ChatGPT reads all of it before answering.
 * No MCP activity exists while that inert part is being ingested, so the response grace matches
 * the bounded staged-send budget.
 */
export const CHATGPT_MULTIPART_RESPONSE_DOM_GRACE_MS = 180_000;
export const CHATGPT_EMPTY_RESPONSE_GRACE_MS = 10_000;
// Upstream ffe041f / #885 observed a final 125 seconds after Stop disappeared. Quiet UI
// without completion evidence is not a failed answer; allow the bounded MCP inactivity
// window. Proven empty completions and lost response DOM retain their shorter checks.
export const CHATGPT_COMPLETION_ACTION_GRACE_MS = 10 * 60_000;
export const CHATGPT_COMPLETION_SETTLE_MS = 2_000;
export const CHATGPT_TOOL_CONFIRMATION_TIMEOUT_MS = 60_000;
export const CHATGPT_TOOL_APPROVAL_CARD_SELECTOR = '[data-testid="tool-approval-card"]';
export const CHATGPT_TOOL_ACTION_BUTTONS_SELECTOR = '[data-testid="tool-action-buttons"]';
/**
 * Longest silence a browser turn may keep once nothing arrives: no new Markdown, no new visible
 * trace and no newer broker tool activity. See `ChatGptTurnProgressWatchdog`.
 */
export const CHATGPT_TURN_NO_PROGRESS_MS = 15 * 60_000;
export const MAX_CHATGPT_CONNECTOR_TRIGGER_ATTEMPTS = 3;
const CHATGPT_CONNECTOR_MENTION_QUERY = "@codex";
const CHATGPT_CONNECTOR_ACTION_TIMEOUT_MS = 10_000;
/**
 * How long another connector's pill may sit in the composer before the selection starts over.
 * 27-28.11: Enter on the proven "Codex Native2" row sometimes put another connector's pill in the
 * composer, most likely the menu's first row "Codex Zero Risk" after a slow page redrew the menu
 * and moved the highlight back. The pill never changed, but the turn waited the full 10 s and then
 * failed. All 214 confirmed selections had the right pill at the first check.
 */
export const CHATGPT_OTHER_CONNECTOR_GRACE_MS = 2_000;
// Mention typing is a multi-key operation on the shared Electron renderer, not one click.
export const CHATGPT_CONNECTOR_MENTION_TIMEOUT_MS = 25_000;
export const CHATGPT_COMPOSER_RECOVERY_TIMEOUT_MS = 20_000;

export function xpathStringLiteral(value: string): string {
  if (!value.includes("'")) return `'${value}'`;
  if (!value.includes('"')) return `"${value}"`;
  return `concat(${value.split("'").map(part => `'${part}'`).join(`, "'", `)})`;
}
const CHATGPT_SMOKE_TEXT = "Reply with exactly: CODEX WEB GPT READY";
const CHATGPT_SMOKE_EXPECTED = "CODEX WEB GPT READY";
/**
 * ChatGPT applies composer state asynchronously, and a fast host can reach the next step before the
 * editor has taken the previous one. This is headroom for that, not a readiness check.
 */
export const CHATGPT_UI_SETTLE_MS = 250;
export const CHATGPT_SEND_ENABLE_GRACE_MS = 5_000;
/** A fresh Temporary Chat's wait for its editor, and the wait after one reload (see temporaryChatComposer). */
export const CHATGPT_TEMPORARY_CHAT_COMPOSER_WAIT_MS = 45_000;
export const CHATGPT_TEMPORARY_CHAT_RELOAD_WAIT_MS = 60_000;
/** How long a refused pre-send effort check is re-read before the effort is chosen again. */
export const CHATGPT_PRESEND_EFFORT_SETTLE_MS = 4_000;

const CHATGPT_DOM_REVISION_ATTRIBUTES = [
  "aria-hidden",
  "aria-label",
  "aria-busy",
  "aria-disabled",
  "aria-expanded",
  "class",
  "data-item-anchor",
  "data-is-last-node",
  "data-message-author-role",
  "data-state",
  "data-streaming-response-status",
  "data-testid",
  "data-turn",
  "data-turn-id",
  "data-turn-id-container",
  "data-content-search-unit-key",
  "data-content-search-turn-key",
  "data-turn-key",
  "data-conversation-role",
  "data-chatgpt-agent-turn-start",
  "data-user-message-bubble",
  "data-markdown-text-style",
  "data-markdown-text-tone",
  "disabled",
  "hidden",
  "inert",
  "open",
  "role",
  "start",
  "style",
] as const;

const CHATGPT_BROWSER_USER_TURN_SELECTOR = [
  CHATGPT_USER_TURN_SELECTOR,
  '[data-content-search-unit-key$=":user"]',
].join(", ");
const CHATGPT_BROWSER_ASSISTANT_TURN_SELECTOR = [
  CHATGPT_ASSISTANT_TURN_SELECTOR,
  '[data-content-search-unit-key$=":assistant"]',
].join(", ");
// 30.09 live: a response stopped while it showed only agent activity (steering mid-tool) never
// gets an answer unit in the new app shell; its activity block is still the assistant's turn.
export const CHATGPT_RETAINED_CONVERSATION_EVIDENCE_SELECTOR = [
  CHATGPT_BROWSER_ASSISTANT_TURN_SELECTOR,
  "[data-chatgpt-agent-turn-start]",
].join(", ");
/**
 * How long a reloaded conversation may take to draw its messages after the composer appears.
 * 27-28.11: the pre-send recovery reloads the saved chat, waits for the composer and checked the
 * messages once. 7 of 8 recoveries failed with "retained conversation lost ... moved=false
 * assistantTurns=0". The page was still on the same /c/<id>, but 8-13 s after the reload it showed
 * only the sidebar and none of the conversation's messages, which it had shown before the reload.
 * Each failure made Codex resend the whole context into a new chat.
 */
export const CHATGPT_RETAINED_CONVERSATION_RENDER_WAIT_MS = 45_000;
const CHATGPT_RETAINED_CONVERSATION_POLL_MS = 500;

/** An assistant response that so far shows only agent activity; see submissionDomState. */
const CHATGPT_AGENT_TURN_IDENTITY_PREFIX = "agent:";
const CHATGPT_TOOL_TURN_IDENTITY_PREFIX = "tool:";
const CHATGPT_DIRECT_TOOL_SELECTOR = '[data-content-search-unit-key$=":tool"], [data-conversation-role="tool"], [data-message-author-role="tool"]';

/** Resolve either legacy turn IDs or unit keys without guessing their value format. */
export function chatGptTurnIdentitySelector(identity: string): string {
  if (identity.startsWith(CHATGPT_TOOL_TURN_IDENTITY_PREFIX)) {
    const key=JSON.stringify(identity.slice(CHATGPT_TOOL_TURN_IDENTITY_PREFIX.length));
    return `[data-content-search-turn-key=${key}]:not(:has([data-content-search-unit-key$=":assistant"])):not(:has([data-chatgpt-agent-turn-start])) :is(${CHATGPT_DIRECT_TOOL_SELECTOR}):not(:is(${CHATGPT_DIRECT_TOOL_SELECTOR}) *)`;
  }
  if (identity.startsWith(CHATGPT_AGENT_TURN_IDENTITY_PREFIX)) {
    const quotedKey = JSON.stringify(identity.slice(CHATGPT_AGENT_TURN_IDENTITY_PREFIX.length));
    // The agent marker's own container holds the activity, never the user bubble of the same
    // exchange. It stops matching once the answer's unit key appears, which rebinds to that unit.
    return `[data-content-search-turn-key=${quotedKey}]:not(:has([data-content-search-unit-key$=":assistant"]))`
      + " :has(> [data-chatgpt-agent-turn-start])";
  }
  const quotedIdentity = JSON.stringify(identity);
  return `[data-turn-id=${quotedIdentity}], [data-content-search-unit-key=${quotedIdentity}]`;
}

function chatGptTurnLocator(page: Page, identity: string): Locator {
  const locator=page.locator(chatGptTurnIdentitySelector(identity));
  return identity.startsWith(CHATGPT_TOOL_TURN_IDENTITY_PREFIX)?locator.first():locator;
}

const settleChatGptUi = (): Promise<void> => (
  new Promise(resolveSettle => setTimeout(resolveSettle, CHATGPT_UI_SETTLE_MS))
);

class ChatGptConnectorCatalogStaleError extends Error {
  constructor(
    readonly appName: string,
    readonly triggerAttempts: number,
  ) {
    super(`ChatGPT connector catalog is missing ${JSON.stringify(appName)}`);
    this.name = "ChatGptConnectorCatalogStaleError";
  }
}

interface ChatGptConnectorAttemptBudget {
  triggerAttempts: number;
  // A proven row can still fail to commit its chip. Recovery can try the other input path.
  activationPreference?: "pointer" | "keyboard";
}

function chatGptConnectorUnavailableError(message: string): ChatGptWebAdapterError {
  return new ChatGptWebAdapterError(message, {
    status: 424,
    errorType: "connector_error",
    code: "connector_not_found",
    retryable: false,
  });
}

const CHATGPT_MODEL_CONTROL_UNAVAILABLE_MESSAGE = "ChatGPT model controls are unavailable. Reload ChatGPT and retry the task.";

function chatGptModelControlUnavailableError(diagnostic: string): Error {
  return new Error(CHATGPT_MODEL_CONTROL_UNAVAILABLE_MESSAGE, { cause: new Error(diagnostic) });
}

function chatGptModelControlUnavailableAdapterError(diagnostic: string, detail?: string): ChatGptWebAdapterError {
  return new ChatGptWebAdapterError(
    detail ? `${CHATGPT_MODEL_CONTROL_UNAVAILABLE_MESSAGE} ChatGPT: ${detail}` : CHATGPT_MODEL_CONTROL_UNAVAILABLE_MESSAGE,
    {
      status: 502,
      errorType: "server_error",
      code: "upstream_server_error",
      retryable: false,
      cause: new Error(diagnostic),
    },
  );
}

export async function chatGptUnavailableProDetail(menu: Locator): Promise<string | undefined> {
  // Pro is the product label in the picker. Its linked tooltip supplies the site's own
  // localized explanation/date; do not search the conversation or infer a reset time.
  const rows = menu.getByRole("menuitemradio", { name: "Pro", exact: true }).filter({ visible: true });
  try {
    if (await rows.count() !== 1 || await rows.getAttribute("aria-disabled") !== "true") return undefined;
    await rows.hover({ timeout: 1_500 });
    return await rows.evaluate(async element => {
      const deadline = Date.now() + 1_000;
      do {
        const ids = element.getAttribute("aria-describedby")?.trim().split(/\s+/).filter(Boolean) ?? [];
        const tooltips = ids.map(id => document.getElementById(id))
          .filter((node): node is HTMLElement => node instanceof HTMLElement && node.getAttribute("role") === "tooltip");
        const visible = tooltips.filter(node => {
          for (let current: HTMLElement | null = node; current; current = current.parentElement) {
            const style = getComputedStyle(current);
            if (!current.isConnected || current.hidden || current.getAttribute("aria-hidden") === "true"
              || style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
          }
          return true;
        });
        if (visible.length === 1) {
          const text = visible[0]!.textContent?.replace(/\s+/g, " ").trim();
          if (text && text.length <= 512) return text;
        }
        await new Promise(resolve => setTimeout(resolve, 50));
      } while (Date.now() < deadline);
      return undefined;
    }, undefined, { timeout: 1_500 });
  } catch {
    // Optional UI detail must not replace the existing model-unavailable error.
    return undefined;
  }
}

export type ChatGptPersonalizationPreflight = "already-personalized" | "enabled";

/** Whether the page is a ChatGPT Temporary Chat, new or already moved to /c/<id>. */
export function chatGptPageIsTemporaryChat(page: Pick<Page, "url">): boolean {
  try {
    return new URL(page.url()).searchParams.get("temporary-chat") === "true";
  } catch {
    return false;
  }
}

const CHATGPT_PERSONALIZATION_CONTROL_SELECTOR = [
  '[data-testid="thread-header-right-actions"] [aria-haspopup="menu"]',
  '#conversation-header-actions [aria-haspopup="menu"]',
  '[data-content-sheet-root] > button[aria-expanded][aria-controls]',
].join(", ");
const CHATGPT_PERSONALIZATION_CHOICE_SELECTOR = '[role="menuitemradio"], [role="radio"]';
/**
 * ChatGPT renders the Temporary Chat personalization control in the account's display language,
 * so an exact English accessible name matches nothing on a localized UI. On a Turkish account
 * both role lookups returned zero, the preflight fell through to the connector probe, and once
 * that probe also failed the bridge could neither read nor repair the personalization state:
 * every turn burned the full readiness deadline and surfaced as a stream disconnect. Both
 * patterns are anchored at each end because "Personalized" is a substring of
 * "Unpersonalized"; an unanchored match would select the wrong control.
 */
export const CHATGPT_PERSONALIZED_NAME_PATTERN = /^(?:Personalized|个性化|Kişiselleştirilmiş)$/;
export const CHATGPT_UNPERSONALIZED_NAME_PATTERN = /^(?:Unpersonalized|非个性化|Kişiselleştirilmemiş)$/;
/** Anchored at the start only: the choice row may append its own description after the label. */
const CHATGPT_PERSONALIZED_CHOICE_PATTERN = /^(?:Personalized|个性化|Kişiselleştirilmiş)/;
const CHATGPT_PERSONALIZATION_PREFLIGHT_TIMEOUT_MS = 30_000;
const CHATGPT_PERSONALIZATION_CLEANUP_TIMEOUT_MS = 5_000;
// A ChatGPT menu interaction on this machine measured p95 2,901 ms and max 4,163 ms over n=277
// effort-selection stages (click, menu render, read, confirm). 2 s would have cut 72 of those 277
// short; 5 s covers the observed maximum. This is a ceiling, not a target: a generous ceiling
// costs nothing on the healthy path and only lengthens a genuine failure.
const CHATGPT_PERSONALIZATION_INTERACTION_TIMEOUT_MS = 5_000;
// Healthy end-to-end preflights measured max 2,314 ms over n=105, so this ceiling is ~7x the
// observed cost. It must also contain the sequential worst case its sub-budgets allow:
// 2 proofs + one structural interaction + 2 proof cleanups. Keep this the derived value, never
// a hand-picked one - three sub-budgets were previously set below their own measured minimums.
const CHATGPT_PERSONALIZATION_TURN_PREFLIGHT_TIMEOUT_MS = 16_000;
// Temporary Chat navigation/preparation measured p95 6,335 ms (max 9,318 ms) over n=126;
// 8 s deliberately covers the observed p95 with headroom while keeping retry latency bounded.
const CHATGPT_PERSONALIZATION_RELOAD_TIMEOUT_MS = 8_000;
// Connector proof measured max 1,465 ms over n=105 healthy proofs; the prior 2.5 s budget
// covered all 105/105 successful observations and avoids false unpersonalized negatives.
const CHATGPT_PERSONALIZATION_PROOF_TIMEOUT_MS = 2_500;
// Clearing the composer after a connector proof measured min 661 ms, median 929 ms, max 2,006 ms
// over n=108 healthy proofs: a 500 ms budget was below the observed MINIMUM and failed 108/108,
// which threw away proofs that had already succeeded and failed every turn. 3 s covers the
// observed maximum.
const CHATGPT_PERSONALIZATION_PROOF_CLEANUP_TIMEOUT_MS = 3_000;
const MAX_CHATGPT_TRANSIENT_UI_RETRIES = 1;

class ChatGptPersonalizationDeadlineError extends Error {
  constructor() {
    super("ChatGPT personalization preflight exceeded its readiness deadline");
    this.name = "ChatGptPersonalizationDeadlineError";
  }
}

export class ChatGptPersistentBrowserStateError extends AggregateError {
  constructor(errors: Iterable<unknown>, message: string) {
    super(errors, message);
    this.name = "ChatGptPersistentBrowserStateError";
  }
}

/** A stage deadline carries its exact stage, unlike a Playwright timeout. */
export class ChatGptBrowserStageTimeoutError extends Error {
  constructor(readonly stage: string) {
    super(`ChatGPT browser stage timed out: ${stage}`);
    this.name = "ChatGptBrowserStageTimeoutError";
  }
}

/** Exact menu row was activated but its selected chip never became verifiable. */
export class ChatGptConnectorSelectionUnconfirmedError extends Error {
  constructor(appName: string) {
    super(`ChatGPT composer did not select ${JSON.stringify(appName)} connector`);
    this.name = "ChatGptConnectorSelectionUnconfirmedError";
  }
}

/** Only pre-send failures qualify; wrong connector identities stay fail-closed. */
export function isRecoverableChatGptPromptPreparationError(error: unknown): boolean {
  if (error instanceof ChatGptPersistentBrowserStateError) {
    return error.errors.length > 0 && isRecoverableChatGptPromptPreparationError(error.errors[0]);
  }
  return error instanceof ChatGptBrowserObservationTimeoutError
    || error instanceof ChatGptConnectorSelectionUnconfirmedError
    || (error instanceof ChatGptBrowserStageTimeoutError && error.stage === "prompt_attachment")
    || (error instanceof Error && error.name === "TimeoutError");
}

/** Reload only the same saved, unsent conversation. Never reset the submission baseline blindly. */
export async function recoverUnsentChatGptPrompt(options: {
  url: () => string;
  evidence: () => Promise<unknown>;
  reload: () => Promise<void>;
  verifyRetained: () => Promise<void>;
  signal?: AbortSignal;
}): Promise<void> {
  throwIfPromptAttachmentAborted(options.signal);
  const original = new URL(options.url());
  if (original.origin !== "https://chatgpt.com" || !/^\/c\/[a-zA-Z0-9-]+$/.test(original.pathname)) {
    throw new Error("ChatGPT prompt recovery requires the original saved conversation");
  }
  const requireOriginalConversation = () => {
    throwIfPromptAttachmentAborted(options.signal);
    const current = new URL(options.url());
    if (current.origin !== original.origin || current.pathname !== original.pathname) {
      throw new Error("ChatGPT prompt recovery lost its original conversation");
    }
  };
  const requireUnsent = async () => {
    requireOriginalConversation();
    if (await options.evidence()) throw new Error("ChatGPT prompt recovery refused: submission evidence exists");
    throwIfPromptAttachmentAborted(options.signal);
  };
  await requireUnsent();
  await options.reload();
  throwIfPromptAttachmentAborted(options.signal);
  requireOriginalConversation();
  await options.verifyRetained();
  await requireUnsent();
}

function remainingChatGptPersonalizationMs(deadline: number, signal?: AbortSignal): number {
  if (signal?.aborted) throw new DOMException("ChatGPT personalization preflight aborted", "AbortError");
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new ChatGptPersonalizationDeadlineError();
  return remaining;
}

function chatGptPersonalizationInteractionMs(deadline: number, signal?: AbortSignal): number {
  return Math.min(
    CHATGPT_PERSONALIZATION_INTERACTION_TIMEOUT_MS,
    remainingChatGptPersonalizationMs(deadline, signal),
  );
}

async function runChatGptPersonalizationStep<T>(
  operation: () => Promise<T>,
  deadline: number,
  signal?: AbortSignal,
): Promise<T> {
  const timeoutMs = remainingChatGptPersonalizationMs(deadline, signal);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await withBrowserTurnAbort(Promise.race([
      operation(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new ChatGptPersonalizationDeadlineError()), timeoutMs);
      }),
    ]), signal);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Mutating personalization work owns its AbortSignal and must settle its cleanup before the caller
 * can observe cancellation. Unlike observation races, returning early here could release the page
 * while a rollback or composer clear was still running against the persistent browser profile.
 */
async function runChatGptPersonalizationOwnedStep<T>(
  operation: () => Promise<T>,
  deadline: number,
  signal: AbortSignal,
): Promise<T> {
  remainingChatGptPersonalizationMs(deadline, signal);
  const result = await operation();
  remainingChatGptPersonalizationMs(deadline, signal);
  return result;
}

async function waitForChatGptPersonalizationPoll(
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  if (!signal) {
    await new Promise(resolve => setTimeout(resolve, timeoutMs));
    return;
  }
  if (signal.aborted) throw new DOMException("ChatGPT personalization preflight aborted", "AbortError");
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, timeoutMs);
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      reject(new DOMException("ChatGPT personalization preflight aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function runChatGptPersonalizationCleanup<T>(
  operation: (deadline: number, signal: AbortSignal) => Promise<T>,
  timeoutMs = CHATGPT_PERSONALIZATION_CLEANUP_TIMEOUT_MS,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, deadline - Date.now()));
  timer.unref?.();
  try {
    return await operation(deadline, controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

async function pressChatGptPersonalizationEscape(
  page: Page,
  deadline: number,
  signal: AbortSignal,
): Promise<void> {
  await page.locator("body").press("Escape", {
    timeout: chatGptPersonalizationInteractionMs(deadline, signal),
    signal,
  });
}

async function dismissChatGptPersonalizationMenu(page: Page): Promise<void> {
  await runChatGptPersonalizationCleanup((deadline, signal) => (
    pressChatGptPersonalizationEscape(page, deadline, signal)
  ));
}

async function waitForChatGptOwnedPersonalizationMenu(
  page: Page,
  control: Locator,
  deadline: number,
  signal: AbortSignal,
  visibleMenusBeforeClick = -1,
): Promise<Locator> {
  const ownershipDeadline = Math.min(
    deadline,
    Date.now() + CHATGPT_PERSONALIZATION_INTERACTION_TIMEOUT_MS,
  );
  let menuId: string | null = null;
  while (!menuId) {
    let attributeTimedOut = false;
    const globalRemaining = remainingChatGptPersonalizationMs(deadline, signal);
    const ownershipRemaining = ownershipDeadline - Date.now();
    if (ownershipRemaining <= 0) {
      throw chatGptConnectorUnavailableError(
        "ChatGPT personalization control did not expose aria-controls for its owned menu within the short readiness budget",
      );
    }
    try {
      menuId = await control.getAttribute("aria-controls", {
        timeout: Math.max(1, Math.min(globalRemaining, ownershipRemaining)),
        signal,
      });
    } catch (error) {
      if (!(error instanceof Error) || error.name !== "TimeoutError") throw error;
      // The trigger may be replaced as the menu opens. Inspect the new menu under the
      // same ownership rules before treating the missing attribute as a failure.
      menuId = null;
      attributeTimedOut = true;
    }
    if (!menuId) {
      // Some ChatGPT menu triggers do not expose aria-controls. Accept the newly opened
      // menu only if there was no visible menu before this click and the result is unique,
      // has both checkable personalization states, and names the Personalized choice.
      // Never infer ownership from a pre-existing or ambiguous page-wide menu.
      if (visibleMenusBeforeClick === 0) {
        const visibleMenus = page.getByRole("menu", { includeHidden: true }).filter({ visible: true });
        const menuCount = await runChatGptPersonalizationStep(() => visibleMenus.count(), deadline, signal);
        if (menuCount > 1) {
          throw chatGptConnectorUnavailableError(
            "ChatGPT exposed multiple menus after opening personalization; ownership is ambiguous",
          );
        }
        if (menuCount === 1) {
          const candidate = visibleMenus.first();
          const choices = candidate.locator(CHATGPT_PERSONALIZATION_CHOICE_SELECTOR).filter({ visible: true });
          if (await runChatGptPersonalizationStep(() => choices.count(), deadline, signal) === 2) {
            const personalizedChoice = await chatGptPersonalizedMenuChoice(candidate, deadline, signal);
            await chatGptPersonalizationChoiceIsChecked(personalizedChoice, deadline, signal);
            // A second checked state is required to avoid acting on an unrelated radio menu.
            await readChatGptPersonalizationCheckedIndex(choices, deadline, signal);
            return candidate;
          }
        }
      }
      if (attributeTimedOut) {
        throw chatGptConnectorUnavailableError(
          "ChatGPT personalization control did not expose aria-controls for its owned menu within the short readiness budget",
        );
      }
      await waitForChatGptPersonalizationPoll(
        Math.min(50, Math.max(1, ownershipDeadline - Date.now())),
        signal,
      );
    }
  }
  const menu = page.locator(`[id=${JSON.stringify(menuId)}]`);
  try {
    await menu.waitFor({
      state: "visible",
      timeout: chatGptPersonalizationInteractionMs(deadline, signal),
      signal,
    });
  } catch (error) {
    if (!(error instanceof Error) || error.name !== "TimeoutError") throw error;
    throw chatGptConnectorUnavailableError(
      "ChatGPT personalization control exposed aria-controls but its owned menu did not become visible within the short readiness budget",
    );
  }
  return menu;
}

type ChatGptPersonalizationChoiceIndex = 0 | 1;

interface ChatGptPersonalizationState {
  menu: Locator;
  choices: Locator;
  checkedIndex: ChatGptPersonalizationChoiceIndex;
}

async function readChatGptPersonalizationCheckedIndex(
  choices: Locator,
  deadline: number,
  signal: AbortSignal,
): Promise<ChatGptPersonalizationChoiceIndex> {
  const checked: boolean[] = [];
  for (let index = 0; index < 2; index += 1) {
    const choice = choices.nth(index);
    const ariaChecked = await choice.getAttribute("aria-checked", {
      timeout: chatGptPersonalizationInteractionMs(deadline, signal),
      signal,
    });
    const dataState = await choice.getAttribute("data-state", {
      timeout: chatGptPersonalizationInteractionMs(deadline, signal),
      signal,
    });
    checked.push(ariaChecked === "true" || dataState === "checked");
  }
  if (checked.filter(Boolean).length !== 1) {
    throw chatGptConnectorUnavailableError(
      "ChatGPT personalization menu did not expose one checked state",
    );
  }
  return checked[0] ? 0 : 1;
}

async function openChatGptStructuralPersonalizationState(
  page: Page,
  deadline: number,
  signal: AbortSignal,
): Promise<ChatGptPersonalizationState> {
  const controls = page.locator(CHATGPT_PERSONALIZATION_CONTROL_SELECTOR).filter({ visible: true });
  const control = controls.first();
  try {
    await control.waitFor({
      state: "visible",
      timeout: chatGptPersonalizationInteractionMs(deadline, signal),
      signal,
    });
  } catch (error) {
    if (!(error instanceof Error) || error.name !== "TimeoutError") throw error;
    throw chatGptConnectorUnavailableError(
      "ChatGPT Temporary Chat did not expose a structural personalization control within the short readiness budget",
    );
  }
  const controlCount = await runChatGptPersonalizationStep(() => controls.count(), deadline, signal);
  if (controlCount !== 1) {
    throw chatGptConnectorUnavailableError(
      `ChatGPT Temporary Chat exposed ${controlCount} structural personalization controls; expected exactly one`,
    );
  }
  const visibleMenusBeforeClick = await runChatGptPersonalizationStep(
    () => page.getByRole("menu", { includeHidden: true }).filter({ visible: true }).count(),
    deadline,
    signal,
  );
  await control.click({
    timeout: chatGptPersonalizationInteractionMs(deadline, signal),
    signal,
  });
  const menu = await waitForChatGptOwnedPersonalizationMenu(
    page, control, deadline, signal, visibleMenusBeforeClick,
  );
  const choices = menu.locator(CHATGPT_PERSONALIZATION_CHOICE_SELECTOR).filter({ visible: true });
  if (await runChatGptPersonalizationStep(() => choices.count(), deadline, signal) !== 2) {
    throw chatGptConnectorUnavailableError(
      "ChatGPT personalization menu did not expose exactly two checkable states",
    );
  }
  return {
    menu,
    choices,
    checkedIndex: await readChatGptPersonalizationCheckedIndex(choices, deadline, signal),
  };
}

async function chatGptPersonalizedMenuChoice(
  menu: Locator,
  deadline: number,
  signal: AbortSignal,
): Promise<Locator> {
  for (const role of ["menuitemradio", "radio"] as const) {
    const choice = menu
      .getByRole(role, { name: CHATGPT_PERSONALIZED_CHOICE_PATTERN, includeHidden: true })
      .filter({ visible: true });
    const count = await runChatGptPersonalizationStep(() => choice.count(), deadline, signal);
    if (count === 1) return choice;
    if (count > 1) {
      throw chatGptConnectorUnavailableError(
        `ChatGPT personalization menu exposed ${count} visible ${role} choices named Personalized; expected exactly one`,
      );
    }
  }
  throw chatGptConnectorUnavailableError(
    "ChatGPT personalization menu did not expose one accessible Personalized choice",
  );
}

async function chatGptPersonalizationChoiceIsChecked(
  choice: Locator,
  deadline: number,
  signal: AbortSignal,
): Promise<boolean> {
  const ariaChecked = await choice.getAttribute("aria-checked", {
    timeout: chatGptPersonalizationInteractionMs(deadline, signal),
    signal,
  });
  if (ariaChecked === "true") return true;
  if (ariaChecked === "false") return false;
  const dataState = await choice.getAttribute("data-state", {
    timeout: chatGptPersonalizationInteractionMs(deadline, signal),
    signal,
  });
  if (dataState === "checked") return true;
  if (dataState === "unchecked") return false;
  throw chatGptConnectorUnavailableError(
    "ChatGPT Personalized choice did not expose a semantic checked state",
  );
}

async function ensureChatGptStructuralPersonalizedChoice(
  page: Page,
  deadline: number,
  signal: AbortSignal,
): Promise<void> {
  let changedToPersonalized = false;
  try {
    const state = await openChatGptStructuralPersonalizationState(page, deadline, signal);
    const personalizedChoice = await chatGptPersonalizedMenuChoice(state.menu, deadline, signal);
    if (await chatGptPersonalizationChoiceIsChecked(personalizedChoice, deadline, signal)) {
      await pressChatGptPersonalizationEscape(page, deadline, signal);
      return;
    }
    await personalizedChoice.click({
      timeout: chatGptPersonalizationInteractionMs(deadline, signal),
      signal,
    });
    changedToPersonalized = true;
    await state.menu.waitFor({
      state: "hidden",
      timeout: chatGptPersonalizationInteractionMs(deadline, signal),
      signal,
    });
    await runChatGptPersonalizationStep(settleChatGptUi, deadline, signal);
  } catch (error) {
    try {
      await dismissChatGptPersonalizationMenu(page);
    } catch (cleanupError) {
      throw new ChatGptPersistentBrowserStateError(
        [error, cleanupError],
        changedToPersonalized
          ? "ChatGPT was changed to Personalized but its opened menu could not be closed"
          : "ChatGPT personalization inspection failed and its opened menu could not be closed",
      );
    }
    throw error;
  }
}

async function ensureChatGptPersonalizedConnectorAccessWithinDeadline(
  page: Page,
  deadline: number,
  abortSignal: AbortSignal,
  captureDiagnostic?: (checkpoint: string) => Promise<void>,
  proveConfiguredConnectorAccess?: (signal?: AbortSignal) => Promise<boolean>,
): Promise<ChatGptPersonalizationPreflight> {
  const capture = async (checkpoint: string): Promise<void> => {
    if (!captureDiagnostic) return;
    await runChatGptPersonalizationStep(() => captureDiagnostic(checkpoint), deadline, abortSignal);
  };
  const proveConnectorAccess = async (): Promise<boolean> => {
    if (!proveConfiguredConnectorAccess) return false;
    return runChatGptPersonalizationOwnedStep(
      () => proveConfiguredConnectorAccess(abortSignal),
      deadline,
      abortSignal,
    );
  };
  // The visible sheet can be aria-hidden during hydration. Include those controls in the role
  // query but still require visibility; never select a hidden duplicate or switch locator rules.
  const personalized = page
    .getByRole("button", { name: CHATGPT_PERSONALIZED_NAME_PATTERN, includeHidden: true })
    .filter({ visible: true });
  const unpersonalized = page
    .getByRole("button", { name: CHATGPT_UNPERSONALIZED_NAME_PATTERN, includeHidden: true })
    .filter({ visible: true });
  let personalizedCount = await runChatGptPersonalizationStep(() => personalized.count(), deadline, abortSignal);
  let unpersonalizedCount = await runChatGptPersonalizationStep(() => unpersonalized.count(), deadline, abortSignal);
  if (personalizedCount === 0 && unpersonalizedCount === 0) {
    await runChatGptPersonalizationStep(settleChatGptUi, deadline, abortSignal);
    personalizedCount = await runChatGptPersonalizationStep(() => personalized.count(), deadline, abortSignal);
    unpersonalizedCount = await runChatGptPersonalizationStep(() => unpersonalized.count(), deadline, abortSignal);
    if (personalizedCount === 0 && unpersonalizedCount === 0) {
      if (!proveConfiguredConnectorAccess) {
        await capture("personalization-control-missing");
        throw chatGptConnectorUnavailableError(
          "ChatGPT Temporary Chat did not expose a verifiable personalization control",
        );
      }
      if (await proveConnectorAccess()) {
        await capture("personalization-already-enabled");
        return "already-personalized";
      }
      await capture("personalization-unpersonalized");
      await ensureChatGptStructuralPersonalizedChoice(page, deadline, abortSignal);
      if (await proveConnectorAccess()) {
        await capture("personalization-enabled");
        return "enabled";
      }
      throw chatGptConnectorUnavailableError(
        "The configured ChatGPT connector remained unavailable after ChatGPT was verified Personalized",
      );
    }
  }
  if (personalizedCount === 1 && unpersonalizedCount === 0) {
    await capture("personalization-already-enabled");
    return "already-personalized";
  }
  if (personalizedCount !== 0 || unpersonalizedCount !== 1) {
    throw chatGptConnectorUnavailableError(
      `ChatGPT exposed an invalid Temporary Chat personalization state`
      + ` (personalized=${personalizedCount}, unpersonalized=${unpersonalizedCount})`,
    );
  }

  await capture("personalization-unpersonalized");
  const visibleMenusBeforeClick = await runChatGptPersonalizationStep(
    () => page.getByRole("menu", { includeHidden: true }).filter({ visible: true }).count(),
    deadline,
    abortSignal,
  );
  await unpersonalized.click({
    timeout: chatGptPersonalizationInteractionMs(deadline, abortSignal),
    signal: abortSignal,
  });
  try {
    const menu = await waitForChatGptOwnedPersonalizationMenu(
      page,
      unpersonalized,
      deadline,
      abortSignal,
      visibleMenusBeforeClick,
    );
    const choice = await chatGptPersonalizedMenuChoice(menu, deadline, abortSignal);
    await choice.click({
      timeout: chatGptPersonalizationInteractionMs(deadline, abortSignal),
      signal: abortSignal,
    });
    await personalized.waitFor({
      state: "visible",
      timeout: chatGptPersonalizationInteractionMs(deadline, abortSignal),
      signal: abortSignal,
    });
    await unpersonalized.waitFor({
      state: "hidden",
      timeout: chatGptPersonalizationInteractionMs(deadline, abortSignal),
      signal: abortSignal,
    });
  } catch (error) {
    try {
      await dismissChatGptPersonalizationMenu(page);
    } catch (cleanupError) {
      throw new ChatGptPersistentBrowserStateError(
        [error, cleanupError],
        "ChatGPT labeled personalization change failed and its opened menu could not be closed",
      );
    }
    if (!(error instanceof Error) || error.name !== "TimeoutError") throw error;
    throw chatGptConnectorUnavailableError(
      "ChatGPT did not confirm Personalized connector access for this Temporary Chat",
    );
  }
  await capture("personalization-enabled");
  return "enabled";
}

/** New Temporary Chats may suppress connectors until this exact browser conversation is Personalized. */
export async function ensureChatGptPersonalizedConnectorAccess(
  page: Page,
  captureDiagnostic?: (checkpoint: string) => Promise<void>,
  proveConfiguredConnectorAccess?: (signal?: AbortSignal) => Promise<boolean>,
  abortSignal?: AbortSignal,
  timeoutMs = CHATGPT_PERSONALIZATION_PREFLIGHT_TIMEOUT_MS,
): Promise<ChatGptPersonalizationPreflight> {
  const deadline = Date.now() + timeoutMs;
  const deadlineController = new AbortController();
  const deadlineTimer = setTimeout(
    () => deadlineController.abort(new ChatGptPersonalizationDeadlineError()),
    Math.max(1, deadline - Date.now()),
  );
  deadlineTimer.unref?.();
  const operationSignal = abortSignal
    ? AbortSignal.any([abortSignal, deadlineController.signal])
    : deadlineController.signal;
  try {
    return await ensureChatGptPersonalizedConnectorAccessWithinDeadline(
      page,
      deadline,
      operationSignal,
      captureDiagnostic,
      proveConfiguredConnectorAccess,
    );
  } catch (error) {
    if (error instanceof ChatGptPersistentBrowserStateError) throw error;
    if (!abortSignal?.aborted && (
      error instanceof ChatGptPersonalizationDeadlineError
      || deadlineController.signal.aborted
      || Date.now() >= deadline
    )) {
      throw chatGptConnectorUnavailableError("ChatGPT personalization preflight exceeded its readiness deadline");
    }
    throw error;
  } finally {
    clearTimeout(deadlineTimer);
  }
}

export class ChatGptPromptAttachmentIntegrityError extends ChatGptWebAdapterError {
  constructor(message: string, cause?: unknown) {
    super(message, {
      status: 502,
      errorType: "server_error",
      code: "prompt_attachment_integrity",
      retryable: false,
      cause,
    });
    this.name = "ChatGptPromptAttachmentIntegrityError";
  }
}

/**
 * 30.09: ChatGPT refused every attachment for hours ("Dosya eki limitine ulaştın · 30 Eyl 21:45
 * sonra tekrar dene"). The notice sits inside the composer rather than in an alert, so the turn
 * waited 60 s and only reported that ChatGPT "did not accept all prompt attachments".
 */
export class ChatGptAttachmentLimitError extends ChatGptWebAdapterError {
  /** ChatGPT's own words, when it showed its notice; it mostly refused silently. */
  readonly notice: string | undefined;

  constructor(notice: string | undefined, cause?: unknown) {
    super(
      notice !== undefined
        ? `ChatGPT's file attachment limit is reached ("${notice}"). Images and files cannot be attached until then.`
        : "ChatGPT accepted none of the attachments; its file attachment limit is the likely cause. Images and files cannot be attached for now.",
      { status: 429, errorType: "rate_limit_error", code: "chatgpt_attachment_limit", retryable: false, cause },
    );
    this.name = "ChatGptAttachmentLimitError";
    this.notice = notice;
  }
}

/**
 * The composer's own attachment-limit notice, in whatever language the UI uses, if one is shown.
 * The editor is excluded: the prompt typed into it can say "limit" too.
 */
export async function chatGptAttachmentLimitNotice(composerForm: Pick<Locator, "evaluate">): Promise<string | undefined> {
  try {
    return await composerForm.evaluate(form => {
      const editor = '[contenteditable="true"], .ProseMirror, textarea';
      const blocks = [...form.querySelectorAll<HTMLElement>("div, section, p, [role=status], [role=alert]")]
        .filter(node => !node.closest(editor) && !node.querySelector(editor))
        .map(node => (node.innerText ?? "").replace(/\s+/g, " ").trim())
        .filter(text => /limit/i.test(text) && text.length <= 300);
      return blocks.sort((a, b) => b.length - a.length)[0];
    });
  } catch {
    return undefined;
  }
}

const chatGptRateLimitDialog = (page: Page): Locator => page.locator('[role="dialog"]')
  .filter({ hasText: /Too many requests|太多要求|太多请求|リクエストが多すぎます|요청이 너무 많습니다|요청을 너무 빠르게|너무 많은 요청/i })
  .filter({ hasText: /making requests too quickly|過於頻繁|过于频繁|リクエストの頻度が高すぎます|요청을 너무 빠르게|요청이 너무 많습니다|너무 많은 요청/i })
  .last();

const CHATGPT_SUBMISSION_ERROR_BANNER_SELECTOR = '[role="alert"][class*="danger"]';
const CHATGPT_MESSAGE_TOO_LONG_PATTERN =
  /too long|too large|çok uzun|çok büyük|trop long|zu lang|demasiado larg|troppo lung|слишком длин|太长|太長|너무 길/i;

/**
 * 06.10: a Codex Desktop task had grown to about 243k estimated input tokens, sent as nine Bigger
 * Context parts. ChatGPT refused part 4 with a danger banner ("Gönderdiğiniz mesaj çok uzun,
 * lütfen düzenleyip yeniden gönderin.") over an HTTP 200 stream, so the 413 observer never saw it
 * and no assistant turn ever appeared. Each attempt waited out the 3-minute acknowledgement stage,
 * and Codex's five reconnects repeated that for about 17 minutes. A banner that is new since the
 * baseline ends the wait. One that says the message is too long cannot succeed on a retry.
 */
async function chatGptErrorBannerCount(page: Page): Promise<number> {
  try {
    return await page.locator(CHATGPT_SUBMISSION_ERROR_BANNER_SELECTOR).count();
  } catch {
    return 0;
  }
}

export async function throwIfChatGptSubmissionErrorBanner(page: Page, baselineCount = 0): Promise<void> {
  if (await chatGptErrorBannerCount(page) <= baselineCount) return;
  const banner = page.locator(CHATGPT_SUBMISSION_ERROR_BANNER_SELECTOR).last();
  if (!await banner.isVisible().catch(() => false)) return;
  const text = await banner.evaluate((element) => {
    const copy = element.cloneNode(true) as HTMLElement;
    for (const button of Array.from(copy.querySelectorAll("button"))) button.parentNode?.removeChild(button);
    return copy.textContent ?? "";
  }, undefined, { timeout: 2_000 }).catch(() => "");
  const shown = text.replace(/\s+/g, " ").trim().slice(0, 200);
  if (!shown) return;
  if (CHATGPT_MESSAGE_TOO_LONG_PATTERN.test(shown)) {
    throw new ChatGptWebAdapterError(
      `ChatGPT rejected the submitted message as too long: "${shown}". This task's context is larger than this ChatGPT account accepts in one conversation. Run /compact or start a new thread, then retry.`,
      { status: 400, errorType: "invalid_request_error", code: "context_length_exceeded", retryable: false },
    );
  }
  throw new ChatGptWebAdapterError(
    `ChatGPT showed an error instead of answering: "${shown}". Check the ChatGPT tab, then retry the turn.`,
    { status: 502, errorType: "server_error", code: "upstream_server_error", retryable: true },
  );
}

/**
 * 07.10, a TEDAŞ task on the installed 5.0.78: twice in one hour a retained conversation ended a
 * turn with two visible editors. One was empty and focused; the other was unfocused and held 2.7k
 * to 3k characters. The page had one effort control. The next message waited 30 s for a single
 * composer and failed ("ChatGPT composer is unavailable"), and Codex reconnected into a full replay.
 * The message composer is the editor whose form carries the effort control. When exactly one editor
 * qualifies, it is the composer.
 */
export async function mainChatGptComposerIndex(composers: Locator): Promise<number | undefined> {
  const editors = await composers.evaluateAll(
    (elements, effortControlSelector) => elements.map(element => {
      const style = getComputedStyle(element);
      const box = element.getBoundingClientRect();
      return {
        owns: Boolean(element.closest("form")?.querySelector(effortControlSelector)),
        // Playwright's `visible` keeps an editor whose opacity is 0; the diagnostics do not.
        rendered: box.width > 0 && box.height > 0 && style.display !== "none"
          && style.visibility !== "hidden" && style.opacity !== "0",
      };
    }),
    CHATGPT_EFFORT_CONTROL_SELECTOR,
  );
  const only = (indexes: number[]): number | undefined => indexes.length === 1 ? indexes[0] : undefined;
  return only(editors.flatMap((editor, index) => editor.owns && editor.rendered ? [index] : []))
    ?? only(editors.flatMap((editor, index) => editor.owns ? [index] : []));
}

export async function throwIfChatGptRateLimitDialog(page: Page): Promise<void> {
  const dialog = chatGptRateLimitDialog(page);
  if (!await dialog.isVisible().catch(() => false)) return;

  const acknowledge = dialog.getByRole("button", { name: /^(Got it|知道了|了解|알겠습니다|확인)$/ }).last();
  if (await acknowledge.isVisible().catch(() => false)) {
    try {
      await acknowledge.press("Enter");
    } catch (error) {
      throw new ChatGptWebAdapterError(
        `ChatGPT rate limit: too many requests, and the dialog could not be dismissed (${error instanceof Error ? error.message : String(error)}). Try again in a few minutes.`,
        { status: 429, errorType: "rate_limit_error", code: "rate_limit_exceeded", retryable: false },
      );
    }
  }
  // Dismissing the modal does not prove the account cooldown has cleared. Keep this failure
  // replayable in the adapter so native reconnects cannot start more browser submissions.
  throw new ChatGptWebAdapterError(
    "ChatGPT rate limit: too many requests. Try again in a few minutes.",
    { status: 429, errorType: "rate_limit_error", code: "rate_limit_exceeded", retryable: false },
  );
}

const chatGptTemporaryChatOnboardingDialog = (page: Page): Locator => page
  .locator('[role="dialog"]')
  .filter({ hasText: "Not in history" })
  .filter({ hasText: "No model training" })
  .filter({ hasText: "Memory off" })
  .last();

export async function dismissChatGptTemporaryChatOnboarding(page: Page): Promise<boolean> {
  const dialog = chatGptTemporaryChatOnboardingDialog(page);
  if (!await dialog.isVisible().catch(() => false)) return false;
  const continueButton = dialog.getByRole("button", { name: "Continue", exact: true }).last();
  if (!await continueButton.isVisible().catch(() => false)) {
    throw new Error("ChatGPT Temporary Chat onboarding is visible without its Continue action");
  }
  await continueButton.click({ force: true });
  await dialog.waitFor({ state: "hidden", timeout: 10_000 });
  return true;
}

type ChatGptTextScope = Pick<Locator, "getByText" | "getByTestId">;

const chatGptSubscriptionFailureAlert = (page: Page): Locator => page
  .locator('[role="alert"]')
  .filter({ hasText: /Failed to load subscription/i })
  .last();

const chatGptExpiredSessionAlert = (page: Page): Locator => page
  .locator('[role="alert"], [role="dialog"]')
  .filter({ hasText: /Your session has expired|你的工作階段已過期|您的工作階段已過期|你的会话已过期|您的会话已过期/i })
  .last();

/**
 * Runs inside the page: the body's text without script, style, template and noscript text. ChatGPT
 * embeds about 446,000 characters of hydration data and styles in the body (28.09), so a raw
 * textContent read gave nearly the same large number on every page, whatever the conversation held.
 */
export function countVisibleBodyTextChars(): number {
  const body = document.body;
  if (!body) return 0;
  let hidden = 0;
  body.querySelectorAll("script, style, template, noscript").forEach(node => {
    hidden += node.textContent?.length ?? 0;
  });
  return Math.max(0, (body.textContent?.length ?? 0) - hidden);
}

/** Length of the page's visible text, or undefined when it cannot be read; a measure of how far the conversation has grown. */
export async function chatGptPageTextChars(page: Page): Promise<number | undefined> {
  try {
    const chars = await page.evaluate(countVisibleBodyTextChars);
    return typeof chars === "number" ? chars : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What ChatGPT itself displayed when a turn died, for the failure message. Alert text is ChatGPT's own
 * UI copy (an error or limit notice), not conversation content, and it is bounded and redacted anyway.
 * 27.09: a 50-minute turn died with a 53-character alert on a 572,693-character page (a raw count; on
 * 28.09 embedded scripts alone were about 446,000 of such a count), and diagnostics,
 * which record counts only, could not say what ChatGPT had shown. Never throws: it only decorates an
 * error that is already on its way out.
 */
export async function chatGptFailureContext(page: Page): Promise<string> {
  const parts: string[] = [];
  try {
    const alerts = (await page.locator('[role="alert"]').allInnerTexts())
      .map(value => redactChatGptUiDiagnostic(value.replace(/\s+/g, " ").trim()).slice(0, 160))
      .filter(Boolean)
      .slice(0, 3);
    if (alerts.length > 0) parts.push(`ChatGPT showed: ${alerts.map(alert => JSON.stringify(alert)).join(" | ")}`);
  } catch {
    // Best effort: the failure itself is what matters.
  }
  const pageChars = await chatGptPageTextChars(page);
  if (pageChars !== undefined) parts.push(`page ${pageChars} chars`);
  return parts.length > 0 ? ` (${parts.join("; ")})` : "";
}

export async function throwIfChatGptSessionFailureAlert(page: Page): Promise<void> {
  if (await chatGptExpiredSessionAlert(page).isVisible().catch(() => false)) {
    throw new ChatGptWebAdapterError(
      "The ChatGPT session has expired. Sign in again in Feno Bridge.",
      { status: 401, errorType: "authentication_error", code: "chatgpt_session_expired", retryable: false },
    );
  }
  if (!await chatGptSubscriptionFailureAlert(page).isVisible().catch(() => false)) return;
  throw new ChatGptWebAdapterError(
    "ChatGPT could not load the account subscription. Reload ChatGPT inside the launcher and retry; sign out only if the error persists.",
    { status: 503, errorType: "server_error", code: "chatgpt_subscription_unavailable", retryable: true },
  );
}

const chatGptTerminalErrorAlert = (scope: ChatGptTextScope): Locator => scope
  .getByText(/Something went wrong[\s\S]*help\.openai\.com/i)
  .last();

// The current UI renders message_length_exceeds_limit as an ordinary response error.
// Observe only browser-issued submissions from this owned page after Send is activated;
// an old response, another tab, or a background endpoint cannot classify this turn.
export class ChatGptSubmissionRejectionObserver {
  private page?: Page;
  private readonly requests = new Set<Request>();
  private checks: Array<Promise<ChatGptWebAdapterError | undefined>> = [];

  private readonly onRequest = (request: Request): void => {
    if (!this.page || request.method() !== "POST"
      || request.url() !== "https://chatgpt.com/backend-api/f/conversation"
      || request.frame() !== this.page.mainFrame()) return;
    this.requests.add(request);
  };

  private readonly onResponse = (response: Response): void => {
    if (!this.requests.delete(response.request()) || response.status() !== 413
      || !response.headers()["content-type"]?.includes("application/json")) return;
    this.checks.push(withChatGptBrowserObservationTimeout(response.json(), 3_000)
      .then(body => body?.detail?.code === "browser_message_too_large"
        ? new ChatGptWebAdapterError(
          "ChatGPT rejected this message because it exceeds the browser page-capacity limit. Compact the task before retrying.",
          { status: 413, errorType: "invalid_request_error", code: "browser_message_too_large", retryable: false },
        ) : body?.detail?.code === "message_length_exceeds_limit"
        ? new ChatGptWebAdapterError(
          "ChatGPT rejected this message because it exceeds the selected mode's input-size limit. Compact the task before retrying.",
          { status: 400, errorType: "invalid_request_error", code: "context_length_exceeded", retryable: false },
        ) : undefined)
      // Unreadable or unfamiliar responses do not establish a size rejection. The normal
      // bound-response DOM error remains authoritative in that case.
      .catch(() => undefined));
  };

  begin(page: Page): void {
    this.dispose();
    this.checks = [];
    this.page = page;
    page.on("request", this.onRequest);
    page.on("response", this.onResponse);
  }

  async failure(): Promise<ChatGptWebAdapterError | undefined> {
    return (await Promise.all(this.checks)).find(error => error !== undefined);
  }

  dispose(): void {
    this.page?.off("request", this.onRequest);
    this.page?.off("response", this.onResponse);
    this.page = undefined;
    this.requests.clear();
  }
}

type SelectedChatGptWebModelMode = ChatGptWebModelMode & {
  selection?: { url: string; label: string };
};

// ChatGPT shows a dropped response stream as a page-level alert ("Error in message stream" /
// "Mesaj akışında hata" plus a Retry button) outside the response turn. The regenerate action
// check above never sees it, so on 30.11 five turns waited the full 900 s no-progress limit.
const CHATGPT_STREAM_ERROR_TEXT = /Error in message stream|Mesaj akışında hata/i;
/** How long the alert must stay visible before the turn is ended; a stale alert vanishes sooner. */
export const CHATGPT_STREAM_ERROR_CONFIRM_MS = 15_000;
type ChatGptAlertScope = Pick<Page, "locator">;
export async function chatGptStreamErrorAlertVisible(page: ChatGptAlertScope): Promise<boolean> {
  return page.locator('[role="alert"]').filter({ hasText: CHATGPT_STREAM_ERROR_TEXT }).last()
    .isVisible().catch(() => false);
}
/** Ends a turn once ChatGPT's stream-error alert has stayed visible for the confirmation window. */
export class ChatGptStreamErrorWatch {
  private visibleSince: number | undefined;
  constructor(private readonly confirmMs = CHATGPT_STREAM_ERROR_CONFIRM_MS) {}
  observe(visible: boolean, now = Date.now()): ChatGptWebAdapterError | undefined {
    if (!visible) {
      this.visibleSince = undefined;
      return undefined;
    }
    this.visibleSince ??= now;
    if (now - this.visibleSince < this.confirmMs) return undefined;
    return new ChatGptWebAdapterError(
      "ChatGPT stopped the response with 'Error in message stream'. Retry the turn.",
      { status: 502, errorType: "server_error", code: "upstream_server_error", retryable: true },
    );
  }
}

export async function throwIfChatGptTerminalErrorAlert(scope: ChatGptTextScope): Promise<void> {
  if (await scope.getByTestId("regenerate-thread-error-button").last().isVisible().catch(() => false)) {
    throw new ChatGptWebAdapterError(
      "ChatGPT displayed an error for this response. Check the ChatGPT tab for the exact error, then retry the turn.",
      { status: 502, errorType: "server_error", code: "upstream_server_error", retryable: true },
    );
  }
  if (!await chatGptTerminalErrorAlert(scope).isVisible().catch(() => false)) return;
  throw new ChatGptWebAdapterError(
    "ChatGPT ended the turn with 'Something went wrong'. Retry the turn.",
    { status: 502, errorType: "server_error", code: "upstream_server_error", retryable: true },
  );
}

export async function resolveChatGptToolConfirmation(
  page: Page,
  appName: string,
  autoApprove: boolean,
  signal?: AbortSignal,
  timeoutMs = CHATGPT_TOOL_CONFIRMATION_TIMEOUT_MS,
  onVisible?: () => Promise<void>,
): Promise<boolean> {
  const englishDialog = page.locator(`[role="dialog"], ${CHATGPT_TOOL_APPROVAL_CARD_SELECTOR}`)
    .filter({ hasText: `Allow ChatGPT to use ${appName}?` })
    .last();
  const englishCopy = await englishDialog.isVisible().catch(() => false);
  // ChatGPT localizes the approval copy: a Turkish UI never says "Allow ChatGPT to use ...", so the
  // card stayed unanswered and each turn failed a minute later as "the ChatGPT DOM may have changed"
  // (14.09.2026, four turns). A pending card keeps its test id and its action buttons, while answered
  // cards left in the transcript lose the buttons, so structure identifies a live request in any language.
  const dialog = englishCopy
    ? englishDialog
    : page.locator(CHATGPT_TOOL_APPROVAL_CARD_SELECTOR)
      .filter({ has: page.locator(CHATGPT_TOOL_ACTION_BUTTONS_SELECTOR) })
      .last();
  if (!englishCopy && !await dialog.isVisible().catch(() => false)) return false;
  await onVisible?.();
  if (!englishCopy) {
    console.warn(`[chatgpt-web] ${appName} approval card is waiting in a localized ChatGPT UI (autoApprove=${autoApprove})`);
  }

  if (autoApprove && englishCopy) {
    // ChatGPT exposes either "Allow once" or the shorter "Allow" for the
    // current one-shot approval. Keep the matcher anchored so persistent
    // actions such as "Always allow" cannot match.
    const allowCurrentAction = dialog
      .getByRole("button", { name: /^Allow(?: once)?$/ })
      .last();
    await allowCurrentAction.waitFor({ state: "visible", timeout: 10_000 });
    await allowCurrentAction.press("Enter");
    return true;
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new DOMException("ChatGPT web turn aborted", "AbortError");
    if (!await dialog.isVisible().catch(() => false)) return true;
    await new Promise(resolveSleep => setTimeout(resolveSleep, Math.min(100, Math.max(1, deadline - Date.now()))));
  }

  if (!await dialog.isVisible().catch(() => false)) return true;
  if (englishCopy) {
    const deny = dialog.getByRole("button", { name: "Deny", exact: true }).last();
    await deny.waitFor({ state: "visible", timeout: 5_000 });
    await deny.press("Enter");
    await dialog.waitFor({ state: "hidden", timeout: 10_000 });
    return true;
  }
  // Localized card. Never infer an Allow action from position or partial text, and with auto-approval
  // on the user asked for the action to run, so a silent denial would be wrong as well. Deny only
  // through an exact known label; otherwise end the turn with an error that names the real cause.
  const deny = dialog.getByRole("button", { name: /^(?:Deny|Reddet)$/ }).last();
  const denyFound = !autoApprove
    && await deny.waitFor({ state: "visible", timeout: 5_000 }).then(() => true, () => false);
  if (!denyFound) {
    throw new ChatGptWebAdapterError(
      `ChatGPT is waiting for approval to use ${appName} and the request was not answered within `
      + `${Math.round(timeoutMs / 1_000)}s. Answer the approval card in the ChatGPT tab, then retry the turn.`,
      { status: 409, errorType: "invalid_request_error", code: "chatgpt_tool_approval_unanswered", retryable: false },
    );
  }
  await deny.press("Enter");
  await dialog.waitFor({ state: "hidden", timeout: 10_000 });
  return true;
}

export function assertChatGptWebInputWithinLimits(
  estimatedInputTokens: number,
  estimatedMessageTokens: number,
  modelId: string,
  effort: ChatGptWebModelMode["effort"],
  capabilities: ChatGptWebCapabilities,
  promptChars?: number,
): void {
  if (modelId !== CHATGPT_WEB_MODEL_ID && modelId !== CHATGPT_WEB_LUNA_MODEL_ID) {
    throw new Error(`ChatGPT web context limit is not defined for model: ${modelId}`);
  }
  if (
    modelId === CHATGPT_WEB_LUNA_MODEL_ID
    && estimatedInputTokens > CHATGPT_LUNA_BROWSER_INPUT_TOKEN_BUDGET
  ) {
    throw new ChatGptWebAdapterError(
      `This Luna turn requires ${estimatedInputTokens.toLocaleString("en-US")} estimated input tokens, which exceeds the measured ${CHATGPT_LUNA_BROWSER_INPUT_TOKEN_BUDGET.toLocaleString("en-US")}-token ChatGPT Free browser transport budget. Completed Luna history is already replaced by its rolling checkpoint; the remaining payload is the current Codex turn and cannot be reduced by /compact.`,
      { status: 400, errorType: "invalid_request_error", code: "context_length_exceeded", retryable: false },
    );
  }
  const { contextWindow } = resolveChatGptWebContextLimits(modelId, effort, capabilities);
  const { browserMessageTokenLimit, browserComposerCharLimit } = resolveChatGptWebTransportLimits(
    modelId,
    effort,
    capabilities,
  );
  if (
    browserComposerCharLimit !== undefined
    && promptChars !== undefined
    && promptChars > browserComposerCharLimit
  ) {
    throw new ChatGptWebAdapterError(
      `This prompt contains ${promptChars.toLocaleString("en-US")} inline characters, which exceeds the measured ${browserComposerCharLimit.toLocaleString("en-US")}-character ChatGPT composer boundary for this account and effort. Run /compact, then retry this Web model.`,
      { status: 400, errorType: "invalid_request_error", code: "context_length_exceeded", retryable: false },
    );
  }
  if (browserMessageTokenLimit !== undefined && estimatedMessageTokens > browserMessageTokenLimit) {
    throw new ChatGptWebAdapterError(
      `This prompt requires ${estimatedMessageTokens.toLocaleString("en-US")} visible message tokens, which exceeds the measured ${browserMessageTokenLimit.toLocaleString("en-US")}-token ChatGPT browser message boundary for this account and effort. The model context window is ${contextWindow.toLocaleString("en-US")} tokens; run /compact to reduce the next browser message without changing that model window.`,
      { status: 400, errorType: "invalid_request_error", code: "context_length_exceeded", retryable: false },
    );
  }
  if (estimatedInputTokens < contextWindow) return;
  throw new ChatGptWebAdapterError(
    `This task is estimated at ${estimatedInputTokens.toLocaleString("en-US")} input tokens, which exceeds the ${contextWindow.toLocaleString("en-US")}-token context window for this ChatGPT Web model. Switch to a model with a larger context window, run /compact, then retry this Web model.`,
    { status: 400, errorType: "invalid_request_error", code: "context_length_exceeded", retryable: false },
  );
}

export function assertChatGptWebMultipartInputWithinLimits(
  estimatedInputTokens: number,
  estimatedMessageTokens: number,
  modelId: string,
  effort: ChatGptWebModelMode["effort"],
  capabilities: ChatGptWebCapabilities,
  maxMessageChars: number,
  partCount: number,
  transport?: {
    stagingEffort: ChatGptWebModelMode["effort"];
    maxStageMessageTokens: number;
    maxStageChars: number;
    finalMessageTokens: number;
    finalMessageChars: number;
    finalImageTokens?: number;
  },
): void {
  if (!Number.isSafeInteger(partCount) || partCount < 2 || partCount > CHATGPT_WEB_MULTIPART_MAX_PARTS) {
    throw new ChatGptWebAdapterError(
      `Bigger Context multipart transport requires between 2 and ${CHATGPT_WEB_MULTIPART_MAX_PARTS} parts.`,
      { status: 400, errorType: "invalid_request_error", code: "context_length_exceeded", retryable: false },
    );
  }
  if (modelId === CHATGPT_WEB_LUNA_MODEL_ID) {
    throw new ChatGptWebAdapterError(
      "Bigger Context is unavailable for Luna because every later browser request includes the accumulated transcript inside the same 28,000-token transport budget.",
      { status: 400, errorType: "invalid_request_error", code: "context_length_exceeded", retryable: false },
    );
  }
  if (modelId !== CHATGPT_WEB_MODEL_ID) {
    throw new Error(`ChatGPT Bigger Context limit is not defined for model: ${modelId}`);
  }
  const { contextWindow: baseContextWindow } = resolveChatGptWebContextLimits(
    modelId,
    effort,
    { ...capabilities, experimentalBiggerContext: false },
  );
  const assertMessageBoundary = (
    label: "stage" | "final part",
    messageTokens: number,
    messageChars: number,
    messageEffort: ChatGptWebModelMode["effort"],
    imageTokens = 0,
  ): void => {
    const { browserMessageTokenLimit, browserComposerCharLimit } = resolveChatGptWebTransportLimits(
      modelId,
      messageEffort,
      capabilities,
    );
    if (browserComposerCharLimit !== undefined && messageChars > browserComposerCharLimit) {
      throw new ChatGptWebAdapterError(
        `A Bigger Context ${label} contains ${messageChars.toLocaleString("en-US")} characters, which exceeds the measured ${browserComposerCharLimit.toLocaleString("en-US")}-character ChatGPT composer boundary. Recompile the staged context within the page-capacity limit or compact the task before retrying.`,
        { status: 400, errorType: "invalid_request_error", code: "context_length_exceeded", retryable: false },
      );
    }
    if (browserMessageTokenLimit !== undefined && messageTokens > browserMessageTokenLimit) {
      throw new ChatGptWebAdapterError(
        `A Bigger Context ${label} requires ${messageTokens.toLocaleString("en-US")} visible message tokens, which exceeds the measured ${browserMessageTokenLimit.toLocaleString("en-US")}-token ChatGPT message boundary. Recompile the staged context within the page-capacity limit or compact the task before retrying.`,
        { status: 400, errorType: "invalid_request_error", code: "context_length_exceeded", retryable: false },
      );
    }
    const messageBudget = resolveChatGptWebMessageTokenBudget(modelId, messageEffort, capabilities, imageTokens);
    if (messageTokens > messageBudget) {
      throw new ChatGptWebAdapterError(
        `A Bigger Context ${label} requires ${messageTokens.toLocaleString("en-US")} visible message tokens, which exceeds its ${messageBudget.toLocaleString("en-US")}-token input budget after reserving space for ChatGPT and attachments. The bridge will not split an individual Codex message or JSON record; compact the task before retrying.`,
        { status: 400, errorType: "invalid_request_error", code: "context_length_exceeded", retryable: false },
      );
    }
  };
  if (transport) {
    assertMessageBoundary(
      "stage",
      transport.maxStageMessageTokens,
      transport.maxStageChars,
      transport.stagingEffort,
    );
    assertMessageBoundary(
      "final part",
      transport.finalMessageTokens,
      transport.finalMessageChars,
      effort,
      transport.finalImageTokens,
    );
  } else {
    assertMessageBoundary("stage", estimatedMessageTokens, maxMessageChars, effort);
  }
  // Transport parts distribute one model context; additional parts cannot enlarge that window.
  const experimentalContextWindow = baseContextWindow * Math.min(partCount, CHATGPT_WEB_BIGGER_CONTEXT_MULTIPLIER);
  if (estimatedInputTokens < experimentalContextWindow) return;
  const partLabel = partCount === 2
    ? "two-part"
    : partCount === 3
      ? "three-part"
      : `${partCount}-part`;
  throw new ChatGptWebAdapterError(
    `This Bigger Context transaction is estimated at ${estimatedInputTokens.toLocaleString("en-US")} input tokens, which exceeds its experimental ${experimentalContextWindow.toLocaleString("en-US")}-token ${partLabel} ceiling. Run /compact, then retry.`,
    { status: 400, errorType: "invalid_request_error", code: "context_length_exceeded", retryable: false },
  );
}

/**
 * 07.10: over two days of the maintainer's Plus account, every Bigger Context transaction whose
 * largest stage filled 97% of the Instant budget (31,763-31,790 of 32,807 tokens, counted with the
 * real tokenizer) was refused at that stage, 16 of 16, by "Gönderdiğiniz mesaj çok uzun" ("The
 * message you submitted was too long"). Stages up to 84% completed, and one at 96%. ChatGPT's hidden
 * per-message overhead on that account exceeds the measured platform reserve by about 1k tokens.
 */
export const CHATGPT_WEB_STAGING_TOKEN_BUDGET_SHARE = 0.9;

/** Select the cheapest account-visible mode that can carry every inert multipart stage. */
export function resolveChatGptWebMultipartStagingMode(
  modelId: string,
  capabilities: ChatGptWebCapabilities,
  maxStageMessageTokens: number,
  maxStageChars: number,
): ChatGptWebModelMode {
  if (modelId === CHATGPT_WEB_LUNA_MODEL_ID || !capabilities.solAvailable) {
    throw new ChatGptWebAdapterError(
      "Bigger Context staging is unavailable for a Luna-only account.",
      { status: 400, errorType: "invalid_request_error", code: "context_length_exceeded", retryable: false },
    );
  }
  if (modelId !== CHATGPT_WEB_MODEL_ID) {
    throw new Error(`ChatGPT Bigger Context staging mode is not defined for model: ${modelId}`);
  }
  const efforts: readonly ChatGptWebModelMode["effort"][] = capabilities.proAvailable
    ? ["low", "medium", "max"]
    : ["low", "medium"];
  // A mode is first chosen only with headroom left in its token budget; the bare budget remains
  // the fallback, so the boundary of what can be staged at all does not move.
  for (const share of [CHATGPT_WEB_STAGING_TOKEN_BUDGET_SHARE, 1]) {
    for (const effort of efforts) {
      const mode = resolveChatGptWebModelMode(modelId, effort, capabilities);
      const limits = resolveChatGptWebTransportLimits(modelId, effort, capabilities);
      const messageTokenLimit = resolveChatGptWebMessageTokenBudget(modelId, effort, capabilities);
      const tokenFits = maxStageMessageTokens <= Math.floor(messageTokenLimit * share);
      const charsFit = limits.browserComposerCharLimit === undefined
        || maxStageChars <= limits.browserComposerCharLimit;
      if (tokenFits && charsFit) return mode;
    }
  }
  throw new ChatGptWebAdapterError(
    `No ChatGPT effort available to this account can carry a Bigger Context stage with ${maxStageMessageTokens.toLocaleString("en-US")} estimated tokens and ${maxStageChars.toLocaleString("en-US")} characters.`,
    { status: 400, errorType: "invalid_request_error", code: "context_length_exceeded", retryable: false },
  );
}

export const browserStageTimeouts = {
  browserPage: 60_000,
  temporaryChatPreparation: 150_000,
  effortSelection: 120_000,
  promptAttachment: 60_000,
  // The connector path includes bounded mention retries, identity and draft proof.
  // Keep plain-text, multipart and send budgets independent.
  connectorPromptAttachment: 180_000,
  fileAttachment: 120_000,
  // The send stage includes UI confirmation and semantic acceptance, not only pressing Enter.
  // Slow broker/DOM confirmation must not retire an already activated submission prematurely.
  send: 90_000,
  // A Bigger Context stage posts a much larger payload onto a conversation that already holds the
  // earlier parts. This budget covers ChatGPT accepting the submission, not just the click.
  multipartStageSend: 180_000,
  // Staging asks for one transaction-bound acknowledgement, not an open-ended model answer.
  multipartStageAcknowledgement: CHATGPT_MULTIPART_RESPONSE_DOM_GRACE_MS,
} as const;

/**
 * Detects that this process was suspended (system sleep) by watching for gaps in a steady tick.
 * On Apple Silicon the monotonic clock keeps advancing through sleep, so elapsed time alone cannot
 * distinguish "the stage really took 15 minutes" from "the machine slept for 14 of them" — and a
 * stage budget charged for slept time cancels turns that never got their budget awake.
 */
export class ChatGptSuspensionClock {
  private suspendedTotalMs = 0;
  private lastTickAt: number;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly tickIntervalMs = 1_000,
    private readonly gapThresholdMs = 5_000,
  ) {
    this.lastTickAt = Date.now();
  }

  start(): void {
    if (this.timer) return;
    this.lastTickAt = Date.now();
    this.timer = setInterval(() => this.tick(Date.now()), this.tickIntervalMs);
    this.timer.unref?.();
  }

  /** Exposed for tests; production ticks come from the interval above. */
  tick(now: number): void {
    const gap = now - this.lastTickAt;
    this.lastTickAt = now;
    if (gap >= this.gapThresholdMs) this.suspendedTotalMs += gap - this.tickIntervalMs;
  }

  suspendedMs(): number {
    return this.suspendedTotalMs;
  }
}

export const chatGptSuspensionClock = new ChatGptSuspensionClock();

/**
 * How much of a stage budget remains once slept time is refunded. Zero means the stage really
 * consumed its budget while awake and the timeout stands.
 */
export function remainingStageBudgetMs(
  timeoutMs: number,
  elapsedMs: number,
  suspendedMs: number,
): number {
  const awakeMs = elapsedMs - suspendedMs;
  if (awakeMs >= timeoutMs) return 0;
  return Math.max(250, timeoutMs - awakeMs);
}

// Concurrent Native2 turns can keep the renderer busy beyond five seconds.
// Allow the observed ~12s busy-page reads headroom; explicit shorter stage
// budgets and the separate 30s liveness ceiling still apply.
export const CHATGPT_BROWSER_OBSERVATION_PROBE_TIMEOUT_MS = 15_000;
/**
 * 28.11: the least time a DOM probe gets when its caller's own deadline is closer. A busy page
 * answered a probe in about 1.5 s, but a probe started near the end of the connector-selection
 * wait got only what was left, down to 1 ms. It ran out and failed the whole turn with "DOM
 * observation did not respond within 1532ms" while the page was still answering. A probe that
 * started before the deadline may finish a little after it; the caller's deadline still decides.
 */
export const CHATGPT_BROWSER_OBSERVATION_PROBE_FLOOR_MS = 5_000;

export function chatGptObservationProbeBudgetMs(deadline: number, now = Date.now()): number {
  return Math.min(
    CHATGPT_BROWSER_OBSERVATION_PROBE_TIMEOUT_MS,
    Math.max(CHATGPT_BROWSER_OBSERVATION_PROBE_FLOOR_MS, deadline - now),
  );
}
export const MAX_CHATGPT_BROWSER_PAGE_REBINDS = 2;
/**
 * 30.09: a 186k-token conversation kept ChatGPT's React renderer busy in back-to-back renders of
 * about 2.3 s each while the model worked (one 45 s trace: six renders of 2.2-2.5 s in a row). The
 * multi-read reconcile probe could not finish inside its 5 s budget. Every timeout was taken for a
 * dead connection, and each same-page rebind cost about 40 s until the second failed the turn with
 * "DOM remained unresponsive". A page that still answers a trivial read is busy, not detached.
 */
export const CHATGPT_BROWSER_LIVENESS_PROBE_TIMEOUT_MS = 30_000;
/** How long a busy page that still answers is waited on, since it was last read, before a rebind. */
export const CHATGPT_BUSY_PAGE_PATIENCE_MS = 5 * 60_000;

/**
 * 01.10: after an update dropped the retained chat, an IPTV task resumed as a fresh 9-part
 * conversation (about 670k characters). ChatGPT kept that page busy and every response read took
 * 4-5 s, but the read had a fixed 2 s budget. Each read timed out and counted as "no response
 * yet", so in 27 tool calls Codex received none of the model's commentary. The budget now doubles
 * after a read that runs out, up to 16 s, and halves once reads finish within a quarter of it. It
 * settles where the page can answer, and a responsive page keeps 2 s.
 */
export const CHATGPT_RESPONSE_READ_TIMEOUT_MS = 2_000;
export const MAX_CHATGPT_RESPONSE_READ_TIMEOUT_MS = 16_000;

export function nextChatGptResponseReadTimeoutMs(
  currentMs: number,
  read: { timedOut: boolean; elapsedMs: number },
): number {
  if (read.timedOut) return Math.min(currentMs * 2, MAX_CHATGPT_RESPONSE_READ_TIMEOUT_MS);
  if (read.elapsedMs < currentMs / 4) return Math.max(currentMs / 2, CHATGPT_RESPONSE_READ_TIMEOUT_MS);
  return currentMs;
}

export async function chatGptPageAnswers(
  page: Pick<Page, "evaluate">,
  timeoutMs = CHATGPT_BROWSER_LIVENESS_PROBE_TIMEOUT_MS,
): Promise<boolean> {
  try {
    await withChatGptBrowserObservationTimeout(page.evaluate(() => 1), timeoutMs);
    return true;
  } catch {
    return false;
  }
}

export class ChatGptBrowserObservationTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`ChatGPT browser DOM observation did not respond within ${timeoutMs}ms`);
    this.name = "ChatGptBrowserObservationTimeoutError";
  }
}

/**
 * Fraction of a probe's budget that makes it worth reporting. A probe that nearly ran out is the
 * interesting case: exceeding the budget triggers a rebind that costs about ten seconds and marks
 * turns that go on to fail four times as often, yet nothing recorded how close the probes that
 * did succeed were running to the limit.
 */
const OBSERVATION_PROBE_REPORT_FRACTION = 0.4;

const PROMPT_PREFIX_LADDER = [1_000, 4_000, 16_000, 32_000, 64_000] as const;

/**
 * Prefix-hash ladder for a compiled prompt. Two turns of one conversation that report the same
 * rung share at least that many leading characters, so how much of a turn repeats its predecessor
 * can be read from the log without carrying state between helper processes.
 */
/**
 * The text a turn actually transports. Multipart keeps the context in its staged parts and
 * leaves only the commit contract in `text`, so measuring `text` alone reported 3,620
 * characters for a turn that carried a whole conversation. Ordering follows the staging order,
 * which is what makes a shared prefix between consecutive turns meaningful.
 */
export function chatGptPromptContextText(prompt: CompiledChatGptWebPrompt): string {
  if (!prompt.multipart) return prompt.text;
  return JSON.stringify(prompt.multipart.parts) + prompt.text;
}
export function chatGptPromptPrefixLadder(text: string): string {
  return PROMPT_PREFIX_LADDER
    .filter(size => size <= text.length)
    .map(size => `${size}:${createHash("sha256").update(text.slice(0, size)).digest("hex").slice(0, 12)}`)
    .join(",");
}

export async function withChatGptBrowserObservationTimeout<T>(
  operation: Promise<T>,
  timeoutMs = CHATGPT_BROWSER_OBSERVATION_PROBE_TIMEOUT_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const startedAt = performance.now();
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new ChatGptBrowserObservationTimeoutError(timeoutMs)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    const elapsedMs = Math.round(performance.now() - startedAt);
    if (elapsedMs >= timeoutMs * OBSERVATION_PROBE_REPORT_FRACTION) {
      console.warn(
        `[chatgpt-web] browser DOM observation took ${elapsedMs}ms of its ${timeoutMs}ms budget`,
      );
    }
  }
}

export async function connectAfterClosingBrowserConnection<T>(
  previousConnection: Pick<Browser, "close"> | undefined,
  connect: () => Promise<T>,
): Promise<T> {
  if (previousConnection) await previousConnection.close();
  return connect();
}

const CHATGPT_HEAVY_STAGES = new Set([
  "browser_page",
  "temporary_chat_preparation",
  "effort_selection",
  "final_part_effort_selection",
  "connector_catalog_refresh",
  "prompt_attachment",
  "prompt_preparation_recovery",
  "file_attachment",
  "send",
]);

/**
 * Stages that drive the ChatGPT document: navigation, composer preparation, prompt attachment and
 * submission. Two turns doing these at once in one renderer pool starve each other until a DOM
 * probe times out. Waiting for a ChatGPT response is deliberately absent - that is where concurrent
 * turns spend most of their time, and holding the lock there would remove all parallelism.
 */
export function isHeavyChatGptStage(stage: string): boolean {
  return CHATGPT_HEAVY_STAGES.has(stage)
    || /^response_page_rebind_\d+$/.test(stage)
    || /^multipart_stage_\d+_(attachment|send|effort_selection)$/.test(stage);
}

export const CHATGPT_MIN_OPERATIONAL_VIEWPORT = Object.freeze({ width: 320, height: 240 });

/** A stopped ChatGPT response has ended once its Stop control is gone; false if it outlasts the wait. */
export async function waitForChatGptGenerationStopped(
  page: Pick<Page, "locator">,
  timeoutMs = 10_000,
  pollMs = 250,
): Promise<boolean> {
  const stop = page.locator(CHATGPT_STOP_BUTTON_SELECTOR).last();
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (!await stop.isVisible().catch(() => true)) return true;
    if (Date.now() >= deadline) return false;
    await new Promise(resolve => setTimeout(resolve, pollMs));
  }
}

async function waitForOperationalChatGptViewport(page: Page, signal?: AbortSignal): Promise<void> {
  try {
    await withBrowserTurnAbort(page.waitForFunction(
      ({ width, height }) => innerWidth >= width && innerHeight >= height,
      CHATGPT_MIN_OPERATIONAL_VIEWPORT,
      { polling: 50, timeout: 10_000 },
    ), signal);
  } catch (error) {
    if (signal?.aborted) throw new DOMException("ChatGPT browser page acquisition aborted", "AbortError");
    throw new Error(
      `ChatGPT browser surface did not expose an operational viewport: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export const CHATGPT_COMPOSER_DOCUMENT_END_KEY = process.platform === "darwin"
  ? "Meta+ArrowDown"
  : "Control+End";
export const CHATGPT_COMPOSER_SELECT_ALL_KEY = process.platform === "darwin"
  ? "Meta+A"
  : "Control+A";

function throwIfPromptAttachmentAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException("ChatGPT prompt attachment aborted", "AbortError");
}

export function withBrowserTurnAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    // The operation is already running. Left unobserved, its rejection when the ending turn closes
    // the page was unhandled and killed the helper process (30.09, locator.count after an abort).
    promise.catch(() => {});
    return Promise.reject(new DOMException("ChatGPT web turn aborted", "AbortError"));
  }
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const onAbort = () => rejectPromise(new DOMException("ChatGPT web turn aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolvePromise, rejectPromise).finally(() => {
      signal.removeEventListener("abort", onAbort);
    });
  });
}

export interface BrowserTurn {
  traceId: string;
  modelId: string;
  reasoning?: string;
  capabilities: ChatGptWebCapabilities;
  prepare: () => Promise<CompiledChatGptWebPrompt & { release: () => void }>;
  prepareResume?: () => Promise<CompiledChatGptWebPrompt & { release: () => void }>;
  /** Select the Codex Native connector without advertising the ordinary turn tool environment. */
  nativeConnector?: boolean;
  retainConversation?: boolean;
  requireRetainedConversation?: boolean;
  conversationKey?: string;
  onPreparedSelected?: (reused: boolean) => void | Promise<void>;
  abortSignal?: AbortSignal;
  onHeartbeat?: () => void;
  /** Send activation is the ambiguity boundary after which a fresh surface must not replay this prompt. */
  onSendActivated?: () => void | Promise<void>;
  /** Semantic submission evidence proved that ChatGPT accepted the prompt. */
  onSubmitted?: () => void;
  /** One inert Bigger Context stage completed its exact acknowledgement boundary. */
  onMultipartStageAcknowledged?: (stageIndex: number) => void | Promise<void>;
  /** Visible ChatGPT reasoning-summary step titles only; never hidden chain-of-thought. */
  onReasoningSummary?: (text: string, continuation?: boolean) => void;
  /** Stable visible ChatGPT prose between status/tool rows. */
  onCommentary?: (text: string, continuation?: boolean) => void;
  /** Append-only, structurally stable Markdown chunks. */
  onTextDelta: (delta: string) => void;
  /**
   * Whether this turn's answer reaches Codex as it streams. False for the turns the adapter opens
   * for itself -- the image delivery turn -- which suppress their
   * stream and append the finished answer. For those, a late ChatGPT edit rewrites text nobody has
   * read yet, so it must not end the turn.
   */
  streamsToCodex?: boolean;
  /** Proven current-turn MCP activity; never response content or completion. */
  externalProgress?: ChatGptTurnProgressReader;
  /** Atomically fences browser completion against concurrent MCP claims in the turn broker. */
  completionFence?: {
    begin(): Promise<number | undefined>;
    commit(revision: number): Promise<boolean>;
  };
  /** Allow one clean pre-submit composer retry for isolated history compaction only. */
  compaction?: boolean;
  /** Require and remove the private Luna checkpoint tail from the visible Markdown stream. */
  captureLunaCheckpoint?: boolean;
  onLunaCheckpoint?: (captured: CapturedChatGptLunaCheckpoint) => void;
}

interface ChatGptSubmissionBaseline {
  userTurns: Locator;
  responseTurns: Locator;
  initialTurnIdentities: readonly string[];
  domCache: ChatGptSubmissionDomCache;
  /** The user turn that acknowledged this submission, once observed. */
  acceptedUserIdentity?: string;
  /** Error banners already on the page before Send; only a newer one is about this submission. */
  initialErrorBanners?: number;
}

interface ChatGptSubmissionObservationRecovery {
  page: Page;
  baseline: ChatGptSubmissionBaseline;
}

type ChatGptObservationRecovery = (
  attempt: number,
  cause: ChatGptBrowserObservationTimeoutError,
  baseline: ChatGptSubmissionBaseline,
  abortSignal?: AbortSignal,
) => Promise<ChatGptSubmissionObservationRecovery>;

interface ChatGptAssistantTurnBinding {
  identity: string;
  locator: Locator;
  acceptedTurnIdentities: readonly string[];
}

interface ChatGptSubmissionDomState {
  userTurnCount: number;
  assistantTurnCount: number;
  visibleStopButtonCount: number;
  turnIdentities: string[];
  userIdentities: string[];
  responseIdentities: string[];
}

interface ChatGptSubmissionDomCache {
  key?: string;
  snapshot?: ChatGptSubmissionDomState;
  fullScans?: number;
  cacheHits?: number;
}

export interface ResolvedBrowserConfig {
  appName: string;
  browserHost: "managed-chrome" | "launcher";
  browserHostDescriptorPath?: string;
  browserHelperScriptPath?: string;
  browserDiagnosticsPath?: string;
  storageStatePath: string;
  chromeExecutablePath: string;
  turnTimeoutMs?: number;
  headed: boolean;
  autoApproveToolCalls: boolean;
  /** Open new conversations as Temporary Chats instead of regular saved chats (default). */
  temporaryChats?: boolean;
}

export function chatGptTurnIsComplete(state: {
  responsePresent: boolean;
  running: boolean;
  currentText: string;
  currentHtml?: string;
  completionActionVisible: boolean;
}): boolean {
  return state.responsePresent
    && !state.running
    && state.currentText.length > 0
    && state.completionActionVisible;
}

export type ChatGptSubmissionEvidence = "user_turn" | "assistant_turn" | "generation_running" | "mcp_tool_call";

export function chatGptSubmissionEvidence(state: {
  initialTurnIdentities: readonly string[];
  userIdentities: readonly string[];
  responseIdentities: readonly string[];
  generationRunning: boolean;
}): ChatGptSubmissionEvidence | undefined {
  if (chatGptNewTurnIdentity(state.initialTurnIdentities, state.userIdentities)) return "user_turn";
  if (chatGptNewTurnIdentity(state.initialTurnIdentities, state.responseIdentities)) return "assistant_turn";
  if (state.generationRunning) return "generation_running";
  return undefined;
}

export type ChatGptConnectorAttachmentMode = "none" | "mention" | "retained";

/** A launcher lease may reuse a connector only after proving that exact retained surface is bound. */
export function chatGptConnectorAttachmentMode(
  localTools: boolean,
  _reuseConversation: boolean,
): ChatGptConnectorAttachmentMode {
  if (!localTools) return "none";
  // Retaining a launcher tab proves only local ownership. Each new ChatGPT submission must
  // independently select and verify the connector on its current composer surface.
  return "mention";
}

export async function setChatGptThinkMode(
  composerForm: Locator,
  enabled: boolean,
  captureDiagnostic?: (checkpoint: string) => Promise<void>,
  abortSignal?: AbortSignal,
): Promise<void> {
  throwIfPromptAttachmentAborted(abortSignal);
  const controls = composerForm
    .getByRole("button", { name: "Think", exact: true })
    .filter({ visible: true });
  const count = await controls.count();
  if (count === 0 && !enabled) {
    await captureDiagnostic?.("luna-default-confirmed");
    return;
  }
  if (count > 1) throw new Error(`ChatGPT exposed ${count} visible Think controls`);
  const control = controls.first();
  const actionOptions = { signal: abortSignal, timeout: CHATGPT_CONNECTOR_ACTION_TIMEOUT_MS };
  let pressed = count === 1 ? await control.getAttribute("aria-pressed", actionOptions) : null;
  if (count === 1 && pressed !== "true" && pressed !== "false") {
    throw new Error("ChatGPT Think control has no semantic pressed state");
  }
  const target = enabled ? "true" : "false";
  if (pressed !== target) {
    const composer = composerForm.locator(CHATGPT_COMPOSER_SELECTOR).filter({ visible: true }).first();
    const composerState = () => composer.evaluate(element => {
      const copy = element.cloneNode(true) as HTMLElement;
      const pills = [...copy.querySelectorAll('[data-id^="plugin:"][data-keyword], [app-mention-display-name]')];
      const connectors = pills.map(pill => (
        pill.getAttribute("data-keyword") ?? pill.getAttribute("app-mention-display-name")
      )).sort();
      for (const pill of pills) pill.remove();
      const text = element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement
        ? element.value : copy.textContent ?? "";
      return { text: text.trim(), connectors };
    }, undefined, actionOptions);
    const before = await composerState();
    if (before.text) throw new Error("ChatGPT Think selection requires an empty prompt draft");
    await composer.focus(actionOptions);
    await composer.press(CHATGPT_COMPOSER_DOCUMENT_END_KEY, actionOptions);
    await composer.pressSequentially("/think", { ...actionOptions, delay: 25 });
    await captureDiagnostic?.("think-slash-triggered");
    // The command popup shares menu-item classes with sidebar history. Count only this popup.
    const popup = composerForm.page().locator('.popover[aria-busy="false"]').filter({ visible: true });
    const rows = popup.locator('.__menu-item[tabindex="0"]').filter({ visible: true });
    await rows.first().waitFor({ state: "visible", timeout: 5_000, signal: abortSignal });
    if (await popup.count() !== 1 || await rows.count() !== 1) {
      throw new Error("ChatGPT Think slash menu must expose exactly one command option");
    }
    const row = rows.first();
    if (await row.getAttribute("data-highlighted", actionOptions) === null) {
      await composer.press("ArrowDown", actionOptions);
    }
    if (await row.getAttribute("data-highlighted", actionOptions) === null) {
      throw new Error("ChatGPT Think slash option is not highlighted");
    }
    await captureDiagnostic?.("think-slash-menu-ready");
    throwIfPromptAttachmentAborted(abortSignal);
    await composer.press("Enter", actionOptions);
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      throwIfPromptAttachmentAborted(abortSignal);
      const currentCount = await controls.count();
      if (currentCount > 1) throw new Error(`ChatGPT exposed ${currentCount} visible Think controls`);
      pressed = currentCount === 1 ? await control.getAttribute("aria-pressed", actionOptions) : null;
      if (pressed === target) break;
      if (currentCount === 1 && pressed !== "true" && pressed !== "false") {
        throw new Error("ChatGPT Think control lost its semantic pressed state");
      }
      await withBrowserTurnAbort(new Promise(resolveSleep => setTimeout(resolveSleep, 100)), abortSignal);
    }
    if (pressed !== target) {
      throw new Error(`ChatGPT did not ${enabled ? "enable" : "disable"} Think mode`);
    }
    const after = await composerState();
    if (after.text || JSON.stringify(after.connectors) !== JSON.stringify(before.connectors)) {
      throw new Error("ChatGPT Think slash selection did not preserve the empty draft and selected connectors");
    }
  }
  await captureDiagnostic?.(enabled ? "think-enabled" : "think-disabled");
}

export function chatGptNewTurnIdentity(
  initial: readonly string[],
  current: readonly string[],
): string | undefined {
  const previous = new Set(initial);
  const added = current.filter(identity => !previous.has(identity));
  if (added.length > 1) {
    throw new Error(`ChatGPT exposed ${added.length} new conversation turns for one submitted message`);
  }
  return added[0];
}

function isChatGptTransientMultipleTurnError(error: unknown): error is Error {
  return error instanceof Error
    && /^ChatGPT exposed \d+ new conversation turns for one submitted message$/.test(error.message);
}

function isChatGptTransientModelControlError(error: unknown): error is Error {
  return error instanceof Error && error.message === CHATGPT_MODEL_CONTROL_UNAVAILABLE_MESSAGE;
}

export function chatGptReboundTurnIdentity(
  initial: readonly string[],
  boundIdentity: string,
  current: readonly string[],
): string | undefined {
  if (current.includes(boundIdentity)) return boundIdentity;
  return chatGptNewTurnIdentity(initial, current);
}

/** The exchange a turn identity belongs to: `<key>:<index>:<role>` unit keys and the agent/tool markers name it. */
export function chatGptTurnExchangeKey(identity: string): string | undefined {
  for (const prefix of [CHATGPT_AGENT_TURN_IDENTITY_PREFIX, CHATGPT_TOOL_TURN_IDENTITY_PREFIX]) {
    if (identity.startsWith(prefix)) return identity.slice(prefix.length) || undefined;
  }
  return /^(.+):\d+:[a-z_]+$/.exec(identity)?.[1];
}

/**
 * Since 21.11 a fresh exchange can return its submitted user turn under a new identity when the
 * answer settles: 20 of 86 turns failed as "another user turn" (21-24.11, none in 179 before).
 * In the two measured (24.11, 1d607f75b882 and 17d6110da44e) a short answer was bound while the
 * user turn was unmounted, and the user turn returned with the settled answer.
 * The returned turn is still ours when it is the only user turn new since the baseline, the
 * identity that acknowledged Send is gone, and it shares its exchange with every new response.
 * A foreign user turn opens an exchange of its own, so it never passes.
 */
export function chatGptSubmittedUserTurnRekeyed(
  acceptedUserIdentity: string | undefined,
  candidate: string,
  userIdentities: readonly string[],
  usersSinceBaseline: readonly string[],
  responsesSinceBaseline: readonly string[],
): boolean {
  if (acceptedUserIdentity === undefined || userIdentities.includes(acceptedUserIdentity)) return false;
  if (usersSinceBaseline.length !== 1 || usersSinceBaseline[0] !== candidate) return false;
  const exchange = chatGptTurnExchangeKey(candidate);
  return exchange !== undefined
    && responsesSinceBaseline.length > 0
    && responsesSinceBaseline.every(identity => chatGptTurnExchangeKey(identity) === exchange);
}

/** A loggable form of a turn identity: ChatGPT's placeholder keys stay, real keys become a short hash. */
export function chatGptTurnIdentityShape(identity: string): string {
  const hidden = (value: string): string => {
    if (/^fallback-turn-\d+$/.test(value)) return value;
    let hash = 0x811c9dc5;
    for (let index = 0; index < value.length; index += 1) {
      hash ^= value.charCodeAt(index);
      hash = Math.imul(hash, 0x01000193);
    }
    return `#${(hash >>> 0).toString(16).padStart(8, "0").slice(0, 6)}`;
  };
  const exchange = chatGptTurnExchangeKey(identity);
  if (exchange === undefined) return hidden(identity);
  const prefix = identity.startsWith(CHATGPT_AGENT_TURN_IDENTITY_PREFIX) ? CHATGPT_AGENT_TURN_IDENTITY_PREFIX
    : identity.startsWith(CHATGPT_TOOL_TURN_IDENTITY_PREFIX) ? CHATGPT_TOOL_TURN_IDENTITY_PREFIX : "";
  return prefix
    ? prefix + hidden(exchange)
    : hidden(exchange) + identity.slice(exchange.length);
}

export class ChatGptCompletionTracker {
  private candidate?: { signature: string; since: number };
  private lastToolBatchRevision = 0;
  private postToolAnswerBaselineText?: string;
  private missingPostToolAnswerSince?: number;
  private lastReadText = "";

  constructor(
    private readonly stableMs = CHATGPT_COMPLETION_SETTLE_MS,
    private readonly missingPostToolAnswerMs = CHATGPT_COMPLETION_ACTION_GRACE_MS,
  ) {}

  needsToolBatchObservation(revision: number): boolean {
    if (!Number.isSafeInteger(revision) || revision < this.lastToolBatchRevision) {
      throw new Error("ChatGPT completion received an invalid tool-batch revision");
    }
    return revision > this.lastToolBatchRevision;
  }

  /** False for a batch already observed or overtaken by a newer one, which a late timer can still name. */
  awaitsToolBatch(revision: number): boolean {
    return Number.isSafeInteger(revision) && revision > this.lastToolBatchRevision;
  }

  observeToolBatch(revision: number, currentText: string): boolean {
    if (!this.needsToolBatchObservation(revision)) return false;
    // The caller acknowledges the batch only after this projection is captured. The outer Codex
    // harness therefore cannot execute the tool until this exact pre-tool answer boundary exists.
    this.postToolAnswerBaselineText = currentText;
    this.lastReadText = currentText;
    this.lastToolBatchRevision = revision;
    this.missingPostToolAnswerSince = undefined;
    this.candidate = undefined;
    return true;
  }

  /**
   * Captures the boundary from the newest answer text this turn managed to read, for a page that
   * cannot be read at all. ChatGPT cannot write past a tool call before its result returns, and the
   * result cannot return before this acknowledgement, so that text is still the pre-tool answer or
   * a prefix of it.
   */
  observeToolBatchFromLastRead(revision: number): boolean {
    return this.observeToolBatch(revision, this.lastReadText);
  }

  update(
    state: Parameters<typeof chatGptTurnIsComplete>[0] & {
      externalToolCallsInFlight?: boolean;
      /** The daemon intercepted a call of this turn for compaction and asked ChatGPT to stop. */
      stoppedForCompaction?: boolean;
    },
    now = Date.now(),
  ): boolean {
    this.lastReadText = state.currentText;
    const signature = `${state.currentText}\0${state.currentHtml ?? state.currentText}`;
    // An outstanding tool call proves the model has more to say, whatever the rendered message
    // currently looks like. Completing here would return a truncated answer and retire the turn
    // while its own tool calls were still in flight.
    if (state.externalToolCallsInFlight) {
      this.candidate = undefined;
      this.missingPostToolAnswerSince = undefined;
      return false;
    }
    // Stopping with no new text is what an intercepted turn was asked to do; it settles below like
    // any answer, so its retained conversation survives for the compaction handoff.
    if (this.postToolAnswerBaselineText === state.currentText && !state.stoppedForCompaction) {
      this.candidate = undefined;
      if (!chatGptTurnIsComplete(state)) {
        this.missingPostToolAnswerSince = undefined;
        return false;
      }
      this.missingPostToolAnswerSince ??= now;
      if (now - this.missingPostToolAnswerSince >= this.missingPostToolAnswerMs) {
        throw new Error("ChatGPT completed without producing a final answer after its last Codex tool call");
      }
      return false;
    }
    this.missingPostToolAnswerSince = undefined;
    // An intercepted response bound to its agent marker has no answer text to settle on when it
    // obeys and writes nothing (29.09); once generation stops, its empty answer settles too.
    const interceptedWithoutText = state.stoppedForCompaction === true
      && state.responsePresent
      && !state.running
      && state.currentText.length === 0;
    if (!interceptedWithoutText && !chatGptTurnIsComplete(state)) {
      this.candidate = undefined;
      return false;
    }
    if (this.candidate?.signature !== signature) {
      this.candidate = { signature, since: now };
      return false;
    }
    return now - this.candidate.since >= this.stableMs;
  }
}

/**
 * How long a tool batch waits for a fresh DOM boundary before it is released on the last read
 * text. A readable page acknowledges within a second; the MCP call behind the batch expires at 90
 * seconds, and the command itself still has to run inside that window.
 */
export const CHATGPT_TOOL_BOUNDARY_FALLBACK_MS = 10_000;

/**
 * 30.09: ChatGPT asked for a command while its page was too heavy to read (785k characters of
 * text; every DOM probe outlasted its budget). The batch waited for a boundary read that never
 * came, its MCP call hit the 90-second deadline, and the whole Codex task failed with "ChatGPT
 * stopped responding". The observation loop cannot fix this from inside, because it is the thing
 * that is stuck, so an independent timer releases a batch the loop has not acknowledged in time.
 *
 * Returns the function that stops the watch.
 */
export function watchChatGptToolBoundary(
  progress: ChatGptTurnProgressReader,
  tracker: ChatGptCompletionTracker,
  traceId: string,
  delayMs = CHATGPT_TOOL_BOUNDARY_FALLBACK_MS,
): () => void {
  const stopped = new AbortController();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const release = async (revision: number): Promise<void> => {
    // 30.09: a batch the page loop observed first is overtaken by the next one before its timer
    // fires; that timer has nothing left to release.
    if (stopped.signal.aborted || !tracker.awaitsToolBatch(revision)) return;
    tracker.observeToolBatchFromLastRead(revision);
    console.warn(
      `[chatgpt-web] browser turn ${traceId} released tool batch ${revision} on its last read answer`
      + ` after ${delayMs}ms without a fresh DOM boundary`,
    );
    await progress.acknowledgeToolBatch(revision);
  };
  let armedRevision = 0;
  const arm = (revision: number): void => {
    if (revision <= armedRevision) return;
    armedRevision = revision;
    const timer = setTimeout(() => {
      timers.delete(timer);
      void release(revision).catch(error => {
        console.warn(
          `[chatgpt-web] browser turn ${traceId} could not release tool batch ${revision}:`
          + ` ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }, delayMs);
    timers.add(timer);
  };
  void (async () => {
    let snapshot = progress.snapshot();
    for (;;) {
      arm(snapshot.lastToolBatchRevision);
      snapshot = await progress.waitForChange(snapshot.revision, stopped.signal);
    }
  })().catch(() => {});
  return () => {
    stopped.abort();
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
  };
}

export class ChatGptTurnDomHealthTracker {
  private sawResponse = false;
  private missingResponseSince?: number;
  private emptyCompletionSince?: number;
  private missingCompletionAction?: { text: string; since: number };

  constructor(
    private readonly missingResponseMs = CHATGPT_RESPONSE_DOM_GRACE_MS,
    private readonly emptyCompletionMs = CHATGPT_EMPTY_RESPONSE_GRACE_MS,
    private readonly missingCompletionActionMs = CHATGPT_COMPLETION_ACTION_GRACE_MS,
  ) {}

  /**
   * Clears only the missing-response window, leaving `sawResponse` history intact.
   *
   * Callers use this when proven external progress suspends DOM health checks: the suspended
   * stretch must not be charged against the grace period, or the first observation after it
   * resumes would fail instantly against a timestamp recorded long before.
   */
  clearMissingResponse(): void {
    this.missingResponseSince = undefined;
  }

  update(state: {
    responsePresent: boolean;
    running: boolean;
    currentText: string;
    completionActionVisible: boolean;
    externalProgressLive?: boolean;
  }, now = Date.now()): string | undefined {
    if (state.responsePresent) this.sawResponse = true;
    if (state.externalProgressLive || state.running) {
      // Every conclusion below asserts that ChatGPT stopped producing this turn. A tool call that
      // is still completing or a visible Stop control disproves that, whatever response content
      // the renderer currently exposes. Start a fresh grace period once generation stops
      // (upstream 6.1.3).
      this.missingResponseSince = undefined;
      this.emptyCompletionSince = undefined;
      this.missingCompletionAction = undefined;
      return undefined;
    }
    if (state.responsePresent) {
      this.missingResponseSince = undefined;
    } else {
      this.missingResponseSince ??= now;
      if (now - this.missingResponseSince >= this.missingResponseMs) {
        return this.sawResponse
          ? "ChatGPT response DOM disappeared while the browser turn was active"
          : "ChatGPT did not create a response DOM after the message was sent";
      }
    }

    const emptyCompletion = state.responsePresent
      && !state.running
      && state.currentText.length === 0
      && state.completionActionVisible;
    if (!emptyCompletion) {
      this.emptyCompletionSince = undefined;
    } else {
      this.emptyCompletionSince ??= now;
      if (now - this.emptyCompletionSince >= this.emptyCompletionMs) {
        return "ChatGPT browser turn completed without a final answer";
      }
    }

    const missingCompletionAction = state.responsePresent
      && !state.running
      && state.currentText.length > 0
      && !state.completionActionVisible;
    if (!missingCompletionAction) {
      this.missingCompletionAction = undefined;
    } else if (this.missingCompletionAction?.text !== state.currentText) {
      this.missingCompletionAction = { text: state.currentText, since: now };
    } else if (now - this.missingCompletionAction.since >= this.missingCompletionActionMs) {
      return "ChatGPT stopped generating but did not expose its completed-turn action; the ChatGPT DOM may have changed";
    }
    return undefined;
  }
}

/**
 * Consecutive internal observation faults tolerated before a turn is abandoned.
 *
 * An internal observation fault is not evidence that the upstream turn failed. The loop
 * re-observes within a consecutive budget; any successful observation resets that budget, and
 * exhausting it fails closed with the original fault as the cause.
 */
export const MAX_CHATGPT_INTERNAL_OBSERVATION_FAULTS = 8;

/**
 * How stale recorded MCP progress may be and still suppress DOM health checks.
 *
 * An outstanding tool call reports liveness regardless of age, so a call that never returns would
 * otherwise hold a turn open forever — turns carry no deadline unless a caller supplies one. This
 * bounds the silence since the last recorded activity rather than the turn's total duration, so a
 * long turn that keeps calling tools is never penalised for taking a long time.
 */
export const CHATGPT_EXTERNAL_PROGRESS_STALL_CEILING_MS = 10 * 60_000;

/** Tolerated clock difference between the recording daemon and the observing helper process. */
export const CHATGPT_EXTERNAL_PROGRESS_CLOCK_SKEW_MS = 5_000;

/**
 * Ends a browser turn that stopped making progress without reaching any terminal DOM verdict.
 *
 * `ChatGptTurnDomHealthTracker` only concludes once ChatGPT stops running. A response that keeps its
 * stop control visible, or keeps re-rendering while nothing new arrives, never satisfies it, and a
 * turn without an explicit deadline then waits forever: on 15.09.2026 a turn stayed open for hours
 * after its last tool result while Codex received nothing. Progress is new Markdown, a new visible
 * trace, or newer broker activity; a broker timestamp from the future is not evidence.
 */
export class ChatGptTurnProgressWatchdog {
  private lastProgressAt: number;
  private lastExternalProgressAt?: number;

  constructor(
    startedAt: number,
    private readonly limitMs = CHATGPT_TURN_NO_PROGRESS_MS,
  ) {
    this.lastProgressAt = startedAt;
  }

  update(
    state: { contentProgress: boolean; externalLastProgressAt?: number },
    now = Date.now(),
  ): string | undefined {
    if (state.contentProgress) this.lastProgressAt = now;
    const external = state.externalLastProgressAt;
    if (external !== undefined && external !== this.lastExternalProgressAt) {
      this.lastExternalProgressAt = external;
      if (external <= now + CHATGPT_EXTERNAL_PROGRESS_CLOCK_SKEW_MS) {
        this.lastProgressAt = Math.max(this.lastProgressAt, Math.min(external, now));
      }
    }
    const idleMs = now - this.lastProgressAt;
    if (idleMs < this.limitMs) return undefined;
    return `ChatGPT browser turn made no progress for ${Math.round(idleMs / 1_000)}s`
      + " (no new text, trace or tool activity); ending it instead of waiting indefinitely";
  }
}

/** Proven MCP activity, additionally required to be recent enough to still be evidence. */
export function chatGptExternalProgressSuppressesDomHealth(
  snapshot: ChatGptExternalTurnProgressSnapshot | undefined,
  now: number,
): boolean {
  if (!chatGptExternalProgressIsLive(snapshot, now, CHATGPT_RESPONSE_DOM_GRACE_MS)) return false;
  const lastProgressAt = snapshot?.lastProgressAt;
  if (lastProgressAt === undefined) return false;
  const age = now - lastProgressAt;
  // A timestamp from the future would keep `age` below the ceiling forever. Recorded activity can
  // only precede the observation, so anything meaningfully ahead of now is not evidence at all.
  return age >= -CHATGPT_EXTERNAL_PROGRESS_CLOCK_SKEW_MS
    && age < CHATGPT_EXTERNAL_PROGRESS_STALL_CEILING_MS;
}

export interface ChatGptVisibleTraceBlock {
  kind: "answer" | "commentary" | "status";
  text: string;
  key?: string;
  complete?: boolean;
  uiControl?: boolean;
}

export interface ChatGptVisibleTraceEvent {
  kind: "reasoning" | "commentary";
  text: string;
  continuation?: boolean;
}

interface ChatGptResponseDomSnapshot {
  responsePresent: boolean;
  visibleText: string;
  fullHtml: string;
  markdownSegments: ChatGptMarkdownSegment[];
  completionActionVisible: boolean;
  stoppedThinkingVisible: boolean;
  traceBlocks: ChatGptVisibleTraceBlock[];
}

interface ChatGptResponseDomCache {
  key?: string;
  snapshot?: ChatGptResponseDomSnapshot;
  fullScans?: number;
  cacheHits?: number;
  /** Budget for the next response read; see nextChatGptResponseReadTimeoutMs. */
  readTimeoutMs?: number;
}

const absentResponseDomSnapshot = (): ChatGptResponseDomSnapshot => ({
  responsePresent: false,
  visibleText: "",
  fullHtml: "",
  markdownSegments: [],
  completionActionVisible: false,
  stoppedThinkingVisible: false,
  traceBlocks: [],
});

/** Convert the public ChatGPT turn DOM into append-only Codex reasoning summaries. */
export class ChatGptVisibleTraceTracker {
  private readonly emittedTrace = new Map<string, string>();
  private readonly traceCandidates = new Map<string, { text: string; changedAt: number }>();

  constructor(private readonly traceStabilityMs = 250) {}

  observe(blocks: ChatGptVisibleTraceBlock[], completionActionVisible: boolean, now = Date.now()): ChatGptVisibleTraceEvent[] {
    const output: ChatGptVisibleTraceEvent[] = [];
    let statusSlot = 0;
    let commentarySlot = 0;
    for (const block of blocks) {
      // Final-answer roots are carried by ChatGptMarkdownBuffer. Commentary roots are identified
      // structurally by responseDomSnapshot before they reach this tracker.
      if (block.kind === "answer") continue;
      const index = block.kind === "status" ? statusSlot++ : commentarySlot++;
      const slot = block.key ? `${block.kind}:${block.key}` : `${block.kind}:${index}`;
      const stripped = block.text
        .replace(/\r\n/g, "\n")
        .split("\n")
        .map(line => line.replace(/[\t ]+/g, " ").trim())
        .join("\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
      const text = block.kind === "status" ? stripped.replace(/\s+/g, " ") : stripped;
      if (!text) continue;
      let candidate = this.traceCandidates.get(slot);
      if (!candidate || candidate.text !== text) {
        candidate = { text, changedAt: now };
        this.traceCandidates.set(slot, candidate);
        if (!completionActionVisible && this.traceStabilityMs > 0) continue;
      }
      // A commentary Markdown root remains mutable until ChatGPT appends the next reasoning item.
      // Emitting it earlier lets a tool-status boundary split one semantic paragraph into multiple
      // Codex messages. The next anchored item (or final completion evidence) is the stable boundary.
      if (block.kind === "commentary" && block.complete === false && !completionActionVisible) continue;
      if (!completionActionVisible && now - candidate.changedAt < this.traceStabilityMs) continue;

      const previous = this.emittedTrace.get(slot);
      if (previous === text) continue;
      this.emittedTrace.set(slot, text);
      const kind = block.kind === "commentary" ? "commentary" : "reasoning";

      if (previous && text.startsWith(previous)) {
        output.push({ kind, text: text.slice(previous.length), continuation: true });
      } else {
        output.push({ kind, text });
      }
    }
    return output;
  }
}

export function isChatGptTraceControl(block: ChatGptVisibleTraceBlock): boolean {
  if (block.kind !== "status") return false;
  const text = block.text.replace(/\s+/g, " ").trim();
  return block.uiControl === true || text === "Answer now" || text === "Thinking";
}

export function stripChatGptTraceControlSuffix(block: ChatGptVisibleTraceBlock): ChatGptVisibleTraceBlock {
  if (block.kind !== "status") return block;
  const text = block.text.replace(/(?:^|\s)Answer now\s*$/, "").trimEnd();
  return text === block.text ? block : { ...block, text };
}

export function redactChatGptUiDiagnostic(value: string): string {
  return value
    .replace(/<codex_context_json>[\s\S]*?<\/codex_context_json>/gi, "<codex_context_json>[redacted]</codex_context_json>")
    .replace(/\b(turn|binding|call)_[A-Za-z0-9_-]{12,}\b/g, "$1_[redacted]");
}

const CHATGPT_DIAGNOSTIC_SAFE_STRING_KEYS = new Set([
  "tag",
  "role",
  "ariaExpanded",
  "ariaChecked",
  "dataState",
  "dataHighlighted",
  "origin",
]);

/** Defense in depth: persisted browser traces contain structure, never rendered UI text. */
export function sanitizeChatGptBrowserDiagnosticState(value: unknown): unknown {
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) return value.map(sanitizeChatGptBrowserDiagnosticState);
  if (!value || typeof value !== "object") return undefined;
  return Object.fromEntries(Object.entries(value).flatMap(([key, candidate]) => {
    if (typeof candidate === "string") {
      return CHATGPT_DIAGNOSTIC_SAFE_STRING_KEYS.has(key) && candidate.length <= 200
        ? [[key, candidate]]
        : [];
    }
    const sanitized = sanitizeChatGptBrowserDiagnosticState(candidate);
    return sanitized === undefined ? [] : [[key, sanitized]];
  }));
}

const CHATGPT_BROWSER_DIAGNOSTIC_TRACE_LIMIT = 10;

export function browserDiagnosticCheckpoint(value: string): string {
  const safe = value.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80);
  return safe || "checkpoint";
}

function privateDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  try { chmodSync(path, 0o700); } catch { /* Windows ACLs are managed by the installer. */ }
}

function pruneBrowserDiagnostics(root: string): void {
  const traces = readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && /^[A-Za-z0-9_-]{6,128}$/.test(entry.name))
    .map(entry => {
      const path = join(root, entry.name);
      return { path, modifiedAt: statSync(path).mtimeMs };
    })
    .sort((left, right) => right.modifiedAt - left.modifiedAt);
  for (const trace of traces.slice(CHATGPT_BROWSER_DIAGNOSTIC_TRACE_LIMIT)) {
    rmSync(trace.path, { recursive: true, force: true });
  }
}

class ChatGptBrowserDiagnostics {
  private readonly directory: string;
  private sequence = 0;
  private initialized = false;

  constructor(
    private readonly traceId: string,
    private readonly root: string,
    private readonly appName: string,
  ) {
    if (!/^[A-Za-z0-9_-]{6,128}$/.test(traceId)) {
      throw new Error("ChatGPT browser diagnostic trace id is invalid");
    }
    this.directory = join(this.root, `${traceId}-${randomUUID().slice(0, 8)}`);
  }

  async capture(page: Page, checkpoint: string, error?: unknown): Promise<void> {
    try {
      if (!this.initialized) {
        privateDirectory(this.root);
        privateDirectory(this.directory);
        pruneBrowserDiagnostics(this.root);
        this.initialized = true;
      }
      const sequence = String(++this.sequence).padStart(2, "0");
      const stem = `${sequence}-${browserDiagnosticCheckpoint(checkpoint)}`;
      const includeScreenshot = process.env.CODEX_CHATGPT_WEB_BROWSER_DIAGNOSTICS === "1";
      const [screenshotResult, stateResult] = await Promise.allSettled([
        includeScreenshot
          ? page.screenshot({ animations: "disabled", caret: "hide", timeout: 5_000, type: "png" })
          : Promise.resolve(undefined),
        withChatGptBrowserObservationTimeout(page.evaluate(({
          composerSelector,
          effortControlSelector,
          effortItemSelector,
          effortSliderContainerSelector,
          assistantTurnSelector,
          userTurnSelector,
          stopButtonSelector,
          completionActionSelector,
          appName,
        }) => {
          const rendered = (element: Element): boolean => {
            const candidate = element as HTMLElement;
            const style = getComputedStyle(candidate);
            return candidate.isConnected
              && style.display !== "none"
              && style.visibility !== "hidden"
              && style.opacity !== "0";
          };

          const rows = (selector: string, limit = 40) => [...document.querySelectorAll(selector)]
            .filter(rendered)
            .slice(-limit)
            .map(element => {
              const rect = element.getBoundingClientRect();
              return {
                tag: element.tagName.toLowerCase(),
                role: element.getAttribute("role"),
                ariaExpanded: element.getAttribute("aria-expanded"),
                ariaChecked: element.getAttribute("aria-checked"),
                dataState: element.getAttribute("data-state"),
                dataHighlighted: element.getAttribute("data-highlighted"),
                rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
                textChars: (element.textContent ?? "").length,
              };
            });
          const exactText = (element: Element, expected: string): boolean => (
            [element, ...element.querySelectorAll("*")].some(candidate => (
              candidate.children.length === 0
              && (candidate.textContent ?? "").replace(/\s+/g, " ").trim() === expected
            ))
          );
          const composers = [...document.querySelectorAll(composerSelector)].filter(rendered);
          const assistantTurns = [...document.querySelectorAll(assistantTurnSelector)].filter(rendered);
          const selectedConnectors = composers.flatMap(composer => (
            [...composer.querySelectorAll('[data-id^="plugin:"][data-keyword], [app-mention-display-name]')]
          ))
            .filter(rendered);
          const exactConnectorRows = [...document.querySelectorAll('.__menu-item[tabindex="0"], button[data-list-navigation-item="true"]')]
            .filter(element => {
              if (!rendered(element)) return false;
              if (element.matches('button[data-list-navigation-item="true"]')) {
                const content = element.querySelector('[data-menu-row-content="true"]');
                const leaf = content && [content, ...Array.from(content.querySelectorAll("*"))].find(candidate => (
                  candidate.children.length === 0 && (candidate.textContent ?? "").trim().length > 0
                ));
                return (leaf?.textContent ?? "").replace(/\s+/g, " ").trim() === appName;
              }
              return exactText(element, appName);
            });
          const currentUrl = new URL(location.href);
          const integerAttribute = (element: Element, name: string): number | null => {
            const raw = element.getAttribute(name);
            return raw !== null && /^-?\d+$/.test(raw) && Number.isSafeInteger(Number(raw))
              ? Number(raw) : null;
          };
          return {
            location: {
              origin: currentUrl.origin,
              pathSegments: currentUrl.pathname.split("/").filter(Boolean).length,
              temporaryChat: currentUrl.searchParams.has("temporary-chat"),
            },
            titleChars: document.title.length,
            documentComplete: document.readyState === "complete",
            viewport: { width: innerWidth, height: innerHeight },
            surfaceBound: typeof (globalThis as typeof globalThis & { __CODEX_WEB_GPT_SURFACE_ID__?: unknown })
              .__CODEX_WEB_GPT_SURFACE_ID__ === "string",
            // textContent avoids the synchronous layout forced by innerText on huge prompts.
            bodyTextChars: document.body?.textContent?.length ?? 0,
            composer: {
              visibleCount: composers.length,
              textChars: composers.map(element => (
                element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement
                  ? element.value : element.textContent ?? ""
              ).length),
              editors: composers.map(element => ({
                tag: element.tagName.toLowerCase(),
                contentEditable: (element as HTMLElement).isContentEditable,
                focused: element === document.activeElement,
                // Where a second editor lives, so the next one can be told apart (07.10).
                inForm: Boolean(element.closest("form")),
                formHasEffortControl: Boolean(element.closest("form")?.querySelector(effortControlSelector)),
                inUserTurn: Boolean(element.closest(userTurnSelector)),
                inAssistantTurn: Boolean(element.closest(assistantTurnSelector)),
              })),
              // When recognition fails, retain structure of the unmatched controls,
              // never their values, labels, HTML or other conversation contents.
              unrecognizedEditors: composers.length === 0
                ? [...document.querySelectorAll('textarea, [contenteditable="true"]')]
                  .filter(rendered).slice(0, 10).map(element => ({
                    tag: element.tagName.toLowerCase(),
                    role: element.getAttribute("role"),
                    attributes: Object.fromEntries([
                      "id", "data-testid", "data-lexical-editor", "data-composer-markdown",
                      "contenteditable", "placeholder", "autofocus", "disabled", "readonly",
                    ].map(name => [name, element.hasAttribute(name)])),
                    inForm: Boolean(element.closest("form")),
                    inComposerForm: Boolean(element.closest("form[data-chatgpt-composer]")),
                    focused: element === document.activeElement,
                  }))
                : [],
              selectedConnectorCount: selectedConnectors.length,
              exactSelectedConnectorCount: selectedConnectors.filter(
                element => (element.getAttribute("data-keyword") ?? element.getAttribute("app-mention-display-name")) === appName,
              ).length,
            },
            focus: {
              tag: document.activeElement?.tagName.toLowerCase() ?? null,
              role: document.activeElement?.getAttribute("role") ?? null,
              documentFocused: document.hasFocus(),
            },
            effortControls: rows(effortControlSelector, 10),
            effortItems: rows(effortItemSelector, 20),
            effortSliders: [...document.querySelectorAll(effortSliderContainerSelector)]
              .filter(rendered).slice(-10)
              .flatMap(container => [...container.querySelectorAll('[role="slider"]')])
              .map(element => ({
                min: integerAttribute(element, "aria-valuemin"),
                max: integerAttribute(element, "aria-valuemax"),
                value: integerAttribute(element, "aria-valuenow"),
              })),
            menus: rows('[role="menu"], [role="listbox"], [data-testid="composer-intelligence-picker-content"]', 20),
            connectorRows: exactConnectorRows.slice(-20).map(element => {
              const rect = element.getBoundingClientRect();
              return {
                tag: element.tagName.toLowerCase(),
                role: element.getAttribute("role"),
                dataState: element.getAttribute("data-state"),
                dataHighlighted: element.getAttribute("data-highlighted"),
                rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
                textChars: (element.textContent ?? "").length,
              };
            }),
            overlays: rows('[role="dialog"], [role="alert"], [role="status"]', 30),
            turns: {
              user: document.querySelectorAll(userTurnSelector).length,
              stopButtonCount: [...document.querySelectorAll(stopButtonSelector)].filter(rendered).length,
              assistant: assistantTurns.map(element => ({
                textChars: (element.textContent ?? "").length,
                htmlChars: (element as HTMLElement).innerHTML.length,
                markdownCount: element.querySelectorAll(".markdown").length,
                streamingStatusCount: element.querySelectorAll("[data-streaming-response-status]").length,
                completionActionCount: (element.closest("[data-turn-key]") ?? element)
                  .querySelectorAll(completionActionSelector).length,
                renderedCompletionActionCount: [...(element.closest("[data-turn-key]") ?? element)
                  .querySelectorAll(completionActionSelector)].filter(rendered).length,
              })),
            },
          };
        }, {
          composerSelector: CHATGPT_COMPOSER_SELECTOR,
          effortControlSelector: CHATGPT_EFFORT_CONTROL_SELECTOR,
          effortItemSelector: CHATGPT_EFFORT_ITEM_SELECTOR,
          effortSliderContainerSelector: CHATGPT_EFFORT_SLIDER_CONTAINER_SELECTOR,
          assistantTurnSelector: CHATGPT_ASSISTANT_TURN_SELECTOR,
          userTurnSelector: CHATGPT_USER_TURN_SELECTOR,
          stopButtonSelector: CHATGPT_STOP_BUTTON_SELECTOR,
          completionActionSelector: CHATGPT_COMPLETION_ACTION_SELECTOR,
          appName: this.appName,
        })),
      ]);
      const capturedAt = new Date().toISOString();
      if (screenshotResult.status === "fulfilled" && screenshotResult.value) {
        atomicWriteFile(join(this.directory, `${stem}.png`), screenshotResult.value);
      }
      const captureErrors = Object.fromEntries([
        ...(screenshotResult.status === "rejected" ? [[
          "screenshot",
          redactChatGptUiDiagnostic(
            screenshotResult.reason instanceof Error ? screenshotResult.reason.message : String(screenshotResult.reason),
          ),
        ]] : []),
        ...(stateResult.status === "rejected" ? [[
          "state",
          redactChatGptUiDiagnostic(
            stateResult.reason instanceof Error ? stateResult.reason.message : String(stateResult.reason),
          ),
        ]] : []),
      ]);
      atomicWriteFile(join(this.directory, `${stem}.json`), `${JSON.stringify({
        version: 2,
        capturedAt,
        traceId: this.traceId,
        checkpoint,
        ...(error !== undefined ? {
          error: redactChatGptUiDiagnostic(error instanceof Error ? error.message : String(error)),
        } : {}),
        ...(stateResult.status === "fulfilled"
          ? { state: sanitizeChatGptBrowserDiagnosticState(stateResult.value) }
          : {}),
        ...(Object.keys(captureErrors).length > 0 ? { captureErrors } : {}),
      }, null, 2)}\n`);
      if (Object.keys(captureErrors).length > 0) {
        console.warn(
          `[chatgpt-web] browser diagnostic partial capture trace=${this.traceId}`
          + ` checkpoint=${stem} failures=${Object.keys(captureErrors).join(",")}`,
        );
      }
      console.info(`[chatgpt-web] browser diagnostic trace=${this.traceId} checkpoint=${stem} path=${this.directory}`);
    } catch (captureError) {
      console.warn(
        `[chatgpt-web] browser diagnostic capture failed trace=${this.traceId}`
        + ` checkpoint=${browserDiagnosticCheckpoint(checkpoint)}:`
        + ` ${captureError instanceof Error ? captureError.message : String(captureError)}`,
      );
    }
  }
}

export function resolveBrowserConfig(provider: CodexProviderConfig): ResolvedBrowserConfig {
  const configured = provider.chatgptWeb ?? {};
  const appName = configured.appName?.trim() || CHATGPT_CONNECTOR_NAME;
  const browserHost = configured.browserHost ?? "managed-chrome";
  const browserHostDescriptorPath = configured.browserHostDescriptorPath?.trim();
  const browserHelperScriptPath = configured.browserHelperScriptPath?.trim();
  const browserDiagnosticsPath = resolve(expandUserPath(
    configured.browserDiagnosticsPath?.trim() || join(getConfigDir(), "diagnostics", "browser-turns"),
  ));
  const turnTimeoutMs = configured.turnTimeoutMs;
  if (browserHost === "launcher" && !browserHostDescriptorPath) {
    throw new Error("Launcher browser host requires chatgptWeb.browserHostDescriptorPath");
  }
  if (browserHelperScriptPath && browserHost !== "launcher") {
    throw new Error("Explicit browser helper script requires a launcher host");
  }
  const resolvedBrowserHelperScriptPath = browserHelperScriptPath
    ? resolve(expandUserPath(browserHelperScriptPath))
    : undefined;
  if (resolvedBrowserHelperScriptPath && !existsSync(resolvedBrowserHelperScriptPath)) {
    throw new Error(`Explicit browser helper script does not exist: ${resolvedBrowserHelperScriptPath}`);
  }
  if (turnTimeoutMs !== undefined
    && (!Number.isFinite(turnTimeoutMs) || turnTimeoutMs <= 0)) {
    throw new Error("ChatGPT Web turnTimeoutMs must be a positive finite number");
  }
  if (isLegacyChatGptConnectorName(appName)) {
    throw new Error(legacyChatGptConnectorMigrationMessage(appName));
  }
  return {
    appName,
    browserHost,
    ...(browserHostDescriptorPath ? { browserHostDescriptorPath: resolve(expandUserPath(browserHostDescriptorPath)) } : {}),
    ...(resolvedBrowserHelperScriptPath ? { browserHelperScriptPath: resolvedBrowserHelperScriptPath } : {}),
    browserDiagnosticsPath,
    storageStatePath: resolve(expandUserPath(configured.storageStatePath?.trim() || join(getConfigDir(), "browser", "storage-state.json"))),
    chromeExecutablePath: resolve(expandUserPath(configured.chromeExecutablePath?.trim() || defaultChromeExecutable())),
    ...(turnTimeoutMs !== undefined ? { turnTimeoutMs } : {}),
    headed: configured.headed !== false,
    autoApproveToolCalls: configured.autoApproveToolCalls === true,
    temporaryChats: configured.temporaryChats === true,
  };
}

const imageExtensions = new Map([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/gif", "gif"],
  ["image/webp", "webp"],
]);

export function chatGptImageFilePayloads(images: ChatGptWebPromptImage[]): Array<{ name: string; mimeType: string; buffer: Buffer }> {
  if (images.length > CHATGPT_MAX_INPUT_IMAGES) {
    throw new Error(`ChatGPT web accepts at most ${CHATGPT_MAX_INPUT_IMAGES} input images per Codex turn`);
  }
  let totalBytes = 0;
  return images.map(image => {
    const parsed = parseDataUrl(image.imageUrl);
    if (!parsed) throw new Error(`ChatGPT web input image ${image.ref} must be an inline base64 data URL`);
    const extension = imageExtensions.get(parsed.mediaType.toLowerCase());
    if (!extension) throw new Error(`ChatGPT web input image ${image.ref} has unsupported media type: ${parsed.mediaType}`);
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(parsed.base64) || parsed.base64.length % 4 !== 0) {
      throw new Error(`ChatGPT web input image ${image.ref} contains invalid base64 data`);
    }
    const buffer = Buffer.from(parsed.base64, "base64");
    if (buffer.length === 0) throw new Error(`ChatGPT web input image ${image.ref} is empty`);
    if (buffer.length > 20_000_000) throw new Error(`ChatGPT web input image ${image.ref} exceeds 20 MB`);
    totalBytes += buffer.length;
    if (totalBytes > 50_000_000) throw new Error("ChatGPT web input images exceed the 50 MB per-turn limit");
    return { name: `${image.ref}.${extension}`, mimeType: parsed.mediaType.toLowerCase(), buffer };
  });
}

function assertChatGptPromptAttachments(prompt: CompiledChatGptWebPrompt): void {
  if (prompt.images.length + (prompt.skillFiles?.length ?? 0) > CHATGPT_MAX_INPUT_IMAGES) {
    throw new ChatGptWebAdapterError(
      "Selected skills and images exceed ChatGPT's 10 attachments per message; disable Skills as files or reduce attachments.",
      { status: 400, errorType: "invalid_request_error", code: "too_many_attachments", retryable: false },
    );
  }
  validateSkillFiles(prompt.skillFiles);
  // The upload check finds each attachment by its name, so two files with one name cannot both be
  // proven; say so here instead of as an unexplained rejection after the upload.
  const names = [
    ...prompt.images.map(image => image.ref),
    ...(prompt.skillFiles ?? []).map(file => file.name),
  ];
  const repeated = names.find((name, index) => names.indexOf(name) !== index);
  if (repeated !== undefined) {
    throw new Error(`ChatGPT web attachments need unique names; ${repeated} appears more than once`);
  }
}

export function chatGptPromptFilePayloads(
  prompt: CompiledChatGptWebPrompt,
): Array<{ name: string; mimeType: string; buffer: Buffer }> {
  assertChatGptPromptAttachments(prompt);
  const skillFiles = prompt.skillFiles ?? [];
  const files = [
    ...chatGptImageFilePayloads(prompt.images),
    ...skillFiles.map(file => ({
      name: file.name,
      mimeType: "text/plain",
      buffer: Buffer.from(file.text, "utf8"),
    })),
  ];
  if (files.reduce((sum, file) => sum + file.buffer.length, 0) > 50_000_000) {
    throw new Error("ChatGPT web attachments exceed the 50 MB per-turn limit");
  }
  return files;
}

/**
 * Insert `value` at the caret of an already-resolved ChatGPT composer, returning whether the edit
 * was applied. Runs inside the page, so it may reference only globals and its two arguments.
 *
 * Effort selection closes a menu immediately before a staged part is attached, and focus is still
 * settling when this runs: the composer can be the active element while the caret has not yet been
 * placed inside it, or focus can still be on the menu that just closed. Reading that as a rejected
 * edit failed whole turns roughly a tenth of a second after the effort menu closed, so the caret is
 * placed explicitly instead of assumed. An existing collapsed caret inside the composer is left
 * exactly where the user put it; only a missing or foreign one is replaced, and always with a
 * position inside this composer, so an insert can never land in another element.
 */
/** Runs in the page: the composer's document text, without pills and decorative widgets. */
export function composerPromptText(element: HTMLElement): string {
  const clone = element.cloneNode(true) as HTMLElement;
  // ChatGPT renders a Google Drive URL as a rich link whose decorative icon widget carries an
  // inline <style>. The widget is not document text and is not sent, but its CSS reached
  // textContent: each Drive link added ~593 characters and failed long turns as a prompt
  // mismatch (28.11, expected 77315 vs observed 78501 for two links). The URL text remains.
  clone.querySelectorAll(
    '[data-id^="plugin:"][data-keyword], [app-mention-display-name], [data-inline-selection-pill-cursor-target], .ProseMirror-widget, [data-inline-url-icon], style, script, svg',
  )
    .forEach(part => part.remove());
  return [...clone.childNodes]
    .map(child => child.textContent ?? "")
    .join("\n")
    .trimStart();
}

export function insertPlainTextIntoComposer(element: HTMLElement, value: string): boolean {
  if (document.activeElement !== element) element.focus();
  if (document.activeElement !== element) return false;
  const selection = window.getSelection();
  if (!selection) return false;
  const alreadyPlaced = selection.isCollapsed
    && selection.anchorNode !== null
    && element.contains(selection.anchorNode);
  if (!alreadyPlaced) {
    const range = document.createRange();
    range.selectNodeContents(element);
    range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);
  }
  if (
    !selection.isCollapsed
    || !selection.anchorNode
    || !element.contains(selection.anchorNode)
  ) {
    return false;
  }
  return document.execCommand("insertText", false, value);
}

export class ChatGptBrowserWorker {
  static forProvider(provider: CodexProviderConfig): ChatGptBrowserWorker {
    const config = resolveBrowserConfig(provider);
    const key = JSON.stringify(config);
    let worker = workers.get(key);
    if (!worker) {
      worker = new ChatGptBrowserWorker(config);
      workers.set(key, worker);
    }
    return worker;
  }

  private browser?: Browser;
  private context?: BrowserContext;
  private page?: Page;
  private managedBrowserReady?: Promise<{ browser: Browser; context: BrowserContext }>;
  private launcherHelper?: LauncherBrowserHelperClient;
  private maintenanceTail: Promise<void> = Promise.resolve();
  private readonly activeRuns = new Map<string, Promise<string>>();
  private readonly reactionTimings = new Map<string, { startedAt: number; stages: Map<string, number> }>();
  private readonly personalizationProofCache = new ChatGptPersonalizationProofCache();
  /** The launcher surface a Page belongs to; a surface outlives the per-turn CDP connection. */
  private readonly launcherSurfaceByPage = new WeakMap<Page, string>();
  /** Launcher turns whose leased page was acquired; a turn that fails before this left its conversation untouched. */
  private readonly acquiredLauncherPages = new Set<string>();
  /** Launcher turns that started sending a message into their conversation. */
  private readonly launcherSendStarted = new Set<string>();
  /** Superseded launcher turns whose response was stopped and whose generation provably ended. */
  private readonly cleanlyStoppedLauncherTurns = new Set<string>();

  private proofKey(page: Page): Page | string {
    return this.launcherSurfaceByPage?.get(page) ?? page;
  }

  /**
   * A resumed turn sends only what is new, so it must land in the conversation that holds the rest.
   * 28.09 probe: a reloaded Temporary Chat opens as an empty new chat (its /c/<id> address falls
   * back to /), and the bridge then sent the delta there as if nothing had happened: the model
   * answered without any of the earlier conversation. Checked when the turn starts and again just
   * before the first submission, because the recovery paths of this turn may reload the page.
   */
  private async assertRetainedConversation(
    page: Page,
    turn: Pick<BrowserTurn, "traceId" | "requireRetainedConversation">,
    moment: "before_turn" | "before_submission",
    expectedPath?: string,
    afterReload?: { renderWaitMs: number; signal?: AbortSignal },
  ): Promise<string> {
    const startedAt = Date.now();
    const deadline = startedAt + (afterReload?.renderWaitMs ?? 0);
    let path: string;
    let assistantTurns: number;
    let moved: boolean;
    for (;;) {
      path = new URL(page.url()).pathname;
      assistantTurns = await withBrowserTurnAbort(
        withChatGptBrowserObservationTimeout(page.locator(CHATGPT_RETAINED_CONVERSATION_EVIDENCE_SELECTOR).count()),
        afterReload?.signal,
      );
      moved = expectedPath !== undefined && path !== expectedPath;
      if (!moved && assistantTurns > 0) {
        if (afterReload) {
          console.info(
            `[chatgpt-web] browser turn ${turn.traceId} retained conversation rendered ${Date.now() - startedAt}ms after its composer`,
          );
        }
        return path;
      }
      // Only a reloaded page that is still on its conversation is given time to draw it.
      if (moved || Date.now() >= deadline) break;
      await withBrowserTurnAbort(
        new Promise(resolveSleep => setTimeout(resolveSleep, CHATGPT_RETAINED_CONVERSATION_POLL_MS)),
        afterReload?.signal,
      );
    }
    console.warn(
      `[chatgpt-web] browser turn ${turn.traceId} retained conversation lost ${moment}`
      + ` page=${path.startsWith("/c/") ? "/c/<id>" : path} moved=${moved} assistantTurns=${assistantTurns}`
      + (afterReload ? ` waitedMs=${Date.now() - startedAt}` : ""),
    );
    // Follow-ups and compaction handoffs exist only inside the retained conversation, and their
    // callers already treat this code as "fall back" (fresh compaction, best-effort follow-up).
    if (turn.requireRetainedConversation) throw chatGptRetainedConversationUnavailableError();
    throw chatGptRetainedConversationLostError(moment);
  }

  private constructor(private readonly config: ResolvedBrowserConfig) {}

  /**
   * Lexical/contenteditable may preserve runs of ASCII spaces by exposing some of them as NBSP
   * through DOM textContent. Treat that DOM-only representation as equivalent only when the
   * expected U+0020 belongs to a multi-space run. Single spaces, tabs, newlines, intentional
   * expected NBSP characters, and every other mutation remain exact and fail closed.
   */
  private promptCodeUnitEquivalent(
    expected: string,
    observed: string,
    index: number,
  ): boolean {
    const expectedUnit = expected[index];
    const observedUnit = observed[index];

    if (expectedUnit === observedUnit) return true;
    if (expectedUnit !== " " || observedUnit !== "\u00A0") return false;

    return expected[index - 1] === " " || expected[index + 1] === " ";
  }

  private promptTextEquivalent(
    expected: string,
    observed: string,
  ): boolean {
    if (expected.length !== observed.length) return false;

    for (let index = 0; index < expected.length; index += 1) {
      if (!this.promptCodeUnitEquivalent(expected, observed, index)) {
        return false;
      }
    }

    return true;
  }

  private promptEquivalentPrefixLength(
    expected: string,
    observed: string,
  ): number {
    const length = Math.min(expected.length, observed.length);

    let index = 0;
    while (
      index < length
      && this.promptCodeUnitEquivalent(expected, observed, index)
    ) {
      index += 1;
    }

    return index;
  }

  run(turn: BrowserTurn): Promise<string> {
    if (this.activeRuns.has(turn.traceId)) {
      return Promise.reject(new Error(`Duplicate ChatGPT web browser turn: ${turn.traceId}`));
    }
    if (this.activeRuns.size >= MAX_CHATGPT_BROWSER_TABS) {
      return Promise.reject(new Error(
        `ChatGPT Web supports at most ${MAX_CHATGPT_BROWSER_TABS} simultaneous browser turns; close or finish a browser tab before starting another`,
      ));
    }
    const useHelper = this.config.browserHost === "launcher" && process.env.CODEX_CHATGPT_WEB_BROWSER_HELPER_PROCESS !== "1";
    if (useHelper) {
      this.launcherHelper ??= new LauncherBrowserHelperClient(this.config);
    }
    const run = Promise.resolve().then(() => useHelper ? this.launcherHelper!.run(turn) : this.runExclusive(turn));
    this.activeRuns.set(turn.traceId, run);
    void run.finally(() => {
      if (this.activeRuns.get(turn.traceId) === run) this.activeRuns.delete(turn.traceId);
    }).catch(() => {});
    return run;
  }

  verifyConnector(traceId = `verify_${randomUUID().replaceAll("-", "")}`): Promise<string> {
    if (!/^[A-Za-z0-9_-]{6,128}$/.test(traceId)) {
      return Promise.reject(new Error("ChatGPT connector verification trace id is invalid"));
    }
    return this.enqueueMaintenance("connector verification", () => this.verifyConnectorExclusive(traceId));
  }

  inspectSession(detectCapabilities: boolean): Promise<{
    authenticated: true;
    temporary: true;
    url: string;
    solAvailable?: boolean;
    extraHighAvailable?: boolean;
    proAvailable?: boolean;
  }> {
    return this.enqueueMaintenance("session inspection", () => this.inspectSessionExclusive(detectCapabilities));
  }

  smokeTest(abortSignal?: AbortSignal): Promise<{ effort: string; response: string }> {
    return this.enqueueMaintenance("smoke test", () => this.smokeTestExclusive(abortSignal));
  }

  private enqueueMaintenance<T>(name: string, action: () => Promise<T>): Promise<T> {
    const operation = this.maintenanceTail.then(() => {
      if (this.activeRuns.size > 0) {
        throw new Error(`ChatGPT ${name} requires all browser turns to finish`);
      }
      return action();
    });
    this.maintenanceTail = operation.then(() => undefined, () => undefined);
    return operation;
  }

  async close(): Promise<void> {
    if (this.launcherHelper) {
      const helper = this.launcherHelper;
      this.launcherHelper = undefined;
      await helper.close();
    }
    await Promise.allSettled([...this.activeRuns.values()]);
    await this.maintenanceTail;
    const browser = this.browser;
    this.browser = undefined;
    this.context = undefined;
    this.page = undefined;
    this.managedBrowserReady = undefined;
    // For connectOverCDP, Playwright implements Browser.close as a transport disconnect; it does
    // not close the launcher-owned Electron process. Always release that connection and its
    // artifact directory instead of leaking one per timeout/helper lifecycle.
    if (browser) await browser.close();
  }

  private async runStage<T>(
    traceId: string,
    stage: string,
    timeoutMs: number,
    action: (abortSignal: AbortSignal) => Promise<T>,
    suspensionClock: Pick<ChatGptSuspensionClock, "suspendedMs"> = chatGptSuspensionClock,
    awaitAbortedActionSettlement = false,
  ): Promise<T> {
    // The contract tests invoke this with a synthetic `this`, so nothing here may assume config.
    const heavyDescriptorPath = this.config?.browserHost === "launcher" && isHeavyChatGptStage(stage)
      ? this.config.browserHostDescriptorPath
      : undefined;
    if (heavyDescriptorPath) {
      await notifyLauncherTurn(heavyDescriptorPath, {
        phase: "heavy-acquire",
        traceId,
        helperPid: process.pid,
      });
    }
    chatGptSuspensionClock.start();
    const startedAt = performance.now();
    const suspendedAtStart = suspensionClock.suspendedMs();
    console.info(`[chatgpt-web] browser turn ${traceId} stage=${stage} started`);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stageTimedOut = false;
    let actionPromise: Promise<T> | undefined;
    try {
      const timeout = new Promise<never>((_, rejectTimeout) => {
        const fireOrRearm = () => {
          // A stage that spans a system sleep has not consumed its budget: the browser was as
          // frozen as this process, so slept time is refunded before the timer is re-armed.
          const suspendedMs = suspensionClock.suspendedMs() - suspendedAtStart;
          const remaining = remainingStageBudgetMs(timeoutMs, performance.now() - startedAt, suspendedMs);
          if (remaining > 0) {
            timer = setTimeout(fireOrRearm, remaining);
            return;
          }
          stageTimedOut = true;
          controller.abort();
          rejectTimeout(new ChatGptBrowserStageTimeoutError(stage));
        };
        timer = setTimeout(fireOrRearm, timeoutMs);
      });
      actionPromise = action(controller.signal);
      const value = await Promise.race([actionPromise, timeout]);
      const durationMs = performance.now() - startedAt;
      const timings = this.reactionTimings?.get(traceId);
      if (timings) timings.stages.set(stage, (timings.stages.get(stage) ?? 0) + durationMs);
      console.info(`[chatgpt-web] browser turn ${traceId} stage=${stage} completed durationMs=${Math.round(durationMs)}`);
      return value;
    } catch (error) {
      let surfacedError = error;
      if (stageTimedOut && awaitAbortedActionSettlement && actionPromise) {
        try {
          await actionPromise;
        } catch (settlementError) {
          if (settlementError instanceof ChatGptPersistentBrowserStateError) {
            surfacedError = settlementError;
          }
        }
      }
      console.error(`[chatgpt-web] browser turn ${traceId} stage=${stage} failed durationMs=${Math.round(performance.now() - startedAt)}: ${surfacedError instanceof Error ? surfacedError.message : String(surfacedError)}`);
      throw surfacedError;
    } finally {
      if (timer) clearTimeout(timer);
      if (heavyDescriptorPath) {
        // Releasing must never mask the stage's own outcome; the launcher also releases on turn end.
        await notifyLauncherTurn(heavyDescriptorPath, {
          phase: "heavy-release",
          traceId,
          helperPid: process.pid,
        }).catch(() => {});
      }
    }
  }

  private async ensurePage(): Promise<Page> {
    if (this.page && !this.page.isClosed()) return this.page;
    if (this.config.browserHost === "launcher") {
      const connection = await connectLauncherBrowserHost(this.config.browserHostDescriptorPath!);
      this.browser = connection.browser;
      this.context = connection.context;
      this.page = connection.page;
      return this.page;
    }
    if (!existsSync(this.config.storageStatePath) || !existsSync(loginVerificationMarkerPath(this.config.storageStatePath))) {
      throw new Error(`ChatGPT web login state is missing: ${this.config.storageStatePath}`);
    }
    if (!existsSync(this.config.chromeExecutablePath)) {
      throw new Error(`Configured Chrome executable does not exist: ${this.config.chromeExecutablePath}`);
    }
    this.browser = await chromium.launch({
      executablePath: this.config.chromeExecutablePath,
      headless: !this.config.headed,
    });
    this.context = await this.browser.newContext({ storageState: this.config.storageStatePath });
    this.page = await this.context.newPage();
    return this.page;
  }

  private async ensureManagedBrowser(): Promise<{ browser: Browser; context: BrowserContext }> {
    if (this.managedBrowserReady) return this.managedBrowserReady;
    const opening = (async () => {
      if (!existsSync(this.config.storageStatePath) || !existsSync(loginVerificationMarkerPath(this.config.storageStatePath))) {
        throw new Error(`ChatGPT web login state is missing: ${this.config.storageStatePath}`);
      }
      if (!existsSync(this.config.chromeExecutablePath)) {
        throw new Error(`Configured Chrome executable does not exist: ${this.config.chromeExecutablePath}`);
      }
      const browser = await chromium.launch({
        executablePath: this.config.chromeExecutablePath,
        headless: !this.config.headed,
      });
      const context = await browser.newContext({ storageState: this.config.storageStatePath });
      this.browser = browser;
      this.context = context;
      return { browser, context };
    })();
    this.managedBrowserReady = opening;
    try {
      return await opening;
    } catch (error) {
      if (this.managedBrowserReady === opening) this.managedBrowserReady = undefined;
      throw error;
    }
  }

  /**
   * A Codex turn owns one isolated Temporary Chat document. Reusing the same
   * ChatGPT SPA page can retain the previous transcript and autocomplete DOM,
   * so an @app lookup may select stale UI from the preceding turn.
   */
  private async pageForNewTurn(): Promise<Page> {
    if (this.config.browserHost === "launcher") {
      throw new Error("Launcher turns require an explicitly leased browser surface");
    }
    const { context } = await this.ensureManagedBrowser();
    return await context.newPage();
  }

  private async selectModelAndEffort(
    page: Page,
    modelId: string,
    reasoning: string | undefined,
    capabilities: ChatGptWebCapabilities,
    captureDiagnostic?: (checkpoint: string) => Promise<void>,
  ): Promise<SelectedChatGptWebModelMode> {
    const mode = resolveChatGptWebModelMode(modelId, reasoning, capabilities);
    const composer = await this.activeComposer(page);
    const composerForm = composer.locator("xpath=ancestor::form[1]");
    const uiEffortIndex = mode.uiEffortIndex;
    if (uiEffortIndex === null) {
      await settleChatGptUi();
      await throwIfChatGptRateLimitDialog(page);
      const visibleControls = composerForm.locator(CHATGPT_EFFORT_CONTROL_SELECTOR).filter({ visible: true });
      if (await visibleControls.count() > 0) {
        throw chatGptModelControlUnavailableError(
          "ChatGPT Luna was selected from a Luna-only capability probe, but the account now exposes a model selector; rerun setup",
        );
      }
      // Enable Think during prompt attachment, after fresh connector selection. Ordinary Luna
      // still clears a previous Think selection here; retained Think is checked on every attach.
      if (!mode.thinkEnabled) await setChatGptThinkMode(composerForm, false, captureDiagnostic);
      return mode;
    }
    const currentEffort = composerForm.locator(CHATGPT_EFFORT_CONTROL_SELECTOR).last();
    const effortWaitAbort = new AbortController();
    try {
      const ready = await Promise.race([
        currentEffort.waitFor({ state: "visible", timeout: 70_000, signal: effortWaitAbort.signal }).then(() => "effort" as const),
        chatGptExpiredSessionAlert(page).waitFor({ state: "visible", timeout: 70_000, signal: effortWaitAbort.signal }).then(() => "session-expired" as const),
      ]);
      if (ready === "session-expired") await throwIfChatGptSessionFailureAlert(page);
    } catch (error) {
      if (error instanceof ChatGptWebAdapterError) throw error;
      await throwIfChatGptSessionFailureAlert(page);
      throw chatGptModelControlUnavailableError(
        "ChatGPT rendered the composer but its model/effort control did not become ready",
      );
    } finally {
      effortWaitAbort.abort();
    }
    await settleChatGptUi();
    await throwIfChatGptRateLimitDialog(page);
    // The closed trigger already names the active mode; unreadable/localized-unknown labels
    // still use the existing slider and its post-selection verification.
    if (await currentEffort.getAttribute("aria-expanded").catch(() => null) === "false") {
      const closedLabel = await currentEffort.innerText().catch(() => "");
      const closedEffort = await currentEffort.getAttribute("data-selected-reasoning-effort").catch(() => null);
      if (closedLabel.trim()
        && (selectedEffortAttributeMatches(closedEffort, uiEffortIndex) || selectedEffortMatches(closedLabel, uiEffortIndex))) {
        return {
          ...mode,
          selection: { url: page.url(), label: closedLabel.trim() },
        };
      }
    }
    await captureDiagnostic?.("effort-control-ready");
    await throwIfChatGptRateLimitDialog(page);
    const activation = await activateChatGptEffortMenu(page, currentEffort);
    if (activation.method === "pointerdown") {
      await captureDiagnostic?.("effort-menu-pointerdown-fallback");
    }
    await captureDiagnostic?.("effort-menu-open-requested");
    const effortSlider = activation.slider;
    const sliderContainer = activation.sliderContainer;
    const waitAbort = new AbortController();
    try {
      const ready = await Promise.race([
        sliderContainer.waitFor({ state: "visible", timeout: 70_000, signal: waitAbort.signal })
          .then(() => effortSlider.waitFor({ state: "attached", timeout: 70_000, signal: waitAbort.signal }))
          .then(() => "slider" as const),
        chatGptRateLimitDialog(page).waitFor({ state: "visible", timeout: 70_000, signal: waitAbort.signal }).then(() => "rate-limit" as const),
        chatGptExpiredSessionAlert(page).waitFor({ state: "visible", timeout: 70_000, signal: waitAbort.signal }).then(() => "session-expired" as const),
      ]);
      if (ready === "rate-limit") await throwIfChatGptRateLimitDialog(page);
      if (ready === "session-expired") await throwIfChatGptSessionFailureAlert(page);
      await captureDiagnostic?.("effort-slider-visible");
    } catch (error) {
      if (error instanceof ChatGptWebAdapterError) throw error;
      await throwIfChatGptRateLimitDialog(page);
      await throwIfChatGptSessionFailureAlert(page);
      throw chatGptModelControlUnavailableAdapterError(
        `ChatGPT effort slider did not become ready for item index ${uiEffortIndex}`,
      );
    } finally {
      waitAbort.abort();
    }
    const selectionUrl = page.url();
    // Per-tick locks are the authority when this build exposes them; otherwise the ARIA
    // range alone still proves which items exist. Never infer a lock that was not read.
    const readAvailableEffort = async (container: Locator, menu: Locator, slider: Locator) => {
      const snapshot = await readChatGptEffortSnapshot(container).catch(() => undefined);
      const state = snapshot ?? parseChatGptEffortSliderState(
        await slider.getAttribute("aria-valuemin"),
        await slider.getAttribute("aria-valuemax"),
        await slider.getAttribute("aria-valuenow"),
      );
      if (!state) {
        throw chatGptModelControlUnavailableAdapterError(
          "ChatGPT effort slider exposed an invalid ARIA range",
        );
      }
      if (uiEffortIndex > state.max - state.min) {
        const detail = uiEffortIndex === 4 ? await chatGptUnavailableProDetail(menu) : undefined;
        const proUsageLimitHint = uiEffortIndex === 4 && state.min === 0 && state.max === 3
          ? " If you have made many Pro requests recently, ChatGPT may have temporarily hidden Pro because you reached its usage limit."
          : "";
        throw chatGptModelControlUnavailableAdapterError(
          `ChatGPT effort slider does not expose item index ${uiEffortIndex}`
          + ` (min=${state.min}; max=${state.max})`
          + proUsageLimitHint,
          detail,
        );
      }
      if (snapshot && !snapshot.available[uiEffortIndex]) {
        throw new ChatGptWebAdapterError(
          `ChatGPT locks the browser option requested for item index ${uiEffortIndex} behind an upgrade. `
          + "The message was not sent. Choose an available effort and run Repair Codex setup to refresh the model list.",
          { status: 400, errorType: "invalid_request_error", code: "chatgpt_effort_locked", retryable: false },
        );
      }
      return state;
    };
    let sliderState = await readAvailableEffort(sliderContainer, activation.menu, effortSlider);
    const initialMin = sliderState.min;
    const targetValue = initialMin + uiEffortIndex;
    const sliderControl = effortSlider.locator("xpath=ancestor::*[@role='menuitem'][1]");
    while (sliderState.value !== targetValue) {
      await throwIfChatGptRateLimitDialog(page);
      const direction = targetValue > sliderState.value ? 1 : -1;
      const key = direction > 0 ? "ArrowRight" : "ArrowLeft";
      const previousValue = sliderState.value;
      await sliderControl.press(key);
      const changeDeadline = Date.now() + 5_000;
      do {
        sliderState = await readAvailableEffort(sliderContainer, activation.menu, effortSlider);
        if (sliderState.min !== initialMin) {
          throw chatGptModelControlUnavailableError("ChatGPT changed its effort range origin during selection");
        }
        if (sliderState.value !== previousValue) break;
        await new Promise(resolveSleep => setTimeout(resolveSleep, 50));
      } while (Date.now() < changeDeadline);
      if (sliderState.value !== previousValue + direction) {
        throw chatGptModelControlUnavailableError(
          `ChatGPT effort slider did not move exactly one step with ${key}`
          + ` (before=${previousValue}; after=${sliderState.value})`,
        );
      }
    }
    await settleChatGptUi();
    const selectedState = await readAvailableEffort(sliderContainer, activation.menu, effortSlider);
    if (selectedState.min !== initialMin || selectedState.value !== targetValue) {
      throw chatGptModelControlUnavailableAdapterError("ChatGPT changed its effort range or selection before the menu closed");
    }
    await captureDiagnostic?.("effort-selected");
    await page.keyboard.press("Escape");
    await settleChatGptUi();
    // While open, the trigger reads "Thinking effort", not the selected value. Read its
    // closed label and reopen the menu once to prove the selection survived the commit.
    const selectedMode: SelectedChatGptWebModelMode = {
      ...mode,
      selection: { url: selectionUrl, label: (await currentEffort.innerText()).trim() },
    };
    await this.assertSelectedEffort(page, selectedMode);
    const confirmation = await activateChatGptEffortMenu(page, currentEffort);
    await confirmation.slider.waitFor({ state: "attached", timeout: 5_000 });
    const confirmedState = await readAvailableEffort(
      confirmation.sliderContainer, confirmation.menu, confirmation.slider,
    );
    if (confirmedState.min !== initialMin || confirmedState.value !== targetValue) {
      throw chatGptModelControlUnavailableAdapterError("ChatGPT did not persist the requested effort after closing its menu");
    }
    await page.keyboard.press("Escape");
    await settleChatGptUi();
    await this.assertSelectedEffort(page, selectedMode);
    await captureDiagnostic?.("effort-selection-confirmed");
    return selectedMode;
  }

  /**
   * The pre-send check, with room for a composer that is still re-rendering. 30.09 21:31 UTC
   * (5.0.63): an image continuation reused its tab the instant the previous phase ended, ChatGPT was
   * still redrawing the effort control (3 px tall when the files were attached), and the check
   * failed the whole Codex task with "model controls are unavailable". A refusal is re-checked for
   * a few seconds, and a selection that is really gone is made once more: Enter has not been
   * pressed yet, so choosing again is as safe here as before the prompt was attached.
   */
  private async confirmEffortBeforeSend(
    page: Page,
    mode: SelectedChatGptWebModelMode,
    reselect: () => Promise<SelectedChatGptWebModelMode>,
    settleMs = CHATGPT_PRESEND_EFFORT_SETTLE_MS,
  ): Promise<SelectedChatGptWebModelMode> {
    // A mode with no effort control has nothing to prove; assertSelectedEffort accepts it too.
    if (!mode.selection) return mode;
    const startedAt = Date.now();
    const deadline = startedAt + settleMs;
    let refusal: string | undefined;
    for (let reads = 1; ; reads += 1) {
      refusal = await this.selectedEffortRefusal(page, mode);
      if (refusal === undefined) {
        if (reads > 1) {
          console.info(`[chatgpt-web] pre-send effort check held after ${reads} reads (${Date.now() - startedAt}ms)`);
        }
        return mode;
      }
      if (Date.now() >= deadline) break;
      await settleChatGptUi();
    }
    console.warn(
      `[chatgpt-web] pre-send effort check still refused after ${settleMs}ms (${refusal}); choosing the effort again`,
    );
    const reselected = await reselect();
    await this.assertSelectedEffort(page, reselected);
    return reselected;
  }

  /** Whether the pre-send check would accept this selection as it stands; never throws. */
  private async selectedEffortHolds(page: Page, mode: SelectedChatGptWebModelMode): Promise<boolean> {
    return mode.selection !== undefined && await this.selectedEffortRefusal(page, mode) === undefined;
  }

  /** Why the pre-send check would refuse this selection right now, or undefined; never throws. */
  private async selectedEffortRefusal(page: Page, mode: SelectedChatGptWebModelMode): Promise<string | undefined> {
    try {
      await this.assertSelectedEffort(page, mode, 5_000);
      return undefined;
    } catch (error) {
      const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : undefined;
      return cause ?? (error instanceof Error ? error.message : String(error));
    }
  }

  private async assertSelectedEffort(
    page: Page,
    mode: SelectedChatGptWebModelMode,
    composerTimeoutMs?: number,
  ): Promise<void> {
    if (!mode.selection) return;
    const composer = await this.activeComposer(page, composerTimeoutMs);
    const controls = composer.locator("xpath=ancestor::form[1]")
      .locator(CHATGPT_EFFORT_CONTROL_SELECTOR).filter({ visible: true });
    const controlCount = await controls.count();
    const surfaceChange = page.url() !== mode.selection.url ? "the page address changed"
      : !mode.selection.label ? "the selection has no label"
        : controlCount !== 1 ? `${controlCount} effort controls are visible`
          : undefined;
    if (surfaceChange) {
      throw chatGptModelControlUnavailableAdapterError(
        `ChatGPT changed the selected model's browser surface before submission (${surfaceChange})`,
      );
    }
    const control = controls.first();
    const label = (await control.innerText()).trim();
    const retention = !sameEffortLabel(label, mode.selection.label) ? `the effort control reads "${label}", not "${mode.selection.label}"`
      : await control.getAttribute("aria-expanded") !== "false" ? "the effort menu is still open"
        : !await composer.isEditable() ? "the composer is not editable"
          : undefined;
    if (retention) {
      throw chatGptModelControlUnavailableAdapterError(
        `ChatGPT did not retain the selected effort in its ready composer (${retention}); the message was not submitted`,
      );
    }
  }

  private async activeComposer(
    page: Page,
    timeoutMs = 30_000,
    abortSignal?: AbortSignal,
  ): Promise<Locator> {
    const composers = page.locator(CHATGPT_COMPOSER_SELECTOR).filter({ visible: true });
    const deadline = Date.now() + timeoutMs;
    let count = 0;
    let loggedSecondComposer = false;
    while (Date.now() < deadline) {
      throwIfPromptAttachmentAborted(abortSignal);
      count = await withBrowserTurnAbort(
        withChatGptBrowserObservationTimeout(composers.count(), chatGptObservationProbeBudgetMs(deadline)),
        abortSignal,
      );
      if (count === 1) return composers.first();
      if (count > 1) {
        const main = await withBrowserTurnAbort(
          withChatGptBrowserObservationTimeout(
            mainChatGptComposerIndex(composers),
            chatGptObservationProbeBudgetMs(deadline),
          ),
          abortSignal,
        ).catch(() => undefined);
        if (main !== undefined) {
          if (!loggedSecondComposer) {
            loggedSecondComposer = true;
            console.warn(`[chatgpt-web] ${count} ChatGPT editors are visible; using the one in the effort-control form`);
          }
          return composers.nth(main);
        }
      }
      await withBrowserTurnAbort(
        new Promise(resolveSleep => setTimeout(resolveSleep, 50)),
        abortSignal,
      );
    }
    // 09.10: the cause never reached the log, and a page whose diagnostics showed one editor
    // failed here without telling whether Playwright had counted none or two.
    throw new Error(
      `ChatGPT composer is unavailable (${count} visible editor${count === 1 ? "" : "s"}). Reload ChatGPT and retry the task.`,
      { cause: new Error(`Visible ChatGPT composer count was ${count}`) },
    );
  }

  /**
   * The editor of a freshly loaded Temporary Chat, given time to hydrate. 01.10 06:46 UTC (5.0.64):
   * right after a Codex compaction two new Temporary Chats in a row showed only ChatGPT's
   * server-rendered <textarea> beside 143k characters of not yet hydrated page text, and the 30 s
   * wait failed the Codex task both times; the same page had its editor minutes later. A longer
   * wait, then one reload and another, ride out a renderer that is busy rather than broken.
   */
  private async temporaryChatComposer(
    page: Pick<Page, "reload">,
    captureDiagnostic?: (checkpoint: string) => Promise<void>,
    firstWaitMs = CHATGPT_TEMPORARY_CHAT_COMPOSER_WAIT_MS,
    reloadWaitMs = CHATGPT_TEMPORARY_CHAT_RELOAD_WAIT_MS,
  ): Promise<Locator> {
    try {
      return await this.activeComposer(page as Page, firstWaitMs);
    } catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith("ChatGPT composer is unavailable")) throw error;
      console.warn(
        `[chatgpt-web] Temporary Chat editor did not hydrate within ${firstWaitMs}ms; reloading the page once`,
      );
      await captureDiagnostic?.("temporary-chat-composer-reload");
      await page.reload({ waitUntil: "domcontentloaded", timeout: 30_000 });
      return await this.activeComposer(page as Page, reloadWaitMs);
    }
  }

  /**
   * Put every browser operation on one fully hydrated new-chat document: a regular saved chat by
   * default, a Temporary Chat when configured. Between 18.10 ~20:00 and 19.10 ~05:00 UTC ChatGPT
   * removed connectors and the Personalized/Unpersonalized control from Temporary Chat. From then
   * on every fresh Temporary Chat failed the personalization preflight, twice on 19.10 at 11:24
   * UTC on the maintainer's install, while the Codex connector still worked in a saved chat
   * (upstream #859, #864; 6.1.11 made saved chats its default too).
   */
  private async prepareTemporaryChatSurface(
    page: Page,
    captureDiagnostic?: (checkpoint: string) => Promise<void>,
  ): Promise<Locator> {
    const useSavedChats = this.config?.temporaryChats !== true;
    const newChatUrl = chatGptNewChatUrl(useSavedChats);
    // Launcher verification refreshes its owned page before attaching Playwright so a newly added
    // connector is present in the catalog. Navigating again here destroys that freshly hydrated
    // document and made the first verification race a second SPA bootstrap. A leased turn starts on
    // about:blank and therefore still performs exactly one navigation through this same method.
    if (page.url() !== newChatUrl) {
      try {
        await page.goto(newChatUrl, {
          waitUntil: "domcontentloaded",
          timeout: 60_000,
        });
      } catch (error) {
        // A signed-out session redirects to sign-in, which the launcher refuses in a turn tab, so
        // the navigation aborts. Name that instead of passing ERR_ABORTED on (29.09 00:08). The
        // page may still be about:blank, so ask the session's cookies, not the page.
        if (/ERR_ABORTED/.test(error instanceof Error ? error.message : String(error))
          && await this.chatGptSessionCookiePresent(page) === false) {
          throw chatGptSignInRequiredError(error);
        }
        throw error;
      }
      await captureDiagnostic?.(useSavedChats ? "saved-chat-navigation-complete" : "temporary-chat-navigation-complete");
    }
    // A failed page read is not evidence of an expired login. Preserve the actual
    // observation error; the authenticated-session check below owns login failures.
    const composer = await this.temporaryChatComposer(page, captureDiagnostic);
    if (!useSavedChats && await dismissChatGptTemporaryChatOnboarding(page)) {
      await captureDiagnostic?.("temporary-chat-onboarding-dismissed");
    }
    await captureDiagnostic?.("composer-ready");
    await throwIfChatGptSessionFailureAlert(page);
    await assertAuthenticatedChatGptPage(page);
    await assertNewChatPage(page, useSavedChats);
    await captureDiagnostic?.("session-verified");
    return composer;
  }

  private async waitForTurnDomMutation(page: Page, timeoutMs = 50): Promise<void> {
    await page.evaluate(({ timeout, attributeFilter }) => new Promise<void>(resolveMutation => {
      let settled = false;
      let settleTimer: ReturnType<typeof setTimeout> | undefined;
      const finish = () => {
        if (settled) return;
        settled = true;
        observer.disconnect();
        clearTimeout(timeoutTimer);
        if (settleTimer) clearTimeout(settleTimer);
        resolveMutation();
      };
      const observer = new MutationObserver(() => {
        if (settleTimer) return;
        // Let one React mutation batch finish before the next compact state read.
        settleTimer = setTimeout(finish, 16);
      });
      observer.observe(document.documentElement, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
        attributeFilter,
      });
      const timeoutTimer = setTimeout(finish, timeout);
    }), { timeout: timeoutMs, attributeFilter: [...CHATGPT_DOM_REVISION_ATTRIBUTES] });
  }

  private async waitForTurnDomOrExternalProgress(
    page: Page,
    afterProgressRevision: number,
    externalProgress?: ChatGptTurnProgressReader,
    signal?: AbortSignal,
  ): Promise<void> {
    const domMutation = this.waitForTurnDomMutation(page);
    if (!externalProgress) {
      await withBrowserTurnAbort(domMutation, signal);
      return;
    }
    const progressWaitAbort = new AbortController();
    const progressSignal = signal
      ? AbortSignal.any([progressWaitAbort.signal, signal])
      : progressWaitAbort.signal;
    try {
      await withBrowserTurnAbort(Promise.race([
        domMutation,
        externalProgress.waitForChange(afterProgressRevision, progressSignal).then(() => undefined),
      ]), signal);
    } finally {
      progressWaitAbort.abort();
    }
  }

  private async waitForSubmissionAccepted(
    page: Page,
    baseline: ChatGptSubmissionBaseline,
    signal?: AbortSignal,
    externalProgress?: ChatGptTurnProgressReader,
    initialToolBatchRevision = externalProgress?.snapshot().lastToolBatchRevision ?? 0,
    completionTracker?: ChatGptCompletionTracker,
  ): Promise<ChatGptSubmissionEvidence> {
    if (signal?.aborted) throw new DOMException("ChatGPT web turn aborted", "AbortError");
    for (;;) {
      if (signal?.aborted) throw new DOMException("ChatGPT web turn aborted", "AbortError");
      const progress = externalProgress?.snapshot();
      if (progress
        && externalProgress
        && completionTracker?.needsToolBatchObservation(progress.lastToolBatchRevision)) {
        const boundaryText = await this.currentSubmissionAnswerText(page, baseline, signal);
        completionTracker.observeToolBatch(progress.lastToolBatchRevision, boundaryText);
        await externalProgress.acknowledgeToolBatch(progress.lastToolBatchRevision);
      }
      if (progress && progress.lastToolBatchRevision > initialToolBatchRevision) return "mcp_tool_call";
      await throwIfChatGptSessionFailureAlert(page);
      await throwIfChatGptRateLimitDialog(page);
      // Until the new response is bound, last() can still be a historical failed answer.
      // Response errors are checked against the bound current turn in the observation loops.
      let evidence: ChatGptSubmissionEvidence | undefined;
      if (externalProgress) {
        const progressWaitAbort = new AbortController();
        const progressSignal = signal
          ? AbortSignal.any([progressWaitAbort.signal, signal])
          : progressWaitAbort.signal;
        try {
          const observed = await withBrowserTurnAbort(Promise.race([
            this.currentSubmissionEvidence(page, baseline, signal).then(value => ({ kind: "dom" as const, value })),
            externalProgress.waitForChange(progress?.revision ?? 0, progressSignal)
              .then(() => ({ kind: "external" as const })),
          ]), signal);
          if (observed.kind === "external") continue;
          evidence = observed.value;
        } finally {
          progressWaitAbort.abort();
        }
      } else {
        evidence = await this.currentSubmissionEvidence(page, baseline, signal);
      }
      if (evidence) return evidence;
      await this.waitForTurnDomOrExternalProgress(
        page,
        progress?.revision ?? 0,
        externalProgress,
        signal,
      );
    }
  }

  private async submissionDomState(
    page: Page,
    cache?: ChatGptSubmissionDomCache,
    signal?: AbortSignal,
    probeTimeoutMs = CHATGPT_BROWSER_OBSERVATION_PROBE_TIMEOUT_MS,
  ): Promise<ChatGptSubmissionDomState> {
    throwIfPromptAttachmentAborted(signal);
    const observed = await withChatGptBrowserObservationTimeout(withBrowserTurnAbort(page.evaluate(options => {
      type ObserverState = { id: string; revision: number; observer: MutationObserver };
      const scope = globalThis as typeof globalThis & {
        __CODEX_WEB_GPT_TURN_OBSERVER__?: ObserverState;
      };
      const observerState = scope.__CODEX_WEB_GPT_TURN_OBSERVER__ ??= (() => {
        const state: ObserverState = {
          id: `${performance.timeOrigin}:${Math.random().toString(36).slice(2)}`,
          revision: 0,
          observer: undefined as unknown as MutationObserver,
        };
        state.observer = new MutationObserver(() => {
          state.revision += 1;
        });
        state.observer.observe(document.documentElement, {
          subtree: true,
          childList: true,
          characterData: true,
          attributes: true,
          attributeFilter: options.attributeFilter,
        });
        return state;
      })();
      const observerKey = `${observerState.id}:${observerState.revision}`;
      if (options.knownKey === observerKey) return { key: observerKey };
      const identity = (element: Element, container: boolean): string | null => {
        const legacy = element.getAttribute(container ? "data-turn-id-container" : "data-turn-id");
        return legacy?.trim() ? legacy : element.getAttribute("data-content-search-unit-key");
      };
      const identities = (elements: Element[], container = false): string[] => {
        const values = elements.map(element => identity(element, container));
        if (values.some(value => typeof value !== "string" || value.trim().length === 0)) {
          throw new Error("ChatGPT conversation turn has no stable identity");
        }
        const typed = values as string[];
        if (new Set(typed).size !== typed.length) {
          throw new Error("ChatGPT exposed duplicate conversation turn identities");
        }
        return typed;
      };
      const visible = (element: Element): boolean => {
        const candidate = element as HTMLElement;
        const style = getComputedStyle(candidate);
        const bounds = candidate.getBoundingClientRect();
        return candidate.isConnected
          && style.visibility !== "hidden"
          && (bounds.width > 0 || bounds.height > 0);
      };
      // data-testid contains a display index: ChatGPT can renumber it while the same turn lives.
      // Virtualization removes a turn's section, but retains its outer identity container.
      const containerSelector = "[data-turn-id-container], [data-content-search-unit-key]";
      const containers = [...new Set([
        ...document.querySelectorAll("[data-turn-id-container]"),
        ...document.querySelectorAll("[data-content-search-unit-key]"),
      ])].filter(element => {
        const parent = element.parentElement?.closest(containerSelector);
        return !parent || identity(parent, true) !== identity(element, true);
      });
      const turnIdentities = identities(containers, true);
      // The unit-key rows of the role selectors match the user bubble and the answer body, which
      // carry no identity themselves (measured 26.09). Their unit key is the closest ancestor.
      const identityOwner = (element: Element): Element => (
        element.getAttribute("data-turn-id")?.trim() || element.getAttribute("data-content-search-unit-key")?.trim()
          ? element
          : element.closest?.("[data-turn-id], [data-content-search-unit-key]") ?? element
      );
      const userIdentities = identities([...new Set([
        ...[...document.querySelectorAll(options.userTurnSelector)].map(identityOwner),
        ...document.querySelectorAll('[data-content-search-unit-key$=":user"]'),
      ])]);
      const responseIdentities = identities([...new Set([
        ...[...document.querySelectorAll(options.assistantTurnSelector)].map(identityOwner),
        ...document.querySelectorAll('[data-content-search-unit-key$=":assistant"]'),
      ])]);
      const knownTurns = new Set(turnIdentities);
      if ([...userIdentities, ...responseIdentities].some(identity => !knownTurns.has(identity))) {
        throw new Error("ChatGPT conversation turn has no matching identity container");
      }
      // 29.09: an answer's unit key appears only once its text streams. Until then a response that
      // thinks or runs tools shows just the agent marker in its exchange, and one that ends with no
      // text (as a compaction interception asks) never gets a unit at all; three turns failed so
      // ("did not expose its assistant turn"). The marker stands for the response until then.
      for (const exchange of document.querySelectorAll("[data-content-search-turn-key]")) {
        const key = exchange.getAttribute("data-content-search-turn-key")?.trim();
        if (!key) continue;
        if (exchange.querySelector('[data-content-search-unit-key$=":assistant"]')) continue;
        const agent=exchange.querySelector("[data-chatgpt-agent-turn-start]");
        const tool=exchange.querySelector(options.directToolSelector);
        if(!agent&&!tool)continue;
        const agentIdentity = `${agent?options.agentIdentityPrefix:options.toolIdentityPrefix}${key}`;
        if (knownTurns.has(agentIdentity)) continue;
        knownTurns.add(agentIdentity);
        turnIdentities.push(agentIdentity);
        responseIdentities.push(agentIdentity);
      }
      return {
        key: observerKey,
        snapshot: {
          userTurnCount: userIdentities.length,
          assistantTurnCount: responseIdentities.length,
          visibleStopButtonCount: [...document.querySelectorAll(options.stopButtonSelector)].filter(visible).length,
          turnIdentities,
          userIdentities,
          responseIdentities,
        },
      };
    }, {
      userTurnSelector: CHATGPT_USER_TURN_SELECTOR,
      assistantTurnSelector: CHATGPT_ASSISTANT_TURN_SELECTOR,
      stopButtonSelector: CHATGPT_STOP_BUTTON_SELECTOR,
      agentIdentityPrefix: CHATGPT_AGENT_TURN_IDENTITY_PREFIX,
      toolIdentityPrefix: CHATGPT_TOOL_TURN_IDENTITY_PREFIX,
      directToolSelector: CHATGPT_DIRECT_TOOL_SELECTOR,
      knownKey: cache?.key,
      attributeFilter: [...CHATGPT_DOM_REVISION_ATTRIBUTES],
    }), signal), probeTimeoutMs);
    const snapshot = observed.snapshot ?? cache?.snapshot;
    if (!snapshot) throw new Error("ChatGPT turn DOM revision cache has no baseline snapshot");
    if (observed.snapshot && cache) {
      cache.key = observed.key;
      cache.snapshot = observed.snapshot;
      cache.fullScans = (cache.fullScans ?? 0) + 1;
    } else if (!observed.snapshot && cache?.snapshot) {
      cache.cacheHits = (cache.cacheHits ?? 0) + 1;
    }
    return snapshot;
  }

  private async currentSubmissionEvidence(
    page: Page,
    baseline: ChatGptSubmissionBaseline,
    signal?: AbortSignal,
  ): Promise<ChatGptSubmissionEvidence | undefined> {
    const state = await this.submissionDomState(page, baseline.domCache, signal);
    // Remember the user turn this submission created: activity can unmount it before the
    // assistant binding is taken, and its later return must not read as a foreign turn.
    const newUsers = state.userIdentities.filter(identity => !baseline.initialTurnIdentities.includes(identity));
    if (newUsers.length === 1) baseline.acceptedUserIdentity ??= newUsers[0];
    return chatGptSubmissionEvidence({
      initialTurnIdentities: baseline.initialTurnIdentities,
      userIdentities: state.userIdentities,
      responseIdentities: state.responseIdentities,
      generationRunning: state.visibleStopButtonCount > 0,
    });
  }

  private async currentSubmissionAnswerText(
    page: Page,
    baseline: ChatGptSubmissionBaseline,
    signal?: AbortSignal,
  ): Promise<string> {
    const state = await this.submissionDomState(page, baseline.domCache, signal);
    const identity = chatGptNewTurnIdentity(
      baseline.initialTurnIdentities,
      state.responseIdentities,
    );
    if (!identity) return "";
    const locator = chatGptTurnLocator(page, identity);
    return (await this.responseDomSnapshot(locator, {})).visibleText;
  }

  private async captureSubmissionBaseline(page: Page): Promise<ChatGptSubmissionBaseline> {
    const userTurns = page.locator(CHATGPT_BROWSER_USER_TURN_SELECTOR);
    const responseTurns = page.locator(CHATGPT_BROWSER_ASSISTANT_TURN_SELECTOR);
    const domCache: ChatGptSubmissionDomCache = {};
    const state = await this.submissionDomState(page, domCache);
    return {
      userTurns,
      responseTurns,
      initialTurnIdentities: state.turnIdentities,
      domCache,
      initialErrorBanners: await chatGptErrorBannerCount(page),
    };
  }

  /**
   * 01.10 (IPTV, steering): Codex cancelled a running request to deliver the user's new message.
   * On the big conversation, a turn from the cancelled request appeared 1.3 s after the baseline
   * was taken and before Send. The submission check then counted it with the new message as "2 new
   * conversation turns". The new message failed as unconfirmed, and so did all five of Codex's
   * reconnects. Once the prompt is attached and read back it is still in the composer, so any turn
   * that appears before Send predates this submission. The baseline is taken again at that point.
   */
  private async refreshSubmissionBaseline(
    page: Page,
    baseline: ChatGptSubmissionBaseline,
    traceId: string,
  ): Promise<ChatGptSubmissionBaseline> {
    const refreshed = await this.captureSubmissionBaseline(page);
    const earlier = new Set(baseline.initialTurnIdentities);
    const appeared = refreshed.initialTurnIdentities.filter(identity => !earlier.has(identity)).length;
    if (appeared > 0) {
      console.info(
        `[chatgpt-web] browser turn ${traceId}: ${appeared} conversation turn(s) appeared while the prompt was`
        + " being attached; they predate this submission",
      );
    }
    return refreshed;
  }

  private async waitForNewAssistantTurn(
    page: Page,
    baseline: ChatGptSubmissionBaseline,
    deadline: number | undefined,
    signal?: AbortSignal,
    externalProgress?: ChatGptTurnProgressReader,
    graceMs: number = CHATGPT_RESPONSE_DOM_GRACE_MS,
    completionTracker?: ChatGptCompletionTracker,
    recoverObservation?: ChatGptObservationRecovery,
  ): Promise<ChatGptAssistantTurnBinding> {
    let observationPage = page;
    let observationBaseline = baseline;
    let recoveryAttempts = 0;
    let transientTurnRetries = 0;
    let responseDeadline = Math.min(
      deadline ?? Number.POSITIVE_INFINITY,
      Date.now() + graceMs,
    );
    for (;;) {
      if (signal?.aborted) throw new DOMException("ChatGPT web turn aborted", "AbortError");
      if (observationPage.isClosed()) throw chatGptBrowserTabClosedError();
      let progress = externalProgress?.snapshot();
      if (progress?.lastProgressAt !== undefined) {
        responseDeadline = Math.min(
          deadline ?? Number.POSITIVE_INFINITY,
          Math.max(responseDeadline, progress.lastProgressAt + graceMs),
        );
      }
      if (deadline !== undefined && Date.now() >= deadline) {
        throw new Error("ChatGPT web turn timed out");
      }
      await throwIfChatGptSessionFailureAlert(observationPage);
      await throwIfChatGptRateLimitDialog(observationPage);
      await throwIfChatGptSubmissionErrorBanner(observationPage, observationBaseline.initialErrorBanners);
      let state: ChatGptSubmissionDomState;
      try {
        state = await this.submissionDomState(
          observationPage,
          observationBaseline.domCache,
          signal,
        );
      } catch (error) {
        const latestProgress = externalProgress?.snapshot();
        if (error instanceof ChatGptBrowserObservationTimeoutError && recoverObservation) {
          recoveryAttempts += 1;
          if (recoveryAttempts > MAX_CHATGPT_BROWSER_PAGE_REBINDS) {
            throw new Error(
              `ChatGPT accepted the message, but its DOM remained unresponsive after ${MAX_CHATGPT_BROWSER_PAGE_REBINDS} same-page rebinds`,
              { cause: error },
            );
          }
          const recovered = await recoverObservation(
            recoveryAttempts,
            error,
            observationBaseline,
            signal,
          );
          observationPage = recovered.page;
          observationBaseline = recovered.baseline;
          continue;
        }
        if (!chatGptExternalProgressIsLive(latestProgress, Date.now(), graceMs)) throw error;
        await this.waitForTurnDomOrExternalProgress(
          observationPage,
          latestProgress?.revision ?? 0,
          externalProgress,
          signal,
        );
        continue;
      }
      recoveryAttempts = 0;
      // Measured 26.09: the assistant unit mounts only when answer text starts streaming; thinking
      // and tool activity show nothing but the running Stop control. While ChatGPT is generating,
      // its turn is alive, so keep waiting within the turn's own deadline rather than the DOM grace.
      if (state.visibleStopButtonCount > 0) {
        responseDeadline = Math.min(
          deadline ?? Number.POSITIVE_INFINITY,
          Math.max(responseDeadline, Date.now() + graceMs),
        );
      }
      // A tool batch can arrive while the DOM probe is in flight. Read progress again before
      // acknowledging its boundary; the pre-probe snapshot can otherwise leave the broker waiting
      // despite this exact iteration having successfully observed the page.
      progress = externalProgress?.snapshot();
      let identity: string | undefined;
      try {
        identity = chatGptNewTurnIdentity(
          observationBaseline.initialTurnIdentities,
          state.responseIdentities,
        );
      } catch (error) {
        if (!isChatGptTransientMultipleTurnError(error)
          || transientTurnRetries >= MAX_CHATGPT_TRANSIENT_UI_RETRIES) throw error;
        transientTurnRetries += 1;
        await this.waitForTurnDomOrExternalProgress(
          observationPage,
          progress?.revision ?? 0,
          externalProgress,
          signal,
        );
        continue;
      }
      if (progress
        && externalProgress
        && completionTracker?.needsToolBatchObservation(progress.lastToolBatchRevision)) {
        const boundaryText = identity
          ? (await this.responseDomSnapshot(
            chatGptTurnLocator(observationPage, identity),
            {},
          )).visibleText
          : "";
        completionTracker.observeToolBatch(progress.lastToolBatchRevision, boundaryText);
        await externalProgress.acknowledgeToolBatch(progress.lastToolBatchRevision);
      }
      if (identity) {
        const users=state.userIdentities.filter(id=>!observationBaseline.initialTurnIdentities.includes(id));
        if(users.length===1)observationBaseline.acceptedUserIdentity??=users[0];
        return {
        identity,
        locator: chatGptTurnLocator(observationPage, identity),
        acceptedTurnIdentities: state.turnIdentities,
        };
      }
      // A delayed renderer wake can cross the grace while the assistant appears. Only a fresh
      // observation can prove it is still missing; the explicit turn deadline remains above.
      if (Date.now() >= responseDeadline
        && !chatGptExternalProgressSuppressesDomHealth(progress, Date.now())) {
        throw new Error(
          "ChatGPT accepted the message but did not expose its assistant turn in the DOM"
          + await chatGptFailureContext(observationPage),
        );
      }
      await this.waitForTurnDomOrExternalProgress(
        observationPage,
        progress?.revision ?? 0,
        externalProgress,
        signal,
      );
    }
  }

  private async reconcileAssistantTurnBinding(
    page: Page,
    baseline: ChatGptSubmissionBaseline,
    binding: ChatGptAssistantTurnBinding,
    signal?: AbortSignal,
    allowMcpContinuationUserTurn = false,
    probeTimeoutMs = CHATGPT_BROWSER_OBSERVATION_PROBE_TIMEOUT_MS,
  ): Promise<ChatGptAssistantTurnBinding> {
    const boundCount = await withChatGptBrowserObservationTimeout(
      withBrowserTurnAbort(binding.locator.count(), signal),
      probeTimeoutMs,
    );
    if (boundCount === 1) return binding;
    if (boundCount > 1) {
      throw new Error(`ChatGPT exposed ${boundCount} DOM nodes for the bound assistant turn`);
    }
    const state = await this.submissionDomState(page, baseline.domCache, signal, probeTimeoutMs);
    const acceptedTurns = new Set(binding.acceptedTurnIdentities);
    const newUsers = state.userIdentities.filter(identity => !acceptedTurns.has(identity));
    const hasNewUserTurn = newUsers.length > 0;
    // Measured 26.09: thinking and tool activity unmount the submitted user turn and remount it
    // when the answer settles, so a binding taken meanwhile never saw it. That return is our own
    // turn: the one that acknowledged Send, or else the only user turn new since the baseline.
    const sinceBaseline = state.userIdentities.filter(identity => !baseline.initialTurnIdentities.includes(identity));
    const submittedUser = baseline.acceptedUserIdentity
      ?? (sinceBaseline.length === 1 ? sinceBaseline[0] : undefined);
    const responsesSinceBaseline = state.responseIdentities.filter(identity => !baseline.initialTurnIdentities.includes(identity));
    const ownUserReturned = newUsers.length === 1
      && (newUsers[0] === submittedUser
        || chatGptSubmittedUserTurnRekeyed(baseline.acceptedUserIdentity, newUsers[0], state.userIdentities, sinceBaseline, responsesSinceBaseline));
    if (hasNewUserTurn && !allowMcpContinuationUserTurn && !ownUserReturned) {
      // On direct connector runs the renderer can remount the user before the answer. Do not
      // consume an unproved identity while Stop is visible and the response is still absent.
      if(state.visibleStopButtonCount>0&&responsesSinceBaseline.length===0)return binding;
      throw new Error(
        "ChatGPT opened another user turn while the bound assistant response was detached"
        + ` (submitted ${baseline.acceptedUserIdentity === undefined ? "none" : chatGptTurnIdentityShape(baseline.acceptedUserIdentity)};`
        + ` new users ${newUsers.map(chatGptTurnIdentityShape).join(",")};`
        + ` responses ${responsesSinceBaseline.map(chatGptTurnIdentityShape).join(",") || "none"})`,
      );
    }
    const acceptedTurnIdentities = hasNewUserTurn
      ? state.turnIdentities
      : binding.acceptedTurnIdentities;
    const identity = chatGptReboundTurnIdentity(
      baseline.initialTurnIdentities,
      binding.identity,
      state.responseIdentities,
    );
    if (!identity || identity === binding.identity) {
      return acceptedTurnIdentities === binding.acceptedTurnIdentities
        ? binding
        : { ...binding, acceptedTurnIdentities };
    }
    return {
      identity,
      locator: chatGptTurnLocator(page, identity),
      acceptedTurnIdentities,
    };
  }

  private async attachedPromptText(page: Page, abortSignal?: AbortSignal, composer?: Locator): Promise<string> {
    const currentComposer = composer ?? await this.activeComposer(page, 30_000, abortSignal);
    return currentComposer.evaluate(composerPromptText, undefined, { timeout: 20_000, signal: abortSignal });
  }

  private async assertPromptAttached(
    page: Page,
    prompt: string,
    abortSignal?: AbortSignal,
    composer?: Locator,
  ): Promise<void> {
    const deadline = Date.now() + 10_000;
    let observed = "";
    while (Date.now() < deadline) {
      throwIfPromptAttachmentAborted(abortSignal);
      observed = await this.attachedPromptText(page, abortSignal, composer);
      throwIfPromptAttachmentAborted(abortSignal);
      if (this.promptTextEquivalent(prompt, observed)) return;
      await withBrowserTurnAbort(
        new Promise(resolveSleep => setTimeout(resolveSleep, 50)),
        abortSignal,
      );
    }
    throwIfPromptAttachmentAborted(abortSignal);
    const commonPrefix = this.promptEquivalentPrefixLength(prompt, observed);
    throw new ChatGptPromptAttachmentIntegrityError(
      `ChatGPT composer did not preserve the complete prompt (expectedChars=${prompt.length}, actualChars=${observed.length}, commonPrefixChars=${commonPrefix})`,
    );
  }

  private selectedConnectorControl(composer: Locator): Locator {
    // Keep the legacy plugin pill, but also recognize the new composer mention node.
    // The visible text can differ from app-mention-display-name; compare attributes below.
    return composer
      .locator('[data-id^="plugin:"][data-keyword], [app-mention-display-name]')
      .filter({ visible: true });
  }

  private async selectedConnectorNames(composer: Locator, abortSignal?: AbortSignal): Promise<(string | null)[]> {
    const selected = this.selectedConnectorControl(composer);
    return await withBrowserTurnAbort(
      withChatGptBrowserObservationTimeout(selected.evaluateAll(elements => (
        elements.map(element => (
          element.getAttribute("data-keyword") ?? element.getAttribute("app-mention-display-name")
        ))
      ))),
      abortSignal,
    );
  }

  /**
   * The name of a connector pill in the composer that is not this connector, if one is there.
   * Only read while the exact connector is not selected.
   */
  private async otherSelectedConnector(composer: Locator, abortSignal?: AbortSignal): Promise<string | undefined> {
    const names = await this.selectedConnectorNames(composer, abortSignal);
    const other = names.find(name => name !== this.config.appName);
    return other === undefined ? undefined : other ?? "unnamed";
  }

  private async connectorIsSelected(composer: Locator, abortSignal?: AbortSignal): Promise<boolean> {
    const names = await this.selectedConnectorNames(composer, abortSignal);
    const exactMatches = names.filter(name => name === this.config.appName).length;
    if (exactMatches > 1) {
      throw new Error(`ChatGPT composer exposed duplicate ${JSON.stringify(this.config.appName)} connector selections`);
    }
    return exactMatches === 1;
  }

  /** A changed/missing auth cookie invalidates proof without exposing credential material to logs. */
  /**
   * Whether ChatGPT is signed in, as the identity a personalization proof is bound to. Not the
   * token's value: ChatGPT re-issues its session token as it refreshes the session, so a hash of
   * the value changed between turns and no proof was ever reused (28.09, v5.0.50 live test). An
   * account switch needs a sign-out, which closes every owned tab, so the surface key already
   * starts cold for another account; and a stale proof is caught by the missing connector row.
   */
  private async personalizationSessionKey(page: Page): Promise<string | undefined> {
    // No session evidence means the full personalization check is required.
    return await this.chatGptSessionCookiePresent(page) ? "chatgpt-signed-in" : undefined;
  }

  /** True or false when the session cookies could be read, undefined when they could not. */
  private async chatGptSessionCookiePresent(page: Page): Promise<boolean | undefined> {
    const signedIn = (cookies: Array<{ name: string; value: string }>) => cookies.some(cookie => (
      /^(?:__Secure-|__Host-)?next-auth\.session-token(?:\.\d+)?$/.test(cookie.name) && Boolean(cookie.value)
    ));
    try {
      if (signedIn(await page.context().cookies("https://chatgpt.com"))) return true;
      // Over the launcher's CDP connection the context lists no cookies at all for the Electron
      // session (28.09: 0 cookies, and every proof lookup was no_session), while the page's own
      // network domain sees the signed-in session. Ask the page.
      const session = await page.context().newCDPSession(page);
      try {
        const { cookies } = await session.send("Network.getCookies", { urls: ["https://chatgpt.com/"] });
        return signedIn(cookies);
      } finally {
        await session.detach().catch(() => {});
      }
    } catch {
      return undefined;
    }
  }

  private async connectorMentionRowTitles(
    menuRows: Locator,
    abortSignal?: AbortSignal,
  ): Promise<string[]> {
    try {
      const visibleRows = menuRows.filter({ visible: true });
      const titles = await withBrowserTurnAbort(
        withChatGptBrowserObservationTimeout(visibleRows.evaluateAll(elements => elements.map(element => {
          if (element.matches('button[data-list-navigation-item="true"]')) {
            const content = element.querySelector('[data-menu-row-content="true"]');
            if (!content) {
              // Compact rows (03.11) put the title and description in one span as sibling
              // text nodes; the first non-blank text node is the title.
              const walker = element.ownerDocument.createTreeWalker(element, 4 /* NodeFilter.SHOW_TEXT */);
              for (let node = walker.nextNode(); node; node = walker.nextNode()) {
                const text = (node.nodeValue ?? "").replace(/\s+/g, " ").trim();
                if (text) return text;
              }
              return "";
            }
            const firstTitleLeaf = [content, ...Array.from(content.querySelectorAll("*"))].find(candidate => (
              candidate.children.length === 0 && (candidate.textContent ?? "").trim().length > 0
            ));
            return (firstTitleLeaf?.textContent ?? "").replace(/\s+/g, " ").trim();
          }
          // Legacy menu rows have a newline between the title and description.
          return ((element as HTMLElement).innerText?.split("\n")[0] ?? "")
            .replace(/\s+/g, " ").trim();
        }))),
        abortSignal,
      );
      return titles.filter(title => title.length > 0);
    } catch (error) {
      if (abortSignal?.aborted) throw error;
      return [];
    }
  }

  private async connectorMentionFailure(
    menuRows: Locator,
    triggerAttempts: number,
    abortSignal?: AbortSignal,
  ): Promise<string> {
    const titles = await this.connectorMentionRowTitles(menuRows, abortSignal);
    if (titles.length === 0) {
      const visibleRowCount = await withBrowserTurnAbort(
        withChatGptBrowserObservationTimeout(menuRows.filter({ visible: true }).count()),
        abortSignal,
      );
      if (visibleRowCount > 0) {
        return `ChatGPT connector menu opened with ${visibleRowCount} visible row(s), but their titles could not be recognized`
          + ` after ${triggerAttempts} complete mention trigger attempt(s)`;
      }
      return `ChatGPT connector menu did not open (no visible menu rows)`
        + ` after ${triggerAttempts} complete mention trigger attempt(s)`;
    }
    if (this.config.appName === CHATGPT_CONNECTOR_NAME && titles.includes(DEV_CHATGPT_CONNECTOR_NAME)
      && !titles.includes(CHATGPT_CONNECTOR_NAME)) {
      return `ChatGPT exposes the isolated DEV connector ${JSON.stringify(DEV_CHATGPT_CONNECTOR_NAME)},`
        + ` but production requires a separate connector named ${JSON.stringify(CHATGPT_CONNECTOR_NAME)};`
        + ` create ${JSON.stringify(CHATGPT_CONNECTOR_NAME)} against the production tunnel and leave the DEV connector unchanged`;
    }
    if (this.config.appName === CHATGPT_CONNECTOR_NAME && !titles.includes(CHATGPT_CONNECTOR_NAME)) {
      const legacyName = LEGACY_CHATGPT_CONNECTOR_NAMES.find(name => titles.includes(name));
      if (legacyName) return legacyChatGptConnectorMigrationMessage(legacyName);
    }
    return `ChatGPT connector menu opened but exposed no row named ${JSON.stringify(this.config.appName)}`
      + ` after ${triggerAttempts} complete mention trigger attempt(s)`
      + `; create a connector with that exact name before retrying`;
  }

  private async clearChatGptComposerState(
    page: Page,
    timeoutMs = CHATGPT_COMPOSER_RECOVERY_TIMEOUT_MS,
  ): Promise<void> {
    await runChatGptPersonalizationCleanup(async (deadline, signal) => {
      await pressChatGptPersonalizationEscape(page, deadline, signal);
      const timeoutMs = Math.max(1, deadline - Date.now());
      const composer = await this.activeComposer(page, timeoutMs, signal);
      await composer.focus({
        signal,
        timeout: Math.max(1, Math.min(CHATGPT_CONNECTOR_ACTION_TIMEOUT_MS, deadline - Date.now())),
      });
      await composer.press(CHATGPT_COMPOSER_SELECT_ALL_KEY, {
        signal,
        timeout: Math.max(1, Math.min(CHATGPT_CONNECTOR_ACTION_TIMEOUT_MS, deadline - Date.now())),
      });
      await composer.press("Backspace", {
        signal,
        timeout: Math.max(1, Math.min(CHATGPT_CONNECTOR_ACTION_TIMEOUT_MS, deadline - Date.now())),
      });
      await waitForChatGptPersonalizationPoll(CHATGPT_UI_SETTLE_MS, signal);
      const settledComposer = await this.activeComposer(page, Math.max(1, deadline - Date.now()), signal);
      const remainingMs = Math.max(1, deadline - Date.now());
      const remainingText = await settledComposer.evaluate(
        element => element.textContent?.trim() ?? "",
        undefined,
        { timeout: remainingMs, signal },
      );
      const connectorSelected = await this.connectorIsSelected(settledComposer, signal);
      if (remainingText.length > 0 || connectorSelected) {
        throw new Error(
          `ChatGPT connector cleanup did not produce an empty composer`
          + ` (visibleCharacters=${remainingText.length}, connectorSelected=${connectorSelected})`,
        );
      }
    }, timeoutMs);
  }

  private async selectConnector(
    page: Page,
    captureDiagnostic?: (checkpoint: string) => Promise<void>,
    catalogRefreshAvailable = false,
    attemptBudget: ChatGptConnectorAttemptBudget = { triggerAttempts: 0 },
    abortSignal?: AbortSignal,
    alreadyProved = false,
  ): Promise<Locator> {
    const capture = async (checkpoint: string): Promise<void> => {
      throwIfPromptAttachmentAborted(abortSignal);
      await withBrowserTurnAbort(captureDiagnostic?.(checkpoint) ?? Promise.resolve(), abortSignal);
      throwIfPromptAttachmentAborted(abortSignal);
    };
    let composer = await this.activeComposer(page, 30_000, abortSignal);
    // A visible, exact chip is stronger evidence than opening the mention menu again.
    if (await this.connectorIsSelected(composer, abortSignal)) {
      if ((await this.attachedPromptText(page, abortSignal, composer)).length === 0) {
        await capture("connector-already-selected");
        return composer;
      }
      // The connector chip may survive a failed turn together with its previous draft.
      // Clear that draft before selecting the connector for the next request.
      await this.clearChatGptComposerState(page);
      throwIfPromptAttachmentAborted(abortSignal);
      composer = await this.activeComposer(page, 30_000, abortSignal);
    }
    let sessionKey = await this.personalizationSessionKey?.(page);
    const proofStatus = this.personalizationProofCache?.status(this.proofKey(page), sessionKey);
    let cachedProof = proofStatus === "hit";
    if (proofStatus !== undefined) console.info(`[chatgpt-web] personalization proof cache=${proofStatus}`);
    let provedThisTurn = alreadyProved;
    // Legacy rows first; the new list-navigation buttons are the fallback when no
    // legacy menu row exists. Neither structure exposes a dependable ARIA menu role.
    const menuRows = page.locator('.__menu-item[tabindex="0"], button[data-list-navigation-item="true"]');
    let appResult = menuRows.filter({
      has: page.getByText(this.config.appName, { exact: true }),
    });
    // getByText(exact) compares a whole element's text, so it misses a compact row whose title
    // and description are sibling text nodes in one span. Match the title text node instead.
    let matchingTitleTextNode = false;
    const matchTitleTextNode = () => {
      matchingTitleTextNode = true;
      appResult = menuRows.filter({
        has: page.locator(`xpath=.//text()[normalize-space(.)=${xpathStringLiteral(this.config.appName)}]/..`),
      });
    };
    const runPersonalizationPreflight = () => ensureChatGptPersonalizedConnectorAccess(
      page,
      capture,
      async (personalizationSignal) => {
        let proofResult: boolean | undefined;
        let proofError: unknown;
        try {
          composer = await this.activeComposer(page, 30_000, personalizationSignal);
          await composer.fill("", {
            signal: personalizationSignal,
            timeout: CHATGPT_CONNECTOR_ACTION_TIMEOUT_MS,
          });
          await composer.focus({
            signal: personalizationSignal,
            timeout: CHATGPT_CONNECTOR_ACTION_TIMEOUT_MS,
          });
          await withBrowserTurnAbort(settleChatGptUi(), personalizationSignal);
          await composer.pressSequentially(CHATGPT_CONNECTOR_MENTION_QUERY, {
            delay: 25,
            signal: personalizationSignal,
            timeout: CHATGPT_CONNECTOR_MENTION_TIMEOUT_MS,
          });
          await capture("personalization-proof-mention-triggered");
          try {
            await appResult.waitFor({
              state: "visible",
              timeout: CHATGPT_PERSONALIZATION_PROOF_TIMEOUT_MS,
              signal: personalizationSignal,
            });
            proofResult = true;
            await capture("personalization-proof-menu-visible");
          } catch (error) {
            if (!(error instanceof Error) || error.name !== "TimeoutError") throw error;
            proofResult = false;
            await capture("personalization-proof-menu-missing");
            const mention = await composer.evaluate(element => ({
              text: element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement
                ? element.value : element.textContent ?? "",
              focused: element === document.activeElement,
            }), undefined, { timeout: CHATGPT_CONNECTOR_ACTION_TIMEOUT_MS, signal: personalizationSignal });
            if (mention.text !== CHATGPT_CONNECTOR_MENTION_QUERY) {
              throw new ChatGptPromptAttachmentIntegrityError(
                `ChatGPT did not preserve the connector mention (expectedChars=${CHATGPT_CONNECTOR_MENTION_QUERY.length}, actualChars=${mention.text.length}, focused=${mention.focused})`,
              );
            }
          }
        } catch (error) {
          proofError = error;
        }
        try {
          await this.clearChatGptComposerState(
            page,
            CHATGPT_PERSONALIZATION_PROOF_CLEANUP_TIMEOUT_MS,
          );
        } catch (cleanupError) {
          throw new ChatGptPersistentBrowserStateError(
            proofError !== undefined ? [proofError, cleanupError] : [cleanupError],
            "ChatGPT connector proof did not leave a verified empty composer",
          );
        }
        if (proofError !== undefined) throw proofError;
        return proofResult === true;
      },
      abortSignal,
      CHATGPT_PERSONALIZATION_TURN_PREFLIGHT_TIMEOUT_MS,
    );
    const ensurePersonalizationWithRecovery = async (): Promise<void> => {
      // A regular saved chat has no Personalized/Unpersonalized control and offers connectors on
      // its own, so only a Temporary Chat needs this preflight (19.10).
      if (!chatGptPageIsTemporaryChat(page)) return;
      try {
        await runPersonalizationPreflight();
      } catch (error) {
        this.personalizationProofCache?.invalidate(this.proofKey(page));
        throwIfPromptAttachmentAborted(abortSignal);
        if (error instanceof ChatGptPromptAttachmentIntegrityError
          || error instanceof ChatGptPersistentBrowserStateError) throw error;
        await capture("personalization-preflight-retry");
        try {
          await page.reload({
            waitUntil: "domcontentloaded",
            timeout: CHATGPT_PERSONALIZATION_RELOAD_TIMEOUT_MS,
          });
          await capture("personalization-preflight-reloaded");
          await runPersonalizationPreflight();
          sessionKey = await this.personalizationSessionKey?.(page);
        } catch (retryError) {
          throwIfPromptAttachmentAborted(abortSignal);
          throw chatGptConnectorUnavailableError(
            "ChatGPT personalization preflight failed after one Temporary Chat reload. Open the personalization menu in the ChatGPT header, select Personalized, then retry the task."
            + ` Last error: ${retryError instanceof Error ? retryError.message : String(retryError)}`,
          );
        }
      }
      provedThisTurn = true;
    };
    if (!cachedProof && !alreadyProved) await ensurePersonalizationWithRecovery();
    try {
      composer = await this.activeComposer(page, 30_000, abortSignal);
      if (await this.connectorIsSelected(composer, abortSignal)) {
        if ((await this.attachedPromptText(page, abortSignal)).length === 0) {
          if (provedThisTurn) this.personalizationProofCache?.remember(this.proofKey(page), sessionKey);
          await capture("connector-already-selected");
          return composer;
        }
        // A restored draft can include both the connector and an earlier request. Selecting
        // that pill proves the connector, not an empty composer. Reset the owned draft before
        // attaching this request so it cannot be appended to the previous one (upstream 6.1.3).
        await this.clearChatGptComposerState(page);
        throwIfPromptAttachmentAborted(abortSignal);
        composer = await this.activeComposer(page, 30_000, abortSignal);
      }
      await composer.fill("", { signal: abortSignal, timeout: CHATGPT_CONNECTOR_ACTION_TIMEOUT_MS });

      let firstMenuCaptured = false;
      connectorHighlightRetry: for (;;) {
      while (attemptBudget.triggerAttempts < MAX_CHATGPT_CONNECTOR_TRIGGER_ATTEMPTS) {
        attemptBudget.triggerAttempts += 1;
        composer = await this.activeComposer(page, 30_000, abortSignal);
        await composer.fill("", { signal: abortSignal, timeout: CHATGPT_CONNECTOR_ACTION_TIMEOUT_MS });
        await composer.focus({ signal: abortSignal, timeout: CHATGPT_CONNECTOR_ACTION_TIMEOUT_MS });
        await withBrowserTurnAbort(settleChatGptUi(), abortSignal);
        await composer.pressSequentially(CHATGPT_CONNECTOR_MENTION_QUERY, {
          delay: 25,
          signal: abortSignal,
          timeout: CHATGPT_CONNECTOR_MENTION_TIMEOUT_MS,
        });
        if (!firstMenuCaptured) {
          firstMenuCaptured = true;
          await capture("connector-mention-triggered");
        }
        try {
          await appResult.waitFor({
            state: "visible",
            timeout: 2_500,
            signal: abortSignal,
          });
          await capture("connector-menu-visible");
          break;
        } catch (error) {
          if (!(error instanceof Error) || error.name !== "TimeoutError") throw error;
          const visibleRows = await this.connectorMentionRowTitles(menuRows, abortSignal);
          if (!matchingTitleTextNode && visibleRows.includes(this.config.appName)) {
            // The exact title is in the open menu but not as a whole element (compact row).
            matchTitleTextNode();
            try {
              await appResult.waitFor({ state: "visible", timeout: 2_500, signal: abortSignal });
              await capture("connector-menu-visible");
              break;
            } catch (retryError) {
              if (!(retryError instanceof Error) || retryError.name !== "TimeoutError") throw retryError;
            }
          }
          if (cachedProof && !visibleRows.includes(this.config.appName)) {
            // The cached proof went stale. Verify personalization on this same turn, then retry.
            this.personalizationProofCache?.invalidate(this.proofKey(page));
            cachedProof = false;
            await capture("personalization-cache-miss");
            await this.clearChatGptComposerState(page);
            await ensurePersonalizationWithRecovery();
            attemptBudget.triggerAttempts = 0;
            continue;
          }
          const knownIdentityMismatch = this.config.appName === CHATGPT_CONNECTOR_NAME
            && !visibleRows.includes(this.config.appName)
            && (
              visibleRows.includes(DEV_CHATGPT_CONNECTOR_NAME)
              || LEGACY_CHATGPT_CONNECTOR_NAMES.some(name => visibleRows.includes(name))
            );
          if (knownIdentityMismatch) {
            await capture("connector-menu-missing");
            throw chatGptConnectorUnavailableError(
              await this.connectorMentionFailure(menuRows, attemptBudget.triggerAttempts, abortSignal),
            );
          }
          if (
            catalogRefreshAvailable
            && visibleRows.length > 0
            && !visibleRows.includes(this.config.appName)
            && attemptBudget.triggerAttempts < MAX_CHATGPT_CONNECTOR_TRIGGER_ATTEMPTS
          ) {
            throw new ChatGptConnectorCatalogStaleError(
              this.config.appName,
              attemptBudget.triggerAttempts,
            );
          }
          if (attemptBudget.triggerAttempts >= MAX_CHATGPT_CONNECTOR_TRIGGER_ATTEMPTS) {
            await capture("connector-menu-missing");
            throw chatGptConnectorUnavailableError(
              await this.connectorMentionFailure(menuRows, attemptBudget.triggerAttempts, abortSignal),
            );
          }
        }
      }
      const exactResultCount = await withBrowserTurnAbort(
        withChatGptBrowserObservationTimeout(appResult.count()),
        abortSignal,
      );
      // getByText(exact) finds the title leaf, but an unrelated row may also have
      // an exact text leaf in its description. The first title leaf is authoritative.
      const candidateTitles = await this.connectorMentionRowTitles(appResult, abortSignal);
      if (exactResultCount !== 1 || candidateTitles[0] !== this.config.appName) {
        if (cachedProof) {
          this.personalizationProofCache?.invalidate(this.proofKey(page));
          await capture("personalization-cache-miss");
          await this.clearChatGptComposerState(page);
          await ensurePersonalizationWithRecovery();
          attemptBudget.triggerAttempts = 0;
          return this.selectConnector(page, captureDiagnostic, catalogRefreshAvailable, attemptBudget, abortSignal, true);
        }
        throw chatGptConnectorUnavailableError(
          await this.connectorMentionFailure(menuRows, attemptBudget.triggerAttempts, abortSignal),
        );
      }
      // Hidden launcher maintenance keeps a 1x1 Chromium viewport, so pointer activation cannot
      // reach this menu. Require the exact row to own ChatGPT's keyboard highlight first;
      // otherwise move the menu highlight until it does. Keep
      // focus on the composer, activate through the menu's real keyboard owner, then prove the exact
      // selected connector pill below.
      // Legacy rows mark the keyboard highlight with data-highlighted. The list-navigation rows
      // (measured 26.09) mark it with aria-current="true" while focus stays in the composer.
      const rowHighlighted = async () => {
        const options = { signal: abortSignal, timeout: CHATGPT_CONNECTOR_ACTION_TIMEOUT_MS };
        return await appResult.getAttribute("data-highlighted", options) !== null
          || await appResult.getAttribute("aria-current", options) === "true";
      };
      let highlighted = await rowHighlighted();
      let activatedByPointer = false;
      if (!highlighted || attemptBudget.activationPreference === "pointer") {
        const visibleRowCount = await withBrowserTurnAbort(
          withChatGptBrowserObservationTimeout(menuRows.filter({ visible: true }).count()),
          abortSignal,
        );
        // A single proven, on-screen row does not need keyboard navigation. Hidden or
        // ambiguous menus still require exact keyboard-highlight proof.
        const viewport = page.viewportSize?.();
        const bounds = attemptBudget.activationPreference !== "keyboard"
          && visibleRowCount === 1 && viewport && viewport.width > 1 && viewport.height > 1
          ? await withBrowserTurnAbort(withChatGptBrowserObservationTimeout(appResult.boundingBox()), abortSignal)
          : null;
        if (viewport && bounds && bounds.width > 0 && bounds.height > 0
          && bounds.x >= 0 && bounds.y >= 0
          && bounds.x + bounds.width <= viewport.width
          && bounds.y + bounds.height <= viewport.height) {
          try {
            await appResult.click({ signal: abortSignal, timeout: CHATGPT_CONNECTOR_ACTION_TIMEOUT_MS });
            activatedByPointer = true;
            await capture("connector-choice-clicked");
          } catch (error) {
            if (!(error instanceof Error) || error.name !== "TimeoutError") throw error;
            // Do not press Enter after an uncertain click. Reopen the menu safely below.
            highlighted = false;
          }
        } else {
          for (let step = 0; step < visibleRowCount && !highlighted; step += 1) {
            await composer.press("ArrowDown", {
              signal: abortSignal,
              timeout: CHATGPT_CONNECTOR_ACTION_TIMEOUT_MS,
            });
            await withBrowserTurnAbort(settleChatGptUi(), abortSignal);
            highlighted = await rowHighlighted();
          }
        }
      }
      if (!activatedByPointer && !highlighted) {
        if (attemptBudget.triggerAttempts < MAX_CHATGPT_CONNECTOR_TRIGGER_ATTEMPTS) {
          // The exact row exists but the menu has not assigned it keyboard ownership.
          // Discard this mention and reopen within the same trigger budget; never Enter
          // until the exact row proves its own highlight.
          await capture("connector-highlight-retry");
          await this.clearChatGptComposerState(page);
          throwIfPromptAttachmentAborted(abortSignal);
          composer = await this.activeComposer(page, 30_000, abortSignal);
          continue connectorHighlightRetry;
        }
        throw new Error(`ChatGPT connector menu could not highlight ${JSON.stringify(this.config.appName)}`);
      }
      if (!activatedByPointer) {
        await composer.press("Enter", {
          signal: abortSignal,
          timeout: CHATGPT_CONNECTOR_ACTION_TIMEOUT_MS,
        });
      }
      await capture("connector-choice-activated");
      // Selecting a connector replaces the Lexical composer subtree. Resolve the active composer
      // again instead of returning the pre-selection locator, otherwise the real turn can focus a
      // detached/hidden editor even though verification just succeeded.
      let selectedComposer = await this.activeComposer(page, 30_000, abortSignal);
      const selectedConnector = this.selectedConnectorControl(selectedComposer);
      await selectedConnector.waitFor({
        state: "visible",
        timeout: CHATGPT_CONNECTOR_ACTION_TIMEOUT_MS,
        signal: abortSignal,
      });
      // Visibility can precede the final mention identity, and Lexical can replace the editor
      // again while the selection commits. Wait for the exact name on the current editor;
      // never treat an arbitrary visible connector as successful selection.
      const selectionDeadline = Date.now() + CHATGPT_CONNECTOR_ACTION_TIMEOUT_MS;
      const selectionUnconfirmed = () => {
        // Only the existing pre-send recovery may retry this, after proving no submission.
        // Prefer the other activation method where the viewport and exact row permit it.
        attemptBudget.activationPreference = activatedByPointer ? "keyboard" : "pointer";
        return new ChatGptConnectorSelectionUnconfirmedError(this.config.appName);
      };
      let pendingCaptured = false;
      let otherConnectorSince: number | undefined;
      while (!await this.connectorIsSelected(selectedComposer, abortSignal)) {
        // Another connector's pill means the menu took the activation, so nothing was sent: a
        // submitted message leaves the composer empty. Start the selection over within the same
        // trigger budget instead of waiting for a pill that does not change.
        const otherConnector = await this.otherSelectedConnector?.(selectedComposer, abortSignal);
        if (otherConnector === undefined) {
          otherConnectorSince = undefined;
        } else if (Date.now() - (otherConnectorSince ??= Date.now()) >= CHATGPT_OTHER_CONNECTOR_GRACE_MS) {
          if (attemptBudget.triggerAttempts >= MAX_CHATGPT_CONNECTOR_TRIGGER_ATTEMPTS) {
            throw selectionUnconfirmed();
          }
          attemptBudget.activationPreference = activatedByPointer ? "keyboard" : "pointer";
          console.warn(
            `[chatgpt-web] ChatGPT selected ${JSON.stringify(otherConnector)} instead of`
            + ` ${JSON.stringify(this.config.appName)}; nothing was sent, selecting the connector again`,
          );
          await capture("connector-selection-other");
          await this.clearChatGptComposerState(page);
          throwIfPromptAttachmentAborted(abortSignal);
          composer = await this.activeComposer(page, 30_000, abortSignal);
          continue connectorHighlightRetry;
        }
        if (Date.now() >= selectionDeadline) {
          throw selectionUnconfirmed();
        }
        if (!pendingCaptured) {
          pendingCaptured = true;
          await capture("connector-selection-pending");
        }
        await withBrowserTurnAbort(settleChatGptUi(), abortSignal);
        throwIfPromptAttachmentAborted(abortSignal);
        const remainingSelectionMs = selectionDeadline - Date.now();
        if (remainingSelectionMs <= 0) {
          throw selectionUnconfirmed();
        }
        selectedComposer = await this.activeComposer(
          page, remainingSelectionMs, abortSignal,
        );
      }
      if (provedThisTurn) this.personalizationProofCache?.remember(this.proofKey(page), sessionKey);
      await capture("connector-selected");
      return selectedComposer;
      }
    } catch (error) {
      this.personalizationProofCache?.invalidate(this.proofKey(page));
      try {
        await this.clearChatGptComposerState(page);
      } catch (cleanupError) {
        throw new ChatGptPersistentBrowserStateError(
          [error, cleanupError],
          "ChatGPT connector selection failed and its composer state could not be cleared",
        );
      }
      throw error;
    }
  }

  private async attachPrompt(
    page: Page,
    prompt: string,
    localTools: boolean,
    captureDiagnostic?: (checkpoint: string) => Promise<void>,
    abortSignal?: AbortSignal,
    catalogRefreshAvailable = false,
    connectorAttemptBudget?: ChatGptConnectorAttemptBudget,
    reuseConnector = false,
    requireThink = false,
  ): Promise<void> {
    throwIfPromptAttachmentAborted(abortSignal);
    const connectorMode = chatGptConnectorAttachmentMode(localTools, reuseConnector);
    let composerMutationStarted = false;
    try {
      if (connectorMode !== "mention") {
        const clearStartedAt = performance.now();
        const composer = await this.activeComposer(page, 30_000, abortSignal);
        // Playwright's multiline fill maps through an input action that ChatGPT's Lexical editor can
        // collapse to the first paragraph on the launcher-owned Electron surface. Clear separately,
        // then transport the complete text through the browser's plain-text editing command.
        composerMutationStarted = true;
        await composer.fill("", { signal: abortSignal, timeout: CHATGPT_CONNECTOR_ACTION_TIMEOUT_MS });
        await composer.focus({ signal: abortSignal, timeout: CHATGPT_CONNECTOR_ACTION_TIMEOUT_MS });
        console.info(`[chatgpt-web] prompt attachment step=clear_focus durationMs=${Math.round(performance.now() - clearStartedAt)} chars=${prompt.length}`);
        if (requireThink) {
          await setChatGptThinkMode(composer.locator("xpath=ancestor::form[1]"), true, captureDiagnostic, abortSignal);
        }
        const insertStartedAt = performance.now();
        await this.insertPromptText(page, prompt, abortSignal, composer);
        console.info(`[chatgpt-web] prompt attachment step=insert durationMs=${Math.round(performance.now() - insertStartedAt)} chars=${prompt.length}`);
        const verifyStartedAt = performance.now();
        await this.assertPromptAttached(page, prompt, abortSignal, composer);
        console.info(`[chatgpt-web] prompt attachment step=readback durationMs=${Math.round(performance.now() - verifyStartedAt)} chars=${prompt.length}`);
        return;
      }
      const selectedComposer = await this.selectConnector(
        page,
        captureDiagnostic,
        catalogRefreshAvailable,
        connectorAttemptBudget,
        abortSignal,
      );
      // selectConnector owns and rolls back every mutation until it returns. From this point the
      // attachment owns the selected pill and prompt text as one transaction.
      composerMutationStarted = true;
      if (requireThink) {
        await setChatGptThinkMode(selectedComposer.locator("xpath=ancestor::form[1]"), true, captureDiagnostic, abortSignal);
      }
      await selectedComposer.focus({ signal: abortSignal, timeout: CHATGPT_CONNECTOR_ACTION_TIMEOUT_MS });
      await selectedComposer.press(CHATGPT_COMPOSER_DOCUMENT_END_KEY, {
        signal: abortSignal,
        timeout: CHATGPT_CONNECTOR_ACTION_TIMEOUT_MS,
      });
      await this.insertPromptText(page, ` ${prompt}`, abortSignal);
      await this.assertPromptAttached(page, prompt, abortSignal);
    } catch (error) {
      if (!composerMutationStarted || error instanceof ChatGptPersistentBrowserStateError) throw error;
      try {
        await this.clearChatGptComposerState(page);
      } catch (cleanupError) {
        throw new ChatGptPersistentBrowserStateError(
          [error, cleanupError],
          "ChatGPT prompt attachment failed and its composer state could not be cleared",
        );
      }
      throw error;
    }
  }

  private async waitForSubmissionAcceptedWithRecovery(
    page: Page,
    baseline: ChatGptSubmissionBaseline,
    abortSignal?: AbortSignal,
    externalProgress?: ChatGptTurnProgressReader,
    initialToolBatchRevision = externalProgress?.snapshot().lastToolBatchRevision ?? 0,
    completionTracker?: ChatGptCompletionTracker,
    recoverObservation?: ChatGptObservationRecovery,
  ): Promise<ChatGptSubmissionEvidence> {
    let observationPage = page;
    let observationBaseline = baseline;
    let recoveryAttempts = 0;
    let transientTurnRetries = 0;
    for (;;) {
      try {
        const evidence = await this.waitForSubmissionAccepted(
          observationPage,
          observationBaseline,
          abortSignal,
          externalProgress,
          initialToolBatchRevision,
          completionTracker,
        );
        return evidence;
      } catch (error) {
        if (isChatGptTransientMultipleTurnError(error)
          && transientTurnRetries < MAX_CHATGPT_TRANSIENT_UI_RETRIES) {
          transientTurnRetries += 1;
          await this.waitForTurnDomMutation(observationPage);
          continue;
        }
        if (!(error instanceof ChatGptBrowserObservationTimeoutError) || !recoverObservation) throw error;
        recoveryAttempts += 1;
        if (recoveryAttempts > MAX_CHATGPT_BROWSER_PAGE_REBINDS) {
          throw new Error(
            `ChatGPT submission DOM remained unresponsive after ${MAX_CHATGPT_BROWSER_PAGE_REBINDS} same-page rebinds`,
            { cause: error },
          );
        }
        const recovered = await recoverObservation(
          recoveryAttempts,
          error,
          observationBaseline,
          abortSignal,
        );
        observationPage = recovered.page;
        observationBaseline = recovered.baseline;
      }
    }
  }

  private async sendAttachedPrompt(
    page: Page,
    baseline: ChatGptSubmissionBaseline,
    captureDiagnostic?: (checkpoint: string) => Promise<void>,
    abortSignal?: AbortSignal,
    externalProgress?: ChatGptTurnProgressReader,
    submissionLifecycle?: Pick<BrowserTurn, "onSendActivated" | "onSubmitted">,
    completionTracker?: ChatGptCompletionTracker,
    recoverObservation?: ChatGptObservationRecovery,
  ): Promise<ChatGptSubmissionEvidence> {
    const composer = await this.activeComposer(page);
    const sendButton = composer
      .locator("xpath=ancestor::form[1]")
      .locator(CHATGPT_SEND_BUTTON_SELECTOR);
    await sendButton.waitFor({ state: "visible", timeout: browserStageTimeouts.send });
    await settleChatGptUi();
    const sendEnableDeadline = Date.now() + CHATGPT_SEND_ENABLE_GRACE_MS;
    for (;;) {
      if (abortSignal?.aborted) throw new DOMException("ChatGPT web turn aborted", "AbortError");
      if (page.isClosed()) throw chatGptBrowserTabClosedError();
      await throwIfChatGptSessionFailureAlert(page);
      await throwIfChatGptRateLimitDialog(page);
      if (await sendButton.isEnabled()) break;
      if (Date.now() >= sendEnableDeadline) {
        await captureDiagnostic?.("send-disabled");
        throw new Error("ChatGPT send button remained disabled after the complete prompt was attached");
      }
      await settleChatGptUi();
    }
    await captureDiagnostic?.("send-ready");
    const initialToolBatchRevision = externalProgress?.snapshot().lastToolBatchRevision ?? 0;
    await submissionLifecycle?.onSendActivated?.();
    await sendButton.press("Enter", {
      noWaitAfter: true,
      signal: abortSignal,
      // runStage owns the operation budget. A second Locator timeout would silently collapse the
      // 180-second Bigger Context budget back to the ordinary 20 seconds after Enter has already
      // submitted the message; semantic submission evidence below remains the authority.
      timeout: 0,
    });
    const evidence = await this.waitForSubmissionAcceptedWithRecovery(
      page,
      baseline,
      abortSignal,
      externalProgress,
      initialToolBatchRevision,
      completionTracker,
      recoverObservation,
    );
    submissionLifecycle?.onSubmitted?.();
    return evidence;
  }

  private async waitForMultipartAcknowledgement(
    page: Page,
    initialResponseTurn: ChatGptAssistantTurnBinding,
    submissionBaseline: ChatGptSubmissionBaseline,
    stage: ChatGptWebMultipartStage,
    deadline: number | undefined,
    abortSignal?: AbortSignal,
    externalProgress?: ChatGptTurnProgressReader,
    completionTracker = new ChatGptCompletionTracker(),
  ): Promise<void> {
    // A staged message may briefly create an assistant shell and then replace it while ChatGPT
    // ingests the attached context. The ordinary 60-second missing-response verdict would cut the
    // dedicated multipart acknowledgement budget back down after that transient shell appears.
    // Keep DOM absence bounded by the same per-stage budget that owns this protocol step.
    const domHealthTracker = new ChatGptTurnDomHealthTracker(
      CHATGPT_MULTIPART_RESPONSE_DOM_GRACE_MS,
    );
    const responseDomCache: ChatGptResponseDomCache = {};
    let responseTurn = initialResponseTurn;
    for (;;) {
      if (page.isClosed()) throw chatGptBrowserTabClosedError();
      if (abortSignal?.aborted) {
        const stop = page.locator(CHATGPT_STOP_BUTTON_SELECTOR).last();
        if (await stop.isVisible().catch(() => false)) await stop.press("Enter").catch(() => {});
        throw new DOMException("ChatGPT multipart stage aborted", "AbortError");
      }
      if (deadline !== undefined && Date.now() >= deadline) {
        throw new Error("ChatGPT Bigger Context transaction timed out while awaiting a stage acknowledgement");
      }
      await throwIfChatGptSessionFailureAlert(page);
      await throwIfChatGptTerminalErrorAlert(responseTurn.locator);
      let snapshot = await this.responseDomSnapshot(responseTurn.locator, responseDomCache);
      if (!snapshot.responsePresent && await responseTurn.locator.count() !== 1) {
        const rebound = await this.reconcileAssistantTurnBinding(
          page,
          submissionBaseline,
          responseTurn,
          abortSignal,
        );
        if (rebound.identity !== responseTurn.identity) {
          responseTurn = rebound;
          responseDomCache.key = undefined;
          responseDomCache.snapshot = undefined;
          snapshot = await this.responseDomSnapshot(responseTurn.locator, responseDomCache);
        }
      }
      if (snapshot.stoppedThinkingVisible) throw chatGptStoppedThinkingError();
      const externalProgressSnapshot = externalProgress?.snapshot();
      if (externalProgress
        && externalProgressSnapshot
        && completionTracker.needsToolBatchObservation(externalProgressSnapshot.lastToolBatchRevision)) {
        completionTracker.observeToolBatch(
          externalProgressSnapshot.lastToolBatchRevision,
          snapshot.visibleText,
        );
        await externalProgress.acknowledgeToolBatch(externalProgressSnapshot.lastToolBatchRevision);
      }
      const externalProgressLive = chatGptExternalProgressSuppressesDomHealth(
        externalProgressSnapshot,
        Date.now(),
      );
      const externalToolCallsInFlight = chatGptExternalToolCallsAreInFlight(externalProgressSnapshot);
      if (!snapshot.responsePresent && externalProgressLive) {
        // Proven MCP activity outranks a momentarily unavailable staging DOM, exactly as it does
        // in the main turn loop.
        domHealthTracker.clearMissingResponse();
        await new Promise(resolveSleep => setTimeout(resolveSleep, 250));
        continue;
      }
      const running = await page.locator(CHATGPT_STOP_BUTTON_SELECTOR).last().isVisible().catch(() => false);
      const domError = domHealthTracker.update({
        responsePresent: snapshot.responsePresent,
        running,
        currentText: snapshot.visibleText,
        completionActionVisible: snapshot.completionActionVisible,
        externalProgressLive,
      });
      if (domError) throw new Error(domError);
      if (completionTracker.update({
        responsePresent: snapshot.responsePresent,
        running,
        currentText: snapshot.visibleText,
        currentHtml: snapshot.fullHtml,
        completionActionVisible: snapshot.completionActionVisible,
        externalToolCallsInFlight,
      })) {
        const actual = snapshot.visibleText.trim();
        if (actual !== stage.acknowledgement) {
          // 09.10 (installed 5.0.79): part 1 of a four-part replay drew a 104-character reply to a
          // 125-character acknowledgement. Non-retryable, the failure was replayed to all five of
          // Codex's reconnects and ended the task; a fresh transaction is the remedy for one stray
          // reply. The reply is logged so the next mismatch shows what ChatGPT wrote.
          console.warn(
            `[chatgpt-web] Bigger Context acknowledgement mismatch: expected ${stage.acknowledgement.length} characters, received ${JSON.stringify(actual.slice(0, 240))}`,
          );
          throw new ChatGptWebAdapterError(
            "ChatGPT did not confirm the Bigger Context handoff. Disable Bigger Context or retry the task.",
            {
              status: 502,
              errorType: "server_error",
              code: "multipart_protocol_violation",
              retryable: true,
              cause: new Error(
                `Bigger Context acknowledgement mismatch (actualChars=${actual.length.toLocaleString("en-US")})`,
              ),
            },
          );
        }
        return;
      }
      await new Promise(resolveSleep => setTimeout(resolveSleep, 100));
    }
  }

  private async resetCompactionComposerForRetry(
    page: Page,
    baseline: ChatGptSubmissionBaseline,
    abortSignal?: AbortSignal,
  ): Promise<void> {
    throwIfPromptAttachmentAborted(abortSignal);
    const before = await this.currentSubmissionEvidence(page, baseline, abortSignal);
    if (before) {
      throw new ChatGptPromptAttachmentIntegrityError(
        "ChatGPT changed while the compaction prompt was being prepared. Check the ChatGPT tab before retrying.",
        new Error(`Submission evidence appeared after prompt attachment failed: ${before}`),
      );
    }

    const composer = await this.activeComposer(page, 30_000, abortSignal);
    await composer.fill("", { signal: abortSignal, timeout: CHATGPT_CONNECTOR_ACTION_TIMEOUT_MS });
    await composer.focus({ signal: abortSignal, timeout: CHATGPT_CONNECTOR_ACTION_TIMEOUT_MS });
    await withBrowserTurnAbort(settleChatGptUi(), abortSignal);
    throwIfPromptAttachmentAborted(abortSignal);

    const after = await this.currentSubmissionEvidence(page, baseline, abortSignal);
    if (after) {
      throw new ChatGptPromptAttachmentIntegrityError(
        "ChatGPT changed while the compaction prompt was being reset. Check the ChatGPT tab before retrying.",
        new Error(`Submission evidence appeared while resetting the prompt: ${after}`),
      );
    }
    const observed = await this.attachedPromptText(page, abortSignal);
    if (observed.length > 0) {
      throw new ChatGptPromptAttachmentIntegrityError(
        `ChatGPT composer could not reset cleanly for compaction retry (actualChars=${observed.length})`,
      );
    }
  }

  private async attachPromptWithCompactionRetry(
    page: Page,
    prompt: string,
    localTools: boolean,
    compaction: boolean,
    baseline: ChatGptSubmissionBaseline,
    captureDiagnostic?: (checkpoint: string) => Promise<void>,
    abortSignal?: AbortSignal,
    catalogRefreshAvailable = false,
    connectorAttemptBudget?: ChatGptConnectorAttemptBudget,
    reuseConnector = false,
    requireThink = false,
  ): Promise<void> {
    let retryAvailable = compaction;
    for (;;) {
      try {
        await this.attachPrompt(
          page,
          prompt,
          localTools,
          captureDiagnostic,
          abortSignal,
          catalogRefreshAvailable,
          connectorAttemptBudget,
          reuseConnector,
          requireThink,
        );
        return;
      } catch (error) {
        if (!retryAvailable || !(error instanceof ChatGptPromptAttachmentIntegrityError)) throw error;
        retryAvailable = false;
        const evidence = await this.currentSubmissionEvidence(page, baseline, abortSignal);
        if (evidence) {
          throw new ChatGptPromptAttachmentIntegrityError(
            "ChatGPT changed while the compaction prompt was being prepared. Check the ChatGPT tab before retrying.",
            new Error(`Prompt attachment failed before submission evidence appeared: ${evidence}`, { cause: error }),
          );
        }
        await captureDiagnostic?.("prompt-attachment-integrity-retry");
        await this.resetCompactionComposerForRetry(page, baseline, abortSignal);
      }
    }
  }

  private async insertPromptText(page: Page, text: string, abortSignal?: AbortSignal, composer?: Locator): Promise<void> {
    throwIfPromptAttachmentAborted(abortSignal);
    const currentComposer = composer ?? await this.activeComposer(page, 30_000, abortSignal);
    // Direct attachment already focused this composer. Connector selection may have replaced it.
    if (!composer) {
      await currentComposer.focus({ signal: abortSignal, timeout: CHATGPT_CONNECTOR_ACTION_TIMEOUT_MS });
    }
    // CDP Input.insertText is interpreted as live typing by ChatGPT's Lexical plugins. On a large
    // JSON transport it can turn literal Markdown backticks into rich code nodes, remove the
    // delimiters from textContent, and leave the next insertion outside the intended block. The
    // browser's plain-text editing command updates the same focused contenteditable atomically
    // without running those Markdown shortcuts. Exact readback below remains the authority.
    const inserted = await currentComposer.evaluate(insertPlainTextIntoComposer, text, {
      timeout: 20_000,
      signal: abortSignal,
    });
    throwIfPromptAttachmentAborted(abortSignal);
    if (!inserted) {
      throw new ChatGptPromptAttachmentIntegrityError(
        "ChatGPT composer rejected the plain-text editing command",
      );
    }
  }

  private async verifyConnectorExclusive(
    traceId = `verify_${randomUUID().replaceAll("-", "")}`,
  ): Promise<string> {
    const page = await this.ensurePage();
    const diagnostics = new ChatGptBrowserDiagnostics(
      traceId,
      this.config.browserDiagnosticsPath ?? join(getConfigDir(), "diagnostics", "browser-turns"),
      this.config.appName,
    );
    const captureDiagnostic = (checkpoint: string): Promise<void> => diagnostics.capture(page, checkpoint);
    try {
      await captureDiagnostic("connector-verification-started");
      await this.prepareTemporaryChatSurface(page, captureDiagnostic);
      // The launcher refreshes its owned ChatGPT document before starting this helper. A second
      // reload here can discard the first catalog's exact mismatch evidence and report a generic
      // menu failure instead of identifying the connector the account actually exposes.
      await this.selectConnector(page, captureDiagnostic);
      // Verification proves selection but does not submit a turn. Leaving the selected plugin in
      // ChatGPT's persisted composer draft makes the next hard refresh restore half-hydrated plugin
      // state; clearing it through native editor deletion keeps repeated verification transactional.
      await this.clearChatGptComposerState(page);
      await captureDiagnostic("connector-verification-cleared");
      await captureDiagnostic("connector-verification-succeeded");
      return this.config.appName;
    } catch (error) {
      await diagnostics.capture(page, "connector-verification-failed", error);
      throw error;
    }
  }

  private async inspectSessionExclusive(detectCapabilities: boolean): Promise<{
    authenticated: true;
    temporary: true;
    url: string;
    solAvailable?: boolean;
    extraHighAvailable?: boolean;
    proAvailable?: boolean;
  }> {
    const page = await this.ensurePage();
    await this.prepareTemporaryChatSurface(page);
    const url = page.url();
    if (!detectCapabilities) return { authenticated: true, temporary: true, url };
    const capabilities = await detectChatGptAccountCapabilities(page);
    return { authenticated: true, temporary: true, url, ...capabilities };
  }

  private async smokeTestExclusive(abortSignal?: AbortSignal): Promise<{ effort: string; response: string }> {
    const page = await this.ensurePage();
    await this.prepareTemporaryChatSurface(page);
    const account = await detectChatGptAccountCapabilities(page);
    // Core smoke runs before the optional MCP connector is configured, so it must remain a
    // browser-only transport check. Connector setup has its own explicit verification operation.
    const capabilities: ChatGptWebCapabilities = { ...account, localToolsEnabled: false };
    const modelId = account.solAvailable ? CHATGPT_WEB_MODEL_ID : CHATGPT_WEB_LUNA_MODEL_ID;
    const reasoning = account.solAvailable ? "high" : "low";
    const mode = resolveChatGptWebModelMode(modelId, reasoning, capabilities);
    const traceId = `smoke_${randomUUID().replaceAll("-", "")}`;
    const response = await this.runBrowserTurn({
      traceId,
      modelId,
      reasoning,
      capabilities,
      prepare: async () => ({ text: CHATGPT_SMOKE_TEXT, images: [], release: () => {} }),
      abortSignal,
      onTextDelta: () => {},
    }, undefined, page);
    if (response.trim() !== CHATGPT_SMOKE_EXPECTED) {
      throw new Error(
        `ChatGPT smoke test returned an unexpected answer (${JSON.stringify(response.trim().slice(0, 200))})`,
      );
    }
    return { effort: mode.displayLabel, response: CHATGPT_SMOKE_EXPECTED };
  }

  private async attachFiles(
    page: Page,
    prompt: CompiledChatGptWebPrompt,
    budgetMs: number = browserStageTimeouts.fileAttachment,
  ): Promise<void> {
    const files = chatGptPromptFilePayloads(prompt);
    if (files.length === 0) return;
    // Playwright's default action timeout is 30s, so an unqualified setInputFiles silently
    // capped this 120s stage at 30s: ten-image turns failed with a 30000ms timeout whose call
    // log already showed the input resolved, while the stage still held 90s of unused budget.
    // Every wait below spends the stage's own remaining time, and the upload keeps a reserve so
    // a slow transfer cannot starve the acceptance evidence that proves the files landed.
    const stageDeadline = Date.now() + budgetMs;
    const remainingMs = (reserveMs: number): number => (
      Math.max(1, stageDeadline - Date.now() - reserveMs)
    );
    const acceptanceReserveMs = Math.min(60_000, Math.floor(budgetMs / 2));
    const composer = await this.activeComposer(page);
    const composerForm = composer.locator("xpath=ancestor::form[1]");
    const input = page.locator(CHATGPT_FILE_UPLOAD_INPUT_SELECTOR);
    await input.waitFor({
      state: "attached",
      timeout: Math.min(20_000, remainingMs(acceptanceReserveMs)),
    });
    await input.setInputFiles(files, { timeout: remainingMs(acceptanceReserveMs) });
    const acceptanceTimeoutMs = Math.min(60_000, remainingMs(0));
    const acceptanceDeadline = Date.now() + acceptanceTimeoutMs;
    let acceptanceSettled = false;
    const attachmentTiles = files.map(file => (
      composerForm.getByRole("group", { name: file.name, exact: true })
        .or(composerForm.locator(`.composer-attachment-surface:is(button, [role="button"])[aria-label=${JSON.stringify(file.name)}]`))
    ));
    const accepted = Promise.all(attachmentTiles.map(tile => (
      tile.waitFor({ state: "visible", timeout: acceptanceTimeoutMs })
    ))).finally(() => { acceptanceSettled = true; });
    accepted.catch(() => {});
    // When ChatGPT shows its limit notice, it does so within seconds; without watching for it the
    // stage waited out 60 s.
    const limited = (async (): Promise<string> => {
      while (!acceptanceSettled && Date.now() < acceptanceDeadline) {
        const notice = await chatGptAttachmentLimitNotice(composerForm);
        if (notice) return notice;
        await new Promise(resolveSleep => setTimeout(resolveSleep, 500));
      }
      return new Promise<never>(() => {});
    })();
    try {
      const notice = await Promise.race([accepted.then(() => undefined), limited]);
      if (notice !== undefined) throw new ChatGptAttachmentLimitError(notice);
    } catch (error) {
      if (error instanceof ChatGptAttachmentLimitError) throw error;
      const notice = await chatGptAttachmentLimitNotice(composerForm);
      if (notice) throw new ChatGptAttachmentLimitError(notice, error);
      // Live on 30.09 the limit mostly showed no notice at all: the page ignored the files without
      // even sending them to ChatGPT. Not one attachment in the composer is that same refusal.
      const anyAttachment = await composerForm
        .locator('[role="group"], .composer-attachment-surface')
        .count()
        .catch(() => 1);
      if (anyAttachment === 0) throw new ChatGptAttachmentLimitError(undefined, error);
      const alerts = (await page.locator('[role="alert"]').allInnerTexts().catch(() => []))
        .map(text => text.replace(/\s+/g, " ").trim())
        .filter(Boolean);
      throw new Error(
        `ChatGPT did not accept all prompt attachments`
        + (alerts.length > 0 ? `: ${alerts.join(" | ")}` : ""),
        { cause: error },
      );
    }
    // 20.10: a visible tile is not an uploaded file. While it uploads, the tile carries a progressbar
    // and Send can still read as enabled (on the saved-chat home for the whole upload, in a
    // conversation for about a second before "File upload pending"). An Enter pressed then is
    // dropped: a 109 KB screenshot's image continuation waited out its 20 s send stage with the
    // prompt still in the composer. Measured in DEV under a throttled upload: the progressbar
    // leaves the tile when the upload lands.
    const uploadDeadline = Math.min(Date.now() + 90_000, stageDeadline);
    const uploading = async (): Promise<number> => {
      let count = 0;
      for (const tile of attachmentTiles) count += await tile.locator('[role="progressbar"]').count().catch(() => 0);
      return count;
    };
    while (await uploading() > 0) {
      if (Date.now() >= uploadDeadline) {
        throw new Error("ChatGPT did not finish uploading the prompt attachments");
      }
      await new Promise(resolveSleep => setTimeout(resolveSleep, 250));
    }
    const send = composerForm.locator(CHATGPT_SEND_BUTTON_SELECTOR);
    const deadline = Math.min(Date.now() + 60_000, stageDeadline);
    while (Date.now() < deadline) {
      if (await send.isEnabled().catch(() => false)) return;
      await new Promise(resolveSleep => setTimeout(resolveSleep, 100));
    }
    throw new Error("ChatGPT accepted the prompt attachments but did not make the message ready to send");
  }

  private async responseDomSnapshot(
    responseTurn: Locator,
    cache?: ChatGptResponseDomCache,
  ): Promise<ChatGptResponseDomSnapshot> {
    const readTimeoutMs = cache?.readTimeoutMs ?? CHATGPT_RESPONSE_READ_TIMEOUT_MS;
    const readStartedAt = performance.now();
    let readTimedOut = false;
    const observed = await responseTurn.evaluate((element, options) => {
      const root = element as HTMLElement;
      // The completion footer is a sibling of the assistant's unit key inside the shared
      // [data-turn-key] group; watch and search that exchange, not only the answer body.
      const exchange = root.closest<HTMLElement>("[data-turn-key]") ?? root;
      type ObserverState = {
        id: number;
        revision: number;
        observer: MutationObserver;
        rendered: Map<HTMLElement, boolean>;
      };
      type ObserverRegistry = { documentId: string; nextId: number; states: WeakMap<Element, ObserverState> };
      const scope = globalThis as typeof globalThis & {
        __CODEX_WEB_GPT_RESPONSE_OBSERVERS__?: ObserverRegistry;
      };
      const registry = scope.__CODEX_WEB_GPT_RESPONSE_OBSERVERS__ ??= {
        documentId: `${performance.timeOrigin}:${Math.random().toString(36).slice(2)}`,
        nextId: 0,
        states: new WeakMap<Element, ObserverState>(),
      };
      let observerState = registry.states.get(root);
      if (!observerState) {
        observerState = {
          id: ++registry.nextId,
          revision: 0,
          observer: undefined as unknown as MutationObserver,
          rendered: new Map<HTMLElement, boolean>(),
        };
        const state = observerState;
        state.observer = new MutationObserver(() => {
          state.revision += 1;
        });
        state.observer.observe(exchange, {
          subtree: true,
          childList: true,
          characterData: true,
          attributes: true,
          attributeFilter: options.attributeFilter,
        });
        registry.states.set(root, state);
      }
      // Browser turn WebContents are intentionally allowed to run while their Electron view is
      // hidden or has no measured width. Layout geometry is therefore not response visibility:
      // completed Markdown can have width=0 while remaining connected, rendered and readable.
      const isRendered = (candidate: HTMLElement): boolean => {
        if (!candidate.isConnected) return false;
        for (let node: HTMLElement | null = candidate; node; node = node.parentElement) {
          const style = getComputedStyle(node);
          if (node.hidden || style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
        }
        return true;
      };
      // CSS animations and stylesheet changes can reveal an answer or its completion controls
      // without mutating this subtree. Recheck the rendering dependencies of the cached scan;
      // unchanged text/HTML still avoids the expensive serialization below.
      for (const [candidate, rendered] of observerState.rendered) {
        if (isRendered(candidate) !== rendered) {
          observerState.revision += 1;
          break;
        }
      }
      const observerKey = `${registry.documentId}:${observerState.id}:${observerState.revision}`;
      if (options.knownKey === observerKey) return { key: observerKey };
      observerState.rendered.clear();
      const renderedInDom = (candidate: HTMLElement): boolean => {
        const rendered = isRendered(candidate);
        observerState.rendered.set(candidate, rendered);
        return rendered;
      };

      // ChatGPT's DIL renderer has no .markdown class (#538). Read its response root within the
      // assistant-owned PUIK container; the CSS module hash is build-specific. Both renderers
      // feed the same content serializer and completion checks below, without reading UI text.
      const answerRootSelector = '.markdown, [data-message-author-role="assistant"] .puik-root.not-markdown > [class*="_DilResponseRoot"]';
      // ChatGPT uses the same content renderer for intermediate commentary and for the final
      // answer. Older responses nested commentary in the streaming-status container. Pro can also
      // render a completed commentary Markdown root immediately before that live status container.
      // Final-answer Markdown follows the live status instead, so DOM order remains the semantic
      // boundary without relying on localized labels such as "Pro thinking".
      // The measured unit-key outer assistant container holds the entire response.
      // Multiple assistant-message bodies can coexist while streaming: do not select one.
      const unitKeyAnswer = root.matches('[data-content-search-unit-key$=":assistant"]');
      // Measured 26.09: the unit opens with a visually hidden heading ("ChatGPT said:" in the UI
      // language) that innerText, textContent and innerHTML all include. It is never answer text.
      const answerHeadingSelector = ".sr-only, :is(h1, h2, h3, h4, h5, h6)[data-conversation-role]";
      const answerHeadings = (candidate: HTMLElement): HTMLElement[] => [...candidate.children]
        .filter((child): child is HTMLElement => child instanceof HTMLElement && child.matches(answerHeadingSelector));
      const answerVisibleText = (candidate: HTMLElement): string => {
        let text = candidate.innerText.trim();
        for (const heading of answerHeadings(candidate)) {
          const label = heading.innerText.trim();
          if (label && text.startsWith(label)) text = text.slice(label.length).trimStart();
        }
        return text;
      };
      const answerHtml = (candidate: HTMLElement): string => {
        if (answerHeadings(candidate).length === 0) return candidate.innerHTML;
        const copy = candidate.cloneNode(true) as HTMLElement;
        for (const heading of answerHeadings(copy)) heading.remove();
        return copy.innerHTML;
      };
      const toolOnly=root.matches('[data-content-search-unit-key$=":tool"], [data-conversation-role="tool"], [data-message-author-role="tool"]');
      const allMarkdownRoots = toolOnly?[]:unitKeyAnswer
        ? [root].filter(renderedInDom)
        : [...root.querySelectorAll<HTMLElement>(answerRootSelector)]
          .filter(candidate => !candidate.parentElement?.closest(answerRootSelector))
          .filter(renderedInDom);
      const streamingStatusContainers = [...root.querySelectorAll<HTMLElement>("[data-streaming-response-status]")]
        .filter(renderedInDom);
      // CHATGPT_COMMENTARY_CLASSIFIER_BEGIN
      // Self-contained so the test suite can execute this exact source against a synthetic DOM;
      // it must not close over anything from the surrounding evaluate scope.
      const selectChatGptAnswerRoots = (
        markdownRoots: HTMLElement[],
        statusContainers: HTMLElement[],
      ): { commentaryRoots: HTMLElement[]; answerRoots: HTMLElement[] } => {
        const firstStatusContainer = statusContainers[0];
        const commentary = markdownRoots.filter(candidate => (
          candidate.closest("[data-streaming-response-status]") !== null
          // Chain-of-thought components carry reasoning, never the final answer, so containment is
          // a position-independent commentary signal. Position alone cannot separate "commentary
          // between two status containers" from "answer between two tool calls".
          || candidate.closest('[data-testid^="cot-v5"]') !== null
          // Only Markdown that precedes the FIRST status container is prior commentary. Keying
          // this on "some status follows me" silently reclassified answer text as commentary as
          // soon as a second tool call opened another status container below it, which both zeroed
          // the visible text and dropped every answer chunk emitted between tool calls.
          || (firstStatusContainer !== undefined && Boolean(
            // 4 is Node.DOCUMENT_POSITION_FOLLOWING, inlined to keep this function standalone.
            candidate.compareDocumentPosition(firstStatusContainer) & 4,
          ))
        ));
        return {
          commentaryRoots: commentary,
          answerRoots: markdownRoots.filter(candidate => !commentary.includes(candidate)),
        };
      };
      // CHATGPT_COMMENTARY_CLASSIFIER_END
      const classified = unitKeyAnswer
        ? { commentaryRoots: [] as HTMLElement[], answerRoots: allMarkdownRoots }
        : selectChatGptAnswerRoots(allMarkdownRoots, streamingStatusContainers);
      // Measured 29.09 in the new app shell: until the answer unit exists, the response is the agent
      // activity block (the parent of the agent-start marker). It lists the model's commentary as
      // primary-tone Markdown between ChatGPT's own tool rows and tertiary-tone action summaries, and
      // ChatGPT removes the whole block once the answer unit appears. So none of it is answer text.
      const activityContainers = [...root.querySelectorAll<HTMLElement>("[data-chatgpt-agent-turn-start]")]
        .map(marker => marker.parentElement)
        .filter((container): container is HTMLElement => container !== null);
      const activityCommentaryRoots = unitKeyAnswer ? [] : [
        ...root.querySelectorAll<HTMLElement>('[data-markdown-text-style="assistant-message"]'),
      ].filter(candidate => candidate.getAttribute("data-markdown-text-tone") !== "tertiary"
        && candidate.closest("[data-content-search-unit-key]") === null
        && !candidate.parentElement?.closest("[data-markdown-text-style]")
        && activityContainers.some(container => container.contains(candidate))
        && !classified.commentaryRoots.includes(candidate)
        && !classified.answerRoots.includes(candidate))
        .filter(renderedInDom);
      const activityCommentarySet = new Set(activityCommentaryRoots);
      const commentaryRoots = [...classified.commentaryRoots, ...activityCommentaryRoots];
      const renderedRoots = classified.answerRoots;
      // CHATGPT_MARKDOWN_CONTENT_BEGIN
      const chatGptMarkdownContent = (markdownRoot: HTMLElement): HTMLElement => {
        const content = markdownRoot.cloneNode(true) as HTMLElement;
        const codeBlockSelector = 'pre, [data-markdown-copy="code-block"]';
        // 29.09: ChatGPT's newest renderer draws a code block as a CodeMirror editor with no
        // <code> element, and CodeMirror only renders the lines near the viewport: a 61-line
        // block reached Codex as lines 42-60, and on another run as lines 1-35. The live editor
        // still holds the whole document, and a clone carries none of that state, so read each
        // block's full code from the live DOM here, paired with its clone by position.
        // While the answer streams the same block is first a plain <code>, then <pre><code>, and only
        // then the editor; none of the first two carries the language. The fence language has to be
        // the same in all three, or a block committed mid-stream loses it, so it is read from the
        // editor, the code block component's props, or the (copy-excluded) toolbar label.
        const liveBlocks = Array.from(markdownRoot.querySelectorAll(codeBlockSelector));
        const clonedBlocks = Array.from(content.querySelectorAll(codeBlockSelector));
        const editorCode = new Map<Element, { text?: string; language?: string }>();
        const validLanguage = (value: unknown): string | undefined => {
          const language = typeof value === "string" ? value.trim().toLowerCase() : "";
          return /^[\w+#.-]{1,40}$/.test(language) ? language : undefined;
        };
        if (liveBlocks.length === clonedBlocks.length) {
          liveBlocks.forEach((live, index) => {
            if (live.parentElement?.closest(codeBlockSelector)) return;
            const fiberKey = Object.keys(live).find(key => key.startsWith("__reactFiber$"));
            const fiberProps: Array<Record<string, unknown>> = [];
            let fiber = fiberKey
              ? (live as unknown as Record<string, { return?: unknown; memoizedProps?: Record<string, unknown> }>)[fiberKey]
              : undefined;
            for (let depth = 0; fiber && depth < 8; depth += 1) {
              if (fiber.memoizedProps && typeof fiber.memoizedProps === "object") fiberProps.push(fiber.memoizedProps);
              fiber = fiber.return as typeof fiber;
            }
            const editor = live.querySelector(".cm-content") as (HTMLElement & {
              cmTile?: { view?: { state?: { doc?: { toString(): string } } } };
            }) | null;
            let text: string | undefined;
            if (editor) {
              try {
                const doc = editor.cmTile?.view?.state?.doc?.toString();
                if (typeof doc === "string") text = doc;
              } catch {
                // Editor internals are not an interface; the fallbacks below still apply.
              }
              // The copy button's own source: the code block component's clipboard content.
              if (text === undefined) {
                const clipboard = fiberProps.find(props => typeof props.clipboardContent === "string")?.clipboardContent;
                if (typeof clipboard === "string") text = clipboard;
              }
              // Rendered lines are the whole document only when CodeMirror skipped nothing.
              if (text === undefined && !editor.querySelector(".cm-gap")) {
                text = Array.from(editor.children)
                  .filter(line => line.classList.contains("cm-line"))
                  .map(line => (line.textContent ?? "").replace(/\u200b/g, ""))
                  .join("\n");
              }
            }
            const label = live.querySelector('[data-markdown-copy="exclude"]')?.firstElementChild?.textContent;
            const language = validLanguage(editor?.getAttribute("data-language"))
              ?? validLanguage(fiberProps.find(props => typeof props.language === "string")?.language)
              ?? validLanguage(label);
            if (text === undefined && language === undefined) return;
            editorCode.set(clonedBlocks[index]!, {
              ...(text !== undefined ? { text } : {}),
              ...(language ? { language } : {}),
            });
          });
        }
        // ChatGPT marks what its own Markdown copy leaves out (a code block's language label,
        // copy and run buttons); leave out the same.
        for (const excluded of Array.from(content.querySelectorAll('[data-markdown-copy="exclude"]'))) {
          excluded.remove();
        }
        // Writing cards expose a copy-content boundary separate from their title,
        // format picker and other changing controls. Keep only that owned content.
        const writingCard = '[data-markdown-copy="rich-block"]';
        const cards = [...(content.matches(writingCard) ? [content] : []),
          ...Array.from(content.querySelectorAll<HTMLElement>(writingCard))];
        for (const card of cards.reverse()) {
          const bodies = Array.from(card.querySelectorAll('[data-markdown-copy-content="true"]'))
            .filter(body => body.closest(writingCard) === card);
          if (bodies.length !== 1) continue;
          const children = Array.from(bodies[0]!.childNodes);
          card.textContent = "";
          for (const child of children) card.appendChild(child);
        }
        // These are embedded renderers, not Markdown answer text. Their loading labels, controls
        // and plot axes change independently of generation (including after a later paragraph).
        // Keep their UI out of both the emitted HTML and the text consistency fingerprint.
        // Also remove the controls/media already excluded by chatGptHtmlToMarkdown, so their
        // accessibility labels cannot become consistency fingerprints for untransmitted text.
        // Ordinary code blocks, surrounding prose and the original observed DOM remain intact.
        for (const widget of Array.from(content.querySelectorAll(
          ".chart-widget-container, [data-code-block-preview-pane], button, script, style, svg, img, picture, source",
        ))) widget.remove();
        // The new renderer wraps code in DIVs, including a localized toolbar that can
        // disappear on completion. Project only the code into PRE before fingerprinting
        // and Markdown conversion; otherwise the toolbar changes the committed text and
        // Turndown collapses code newlines as if they were ordinary inline whitespace.
        for (const block of Array.from(content.querySelectorAll(codeBlockSelector))) {
          if (block.parentElement?.closest(codeBlockSelector)) continue;
          const editor = editorCode.get(block);
          const codes = block.querySelectorAll("code");
          if (editor?.text === undefined && codes.length !== 1) continue;
          let code: HTMLElement;
          if (editor?.text !== undefined) {
            code = content.ownerDocument.createElement("code");
            code.textContent = editor.text;
          } else {
            code = codes[0]!.cloneNode(true) as HTMLElement;
          }
          // Turndown writes the fence language from a `language-*` class on the code element.
          if (editor?.language && !/(^|\s)language-/.test(code.getAttribute("class") ?? "")) {
            code.setAttribute("class", `language-${editor.language}`);
          }
          const pre = block.tagName === "PRE" ? block : content.ownerDocument.createElement("pre");
          block.textContent = "";
          pre.appendChild(code);
          if (pre !== block) block.appendChild(pre);
        }
        // The same renderer draws inline code as a marked span rather than <code>, so Turndown
        // escaped it as prose: `dosya_adi_v2.txt` reached Codex as dosya\_adi\_v2.txt.
        for (const span of Array.from(content.querySelectorAll('[data-markdown-copy="inline-code"]'))) {
          if (span.closest(codeBlockSelector)) continue;
          const code = content.ownerDocument.createElement("code");
          code.textContent = span.textContent ?? "";
          span.replaceWith(code);
        }
        // A unit-key answer opens with a visually hidden "ChatGPT said:" heading; it is not answer text.
        for (const heading of Array.from(content.children)) {
          if (heading.matches(".sr-only, :is(h1, h2, h3, h4, h5, h6)[data-conversation-role]")) heading.remove();
        }
        return content;
      };
      // ChatGPT may merge adjacent `.markdown` roots or virtualize an earlier prefix while a streamed
      // answer is finalized. Root boundaries and visible indices therefore are not identity:
      // flatten semantic blocks and preserve ChatGPT's source ranges across that reparenting.
      const flattenedMarkdownSegments: Array<{
        tag: string;
        html: string;
        text: string;
        group?: string;
        sourceStart?: number;
        sourceEnd?: number;
      }> = [];
      const blockMarkdownTags = new Set([
        "address", "article", "aside", "blockquote", "div", "dl", "fieldset", "figcaption",
        "figure", "footer", "form", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr",
        "li", "main", "nav", "ol", "p", "pre", "section", "table", "ul",
      ]);
      const markdownText = (element: HTMLElement): string => {
        // Detached content has no layout-derived innerText. Preserve textual line boundaries
        // explicitly: plain textContent would conflate "A<br>B" with "AB" in the guard.
        const parts: string[] = [];
        const blockBoundary = () => {
          if (parts.length > 0 && !parts.at(-1)!.endsWith("\n")) parts.push("\n");
        };
        const visit = (node: Node) => {
          if (node.nodeType === Node.TEXT_NODE) parts.push(node.textContent ?? "");
          if (!(node instanceof HTMLElement)) return;
          const tag = node.tagName.toLowerCase();
          const block = blockMarkdownTags.has(tag);
          if (block) blockBoundary();
          if (tag === "br") parts.push("\n");
          node.childNodes.forEach(visit);
          if (block) blockBoundary();
        };
        visit(element);
        return parts.join("").trim();
      };
      // CHATGPT_MARKDOWN_CONTENT_END
      let listGroupIndex = 0;
      const sourceRange = (candidate: Element): { sourceStart: number; sourceEnd: number } | undefined => {
        const startAttribute = candidate.getAttribute("data-start");
        const endAttribute = candidate.getAttribute("data-end");
        if (startAttribute === null || endAttribute === null) return undefined;
        if (!startAttribute.trim() || !endAttribute.trim()) return undefined;
        const sourceStart = Number(startAttribute);
        const sourceEnd = Number(endAttribute);
        return Number.isFinite(sourceStart) && Number.isFinite(sourceEnd) && sourceEnd >= sourceStart
          ? { sourceStart, sourceEnd }
          : undefined;
      };
      const appendBlockSegment = (child: HTMLElement) => {
        const tag = child.tagName.toLowerCase();
        const childRange = sourceRange(child);
        const listItems = tag === "ol" || tag === "ul"
          ? [...child.children].filter(candidate => candidate.tagName === "LI") as HTMLElement[]
          : [];
        if (listItems.length === 0) {
          flattenedMarkdownSegments.push({
            tag,
            html: child.outerHTML,
            text: markdownText(child),
            ...childRange,
          });
          return;
        }

        const group = childRange
          ? `list:${childRange.sourceStart}:${tag}`
          : `list:${listGroupIndex++}:${tag}`;
        const orderedStart = tag === "ol" ? Number(child.getAttribute("start") ?? "1") : undefined;
        listItems.forEach((item, itemIndex) => {
          const shell = child.cloneNode(false) as HTMLElement;
          shell.removeAttribute("data-is-last-node");
          if (orderedStart !== undefined && Number.isFinite(orderedStart)) {
            shell.setAttribute("start", String(orderedStart + itemIndex));
          }
          shell.append(item.cloneNode(true));
          flattenedMarkdownSegments.push({
            tag: `${tag}:item`,
            html: shell.outerHTML,
            text: markdownText(item),
            group,
            ...sourceRange(item),
          });
        });
      };
      renderedRoots.map(chatGptMarkdownContent).forEach((markdownRoot) => {
        const children = [...markdownRoot.children] as HTMLElement[];
        const hasBlockChildren = children.some(child => blockMarkdownTags.has(child.tagName.toLowerCase()));
        if (!hasBlockChildren) {
          if (markdownRoot.innerHTML.trim()) flattenedMarkdownSegments.push({
            tag: "root",
            html: markdownRoot.innerHTML,
            text: markdownText(markdownRoot),
            ...sourceRange(markdownRoot),
          });
          return;
        }

        let inlineRun: Node[] = [];
        const flushInlineRun = () => {
          if (inlineRun.length === 0) return;
          const nodes = inlineRun;
          inlineRun = [];
          const shell = document.createElement("span");
          nodes.forEach(node => shell.append(node.cloneNode(true)));
          const text = markdownText(shell);
          if (text) {
            const rangedElements = nodes.flatMap(node => node instanceof Element
              ? [node, ...node.querySelectorAll<HTMLElement>("[data-start][data-end]")]
              : []);
            const ranges = rangedElements
              .map(sourceRange)
              .filter((range): range is { sourceStart: number; sourceEnd: number } => range !== undefined);
            flattenedMarkdownSegments.push({
              tag: "inline",
              html: shell.outerHTML,
              text,
              ...(ranges.length > 0 ? {
                sourceStart: Math.min(...ranges.map(range => range.sourceStart)),
                sourceEnd: Math.max(...ranges.map(range => range.sourceEnd)),
              } : {}),
            });
          }
        };

        markdownRoot.childNodes.forEach((node) => {
          if (node instanceof HTMLElement && blockMarkdownTags.has(node.tagName.toLowerCase())) {
            flushInlineRun();
            appendBlockSegment(node);
            return;
          }
          inlineRun.push(node);
        });
        flushInlineRun();
      });
      const markdownSegments = flattenedMarkdownSegments.map((segment, index, segments) => ({
        key: segment.sourceStart !== undefined
          ? `${segment.sourceStart}:${segment.tag}`
          : `${index}:${segment.tag}`,
        tag: segment.tag,
        html: segment.html,
        text: segment.text,
        ...(segment.group ? { group: segment.group } : {}),
        ...(segment.sourceStart !== undefined ? { sourceStart: segment.sourceStart } : {}),
        ...(segment.sourceEnd !== undefined ? { sourceEnd: segment.sourceEnd } : {}),
        streamable: index < segments.length - 1,
      }));
      const rendered = renderedRoots.at(-1);
      const completionAction = rendered
        ? [...exchange.querySelectorAll<HTMLElement>(options.completionActionSelector)]
          .filter(renderedInDom)
          .find(candidate => !rendered.contains(candidate)
            && Boolean(rendered.compareDocumentPosition(candidate) & Node.DOCUMENT_POSITION_FOLLOWING))
        : undefined;
      const completionActionSet = new Set(completionAction ? [completionAction] : []);
      const candidates = new Map<HTMLElement, ChatGptVisibleTraceBlock["kind"]>();
      renderedRoots.forEach(candidate => candidates.set(candidate, "answer"));
      commentaryRoots.forEach(candidate => candidates.set(candidate, "commentary"));
      const overlapsRenderedAnswer = (candidate: HTMLElement): boolean => renderedRoots.some(rendered => (
        candidate.contains(rendered) || rendered.contains(candidate)
      ));
      const overlapsCommentary = (candidate: HTMLElement): boolean => commentaryRoots.some(commentary => (
        candidate.contains(commentary) || commentary.contains(candidate)
      ));
      const statusSemantic = (candidate: HTMLElement): HTMLElement => {
        // Current cot-v5 action rows expose the semantic text on their item anchor while the
        // discoverable data-testid lives on a textless icon below it. Promote that descendant to
        // the owned row; otherwise every non-button action is silently filtered as empty text.
        return candidate.closest<HTMLElement>("button")
          ?? candidate.closest<HTMLElement>("[data-item-anchor]")
          ?? candidate;
      };
      const traceText = (candidate: HTMLElement): string => {
        const ariaLabel = candidate.getAttribute("aria-label")?.trim();
        if (ariaLabel) return ariaLabel;
        // Animated ChatGPT action counters visually split a phrase around the changing number, so
        // `innerText` can become `Searching websites\n3`. The button's screen-reader label already
        // carries the stable semantic phrase (`Searching 3 websites`) without enclosing unrelated
        // commentary from the surrounding streaming-status container.
        const screenReaderText = [...candidate.querySelectorAll<HTMLElement>(".sr-only")]
          .map(element => element.textContent?.replace(/\s+/g, " ").trim() ?? "")
          .find(Boolean);
        return screenReaderText || candidate.innerText.trim();
      };
      const traceKey = (candidate: HTMLElement, kind: ChatGptVisibleTraceBlock["kind"]): string | undefined => {
        const statusContainer = candidate.closest<HTMLElement>("[data-streaming-response-status]");
        const itemAnchor = candidate.closest<HTMLElement>("[data-item-anchor]");
        if (!statusContainer || !itemAnchor) return undefined;
        const anchorIndex = [...statusContainer.querySelectorAll<HTMLElement>("[data-item-anchor]")]
          .indexOf(itemAnchor);
        return anchorIndex >= 0 ? `${kind}:anchor:${anchorIndex}` : undefined;
      };
      const hasFollowingRenderedSibling = (candidate: HTMLElement): boolean => {
        const itemAnchor = candidate.closest<HTMLElement>("[data-item-anchor]");
        for (
          let sibling = itemAnchor?.nextElementSibling;
          sibling;
          sibling = sibling.nextElementSibling
        ) {
          if (sibling instanceof HTMLElement && renderedInDom(sibling) && sibling.innerText.trim()) {
            return true;
          }
        }
        return false;
      };
      // An activity commentary is done once a tool row or later commentary follows it. The last one
      // before the answer may never get one: ChatGPT drops the block as the answer unit appears. A
      // finished sentence therefore also counts; the trace tracker still waits for it to hold still.
      const activityCommentaryComplete = (candidate: HTMLElement): boolean => {
        for (let sibling = candidate.nextElementSibling; sibling; sibling = sibling.nextElementSibling) {
          if (sibling instanceof HTMLElement && renderedInDom(sibling) && sibling.innerText.trim()) return true;
        }
        return /[.!?:…]["'”’)\]]*$/.test(candidate.innerText.trim());
      };
      root.querySelectorAll<HTMLElement>(
        'button, [role="status"], [aria-busy="true"], [data-testid*="cot"], [data-testid*="reason"], [data-testid*="thought"]',
      ).forEach(candidate => {
        if (completionActionSet.has(candidate)) return;
        if (overlapsRenderedAnswer(candidate) || overlapsCommentary(candidate)) return;
        const semantic = statusSemantic(candidate);
        // A renderer may wrap the final Markdown in a reason/status container. That wrapper and
        // its descendants still belong exclusively to the final-answer stream; assigning either
        // side to the trace stream duplicates or truncates the answer under Codex's `Working` UI.
        if (!overlapsRenderedAnswer(semantic)
          && !overlapsCommentary(semantic)
          && !candidates.has(semantic)) {
          candidates.set(semantic, "status");
        }
      });
      root.querySelectorAll<HTMLElement>("[data-streaming-response-status]").forEach(container => {
        if (!overlapsRenderedAnswer(container)
          && !overlapsCommentary(container)
          && ![...candidates.keys()].some(candidate => container.contains(candidate))) {
          candidates.set(container, "status");
        }
      });
      const traceByKey = new Map<string, ChatGptVisibleTraceBlock>();
      [...candidates]
        .filter(([candidate]) => renderedInDom(candidate))
        .sort(([left], [right]) => left === right
          ? 0
          : left.compareDocumentPosition(right) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1)
        .map(([candidate, kind]) => ({
          kind,
          text: traceText(candidate),
          key: traceKey(candidate, kind),
          ...(kind === "commentary" ? {
            complete: activityCommentarySet.has(candidate)
              ? activityCommentaryComplete(candidate)
              : hasFollowingRenderedSibling(candidate),
          } : {}),
          // Footer controls such as the model picker and overflow menu are siblings of the final
          // Markdown inside the assistant turn. They are UI, not model trace. Real action buttons
          // are scoped by ChatGPT's streaming-status container.
          uiControl: candidate.matches("button")
            && candidate.closest("[data-streaming-response-status]") === null,
        }))
        .filter(block => block.text.length > 0)
        .forEach((block, index) => {
          const key = block.key ?? `${block.kind}:fallback:${index}`;
          const previous = traceByKey.get(key);
          if (!previous || block.text.length > previous.text.length) traceByKey.set(key, block);
        });
      const traceBlocks = [...traceByKey.values()].map((block, index, blocks) => ({
        ...block,
        ...(block.kind === "commentary" ? {
          complete: block.complete === true || index < blocks.length - 1,
        } : {}),
      }));
      const stoppedThinkingVisible = (() => {
        // Only ChatGPT UI in the bound response may terminate the turn. A model quoting this
        // phrase in its answer or reasoning is ordinary content, not a stopped-thinking status.
        // Match the site's observed labels regardless of the account/document language.
        const labels = new Set<string>(options.stoppedThinkingLabels);
        const isStoppedLabel = (value: string | null): boolean => labels.has(value?.replace(/\s+/g, " ").trim() ?? "");
        const isStatus = (candidate: HTMLElement): boolean => {
          if (overlapsRenderedAnswer(candidate) || overlapsCommentary(candidate)
            || candidate.closest("pre, code, blockquote")) return false;
          for (let element: HTMLElement | null = candidate; element; element = element.parentElement) {
            if (!renderedInDom(element)) return false;
          }
          return true;
        };
        const ariaMatch = Array.from(root.querySelectorAll<HTMLElement>("[aria-label]"))
          .some(candidate => isStoppedLabel(candidate.getAttribute("aria-label")) && isStatus(candidate));
        if (ariaMatch) return true;
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (!isStoppedLabel(node.textContent)) continue;
          const parent = node.parentElement;
          if (parent && isStatus(parent)) return true;
        }
        return false;
      })();
      return {
        key: observerKey,
        snapshot: {
          responsePresent: true,
          visibleText: renderedRoots.map(answerVisibleText).filter(Boolean).join("\n\n"),
          fullHtml: renderedRoots.map(answerHtml).join(""),
          markdownSegments,
          completionActionVisible: completionAction !== undefined,
          stoppedThinkingVisible,
          traceBlocks,
        },
      };
    }, {
      completionActionSelector: CHATGPT_COMPLETION_ACTION_SELECTOR,
      stoppedThinkingLabels: [...CHATGPT_STOPPED_THINKING_LABELS],
      knownKey: cache?.key,
      attributeFilter: [...CHATGPT_DOM_REVISION_ATTRIBUTES],
    }, { timeout: readTimeoutMs }).catch(error => {
      readTimedOut = error instanceof Error && error.name === "TimeoutError";
      return undefined;
    });
    if (cache) {
      const nextTimeoutMs = nextChatGptResponseReadTimeoutMs(readTimeoutMs, {
        timedOut: readTimedOut,
        elapsedMs: performance.now() - readStartedAt,
      });
      if (nextTimeoutMs > readTimeoutMs) {
        console.warn(
          `[chatgpt-web] response read ran out of its ${readTimeoutMs}ms budget; the next read gets ${nextTimeoutMs}ms`,
        );
      }
      cache.readTimeoutMs = nextTimeoutMs;
    }
    if (!observed) {
      if (responseTurn.page().isClosed()) {
        throw chatGptBrowserTabClosedError();
      }
      return absentResponseDomSnapshot();
    }
    const snapshot = observed.snapshot ?? cache?.snapshot ?? absentResponseDomSnapshot();
    if (observed.snapshot && cache) {
      cache.key = observed.key;
      cache.snapshot = observed.snapshot;
      cache.fullScans = (cache.fullScans ?? 0) + 1;
    } else if (!observed.snapshot && cache?.snapshot) {
      cache.cacheHits = (cache.cacheHits ?? 0) + 1;
    }
    snapshot.traceBlocks = snapshot.traceBlocks
      .map(stripChatGptTraceControlSuffix)
      .filter(block => block.text.length > 0 && !isChatGptTraceControl(block));
    return snapshot;
  }

  private async stalledTurnDiagnostic(page: Page, responseTurn: Locator): Promise<string> {
    const responseState = await responseTurn.count()
      ? await responseTurn.evaluate(element => {
        const root = element as HTMLElement;
        const descriptors = [...root.querySelectorAll<HTMLElement>("[role], [data-testid], button, [aria-label]")]
          .filter(candidate => {
            const style = getComputedStyle(candidate);
            return style.visibility !== "hidden" && style.display !== "none";
          })
          .slice(-80)
          .map(candidate => ({
            tag: candidate.tagName.toLowerCase(),
            role: candidate.getAttribute("role"),
            testId: candidate.getAttribute("data-testid"),
            ariaLabelChars: candidate.getAttribute("aria-label")?.length ?? 0,
            titleChars: candidate.getAttribute("title")?.length ?? 0,
            textChars: (candidate.innerText ?? candidate.textContent ?? "").trim().length,
          }));
        return {
          textChars: (root.innerText ?? root.textContent ?? "").trim().length,
          htmlChars: root.innerHTML.length,
          descriptors,
        };
      })
      : { text: "", descriptors: [] };
    const overlays = await page.locator('[role="dialog"], [role="alert"], [role="status"]').evaluateAll(elements => (
      elements
        .filter(element => {
          const candidate = element as HTMLElement;
          const style = getComputedStyle(candidate);
          return style.visibility !== "hidden" && style.display !== "none";
        })
        .slice(-30)
        .map(element => {
          const candidate = element as HTMLElement;
          return {
            role: candidate.getAttribute("role"),
            testId: candidate.getAttribute("data-testid"),
            ariaLabelChars: candidate.getAttribute("aria-label")?.length ?? 0,
            textChars: (candidate.innerText ?? candidate.textContent ?? "").trim().length,
          };
        })
    )).catch(() => [] as Array<Record<string, string | null>>);
    return redactChatGptUiDiagnostic(JSON.stringify({ response: responseState, overlays }));
  }

  private async runExclusive(turn: BrowserTurn): Promise<string> {
    if (turn.abortSignal?.aborted) throw new DOMException("ChatGPT web turn aborted", "AbortError");
    if (this.config.browserHost !== "launcher") return this.runBrowserTurn(turn);

    const lease = await notifyLauncherTurn(this.config.browserHostDescriptorPath!, {
      phase: "start",
      traceId: turn.traceId,
      helperPid: process.pid,
      ...(turn.conversationKey ? { conversationKey: turn.conversationKey } : {}),
      ...((turn.conversationKey
        && (turn.nativeConnector || turn.capabilities.localToolsEnabled || turn.requireRetainedConversation))
        ? { connectorIdentity: this.config.appName }
        : {}),
      ...(turn.requireRetainedConversation ? { requireRetainedConversation: true } : {}),
    }).catch(error => {
      if (error instanceof LauncherBrowserTurnCancelledError) throw chatGptBrowserTabClosedError();
      if (error instanceof LauncherRetainedConversationUnavailableError) {
        throw chatGptRetainedConversationUnavailableError();
      }
      throw error;
    });
    const surfaceId = lease.surfaceId;
    const reused = lease.reused === true;
    let terminal: "completed" | "failed" | "aborted" = "completed";
    let terminalMessage: string | undefined;
    let originalError: unknown;
    let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
    let heartbeatInFlight = false;
    let lastHeartbeatFailureAt = 0;
    const sendHeartbeat = () => {
      if (heartbeatInFlight) return;
      heartbeatInFlight = true;
      void notifyLauncherTurn(this.config.browserHostDescriptorPath!, {
        phase: "heartbeat",
        traceId: turn.traceId,
        helperPid: process.pid,
      }, LAUNCHER_TURN_HEARTBEAT_TIMEOUT_MS).catch(error => {
        const now = Date.now();
        if (now - lastHeartbeatFailureAt < 30_000) return;
        lastHeartbeatFailureAt = now;
        console.warn(
          `[chatgpt-web] launcher turn heartbeat failed for ${turn.traceId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }).finally(() => {
        heartbeatInFlight = false;
      });
    };
    try {
      if (!surfaceId) throw new Error("Launcher did not lease a browser tab for the ChatGPT turn");
      if (turn.requireRetainedConversation && !reused) {
        throw chatGptRetainedConversationUnavailableError();
      }
      if (reused && !turn.prepareResume) {
        throw new Error("Launcher reused a ChatGPT conversation without a continuation prompt");
      }
      await turn.onPreparedSelected?.(reused);
      heartbeatTimer = setInterval(sendHeartbeat, LAUNCHER_TURN_HEARTBEAT_INTERVAL_MS);
      heartbeatTimer.unref?.();
      return await this.runBrowserTurn(turn, surfaceId, undefined, reused);
    } catch (error) {
      originalError = error;
      terminal = error instanceof ChatGptCompactionHandoffAccepted
        ? "completed"
        : (error instanceof DOMException && error.name === "AbortError")
        || (error instanceof ChatGptWebAdapterError && error.code === "client_cancelled")
        ? "aborted"
        : "failed";
      terminalMessage = error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500);
      throw error;
    } finally {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      // 30.09: a reused conversation whose page was never acquired (browser_page timed out after 60 s
      // behind a heavy parallel turn) received nothing. Releasing it made Codex's retries resend the
      // whole history as a fresh multipart conversation that ChatGPT refused at part 5, five times
      // over, so the launcher may keep it for the retry.
      const sendStarted = this.launcherSendStarted?.has(turn.traceId) === true;
      const untouched = terminal === "failed"
        && reused
        && turn.retainConversation === true
        && (this.acquiredLauncherPages?.has(turn.traceId) !== true
          // 30.09: ChatGPT's attachment limit refuses the files before anything is sent. The
          // conversation is intact, and dropping it left the fallback image turn "no longer
          // available" and made the next request resend the whole history.
          || (originalError instanceof ChatGptAttachmentLimitError && !sendStarted));
      // 30.09: a steering message (a newer native instruction) superseded this response, and the
      // conversation was dropped, so the steered request resent the whole history as a fresh
      // conversation (6 parts, 112 s of silence). Keep it when it is in a clean state: nothing was
      // sent into a reused conversation, or the response was stopped and its generation ended.
      const continuesAfterSteering = terminal === "aborted"
        && turn.abortSignal?.reason instanceof ChatGptTurnSupersededError
        && turn.retainConversation === true
        && this.acquiredLauncherPages?.has(turn.traceId) === true
        && (sendStarted
          ? this.cleanlyStoppedLauncherTurns?.has(turn.traceId) === true
          : reused);
      this.acquiredLauncherPages?.delete(turn.traceId);
      this.launcherSendStarted?.delete(turn.traceId);
      this.cleanlyStoppedLauncherTurns?.delete(turn.traceId);
      try {
        const release = await notifyLauncherTurn(this.config.browserHostDescriptorPath!, {
          phase: "end",
          traceId: turn.traceId,
          helperPid: process.pid,
          status: terminal,
          ...(terminalMessage ? { message: terminalMessage } : {}),
          ...(terminal === "completed" && turn.retainConversation ? { retain: true } : {}),
          ...(untouched ? { retain: true, untouched: true } : {}),
          ...(continuesAfterSteering
            ? {
              retain: true,
              superseded: true,
              ...(turn.nativeConnector || turn.capabilities.localToolsEnabled ? { connectorBound: true } : {}),
            }
            : {}),
          ...(terminal === "completed" && (turn.nativeConnector || turn.capabilities.localToolsEnabled)
            ? { connectorBound: true }
            : {}),
        });
        if (release.cancelledByUser) throw chatGptBrowserTabClosedError();
      } catch (controlError) {
        if (controlError instanceof ChatGptWebAdapterError && controlError.code === "client_cancelled") {
          throw controlError;
        }
        if (!originalError) throw controlError;
        console.error(
          `[chatgpt-web] launcher turn-end notification failed after browser error: ${controlError instanceof Error ? controlError.message : String(controlError)}`,
        );
      }
    }
  }

  private async runBrowserTurn(
    turn: BrowserTurn,
    launcherSurfaceId?: string,
    maintenancePage?: Page,
    reuseConversation = false,
  ): Promise<string> {
    const reactionStartedAt = performance.now();
    if (turn.abortSignal?.aborted) throw new DOMException("ChatGPT web turn aborted", "AbortError");
    if ((turn.externalProgress !== undefined) !== (turn.completionFence !== undefined)) {
      throw new Error("Tool-capable ChatGPT turns require both progress and terminal-fence transports");
    }
    if ((turn.captureLunaCheckpoint === true) !== (turn.onLunaCheckpoint !== undefined)) {
      throw new Error("ChatGPT Luna checkpoint capture requires exactly one checkpoint callback");
    }
    if (turn.captureLunaCheckpoint && turn.modelId !== CHATGPT_WEB_LUNA_MODEL_ID) {
      throw new Error("Private rolling checkpoint capture is valid only for ChatGPT Luna");
    }
    const browserCapabilities = turn.nativeConnector
      ? { ...turn.capabilities, localToolsEnabled: true }
      : turn.capabilities;
    const requestedMode = resolveChatGptWebModelMode(turn.modelId, turn.reasoning, browserCapabilities);
    const prepare = reuseConversation ? turn.prepareResume : turn.prepare;
    if (!prepare) throw new Error("The retained ChatGPT conversation has no continuation prompt");
    const prepared = await prepare();
    // Validate only the selected physical message, not canonical history used for usage estimates.
    assertChatGptPromptAttachments(prepared);
    const promptContext = chatGptPromptContextText(prepared);
    console.info(
      `[chatgpt-web] browser turn ${turn.traceId} prompt chars=${promptContext.length}`
      + ` message=${prepared.text.length} parts=${prepared.multipart ? prepared.multipart.parts.length : 1}`
      + ` reused=${reuseConversation} conversation=${turn.conversationKey?.slice(0, 12) ?? "none"}`
      + ` ladder=${chatGptPromptPrefixLadder(promptContext)}`,
    );
    const diagnostics = new ChatGptBrowserDiagnostics(
      turn.traceId,
      this.config.browserDiagnosticsPath ?? join(getConfigDir(), "diagnostics", "browser-turns"),
      this.config.appName,
    );
    let turnConnection: Browser | undefined;
    let managedPage: Page | undefined;
    let diagnosticPage: Page | undefined;
    const submissionRejection = new ChatGptSubmissionRejectionObserver();
    let stopToolBoundaryWatch: (() => void) | undefined;
    this.reactionTimings?.set(turn.traceId, { startedAt: reactionStartedAt, stages: new Map() });
    try {
      if (turn.abortSignal?.aborted) throw new DOMException("ChatGPT web turn aborted", "AbortError");
      // Validate only the selected physical message, not canonical history used for usage estimates.
      assertChatGptPromptAttachments(prepared);
      const multipartTransactionId = prepared.multipart
        ? `ctx_${randomUUID().replaceAll("-", "")}`
        : undefined;
      const multipartStages = prepared.multipart && multipartTransactionId
        ? prepared.multipart.parts.slice(0, -1).map((payload, index) => formatChatGptWebMultipartStage(
          payload,
          multipartTransactionId,
          index + 1,
          prepared.multipart!.parts.length,
        ))
        : undefined;
      const multipartFinalPrompt = prepared.multipart && multipartTransactionId
        ? formatChatGptWebMultipartCommit(prepared.multipart, multipartTransactionId)
        : undefined;
      const estimatedInputTokens = estimateCompiledChatGptWebInputTokens(prepared, turn.modelId);
      const estimatedMessageTokens = estimateCompiledChatGptWebMessageTokens(prepared, turn.modelId);
      const maxMessageChars = compiledChatGptWebMaxMessageChars(prepared);
      const maxStageMessageTokens = multipartStages
        ? Math.max(...multipartStages.map(stage => estimateTokens(stage.text, turn.modelId)))
        : undefined;
      const maxStageChars = multipartStages
        ? Math.max(...multipartStages.map(stage => stage.text.length))
        : undefined;
      const stagingMode = multipartStages
        ? resolveChatGptWebMultipartStagingMode(
          turn.modelId,
          browserCapabilities,
          maxStageMessageTokens!,
          maxStageChars!,
        )
        : requestedMode;
      if (prepared.multipart) {
        assertChatGptWebMultipartInputWithinLimits(
          estimatedInputTokens,
          estimatedMessageTokens,
          turn.modelId,
          requestedMode.effort,
          browserCapabilities,
          maxMessageChars,
          prepared.multipart.parts.length,
          multipartStages
            && multipartFinalPrompt
            && maxStageMessageTokens !== undefined
            && maxStageChars !== undefined ? {
            stagingEffort: stagingMode.effort,
            maxStageMessageTokens,
            maxStageChars,
            finalMessageTokens: estimateTokens(multipartFinalPrompt, turn.modelId)
              + skillFileTokens(prepared.skillFiles, turn.modelId),
            finalMessageChars: multipartFinalPrompt.length,
            finalImageTokens: estimateChatGptWebImageTokens(prepared),
          } : undefined,
        );
      } else {
        assertChatGptWebInputWithinLimits(
          estimatedInputTokens,
          estimatedMessageTokens,
          turn.modelId,
          requestedMode.effort,
          browserCapabilities,
          maxMessageChars,
        );
      }
      const deadline = this.config.turnTimeoutMs === undefined
        ? undefined
        : Date.now() + this.config.turnTimeoutMs;
      let page = await this.runStage(turn.traceId, "browser_page", browserStageTimeouts.browserPage, async (abortSignal) => {
        if (maintenancePage) return maintenancePage;
        if (!launcherSurfaceId) {
          const managed = await this.pageForNewTurn();
          if (abortSignal.aborted) {
            await managed.close().catch(() => {});
            throw new DOMException("ChatGPT browser page acquisition aborted", "AbortError");
          }
          return managed;
        }
        const connection = await connectLauncherBrowserHost(
          this.config.browserHostDescriptorPath!,
          browserStageTimeouts.browserPage,
          launcherSurfaceId,
          abortSignal,
        );
        if (abortSignal.aborted) {
          await connection.browser.close().catch(() => {});
          throw new DOMException("ChatGPT browser page acquisition aborted", "AbortError");
        }
        turnConnection = connection.browser;
        this.launcherSurfaceByPage?.set(connection.page, launcherSurfaceId);
        await waitForOperationalChatGptViewport(connection.page, abortSignal);
        return connection.page;
      });
      if (!maintenancePage && !launcherSurfaceId) managedPage = page;
      if (launcherSurfaceId) this.acquiredLauncherPages?.add(turn.traceId);
      diagnosticPage = page;
      const rebindLauncherPage = async (
        attempt: number,
        cause: Error,
        callerSignal?: AbortSignal,
      ): Promise<void> => {
        if (!launcherSurfaceId || !this.config.browserHostDescriptorPath) throw cause;
        console.warn(
          `[chatgpt-web] browser turn ${turn.traceId} is rebinding its existing launcher page after a stalled DOM probe:`
          + ` ${redactChatGptUiDiagnostic(cause.message)}`,
        );
        const previousConnection = turnConnection;
        // The observation timeout races the Playwright operation but cannot cancel the underlying
        // page.evaluate by itself. A failed disconnect is terminal: opening a replacement while
        // the stale probe still owns its transport would recreate the contention this rebind is
        // meant to remove.
        const connection = await connectAfterClosingBrowserConnection(
          previousConnection,
          () => {
            turnConnection = undefined;
            return this.runStage(
              turn.traceId,
              `response_page_rebind_${attempt}`,
              browserStageTimeouts.browserPage,
              async (stageSignal) => {
                const signal = callerSignal
                  ? AbortSignal.any([stageSignal, callerSignal])
                  : turn.abortSignal
                    ? AbortSignal.any([stageSignal, turn.abortSignal])
                    : stageSignal;
                await notifyLauncherTurn(this.config.browserHostDescriptorPath!, {
                  phase: "heartbeat",
                  traceId: turn.traceId,
                  helperPid: process.pid,
                  refreshViewport: true,
                });
                const rebound = await connectLauncherBrowserHost(
                  this.config.browserHostDescriptorPath!,
                  browserStageTimeouts.browserPage,
                  launcherSurfaceId,
                  signal,
                );
                // Own the connection before validating its page: viewport failure still needs
                // the outer diagnostic capture and finally block to release this exact transport.
                turnConnection = rebound.browser;
                diagnosticPage = rebound.page;
                await waitForOperationalChatGptViewport(rebound.page, signal);
                return rebound;
              },
            );
          },
        );
        turnConnection = connection.browser;
        page = connection.page;
        if (launcherSurfaceId) this.launcherSurfaceByPage?.set(page, launcherSurfaceId);
        diagnosticPage = page;
        console.warn(
          `[chatgpt-web] browser turn ${turn.traceId} rebound its existing launcher page after a stalled DOM probe`,
        );
      };
      const recoverPageObservation = async (
        attempt: number,
        cause: ChatGptBrowserObservationTimeoutError,
        baseline: ChatGptSubmissionBaseline,
        checkpoint: "submission-page-rebound" | "assistant-page-rebound",
        abortSignal?: AbortSignal,
      ): Promise<ChatGptSubmissionObservationRecovery> => {
        await rebindLauncherPage(attempt, cause, abortSignal);
        const reboundBaseline: ChatGptSubmissionBaseline = {
          ...baseline,
          userTurns: page.locator(CHATGPT_BROWSER_USER_TURN_SELECTOR),
          responseTurns: page.locator(CHATGPT_BROWSER_ASSISTANT_TURN_SELECTOR),
          domCache: {},
        };
        await diagnostics.capture(page, checkpoint);
        return { page, baseline: reboundBaseline };
      };
      const recoverSubmissionObservation: ChatGptObservationRecovery = (
        attempt,
        cause,
        baseline,
        abortSignal,
      ) => recoverPageObservation(
        attempt,
        cause,
        baseline,
        "submission-page-rebound",
        abortSignal,
      );
      const recoverAssistantObservation: ChatGptObservationRecovery = (
        attempt,
        cause,
        baseline,
        abortSignal,
      ) => recoverPageObservation(
        attempt,
        cause,
        baseline,
        "assistant-page-rebound",
        abortSignal,
      );
      // Rebinding the exact leased page is a browser-ownership operation. Read-only
      // compaction needs it too; acquiring MCP tools is not a prerequisite.
      const launcherObservationRecovery = launcherSurfaceId !== undefined
        && this.config.browserHostDescriptorPath !== undefined;
      await diagnostics.capture(page, "browser-page-acquired");
      const retainedPath = reuseConversation
        ? await this.assertRetainedConversation(page, turn, "before_turn")
        : undefined;
      console.info(
        `[chatgpt-web] browser turn ${turn.traceId} opened (transport=${prepared.multipart ? `multipart-${prepared.multipart.parts.length}` : "inline"}, maxMessageChars=${maxMessageChars}, estimatedInputTokens=${estimatedInputTokens}, images=${prepared.images.length}, contextImages=${prepared.contextImages ?? "?"}, requestImages=${prepared.requestImages ?? "?"}, compactionTrimmedMessages=${prepared.trimmedCompactionMessages ?? 0})`,
      );
      const contextOverflow = chatGptWebContextOverflowWarning(
        estimatedInputTokens,
        resolveChatGptWebContextLimits(turn.modelId as Parameters<typeof resolveChatGptWebContextLimits>[0], requestedMode.effort, browserCapabilities),
      );
      if (contextOverflow) {
        console.warn(
          // Measured against the standard window: Bigger Context lets Codex keep up to three
          // times this before compacting, so there this line is expected, not an overflow.
          `[chatgpt-web] browser turn ${turn.traceId} context above the standard window`
          + ` estimatedInputTokens=${estimatedInputTokens}`
          + ` codexEffectiveContextWindow=${contextOverflow.codexEffectiveContextWindow}`
          + ` modelContextWindow=${contextOverflow.modelContextWindow}`
          + ` excessTokens=${contextOverflow.excessTokens}`,
        );
      }
      if (multipartStages) {
        console.info(
          `[chatgpt-web] browser turn ${turn.traceId} multipart staging effort=${stagingMode.effort}`
          + ` maxStageMessageTokens=${maxStageMessageTokens} maxStageChars=${maxStageChars}`,
        );
      }
      if (!reuseConversation) {
        await this.runStage(
          turn.traceId,
          "temporary_chat_preparation",
          browserStageTimeouts.temporaryChatPreparation,
          () => this.prepareTemporaryChatSurface(
            page,
            checkpoint => diagnostics.capture(page, checkpoint),
          ),
        );
      }
      // A retained lease proves the connector binding, not the current model selection.
      // Reconcile the live control before every submission, including retained continuations.
      let modelControlRetries = 0;
      let mode = await this.runStage(
        turn.traceId,
        "effort_selection",
        browserStageTimeouts.effortSelection,
        async () => {
          for (;;) {
            try {
              return await this.selectModelAndEffort(
                page,
                turn.modelId,
                stagingMode.effort,
                browserCapabilities,
                checkpoint => diagnostics.capture(page, checkpoint),
              );
            } catch (error) {
              if (!isChatGptTransientModelControlError(error)
                || modelControlRetries >= MAX_CHATGPT_TRANSIENT_UI_RETRIES) throw error;
              modelControlRetries += 1;
              await diagnostics.capture(page, "effort-selection-transient-retry");
              await page.reload({
                waitUntil: "domcontentloaded",
                timeout: 5_000,
              });
              if (!reuseConversation) {
                await this.prepareTemporaryChatSurface(
                  page,
                  checkpoint => diagnostics.capture(page, `effort-retry-${checkpoint}`),
                );
              } else {
                await this.activeComposer(page, 5_000, turn.abortSignal);
              }
              await diagnostics.capture(page, "effort-selection-transient-reloaded");
            }
          }
        },
      );
      await diagnostics.capture(page, "effort-selection-complete");

      let finalPrompt = prepared.text;
      if (prepared.multipart && multipartStages && multipartTransactionId && multipartFinalPrompt) {
        for (let index = 0; index < multipartStages.length; index += 1) {
          const stage = multipartStages[index]!;
          // 28.09: ChatGPT now moves a temporary chat from / to /c/<id> once the first stage is
          // saved, and the pre-send check compares the page with the one the effort was chosen
          // on, so every second stage failed with "model controls are unavailable" (it worked
          // on 24.09). Upstream 6.1.x re-proves the selection before each later stage; so does
          // this, without the reload retry above, which would abandon the stages already sent.
          // Only when the pre-send check would refuse it, though: the page moves once, after the
          // first stage, and re-selecting on an unchanged page cost ~2.5 s per stage (28.09: a
          // seven-part context spent 13 s re-choosing an effort that was still selected).
          if (index > 0 && !await this.selectedEffortHolds(page, mode)) {
            mode = await this.runStage(
              turn.traceId,
              `multipart_stage_${index + 1}_effort_selection`,
              browserStageTimeouts.effortSelection,
              () => this.selectModelAndEffort(
                page,
                turn.modelId,
                stagingMode.effort,
                browserCapabilities,
                checkpoint => diagnostics.capture(page, `multipart-${index + 1}-${checkpoint}`),
              ),
            );
          }
          let stageBaseline = await this.captureSubmissionBaseline(page);
          await this.runStage(
            turn.traceId,
            `multipart_stage_${index + 1}_attachment`,
            browserStageTimeouts.promptAttachment,
            (stageSignal) => this.attachPrompt(
              page,
              stage.text,
              false,
              checkpoint => diagnostics.capture(page, `multipart-${index + 1}-${checkpoint}`),
              turn.abortSignal ? AbortSignal.any([stageSignal, turn.abortSignal]) : stageSignal,
            ),
            chatGptSuspensionClock,
            true,
          );
          await diagnostics.capture(page, `multipart-stage-${index + 1}-attachment-complete`);
          if (index === 0 && retainedPath !== undefined) {
            await this.assertRetainedConversation(page, turn, "before_submission", retainedPath);
          }
          stageBaseline = await this.refreshSubmissionBaseline(page, stageBaseline, turn.traceId);
          this.launcherSendStarted?.add(turn.traceId);
          const evidence = await this.runStage(
            turn.traceId,
            `multipart_stage_${index + 1}_send`,
            browserStageTimeouts.multipartStageSend,
            (stageSignal) => this.sendAttachedPrompt(
              page,
              stageBaseline,
              checkpoint => diagnostics.capture(page, `multipart-${index + 1}-${checkpoint}`),
              turn.abortSignal ? AbortSignal.any([stageSignal, turn.abortSignal]) : stageSignal,
              undefined,
              { onSendActivated: async () => {
                mode = await this.confirmEffortBeforeSend(page, mode, () => this.selectModelAndEffort(
                  page,
                  turn.modelId,
                  mode.effort,
                  browserCapabilities,
                  checkpoint => diagnostics.capture(page, `multipart-${index + 1}-presend-${checkpoint}`),
                ));
                submissionRejection.begin(page);
              } },
              undefined,
              launcherObservationRecovery
                ? async (...args) => {
                  const recovered = await recoverSubmissionObservation(...args);
                  stageBaseline = recovered.baseline;
                  return recovered;
                }
                : undefined,
            ),
          );
          console.info(
            `[chatgpt-web] browser turn ${turn.traceId} multipart part ${index + 1}/${prepared.multipart.parts.length} submission accepted evidence=${evidence}`,
          );
          await this.runStage(
            turn.traceId,
            `multipart_stage_${index + 1}_acknowledgement`,
            browserStageTimeouts.multipartStageAcknowledgement,
            async (stageSignal) => {
              const acknowledgementSignal = turn.abortSignal
                ? AbortSignal.any([stageSignal, turn.abortSignal])
                : stageSignal;
              const responseTurn = await this.waitForNewAssistantTurn(
                page,
                stageBaseline,
                deadline,
                acknowledgementSignal,
                // A part still being ingested has produced no MCP activity, so there is no progress
                // to consult here; the dedicated acknowledgement stage owns this wait.
                undefined,
                CHATGPT_MULTIPART_RESPONSE_DOM_GRACE_MS,
                undefined,
                launcherObservationRecovery
                  ? async (...args) => {
                    const recovered = await recoverAssistantObservation(...args);
                    stageBaseline = recovered.baseline;
                    return recovered;
                  }
                  : undefined,
              );
              await this.waitForMultipartAcknowledgement(
                page,
                responseTurn,
                stageBaseline,
                stage,
                deadline,
                acknowledgementSignal,
                turn.externalProgress,
              );
            },
            chatGptSuspensionClock,
          );
          const stageRejection = await submissionRejection.failure();
          if (stageRejection) throw stageRejection;
          await diagnostics.capture(page, `multipart-stage-${index + 1}-acknowledged`);
          await turn.onMultipartStageAcknowledged?.(index + 1);
        }
        // The final part is sent on the /c/<id> page the stages created, so the selection is
        // re-proved there even when the staging and final efforts are the same.
        if (mode.effort !== requestedMode.effort || (mode.selection && mode.selection.url !== page.url())) {
          mode = await this.runStage(
            turn.traceId,
            "final_part_effort_selection",
            browserStageTimeouts.effortSelection,
            () => this.selectModelAndEffort(
              page,
              turn.modelId,
              requestedMode.effort,
              browserCapabilities,
              checkpoint => diagnostics.capture(page, `final-part-${checkpoint}`),
            ),
          );
          await diagnostics.capture(page, "final-part-effort-selected");
        }
        finalPrompt = multipartFinalPrompt;
      }

      let submissionBaseline = await this.captureSubmissionBaseline(page);
      let catalogRefreshAvailable = mode.localTools && !reuseConversation && !prepared.multipart;
      const connectorAttemptBudget: ChatGptConnectorAttemptBudget = { triggerAttempts: 0 };
      let promptRecoveryAvailable = Boolean(launcherSurfaceId && !maintenancePage && !prepared.multipart
        && !turn.compaction && mode.localTools && new URL(page.url()).pathname.startsWith("/c/"));
      for (;;) {
        try {
          await this.runStage(
            turn.traceId,
            "prompt_attachment",
            mode.localTools ? browserStageTimeouts.connectorPromptAttachment : browserStageTimeouts.promptAttachment,
            (stageSignal) => {
              const promptAbortSignal = turn.abortSignal
                ? AbortSignal.any([stageSignal, turn.abortSignal])
                : stageSignal;
              return this.attachPromptWithCompactionRetry(
                page,
                finalPrompt,
                mode.localTools,
                turn.compaction === true,
                submissionBaseline,
                checkpoint => diagnostics.capture(page, checkpoint),
                promptAbortSignal,
                catalogRefreshAvailable,
                connectorAttemptBudget,
                reuseConversation,
                mode.thinkEnabled,
              );
            },
            chatGptSuspensionClock,
            true,
          );
          break;
        } catch (error) {
          if (promptRecoveryAvailable && isRecoverableChatGptPromptPreparationError(error)) {
            promptRecoveryAvailable = false;
            catalogRefreshAvailable = false;
            const expectedPath = new URL(page.url()).pathname;
            await diagnostics.capture(page, "prompt-preparation-recovery-started");
            await this.runStage(
              turn.traceId, "prompt_preparation_recovery", browserStageTimeouts.temporaryChatPreparation,
              async (stageSignal) => {
                const signal = turn.abortSignal ? AbortSignal.any([stageSignal, turn.abortSignal]) : stageSignal;
                await recoverUnsentChatGptPrompt({
                  url: () => page.url(),
                  evidence: () => this.currentSubmissionEvidence(page, submissionBaseline, signal),
                  reload: async () => {
                    await withBrowserTurnAbort(page.reload({ waitUntil: "domcontentloaded", timeout: 60_000 }), signal);
                    submissionBaseline.domCache = {};
                  },
                  verifyRetained: async () => {
                    await this.activeComposer(page, 30_000, signal);
                    await this.assertRetainedConversation(page, turn, "before_submission", expectedPath, {
                      renderWaitMs: CHATGPT_RETAINED_CONVERSATION_RENDER_WAIT_MS,
                      signal,
                    });
                  },
                  signal,
                });
                // The old connector/draft and model controls are not trusted after a reload.
                await this.clearChatGptComposerState(page);
                throwIfPromptAttachmentAborted(signal);
                mode = await this.selectModelAndEffort(page, turn.modelId, requestedMode.effort,
                  browserCapabilities, checkpoint => diagnostics.capture(page, `prompt-recovery-${checkpoint}`));
                if (await this.currentSubmissionEvidence(page, submissionBaseline, signal)) {
                  throw new Error("ChatGPT prompt recovery refused: submission evidence exists after reset");
                }
                await this.assertRetainedConversation(page, turn, "before_submission", expectedPath);
                submissionBaseline = await this.captureSubmissionBaseline(page);
                connectorAttemptBudget.triggerAttempts = 0;
              },
              chatGptSuspensionClock, true,
            );
            await diagnostics.capture(page, "prompt-preparation-recovered");
            continue;
          }
          if (!(error instanceof ChatGptConnectorCatalogStaleError) || !catalogRefreshAvailable) throw error;
          catalogRefreshAvailable = false;
          await diagnostics.capture(page, "connector-catalog-stale");
          await this.runStage(
            turn.traceId,
            "connector_catalog_refresh",
            browserStageTimeouts.temporaryChatPreparation,
            async () => {
              await page.reload({ waitUntil: "domcontentloaded", timeout: 60_000 });
              await this.prepareTemporaryChatSurface(
                page,
                checkpoint => diagnostics.capture(page, checkpoint),
              );
              mode = await this.selectModelAndEffort(
                page,
                turn.modelId,
                turn.reasoning,
                turn.capabilities,
                checkpoint => diagnostics.capture(page, checkpoint),
              );
              submissionBaseline = await this.captureSubmissionBaseline(page);
            },
          );
          await diagnostics.capture(page, "connector-catalog-refreshed");
        }
      }
      await diagnostics.capture(page, "prompt-attachment-complete");
      await this.runStage(turn.traceId, "file_attachment", browserStageTimeouts.fileAttachment, () => (
        this.attachFiles(page, prepared)
      ));
      await diagnostics.capture(page, "file-attachment-complete");
      const completionTracker = new ChatGptCompletionTracker();
      if (turn.externalProgress) {
        stopToolBoundaryWatch = watchChatGptToolBoundary(turn.externalProgress, completionTracker, turn.traceId);
      }
      if (retainedPath !== undefined && !prepared.multipart) {
        await this.assertRetainedConversation(page, turn, "before_submission", retainedPath);
      }
      submissionBaseline = await this.refreshSubmissionBaseline(page, submissionBaseline, turn.traceId);
      this.launcherSendStarted?.add(turn.traceId);
      const finalSubmissionEvidence = await this.runStage(
        turn.traceId,
        "send",
        // A multipart commit lands on a conversation already carrying every staged part, so it
        // needs the same acceptance headroom the stages themselves get.
        prepared.multipart ? browserStageTimeouts.multipartStageSend : browserStageTimeouts.send,
        (stageSignal) => this.sendAttachedPrompt(
          page,
          submissionBaseline,
          checkpoint => diagnostics.capture(page, checkpoint),
          turn.abortSignal ? AbortSignal.any([stageSignal, turn.abortSignal]) : stageSignal,
          turn.externalProgress,
          { ...turn, onSendActivated: async () => {
            mode = await this.confirmEffortBeforeSend(page, mode, () => this.selectModelAndEffort(
              page,
              turn.modelId,
              mode.effort,
              browserCapabilities,
              checkpoint => diagnostics.capture(page, `presend-${checkpoint}`),
            ));
            submissionRejection.begin(page);
            await turn.onSendActivated?.();
          } },
          completionTracker,
          launcherObservationRecovery
            ? async (...args) => {
              const recovered = await recoverSubmissionObservation(...args);
              submissionBaseline = recovered.baseline;
              return recovered;
            }
            : undefined,
        ),
      );
      console.info(`[chatgpt-web] browser turn ${turn.traceId} submission accepted evidence=${finalSubmissionEvidence}`);
      const reaction = this.reactionTimings?.get(turn.traceId);
      if (reaction) console.info(formatBrowserTurnReactionLog({
        traceId: turn.traceId,
        elapsedMs: performance.now() - reaction.startedAt,
        reused: reuseConversation,
        ...(prepared.multipart ? { multipartParts: prepared.multipart.parts.length } : {}),
        stages: reaction.stages,
      }));
      let responseTurn = await this.waitForNewAssistantTurn(
        page,
        submissionBaseline,
        deadline,
        turn.abortSignal,
        turn.externalProgress,
        CHATGPT_RESPONSE_DOM_GRACE_MS,
        completionTracker,
        launcherObservationRecovery
          ? async (...args) => {
            const recovered = await recoverAssistantObservation(...args);
            submissionBaseline = recovered.baseline;
            return recovered;
          }
          : undefined,
      );
      // The tool progress revision at which the binding's accepted turns were last recorded.
      let responseTurnAcceptedAtRevision = turn.externalProgress?.snapshot().revision ?? 0;
      await diagnostics.capture(page, "send-accepted");

      let lastHeartbeat = 0;
      let finalText = "";
      let sawRunning = false;
      let loggedCompletionWait = false;
      let capturedResponse = false;
      const sentAt = Date.now();
      const progressWatchdog = new ChatGptTurnProgressWatchdog(sentAt);
      let contentProgressObserved = false;
      const visibleTrace = new ChatGptVisibleTraceTracker();
      const markdownBuffer = new ChatGptMarkdownBuffer(undefined, undefined, turn.streamsToCodex !== false);
      let lastCompletionEvidence: { running: boolean; completionActionVisible: boolean; externalToolCallsInFlight: boolean } | undefined;
      let finalizationRequested = false;
      const checkpointStream = turn.captureLunaCheckpoint
        ? new ChatGptLunaCheckpointStream()
        : undefined;
      const emitMarkdownDelta = (delta: string): void => {
        const visible = checkpointStream ? checkpointStream.push(delta) : delta;
        if (visible) turn.onTextDelta(visible);
      };
      const throwMarkdownConsistencyError = (error: unknown): never => {
        if (!(error instanceof ChatGptMarkdownConsistencyError)) throw error;
        if (error.diagnostic) {
          try {
            console.error(
              `[chatgpt-web] browser turn ${turn.traceId} Markdown conflict: ${JSON.stringify({
                ...error.diagnostic,
                streamDeliveryMode: turn.streamsToCodex === false ? "suppressed" : "live",
                finalizationRequested,
                completionEvidence: lastCompletionEvidence,
              })}`,
            );
          } catch {
            // Diagnostic output is best effort; preserve the same stream-integrity failure.
          }
        }
        throw new ChatGptWebAdapterError(error.message, {
          status: 502,
          errorType: "server_error",
          code: "browser_stream_inconsistent",
          retryable: false,
        });
      };
      const domHealthTracker = new ChatGptTurnDomHealthTracker();
      const streamErrorWatch = new ChatGptStreamErrorWatch();
      const responseDomCache: ChatGptResponseDomCache = {};
      let consecutiveObservationRebinds = 0;
      let lastPageReadAt = Date.now();
      let busyPageSince: number | undefined;
      let busyPageLogged = false;
      const markPageRead = (): void => {
        lastPageReadAt = Date.now();
        if (busyPageSince === undefined) return;
        console.info(
          `[chatgpt-web] browser turn ${turn.traceId} page readable again after`
          + ` ${Math.round((lastPageReadAt - busyPageSince) / 1000)}s busy`,
        );
        busyPageSince = undefined;
      };
      let internalObservationFaults = 0;
      let observedThisIteration = false;
      let completionFenceRevision: number | undefined;
      for (;;) {
        // The heartbeat is a consumer callback, so it stays outside the observation-fault region:
        // a defect in the caller must not be retried as though the page could not be read.
        if (Date.now() - lastHeartbeat >= 10_000) {
          turn.onHeartbeat?.();
          lastHeartbeat = Date.now();
        }
       try {
        observedThisIteration = false;
        if (page.isClosed()) {
          throw chatGptBrowserTabClosedError();
        }
        if (turn.abortSignal?.aborted) {
          const stop = page.locator(CHATGPT_STOP_BUTTON_SELECTOR).last();
          if (await stop.isVisible().catch(() => false)) await stop.press("Enter").catch(() => {});
          // Steering continues in this conversation, so its next message must meet a finished
          // response: wait for the stopped generation to end before calling the stop clean.
          if (turn.abortSignal.reason instanceof ChatGptTurnSupersededError
            && await waitForChatGptGenerationStopped(page)) {
            this.cleanlyStoppedLauncherTurns?.add(turn.traceId);
          }
          throw new DOMException("ChatGPT web turn aborted", "AbortError");
        }
        if (deadline !== undefined && Date.now() >= deadline) {
          throw new Error("ChatGPT web turn timed out");
        }
        await throwIfChatGptSessionFailureAlert(page);
        await throwIfChatGptTerminalErrorAlert(responseTurn.locator);
        const streamError = streamErrorWatch.observe(await chatGptStreamErrorAlertVisible(page));
        if (streamError) {
          await diagnostics.capture(page, "stream-error-alert");
          throw streamError;
        }

        if (mode.localTools && await resolveChatGptToolConfirmation(
          page,
          this.config.appName,
          this.config.autoApproveToolCalls,
          turn.abortSignal,
          CHATGPT_TOOL_CONFIRMATION_TIMEOUT_MS,
          () => diagnostics.capture(page, "tool-confirmation-visible"),
        )) {
          internalObservationFaults = 0;
          await new Promise(resolveSleep => setTimeout(resolveSleep, 250));
          continue;
        }

        let snapshot = await this.responseDomSnapshot(responseTurn.locator, responseDomCache);
        if (!snapshot.responsePresent) {
          try {
            const progressBeforeReconcile = turn.externalProgress?.snapshot();
            // A page known to be busy gets the liveness budget per read: live on 30.09 the plain
            // read took up to 12 s there, so no 5 s reconcile finished in five minutes.
            const probeTimeoutMs = busyPageSince === undefined
              ? CHATGPT_BROWSER_OBSERVATION_PROBE_TIMEOUT_MS
              : CHATGPT_BROWSER_LIVENESS_PROBE_TIMEOUT_MS;
            const rebound = await withChatGptBrowserObservationTimeout(
              this.reconcileAssistantTurnBinding(
                page,
                submissionBaseline,
                responseTurn,
                turn.abortSignal,
                // Live on 02.10 (trace 121ebccc0fc6) ChatGPT's continuation turn for a write_stdin
                // call surfaced only after the call returned: on a busy page the bound response
                // detached 22 s later with no call in flight, and a 13-minute task failed.
                chatGptMcpContinuationIsPossible(progressBeforeReconcile, responseTurnAcceptedAtRevision),
                probeTimeoutMs,
              ),
              // The reconcile makes two reads in sequence.
              2 * probeTimeoutMs,
            );
            // Keep a continuation once accepted, or the next detach would find it foreign again.
            if (rebound.acceptedTurnIdentities !== responseTurn.acceptedTurnIdentities) {
              responseTurnAcceptedAtRevision = progressBeforeReconcile?.revision ?? responseTurnAcceptedAtRevision;
            }
            const reboundIdentity = rebound.identity !== responseTurn.identity;
            responseTurn = rebound;
            if (reboundIdentity) {
              responseDomCache.key = undefined;
              responseDomCache.snapshot = undefined;
              snapshot = await this.responseDomSnapshot(responseTurn.locator, responseDomCache);
            }
            markPageRead();
          } catch (error) {
            if (!(error instanceof ChatGptBrowserObservationTimeoutError) || !launcherSurfaceId) throw error;
            if (Date.now() - lastPageReadAt < CHATGPT_BUSY_PAGE_PATIENCE_MS && await chatGptPageAnswers(page)) {
              busyPageSince ??= Date.now();
              if (!busyPageLogged) {
                busyPageLogged = true;
                console.warn(
                  `[chatgpt-web] browser turn ${turn.traceId} page is busy, not detached: waiting instead of rebinding`
                  + ` (${redactChatGptUiDiagnostic(error.message)})`,
                );
              }
              continue;
            }
            consecutiveObservationRebinds += 1;
            if (consecutiveObservationRebinds > MAX_CHATGPT_BROWSER_PAGE_REBINDS) {
              throw new Error(
                `ChatGPT browser DOM remained unresponsive after ${MAX_CHATGPT_BROWSER_PAGE_REBINDS} same-page rebinds`,
                { cause: error },
              );
            }
            await rebindLauncherPage(consecutiveObservationRebinds, error, turn.abortSignal);
            submissionBaseline = {
              ...submissionBaseline,
              userTurns: page.locator(CHATGPT_BROWSER_USER_TURN_SELECTOR),
              responseTurns: page.locator(CHATGPT_BROWSER_ASSISTANT_TURN_SELECTOR),
              domCache: {},
            };
            responseTurn = {
              ...responseTurn,
              locator: chatGptTurnLocator(page, responseTurn.identity),
            };
            responseDomCache.key = undefined;
            responseDomCache.snapshot = undefined;
            await diagnostics.capture(page, "response-page-rebound");
            continue;
          }
        }
        if (snapshot.stoppedThinkingVisible) throw chatGptStoppedThinkingError();
        if (snapshot.responsePresent) {
          consecutiveObservationRebinds = 0;
          markPageRead();
        }
        // The page was read successfully, so the fault budget is genuinely consecutive even when
        // this iteration goes on to `continue` for a rebind, confirmation, or liveness pause.
        internalObservationFaults = 0;
        observedThisIteration = true;
        // Liveness may postpone a verdict, never waive it: once activity goes stale the DOM alone
        // decides, so a tool call that never returns cannot hold a turn with no explicit deadline open forever.
        const externalProgressSnapshot = turn.externalProgress?.snapshot();
        if (turn.externalProgress
          && externalProgressSnapshot
          && completionTracker.needsToolBatchObservation(externalProgressSnapshot.lastToolBatchRevision)) {
          completionTracker.observeToolBatch(
            externalProgressSnapshot.lastToolBatchRevision,
            snapshot.visibleText,
          );
          await turn.externalProgress.acknowledgeToolBatch(externalProgressSnapshot.lastToolBatchRevision);
        }
        const externalProgressLive = chatGptExternalProgressSuppressesDomHealth(
          externalProgressSnapshot,
          Date.now(),
        );
        const externalToolCallsInFlight = chatGptExternalToolCallsAreInFlight(externalProgressSnapshot);
        if (!snapshot.responsePresent && externalProgressLive) {
          // Current-turn MCP activity proves that ChatGPT is still executing even if its renderer
          // temporarily cannot expose the response subtree. DOM remains authoritative for text and
          // completion; this only prevents a live turn from being misclassified as vanished.
          domHealthTracker.clearMissingResponse();
          await new Promise(resolveSleep => setTimeout(resolveSleep, 250));
          continue;
        }
        const stop = page.locator(CHATGPT_STOP_BUTTON_SELECTOR).last();
        const running = await stop.isVisible().catch(() => false);
        if (running) sawRunning = true;
        const noProgress = progressWatchdog.update({
          contentProgress: contentProgressObserved,
          externalLastProgressAt: externalProgressSnapshot?.lastProgressAt,
        });
        contentProgressObserved = false;
        if (noProgress) {
          await diagnostics.capture(page, "turn-no-progress");
          console.warn(
            `[chatgpt-web] browser turn ${turn.traceId} no-progress watchdog`
            + ` (running=${running}, sawRunning=${sawRunning}, toolCallsInFlight=${externalToolCallsInFlight},`
            + ` textChars=${snapshot.visibleText.length}, completionActionVisible=${snapshot.completionActionVisible})`,
          );
          throw new ChatGptWebAdapterError(noProgress, {
            status: 504,
            errorType: "server_error",
            code: "chatgpt_turn_no_progress",
            retryable: true,
          });
        }
        if (snapshot.responsePresent) {
          lastCompletionEvidence = { running, completionActionVisible: snapshot.completionActionVisible, externalToolCallsInFlight };
          if (!capturedResponse) {
            capturedResponse = true;
            await diagnostics.capture(page, "response-visible");
          }
          const textDelta = (() => {
            try {
              return markdownBuffer.observe(snapshot.markdownSegments);
            } catch (error) {
              return throwMarkdownConsistencyError(error);
            }
          })();
          for (const trace of visibleTrace.observe(snapshot.traceBlocks, snapshot.completionActionVisible)) {
            contentProgressObserved = true;
            if (trace.kind === "commentary") turn.onCommentary?.(trace.text, trace.continuation === true);
            else turn.onReasoningSummary?.(trace.text, trace.continuation === true);
          }
          if (textDelta) {
            contentProgressObserved = true;
            emitMarkdownDelta(textDelta);
          }
          const domError = domHealthTracker.update({
            responsePresent: snapshot.responsePresent,
            running,
            currentText: snapshot.visibleText,
            completionActionVisible: snapshot.completionActionVisible,
            externalProgressLive,
          });
          if (domError) throw new Error(domError);
          const completionReady = completionTracker.update({
            responsePresent: snapshot.responsePresent,
            running,
            currentText: snapshot.visibleText,
            currentHtml: snapshot.fullHtml,
            completionActionVisible: snapshot.completionActionVisible,
            externalToolCallsInFlight,
            stoppedForCompaction: externalProgressSnapshot?.stoppedForCompaction === true,
          });
          if (!completionReady) completionFenceRevision = undefined;
          if (completionReady) {
            if (turn.completionFence) {
              if (completionFenceRevision === undefined) {
                const revision = await turn.completionFence.begin();
                if (revision === undefined) {
                  await new Promise(resolveSleep => setTimeout(resolveSleep, 250));
                  continue;
                }
                completionFenceRevision = revision;
                // The fence revision is captured after this DOM projection. Force one fresh read
                // before commit so an MCP activity that just settled cannot disappear between a
                // stale cached completion and the broker's terminal decision.
                responseDomCache.key = undefined;
                responseDomCache.snapshot = undefined;
                await new Promise(resolveSleep => setTimeout(resolveSleep, 250));
                continue;
              }
              if (!await turn.completionFence.commit(completionFenceRevision)) {
                completionFenceRevision = undefined;
                responseDomCache.key = undefined;
                responseDomCache.snapshot = undefined;
                await new Promise(resolveSleep => setTimeout(resolveSleep, 250));
                continue;
              }
            }
            if (snapshot.visibleText === "api_tool unavailable") {
              throw new Error("ChatGPT selected mode rejected the Codex Native MCP tool (api_tool unavailable)");
            }
            const final = (() => {
              try {
                finalizationRequested = true;
                return markdownBuffer.finish();
              } catch (error) {
                return throwMarkdownConsistencyError(error);
              }
            })();
            if (!final.markdown && snapshot.visibleText) {
              throw new Error("ChatGPT completed with visible text that could not be serialized as Markdown");
            }
            if (final.delta) emitMarkdownDelta(final.delta);
            if (checkpointStream) {
              const completed = checkpointStream.finishOptional(snapshot.visibleText);
              if (completed.visibleRemainder) turn.onTextDelta(completed.visibleRemainder);
              if (completed.captured) turn.onLunaCheckpoint!(completed.captured);
              else console.warn(`[chatgpt-web] browser turn ${turn.traceId} completed without a Luna rolling checkpoint; preserving full native history`);
              finalText = completed.answer;
            } else {
              finalText = final.markdown;
            }
            break;
          }
          if (!loggedCompletionWait && Date.now() - sentAt >= 60_000) {
            loggedCompletionWait = true;
            await diagnostics.capture(page, "response-stalled-60s");
            const diagnostic = await this.stalledTurnDiagnostic(page, responseTurn.locator).catch(error => JSON.stringify({
              diagnosticError: error instanceof Error ? error.message : String(error),
            }));
            console.warn(
              `[chatgpt-web] waiting for completed-turn evidence (running=${running}, sawRunning=${sawRunning}, textChars=${snapshot.visibleText.length}, completionActionVisible=${snapshot.completionActionVisible}, ui=${diagnostic})`,
            );
          }
        } else {
          const domError = domHealthTracker.update({
            responsePresent: false,
            running,
            currentText: "",
            completionActionVisible: false,
            externalProgressLive,
          });
          if (domError) throw new Error(domError);
        }
        await new Promise(resolveSleep => setTimeout(resolveSleep, 250));
       } catch (error) {
        // Only a defect in this worker is retried here. Every deliberate signal — adapter errors,
        // aborts, closed tabs, DOM-health verdicts — still fails the turn immediately.
        // Retry only faults raised while reading the page. Once observation succeeded, a
        // TypeError belongs to a consumer - Markdown buffering, text/trace callbacks, checkpoint
        // capture - and retrying it would rerun an iteration whose side effects already happened.
        if (!(error instanceof TypeError) || observedThisIteration) throw error;
        internalObservationFaults += 1;
        if (internalObservationFaults > MAX_CHATGPT_INTERNAL_OBSERVATION_FAULTS) {
          throw new Error(
            `ChatGPT browser observation failed ${internalObservationFaults} times in a row: ${error.message}`,
            { cause: error },
          );
        }
        console.warn(
          `[chatgpt-web] browser turn ${turn.traceId} tolerated internal observation fault`
          + ` ${internalObservationFaults}/${MAX_CHATGPT_INTERNAL_OBSERVATION_FAULTS}: ${error.message}`,
        );
        await diagnostics.capture(page, "internal-observation-fault");
        responseDomCache.key = undefined;
        responseDomCache.snapshot = undefined;
        await new Promise(resolveSleep => setTimeout(resolveSleep, 250));
       }
      }

      const finalRejection = await submissionRejection.failure();
      if (finalRejection) throw finalRejection;
      if (this.context && this.config.browserHost === "managed-chrome") {
        const state = await this.context.storageState();
        atomicWriteFile(this.config.storageStatePath, `${JSON.stringify(state)}\n`);
      }
      await diagnostics.capture(page, "turn-completed");
      // Page size per turn: whether long retained conversations are what kills late turns is a
      // question for this number over time, not for a guess made from one failure.
      const pageChars = await chatGptPageTextChars(page);
      console.info(
        `[chatgpt-web] browser turn ${turn.traceId} completed`
        + ` (markdownChars=${finalText.length}, domFullScans=${responseDomCache.fullScans ?? 0}, domCacheHits=${responseDomCache.cacheHits ?? 0}`
        + `${pageChars === undefined ? "" : `, pageChars=${pageChars}`})`,
      );
      return finalText;
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "AbortError")
        && !(error instanceof ChatGptWebAdapterError && error.code === "client_cancelled")) {
        error = await submissionRejection.failure() ?? error;
      }
      if (diagnosticPage && /personaliz|connector/i.test(error instanceof Error ? error.message : String(error))) {
        this.personalizationProofCache.invalidate(this.proofKey(diagnosticPage));
      }
      if (error instanceof DOMException && error.name === "AbortError"
        && turn.abortSignal?.reason instanceof ChatGptCompactionHandoffAccepted) {
        console.info(`[chatgpt-web] browser turn ${turn.traceId} ended after accepted structured compaction handoff`);
        if (diagnosticPage && !diagnosticPage.isClosed()) {
          await diagnostics.capture(diagnosticPage, "compaction-handoff-accepted");
        }
        throw turn.abortSignal.reason;
      }
      console.error(
        `[chatgpt-web] browser turn ${turn.traceId} failed:`
        + ` ${redactChatGptUiDiagnostic(error instanceof Error ? error.message : String(error))}`,
      );
      if (diagnosticPage && !diagnosticPage.isClosed()) {
        await diagnostics.capture(diagnosticPage, "turn-failed", error);
      }
      throw error;
    } finally {
      stopToolBoundaryWatch?.();
      this.reactionTimings?.delete(turn.traceId);
      submissionRejection.dispose();
      prepared.release();
      if (turnConnection) {
        await turnConnection.close().catch(error => {
          console.error(
            `[chatgpt-web] failed to release launcher browser connection for ${turn.traceId}: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
      } else if (managedPage && !managedPage.isClosed()) {
        await managedPage.close().catch(error => {
          console.error(
            `[chatgpt-web] failed to close managed browser tab for ${turn.traceId}: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
      }
    }
  }
}
