import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { atomicWriteFile } from "../../config";
import { getCodexHome } from "../../codex-integration-shared";
import type { CodexParsedRequest } from "../../types";
import {
  extractChatGptTurnEnvironment,
  extractChatGptCompactionSourceRevision,
  extractChatGptContinuationEnvironmentClaim,
  extractChatGptSteeringEnvironmentClaim,
  extractChatGptTurnIdentity,
  extractChatGptThreadSpawnLineage,
  extractChatGptRootThreadMetadata,
  currentChatGptEnvironmentDeclaresCwd,
  currentChatGptEnvironmentWorkspaceRoots,
  hasCurrentChatGptEnvironmentContext,
  hasRawChatGptEnvironmentContextDeclaringCwd,
  rawChatGptEnvironmentClaims,
  unattributedChatGptEnvironmentMessages,
  isChatGptCompactedTurnStart,
  isChatGptCompactionContinuation,
  MissingTrustedCodexEnvironmentError,
  type ChatGptSandboxPolicy,
  type ChatGptTurnEnvironment,
} from "./environment";
import { resolveCurrentCodexRolloutEnvironment } from "./codex-rollout-environment";

interface StoredThreadEnvironment {
  cwd: string;
  roots: string[];
  writableRoots: string[];
  sandboxPolicy: ChatGptSandboxPolicy;
  updatedAt: number;
}

interface StoredThreadEnvironmentFile {
  version: 1;
  threads: Record<string, StoredThreadEnvironment>;
}

const MAX_THREAD_ENVIRONMENTS = 256;
const THREAD_ENVIRONMENT_TTL_MS = 30 * 24 * 60 * 60_000;

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function pathIdentity(value: string): string {
  const normalized = resolve(value);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function contains(root: string, path: string): boolean {
  const rel = relative(pathIdentity(root), pathIdentity(path));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function absolutePaths(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.some(path => typeof path !== "string" || !isAbsolute(path))) {
    throw new Error(`Invalid persisted ChatGPT thread ${field}`);
  }
  const unique = new Map<string, string>();
  for (const path of value.map(path => resolve(path as string))) {
    if (!unique.has(pathIdentity(path))) unique.set(pathIdentity(path), path);
  }
  return [...unique.values()];
}

function sandboxPolicy(value: unknown, roots: string[], writableRoots: string[]): ChatGptSandboxPolicy {
  const parsed = record(value);
  if (parsed?.type === "dangerFullAccess") {
    const rootIdentities = new Set(roots.map(pathIdentity));
    if (writableRoots.length !== roots.length || writableRoots.some(path => !rootIdentities.has(pathIdentity(path)))) {
      throw new Error("Invalid persisted ChatGPT danger-full-access roots");
    }
    return { type: "dangerFullAccess" };
  }
  if (parsed?.type === "workspaceWrite") {
    if (typeof parsed.networkAccess !== "boolean" || writableRoots.some(path => !roots.some(root => contains(root, path)))) {
      throw new Error("Invalid persisted ChatGPT workspace-write policy");
    }
    return { type: "workspaceWrite", writableRoots, networkAccess: parsed.networkAccess };
  }
  if (parsed?.type === "readOnly") {
    if (typeof parsed.networkAccess !== "boolean" || writableRoots.length !== 0) {
      throw new Error("Invalid persisted ChatGPT read-only policy");
    }
    return { type: "readOnly", networkAccess: parsed.networkAccess };
  }
  throw new Error("Invalid persisted ChatGPT sandbox policy");
}

function validateStoredEnvironment(value: unknown): StoredThreadEnvironment {
  const parsed = record(value);
  if (!parsed || typeof parsed.cwd !== "string" || !isAbsolute(parsed.cwd) || typeof parsed.updatedAt !== "number") {
    throw new Error("Invalid persisted ChatGPT thread environment");
  }
  const cwd = resolve(parsed.cwd);
  const roots = absolutePaths(parsed.roots, "roots");
  const writableRoots = Array.isArray(parsed.writableRoots) && parsed.writableRoots.length === 0
    ? []
    : absolutePaths(parsed.writableRoots, "writable roots");
  if (!roots.some(root => contains(root, cwd))) throw new Error("Persisted ChatGPT cwd is outside its roots");
  return {
    cwd,
    roots,
    writableRoots,
    sandboxPolicy: sandboxPolicy(parsed.sandboxPolicy, roots, writableRoots),
    updatedAt: parsed.updatedAt,
  };
}

function authority(environment: ChatGptTurnEnvironment, updatedAt: number): StoredThreadEnvironment {
  return {
    cwd: environment.cwd,
    roots: environment.roots,
    writableRoots: environment.writableRoots,
    sandboxPolicy: environment.sandboxPolicy,
    updatedAt,
  };
}

/**
 * An ambient environment diff still lists the workspace roots. They must stay inside the
 * authority this store already holds: a cached cwd may survive a diff, but it may never
 * silently authorise filesystem reach the trusted turn never granted.
 */
function assertDeclaredRootsWithinAuthority(declared: string[], trusted: string[]): void {
  if (declared.length === 0) return;
  const known = new Set(trusted.map(pathIdentity));
  const widened = declared.filter(root => !isAbsolute(root) || !known.has(pathIdentity(resolve(root))));
  if (widened.length > 0) {
    throw new Error(
      "ChatGPT web environment update declares workspace roots outside the trusted thread authority",
    );
  }
}

function sameAuthority(left: ChatGptTurnEnvironment, right: ChatGptTurnEnvironment): boolean {
  const samePaths = (a: string[], b: string[]): boolean => {
    const expected = new Set(b.map(pathIdentity));
    return a.length === expected.size && a.every(path => expected.has(pathIdentity(path)));
  };
  return pathIdentity(left.cwd) === pathIdentity(right.cwd)
    && samePaths(left.roots, right.roots)
    && samePaths(left.writableRoots, right.writableRoots)
    && left.sandboxPolicy.type === right.sandboxPolicy.type
    && (left.sandboxPolicy.type === "dangerFullAccess" || (right.sandboxPolicy.type !== "dangerFullAccess"
      && left.sandboxPolicy.networkAccess === right.sandboxPolicy.networkAccess));
}

/**
 * Whether a current environment claim agrees with the native rollout that confirms it. 23.10: Codex
 * 0.163 records no workspace roots in turn_context, so the rollout's roots fall back to its cwd while
 * the envelope lists the desktop's extra folders. Only that shape is relaxed: full access on both
 * sides, the same cwd, and a rollout whose roots are just that cwd. The turn then receives the
 * rollout's own, narrower environment. A rollout that declares more roots must match exactly.
 */
function claimAgreesWithRollout(
  claim: ChatGptTurnEnvironment,
  rollout: ChatGptTurnEnvironment,
  workspaceRootsDeclared: boolean,
): boolean {
  if (sameAuthority(claim, rollout)) return true;
  return !workspaceRootsDeclared
    && claim.sandboxPolicy.type === "dangerFullAccess"
    && rollout.sandboxPolicy.type === "dangerFullAccess"
    && pathIdentity(claim.cwd) === pathIdentity(rollout.cwd)
    && rollout.roots.length === 1
    && pathIdentity(rollout.roots[0]!) === pathIdentity(rollout.cwd);
}

/**
 * Codex emits its trusted environment envelope when a task starts or its environment changes,
 * not on every follow-up. This store carries only that trusted authority across turns. Tool
 * declarations are always taken from the current request and are never persisted.
 */
export class ChatGptThreadEnvironmentStore {
  private loaded = false;
  private readonly threads = new Map<string, StoredThreadEnvironment>();

  constructor(
    private readonly path?: string,
    private readonly now: () => number = Date.now,
    private readonly codexHome: string = getCodexHome(),
    private readonly sqliteHome?: string,
  ) {}

  resolve(parsed: CodexParsedRequest): ChatGptTurnEnvironment {
    const identity = extractChatGptTurnIdentity(parsed);
    try {
      const environment = extractChatGptTurnEnvironment(parsed);
      if (identity.threadId) this.set(identity.threadId, environment);
      return environment;
    } catch (error) {
      if (!(error instanceof MissingTrustedCodexEnvironmentError) || !identity.threadId) throw error;
      const hasCurrentContext = hasCurrentChatGptEnvironmentContext(parsed);
      // An envelope that states no cwd is an ambient diff, not a redeclaration of authority:
      // Codex sends one when only the date or timezone changes, which happens to every running
      // turn at local midnight. Treating that as a current claim suppressed the fallback below
      // and failed live turns outright while this store already held the right cwd.
      const currentContextClaimsCwd = hasCurrentContext && currentChatGptEnvironmentDeclaresCwd(parsed);
      const lineage = extractChatGptThreadSpawnLineage(parsed);
      const currentCompaction = currentContextClaimsCwd
        && (isChatGptCompactionContinuation(parsed) || isChatGptCompactedTurnStart(parsed));
      const historicalMessages = !currentCompaction && lineage
        ? unattributedChatGptEnvironmentMessages(parsed) : undefined;
      const steeringClaim = currentContextClaimsCwd && !currentCompaction
        ? extractChatGptSteeringEnvironmentClaim(parsed) : undefined;
      if (currentContextClaimsCwd && !currentCompaction && !historicalMessages && !steeringClaim) throw error;
      // A cwd-less diff makes no authority claim; the cached roots still constrain its metadata.
      const currentClaim = currentCompaction ? extractChatGptContinuationEnvironmentClaim(parsed) : steeringClaim;
      const rolloutIdentity = lineage ?? extractChatGptRootThreadMetadata(parsed);
      // Automatic compaction has a current turn_context; standalone compaction has only its
      // source turn_context. Either must be the latest native record, never an arbitrary ancestor.
      const compactionSourceTurnId = parsed._compactionRequest
        ? extractChatGptCompactionSourceRevision(parsed).turnId : undefined;
      if (rolloutIdentity && identity.turnId) {
        const rolloutRecord = resolveCurrentCodexRolloutEnvironment({
          codexHome: this.codexHome,
          ...(this.sqliteHome ? { sqliteHome: this.sqliteHome } : {}),
          lineage: rolloutIdentity,
          turnId: identity.turnId,
          ...(compactionSourceTurnId ? { compactionSourceTurnId } : {}),
          ...(historicalMessages ? { historicalEnvironmentMessages: historicalMessages } : {}),
          tools: parsed.context.tools,
        });
        if (rolloutRecord) {
          const { environment: rolloutEnvironment, workspaceRootsDeclared } = rolloutRecord;
          const existing = hasCurrentContext && !currentContextClaimsCwd
            ? this.get(identity.threadId) : undefined;
          if (existing) {
            // Desktop's midnight diff repeats auxiliary roots, while turn_context may record
            // only cwd. Keep the already proven authority: narrowing it here changes the active
            // broker channel's identity and aborts the tool loop despite unchanged permissions.
            assertDeclaredRootsWithinAuthority(currentChatGptEnvironmentWorkspaceRoots(parsed), existing.roots);
            const retained: ChatGptTurnEnvironment = {
              cwd: existing.cwd,
              roots: existing.roots,
              writableRoots: existing.writableRoots,
              sandboxPolicy: existing.sandboxPolicy,
              tools: parsed.context.tools ?? [],
            };
            if (!claimAgreesWithRollout(retained, rolloutEnvironment, workspaceRootsDeclared)) {
              throw new Error("Ambient environment update conflicts with its current Codex rollout");
            }
            this.set(identity.threadId, retained);
            return retained;
          }
          if (currentClaim && !claimAgreesWithRollout(currentClaim, rolloutEnvironment, workspaceRootsDeclared)) {
            throw new Error(`${currentCompaction ? "Compaction continuation" : "Steering"} environment conflicts with its current Codex rollout`);
          }
          this.set(rolloutIdentity.threadId, rolloutEnvironment);
          return rolloutEnvironment;
        }
      }
      // Only a current native rollout can supersede an unrecognized historical envelope. Without
      // that proof, do not turn arbitrary history or an invalid update into cached authority.
      const sameThread = this.get(identity.threadId);
      if (hasRawChatGptEnvironmentContextDeclaringCwd(parsed)) {
        // 05.12: Codex 0.167's inline auto-compaction appends its summarization prompt as an
        // untagged user message, so no envelope is current while history still holds this
        // thread's original one; every Feno task near a full context failed with "missing cwd".
        // Accept only a request with no current envelope whose historical envelopes each restate
        // the authority this thread already proved. A current claim still needs rollout proof, and
        // anything else is an unrecognized claim that fails closed.
        const claims = sameThread && !hasCurrentContext ? rawChatGptEnvironmentClaims(parsed) : undefined;
        if (!sameThread || !claims?.length || !claims.every(claim => sameAuthority(claim, { ...sameThread, tools: [] }))) throw error;
      }
      if (sameThread) assertDeclaredRootsWithinAuthority(
        currentChatGptEnvironmentWorkspaceRoots(parsed),
        sameThread.roots,
      );
      if (sameThread) return {
        cwd: sameThread.cwd,
        roots: sameThread.roots,
        writableRoots: sameThread.writableRoots,
        sandboxPolicy: sameThread.sandboxPolicy,
        tools: parsed.context.tools ?? [],
      };

      if (!lineage) throw error;
      const parent = this.get(lineage.parentThreadId);
      if (!parent) throw error;
      if (lineage.sandboxType !== parent.sandboxPolicy.type) {
        throw new Error("ChatGPT Web subagent sandbox metadata conflicts with its trusted parent thread");
      }
      if (lineage.workspaceRoots.length > 0 && !lineage.workspaceRoots.some(root => contains(root, parent.cwd))) {
        throw new Error("ChatGPT Web subagent workspace metadata does not contain its trusted parent cwd");
      }
      if (lineage.workspaceRoots.some(root => !parent.roots.some(parentRoot => (
        contains(parentRoot, root) || contains(root, parentRoot)
      )))) {
        throw new Error("ChatGPT Web subagent workspace metadata conflicts with its trusted parent roots");
      }
      const inherited: ChatGptTurnEnvironment = {
        cwd: parent.cwd,
        roots: parent.roots,
        writableRoots: parent.writableRoots,
        sandboxPolicy: parent.sandboxPolicy,
        tools: parsed.context.tools ?? [],
      };
      this.set(lineage.threadId, inherited);
      return inherited;
    }
  }

  private get(threadId: string): StoredThreadEnvironment | undefined {
    this.load();
    const stored = this.threads.get(threadId);
    if (!stored) return undefined;
    if (this.now() - stored.updatedAt > THREAD_ENVIRONMENT_TTL_MS) {
      this.threads.delete(threadId);
      this.persist();
      return undefined;
    }
    return stored;
  }

  private set(threadId: string, environment: ChatGptTurnEnvironment): void {
    this.load();
    this.threads.delete(threadId);
    this.threads.set(threadId, authority(environment, this.now()));
    while (this.threads.size > MAX_THREAD_ENVIRONMENTS) {
      const oldest = this.threads.keys().next().value as string | undefined;
      if (!oldest) break;
      this.threads.delete(oldest);
    }
    this.persist();
  }

  private load(): void {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.path || !existsSync(this.path)) return;
    const parsed = JSON.parse(readFileSync(this.path, "utf8")) as Partial<StoredThreadEnvironmentFile>;
    const rawThreads = record(parsed.threads);
    if (parsed.version !== 1 || !rawThreads) {
      throw new Error(`Invalid ChatGPT thread environment store: ${this.path}`);
    }
    const cutoff = this.now() - THREAD_ENVIRONMENT_TTL_MS;
    const entries = Object.entries(rawThreads)
      .map(([threadId, value]) => [threadId, validateStoredEnvironment(value)] as const)
      .filter(([, environment]) => environment.updatedAt >= cutoff)
      .sort((left, right) => left[1].updatedAt - right[1].updatedAt)
      .slice(-MAX_THREAD_ENVIRONMENTS);
    for (const [threadId, environment] of entries) this.threads.set(threadId, environment);
  }

  private persist(): void {
    if (!this.path) return;
    const payload: StoredThreadEnvironmentFile = {
      version: 1,
      threads: Object.fromEntries(this.threads),
    };
    atomicWriteFile(this.path, `${JSON.stringify(payload, null, 2)}\n`);
  }
}
