import { afterEach, expect, test } from "bun:test";
import { readFileSync, readdirSync, rmSync } from "node:fs";

import type {
  PendingDialog,
  PiWorker,
  TurnResult,
  WorkerEvents,
} from "../src/domain.js";
import { buildPiArgs, PiWorkerRunner } from "../src/pi-worker-runner.js";
import { makeTempDir, SILENT_PI, sleep, STUB_PI, until } from "./helpers.js";

interface WorkerLog {
  runStarts: number;
  settled: TurnResult[];
  dialogs: PendingDialog[];
  toolSnapshots: string[][];
  failures: string[];
  stderr: string[];
}

interface Started {
  worker: PiWorker;
  log: WorkerLog;
  sessionDir: string;
}

const started: Started[] = [];

function startWorker(
  options: {
    executable?: string;
    extensionPaths?: string[];
    exclusiveExtensions?: boolean;
    startupTimeoutMs?: number;
    commandTimeoutMs?: number;
  } = {},
): Started {
  const log: WorkerLog = {
    runStarts: 0,
    settled: [],
    dialogs: [],
    toolSnapshots: [],
    failures: [],
    stderr: [],
  };
  const events: WorkerEvents = {
    onRunStart: () => {
      log.runStarts += 1;
    },
    onTurnSettled: (result) => log.settled.push(result),
    onDialog: (dialog) => log.dialogs.push(dialog),
    onToolsChanged: (tools) => log.toolSnapshots.push([...tools]),
    onFailed: (reason) => log.failures.push(reason),
    onStderr: (line) => log.stderr.push(line),
  };
  const sessionDir = makeTempDir();
  const runner = new PiWorkerRunner({
    executable: options.executable ?? STUB_PI,
    closeGraceMs: 1000,
    extensionPaths: options.extensionPaths,
    exclusiveExtensions: options.exclusiveExtensions,
    startupTimeoutMs: options.startupTimeoutMs,
    commandTimeoutMs: options.commandTimeoutMs,
  });
  const entry = {
    worker: runner.start({
      taskId: "t",
      cwd: process.cwd(),
      sessionDir,
      events,
    }),
    log,
    sessionDir,
  };
  started.push(entry);
  return entry;
}

async function startStubWorker(prompt?: string): Promise<Started> {
  const entry = startWorker();
  if (prompt !== undefined) await entry.worker.prompt(prompt);
  return entry;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

afterEach(async () => {
  for (const entry of started.splice(0)) {
    await entry.worker.close();
    rmSync(entry.sessionDir, { recursive: true, force: true });
  }
});

test("buildPiArgs emits mode, session, and extension flags without model or trust flags", () => {
  const args = buildPiArgs({
    sessionDir: "/tmp/sessions",
    sessionId: "abc",
    extensionPaths: ["/ext/a.ts", "/ext/b.ts"],
    exclusiveExtensions: true,
    rpcDialogs: true,
  });
  expect(args).toEqual([
    "--mode",
    "rpc",
    "--session-dir",
    "/tmp/sessions",
    "--session-id",
    "abc",
    "--no-extensions",
    "--extension",
    "/ext/a.ts",
    "--extension",
    "/ext/b.ts",
    "--rpc-dialogs",
  ]);
  for (const forbidden of [
    "--model",
    "--thinking",
    "--approve",
    "--provider",
  ]) {
    expect(args).not.toContain(forbidden);
  }
  expect(buildPiArgs({ sessionDir: "/tmp/s", sessionId: "x" })).toEqual([
    "--mode",
    "rpc",
    "--session-dir",
    "/tmp/s",
    "--session-id",
    "x",
  ]);
});

function readArgv(sessionDir: string): string[] {
  return JSON.parse(
    readFileSync(`${sessionDir}/argv.json`, "utf8"),
  ) as string[];
}

test("spawns pi with server-owned session dir, generated session id, and extension flags", async () => {
  const entry = startWorker({
    extensionPaths: ["/ext/a.ts"],
    exclusiveExtensions: true,
  });
  await entry.worker.prompt("hello");
  await until(() => entry.log.settled.length === 1, 3000, "settle");
  const argv = readArgv(entry.sessionDir);
  expect(argv.slice(0, 2)).toEqual(["--mode", "rpc"]);
  expect(argv[argv.indexOf("--session-dir") + 1]).toBe(entry.sessionDir);
  const sessionId = argv[argv.indexOf("--session-id") + 1];
  expect(sessionId).toMatch(/^[0-9a-f-]{36}$/);
  expect(argv.indexOf("--no-extensions")).toBeLessThan(
    argv.indexOf("--extension"),
  );
  expect(argv[argv.indexOf("--extension") + 1]).toBe("/ext/a.ts");
  expect(readdirSync(entry.sessionDir)).toContain(`${sessionId}.jsonl`);
});

test("settles a completed turn with authoritative assistant text", async () => {
  const entry = await startStubWorker("hello");
  await until(() => entry.log.settled.length === 1, 3000, "settle");
  expect(entry.log.settled[0]).toMatchObject({
    outcome: "completed",
    text: "echo: hello",
  });
  expect(entry.log.settled[0]!.finishedAt).toBeTruthy();
  expect(entry.log.runStarts).toBe(1);
  expect(entry.log.failures).toHaveLength(0);
});

test("tracks active tool names across tool execution events", async () => {
  const entry = await startStubWorker("/tools");
  await until(() => entry.log.settled.length === 1, 3000, "settle");
  expect(entry.log.toolSnapshots[0]).toEqual(["bash"]);
  expect(entry.log.toolSnapshots.at(-1)).toEqual([]);
});

test("reports model errors as an error outcome and not as a failure", async () => {
  const entry = await startStubWorker("/fail");
  await until(() => entry.log.settled.length === 1, 3000, "settle");
  expect(entry.log.settled[0]).toMatchObject({
    outcome: "error",
    stopDetail: "error",
  });
  expect(entry.log.settled[0]!.error).toContain("boom");
  expect(entry.log.failures).toHaveLength(0);
});

test("reports aborted turns as an aborted outcome", async () => {
  const entry = await startStubWorker("/abort");
  await until(() => entry.log.settled.length === 1, 3000, "settle");
  expect(entry.log.settled[0]).toMatchObject({
    outcome: "aborted",
    stopDetail: "aborted",
  });
});

test("steer and follow-up messages join the active run", async () => {
  const entry = await startStubWorker("/slow 200");
  expect(await entry.worker.steer("turn left")).toBe("queued");
  await until(() => entry.log.settled.length === 1, 5000, "steered settle");
  expect(entry.log.settled[0]!.text).toBe("steered: turn left");

  await entry.worker.prompt("/slow 200");
  expect(await entry.worker.followUp("also this")).toBe("queued");
  await until(() => entry.log.settled.length === 2, 5000, "follow-up settle");
  expect(entry.log.settled[1]!.text).toBe("follow-up: also this");
  // Each continuation after a steer or follow-up emits its own agent_start.
  expect(entry.log.runStarts).toBe(4);
});

test("a handled prompt starts no run and the next prompt does", async () => {
  const entry = await startStubWorker("/handled");
  expect(entry.log.runStarts).toBe(0);
  expect(entry.log.settled).toHaveLength(0);

  expect(await entry.worker.prompt("hello")).toBe("started");
  await until(() => entry.log.settled.length === 1, 3000, "settle");
  expect(entry.log.settled[0]!.text).toBe("echo: hello");
});

test("a prompt during streaming with a streaming behavior is queued", async () => {
  const entry = await startStubWorker("/hang");
  expect(
    await entry.worker.prompt("later", { streamingBehavior: "steer" }),
  ).toBe("queued");
  expect(entry.log.settled).toHaveLength(0);
  await entry.worker.abort();
  await until(() => entry.log.settled.length === 1, 3000, "aborted settle");
  expect(entry.log.settled[0]!.outcome).toBe("aborted");
});

test("a background run started by an extension reports a run start without a prompt", async () => {
  const entry = await startStubWorker("/background");
  await until(() => entry.log.runStarts === 1, 3000, "background run start");
  await until(() => entry.log.settled.length === 1, 3000, "background settle");
  expect(entry.log.settled[0]!.text).toBe("background: done");
});

test("select dialogs round-trip the chosen value", async () => {
  const entry = await startStubWorker("/dialog select");
  await until(() => entry.log.dialogs.length === 1, 3000, "dialog");
  const dialog = entry.log.dialogs[0]!;
  expect(dialog).toMatchObject({
    method: "select",
    title: "Allow dangerous command?",
    options: ["Allow", "Block"],
  });
  await entry.worker.respondToDialog(dialog, { value: "Allow" });
  await until(() => entry.log.settled.length === 1, 3000, "settle");
  expect(entry.log.settled[0]!.text).toBe('dialog:select:{"value":"Allow"}');
});

test("cancelling an input dialog writes cancelled true to pi", async () => {
  const entry = await startStubWorker("/dialog input");
  await until(() => entry.log.dialogs.length === 1, 3000, "dialog");
  const dialog = entry.log.dialogs[0]!;
  expect(dialog).toMatchObject({
    method: "input",
    placeholder: "type something...",
  });
  await entry.worker.respondToDialog(dialog, { cancelled: true });
  await until(() => entry.log.settled.length === 1, 3000, "settle");
  expect(entry.log.settled[0]!.text).toBe('dialog:input:{"cancelled":true}');
});

test("fire-and-forget UI requests never reach the dialog callback", async () => {
  const entry = await startStubWorker("/notify");
  await until(() => entry.log.settled.length === 1, 3000, "settle");
  expect(entry.log.dialogs).toHaveLength(0);
  expect(entry.log.settled[0]!.text).toBe("notified");
});

test("close cancels a pending dialog before terminating", async () => {
  const entry = await startStubWorker("/dialog confirm");
  await until(() => entry.log.dialogs.length === 1, 3000, "dialog");
  await entry.worker.close();
  expect(entry.log.settled).toHaveLength(1);
  expect(entry.log.settled[0]!.text).toBe('dialog:confirm:{"cancelled":true}');
  expect(entry.log.failures).toHaveLength(0);
});

test("an unexpected process exit reports a failure", async () => {
  const entry = await startStubWorker("/crash");
  await until(() => entry.log.failures.length === 1, 3000, "failure");
  expect(entry.log.failures[0]).toContain("pi exited unexpectedly");
  await expect(entry.worker.prompt("after")).rejects.toThrow(
    /pi exited unexpectedly/,
  );
});

test("a missing executable is reported as a startup failure", async () => {
  const entry = startWorker({ executable: "/nonexistent/pi-binary-xyz" });
  await until(() => entry.log.failures.length === 1, 3000, "startup failure");
  expect(entry.log.failures[0]).toContain("pi startup failed");
  await expect(entry.worker.prompt("x")).rejects.toThrow(/pi startup failed/);
});

test("close terminates the whole process group including nested children", async () => {
  const entry = await startStubWorker("/spawnchild");
  await until(() => entry.log.settled.length === 1, 3000, "settle");
  const childPid = Number(
    readFileSync(`${entry.sessionDir}/childpid`, "utf8").trim(),
  );
  expect(childPid).toBeGreaterThan(0);
  expect(processAlive(childPid)).toBe(true);

  await entry.worker.close();
  await until(() => !processAlive(childPid), 3000, "nested child terminated");
}, 20_000);

test("close settles an in-flight turn as aborted and reports no failure", async () => {
  const entry = await startStubWorker("/hang");
  await entry.worker.close();
  expect(entry.log.settled).toHaveLength(1);
  expect(entry.log.settled[0]!.outcome).toBe("aborted");
  await sleep(20);
  expect(entry.log.failures).toHaveLength(0);
});

test("close is idempotent", async () => {
  const entry = await startStubWorker("/hang");
  await Promise.all([entry.worker.close(), entry.worker.close()]);
  await entry.worker.close();
  expect(entry.log.settled).toHaveLength(1);
  expect(entry.log.failures).toHaveLength(0);
});

test("forwards stderr lines from Pi", async () => {
  const entry = await startStubWorker();
  await until(
    () => entry.log.stderr.some((line) => line.includes("rpc mode ready")),
    3000,
    "stderr line",
  );
});

test("the final assistant message wins when a turn has several", async () => {
  const entry = await startStubWorker("/multi");
  await until(() => entry.log.settled.length === 1, 3000, "settle");
  expect(entry.log.settled[0]!.text).toBe("final");
});

test("a handled prompt can still open a dialog", async () => {
  const entry = await startStubWorker("/handled-dialog");
  expect(entry.log.runStarts).toBe(0);
  await until(() => entry.log.dialogs.length === 1, 3000, "dialog");
  expect(entry.log.dialogs[0]).toMatchObject({ method: "confirm" });
  await entry.worker.respondToDialog(entry.log.dialogs[0]!, {
    cancelled: true,
  });
  expect(entry.log.settled).toHaveLength(0);
});

test("a hung command times out and fails the worker", async () => {
  const entry = startWorker({ commandTimeoutMs: 50 });
  await expect(entry.worker.prompt("/no-response")).rejects.toThrow(
    /timed out/,
  );
  await until(() => entry.log.failures.length === 1, 3000, "failure");
  expect(entry.log.failures[0]).toContain("timed out");
});

test("a silent Pi process fails the startup handshake", async () => {
  const entry = startWorker({
    executable: SILENT_PI,
    startupTimeoutMs: 50,
  });
  await until(() => entry.log.failures.length === 1, 3000, "startup failure");
  expect(entry.log.failures[0]).toContain("pi startup failed");
  expect(entry.log.failures[0]).toContain("timed out");
});

test("a non-timeout command error leaves the worker usable", async () => {
  const entry = await startStubWorker();
  await expect(entry.worker.steer("x")).rejects.toThrow(/not streaming/);
  expect(entry.log.failures).toHaveLength(0);
  expect(await entry.worker.prompt("hello")).toBe("started");
  await until(() => entry.log.settled.length === 1, 3000, "settle");
  expect(entry.log.settled[0]!.text).toBe("echo: hello");
});

test("close during the startup handshake reports no failure", async () => {
  const entry = startWorker({
    executable: SILENT_PI,
    startupTimeoutMs: 5000,
  });
  await entry.worker.close();
  await sleep(20);
  expect(entry.log.failures).toHaveLength(0);
});

test("clearQueue returns the queued steering and follow-up messages", async () => {
  const entry = await startStubWorker("/hang");
  await entry.worker.prompt("later", { streamingBehavior: "steer" });
  expect(await entry.worker.clearQueue()).toEqual({
    steering: ["later"],
    followUp: [],
  });
  expect(await entry.worker.clearQueue()).toEqual({
    steering: [],
    followUp: [],
  });
});

test("close escalates to SIGKILL for a child that ignores SIGTERM", async () => {
  const entry = await startStubWorker("/spawnchild-ignore-term");
  await until(() => entry.log.settled.length === 1, 3000, "settle");
  const childPid = Number(
    readFileSync(`${entry.sessionDir}/childpid`, "utf8").trim(),
  );
  expect(childPid).toBeGreaterThan(0);
  expect(processAlive(childPid)).toBe(true);

  await entry.worker.close();
  await until(() => !processAlive(childPid), 3000, "nested child killed");
}, 20_000);
