import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { bridgeToResponsesSSE } from "../src/bridge";
import { defaultConfig } from "../src/config";
import { augmentNativeModelCatalog } from "../src/model-catalog";
import {
  createCodexTaskManager, readBundledCodexTaskCatalog, resolveCodexTaskExecutable, type CodexExecutable,
} from "../src/pc-control/codex-tasks";
import { spawnContainedWindowsProcess } from "../src/pc-control/job-native";
import type { AdapterEvent } from "../src/types";

// Run after updating Codex: bun run scripts/smoke-codex-task-recovery.ts [path-to-codex.exe]
if (process.platform !== "win32") throw new Error("The task process containment smoke requires Windows");
type Fault = "reset" | "offline";
const initialPrompt = "FENO_RECOVERY_INITIAL_CONTEXT";

async function smoke(fault: Fault, root: string, cliPath?: string) {
  const selected = cliPath ? { command: resolve(cliPath) } : resolveCodexTaskExecutable();
  if (!selected) throw new Error("Codex CLI not found; pass its executable path");
  const executable: CodexExecutable = selected;
  const { inspectProcess } = createRequire(import.meta.url)("../launcher/electron/private-acl-native.cjs");
  const config = defaultConfig("browser-only");
  config.solAvailable = true;
  config.proAvailable = true;
  config.subagentProtocol = "compatibility-v1";
  const catalog = augmentNativeModelCatalog(readBundledCodexTaskCatalog(executable), config);
  const statusLabel = fault === "reset" ? "FENO\\_DURUM" : "FENO_DURUM";
  const firstResult = `${statusLabel}: EKSIK - smoke test`;
  const finished = `FENO_RECOVERY_SMOKE_OK\n${statusLabel}: TAMAM`;
  const codexHome = join(root, "codex");
  mkdirSync(codexHome);
  writeFileSync(join(codexHome, "config.toml"), "[features]\nplugins = false\napps = false\nremote_plugin = false\n");
  // The child uses an isolated session store and an inert credential for the loopback server.
  process.env.CODEX_HOME = codexHome;
  process.env.OPENAI_API_KEY = "feno-recovery-loopback";

  const launches: string[][] = [];
  let dropped = 0;
  let port = 0;
  let resumedWithContext = false;
  const server = createServer(async (request, response) => {
    try {
      if (request.url === "/healthz") { response.end("ok"); return; }
      if (request.url === "/v1/models") { response.end(JSON.stringify(catalog)); return; }
      if (request.method !== "POST" || request.url !== "/v1/responses") { response.writeHead(404).end(); return; }
      request.setEncoding("utf8");
      let body = "";
      for await (const chunk of request) body += chunk;
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (launches.length === 2) {
        dropped++;
        response.write(": connected\n\n");
        await Bun.sleep(100);
        response.socket?.destroy();
        if (fault === "offline") server.close();
        return;
      }
      const first = launches.length === 1;
      if (!first) resumedWithContext = body.includes(initialPrompt) && body.includes("eksikleri tamamla");
      async function* events(): AsyncGenerator<AdapterEvent> {
        yield { type: "text_delta", phase: "final_answer", text: first ? firstResult : finished };
        yield { type: "done", stopReason: "stop", endTurn: true };
      }
      for await (const chunk of bridgeToResponsesSSE(events(), "chatgpt-web/medium")) response.write(chunk);
      response.end();
    } catch (error) {
      console.error(error);
      response.destroy();
    }
  });
  async function listen() {
    server.listen(port, "127.0.0.1");
    await once(server, "listening");
  }
  await listen();
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing loopback port");
  port = address.port;

  const manager = createCodexTaskManager({
    directory: root,
    files: {
      ensurePrivateDirectory: p => mkdirSync(p, { recursive: true }),
      assertPrivatePath() {},
      readPrivateFile(p, limit) {
        const bytes = readFileSync(p);
        if (bytes.length > limit) throw new Error("Smoke file exceeds its expected size");
        return bytes;
      },
      writePrivateAtomic: (p, bytes) => writeFileSync(p, bytes),
      inspectProcess,
    },
    acquireLock: () => ({ close() {} }),
    async health() {
      if (fault === "offline" && dropped && !server.listening) await listen();
      return (await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(1000) })).ok;
    },
    activeTabs: async () => 0,
    executable: () => executable,
    catalog: () => catalog,
    port: () => port,
    isGitRepo: () => false,
    spawn(spec, cwd, out, err) {
      launches.push(spec.args.slice(executable.prefixArgs?.length ?? 0));
      return spawnContainedWindowsProcess(spec, cwd, out, err);
    },
  });

  try {
    const task = await manager.start({ projectRoot: root, title: `Recovery smoke ${fault}`, prompt: initialPrompt,
      effort: "medium", maxSubagents: 0, timeoutMinutes: 1 });
    let result = await manager.wait(task.taskId, 45);
    if (result.state === "running") result = await manager.wait(task.taskId, 25);
    const directory = join(root, "codex-tasks", task.taskId);
    const state = JSON.parse(readFileSync(join(directory, "state.json"), "utf8"));
    const log = readFileSync(join(directory, "log.txt"), "utf8");
    const retryLines = log.split("\n").filter(line => line.startsWith("ERROR: Reconnecting..."));
    assert.equal(result.state, "completed", JSON.stringify({ fault, result, retryLines }));
    assert.equal(result.attempts, 2);
    assert.equal(result.finalMessage, finished);
    assert.equal(launches.length, 3);
    assert.ok(state.sessionId);
    for (const args of launches.slice(1)) {
      assert.deepEqual(args.slice(0, 2), ["exec", "resume"]);
      assert.deepEqual(args.slice(-2), [state.sessionId, "-"]);
    }
    assert.ok(resumedWithContext);
    assert.equal(readFileSync(join(directory, "son-onceki.md"), "utf8").trim(), firstResult);
    if (fault === "reset") {
      assert.equal(dropped, 6);
      assert.ok(retryLines.includes("ERROR: Reconnecting... 5/5"));
    } else {
      assert.equal(dropped, 1);
      assert.ok(retryLines.filter(line => line.endsWith("waiting for network")).length >= 2);
    }
    console.log(`CODEX_TASK_RECOVERY_SMOKE_OK ${fault} attempts=${result.attempts} seconds=${result.elapsedSeconds}`);
  } finally {
    await manager.interrupt();
    server.closeAllConnections();
    server.close();
  }
}

const [argument, faultArgument, rootArgument, executableArgument] = process.argv.slice(2);
if (argument === "--scenario-worker") {
  if ((faultArgument !== "reset" && faultArgument !== "offline") || !rootArgument) throw new Error("Invalid recovery smoke worker arguments");
  await smoke(faultArgument, rootArgument, executableArgument);
} else {
  const temporaryRoot = resolve(tmpdir());
  for (const fault of ["reset", "offline"] as const) {
    const root = mkdtempSync(join(temporaryRoot, `feno-codex-task-recovery-${fault}-`));
    try {
      const worker = Bun.spawn([process.execPath, import.meta.path, "--scenario-worker", fault, root,
        ...(argument ? [argument] : [])], { stdin: "ignore", stdout: "inherit", stderr: "inherit" });
      const exitCode = await worker.exited;
      if (exitCode !== 0) throw new Error(`Worker exited with code ${exitCode}`);
    } catch (error) {
      console.error(`Recovery smoke ${fault} failed`, error);
      process.exitCode = 1;
    } finally {
      // Windows may keep the worker's file handles open until the process exits.
      try { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
      catch (error) { console.warn(`Recovery smoke ${fault} could not clean up ${root}`, error); }
    }
  }
}
