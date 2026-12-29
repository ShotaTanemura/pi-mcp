import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";

import type {
  DialogResponse,
  Disposition,
  PendingDialog,
  PiWorker,
  PiWorkerFactory,
  TaskLifecycleEvent,
  TaskStatus,
  TurnResult,
  WorkerEvents,
} from "../src/domain.js";
import { TaskManager } from "../src/task-manager.js";
import { abortedTurn, completedTurn, sleep, until } from "./helpers.js";

class FakeWorker implements PiWorker {
  promptCalls: { message: string; streamingBehavior?: string }[] = [];
  steerCalls: string[] = [];
  followUpCalls: string[] = [];
  dialogResponses: { dialog: PendingDialog; response: DialogResponse }[] = [];
  abortCalls = 0;
  clearQueueCalls = 0;
  closeCalls = 0;
  nextPromptDisposition: Disposition = "started";
  nextPromptError: Error | null = null;
  respondError: Error | null = null;

  constructor(private readonly events: WorkerEvents) {}

  async prompt(
    message: string,
    options?: { streamingBehavior?: "steer" | "followUp" },
  ): Promise<Disposition> {
    this.promptCalls.push({
      message,
      streamingBehavior: options?.streamingBehavior,
    });
    if (this.nextPromptError) throw this.nextPromptError;
    return this.nextPromptDisposition;
  }

  async steer(message: string): Promise<Disposition> {
    this.steerCalls.push(message);
    return "queued";
  }

  async followUp(message: string): Promise<Disposition> {
    this.followUpCalls.push(message);
    return "queued";
  }

  async clearQueue(): Promise<{ steering: string[]; followUp: string[] }> {
    this.clearQueueCalls += 1;
    return { steering: ["pending"], followUp: [] };
  }

  async abort(): Promise<void> {
    this.abortCalls += 1;
  }

  async respondToDialog(
    dialog: PendingDialog,
    response: DialogResponse,
  ): Promise<void> {
    if (this.respondError) throw this.respondError;
    this.dialogResponses.push({ dialog, response });
  }

  async close(): Promise<void> {
    this.closeCalls += 1;
  }

  runStart(): void {
    this.events.onRunStart();
  }

  settle(result: TurnResult): void {
    this.events.onTurnSettled(result);
  }

  dialog(dialog: PendingDialog): void {
    this.events.onDialog(dialog);
  }

  tools(names: string[]): void {
    this.events.onToolsChanged(names);
  }

  fail(reason: string): void {
    this.events.onFailed(reason);
  }
}

interface Fakes {
  workers: Map<string, FakeWorker>;
  sessionDirs: Map<string, string>;
  factory: PiWorkerFactory;
}

function makeFakes(): Fakes {
  const workers = new Map<string, FakeWorker>();
  const sessionDirs = new Map<string, string>();
  const factory: PiWorkerFactory = (options) => {
    const worker = new FakeWorker(options.events);
    workers.set(options.taskId, worker);
    sessionDirs.set(options.taskId, options.sessionDir);
    return worker;
  };
  return { workers, sessionDirs, factory };
}

function selectDialog(interactionId = "ui-1"): PendingDialog {
  return {
    interactionId,
    method: "select",
    title: "Allow dangerous command?",
    options: ["Allow", "Block"],
  };
}

let tm: TaskManager;
let fakes: Fakes;

beforeEach(() => {
  fakes = makeFakes();
  tm = new TaskManager({ maxWorkers: 2, runnerFactory: fakes.factory });
});

afterEach(async () => {
  await tm.shutdown();
});

function worker(id: string): FakeWorker {
  const found = fakes.workers.get(id);
  if (!found) throw new Error(`no worker for ${id}`);
  return found;
}

// Launch is asynchronous (session dir is created first), so wait for the worker and its first prompt.
async function liveWorker(id: string): Promise<FakeWorker> {
  await until(
    () => fakes.workers.has(id) && worker(id).promptCalls.length > 0,
    3000,
    `worker for ${id}`,
  );
  return worker(id);
}

async function startRunning(
  prompt = "one",
): Promise<{ id: string; fake: FakeWorker }> {
  const id = tm.startTask({ prompt }).id;
  return { id, fake: await liveWorker(id) };
}

async function startIdle(
  prompt = "one",
): Promise<{ id: string; fake: FakeWorker }> {
  const started = await startRunning(prompt);
  started.fake.settle(completedTurn(`${prompt} done`));
  await waitForState(started.id, "idle");
  return started;
}

async function status(id: string): Promise<TaskStatus> {
  const found = await tm.getTask(id);
  if (!found) throw new Error(`no task ${id}`);
  return found;
}

async function waitForState(
  id: string,
  state: TaskStatus["state"],
): Promise<void> {
  await until(
    async () => (await tm.getTask(id))?.state === state,
    3000,
    `state ${state}`,
  );
}

async function waitForDialogs(id: string, count: number): Promise<void> {
  await until(
    async () => (await tm.getTask(id))?.pendingDialogs.length === count,
    3000,
    `${count} dialogs`,
  );
}

test("startTask returns running immediately and sends the prompt verbatim", async () => {
  const { id, status: initial } = tm.startTask({
    prompt: "Fix the bug  ",
    cwd: "/tmp/proj",
  });
  expect(initial).toMatchObject({
    id,
    state: "running",
    cwd: "/tmp/proj",
    activity: "starting",
  });
  const fake = await liveWorker(id);
  expect(fake.promptCalls).toEqual([
    { message: "Fix the bug  ", streamingBehavior: undefined },
  ]);
  expect((await status(id)).activity).toBe("message");
});

test("rejects empty prompts before any worker starts", () => {
  expect(() => tm.startTask({ prompt: "" })).toThrow(/non-empty/);
  expect(fakes.workers.size).toBe(0);
});

test("idle workers keep holding their slot, so a new task queues", async () => {
  await startIdle("one");
  await startIdle("two");
  const t3 = tm.startTask({ prompt: "three" });
  expect(t3.status).toMatchObject({ state: "queued", queuePosition: 0 });
});

test("queued tasks start FIFO as slots free on close and on failure", async () => {
  const { id: t1, fake: f1 } = await startRunning("one");
  const { id: t2, fake: f2 } = await startRunning("two");
  const t3 = tm.startTask({ prompt: "three" });
  const t4 = tm.startTask({ prompt: "four" });
  const t5 = tm.startTask({ prompt: "five" });
  expect(t3.status.queuePosition).toBe(0);
  expect(t4.status.queuePosition).toBe(1);
  expect(t5.status.queuePosition).toBe(2);

  await tm.closeTask(t1);
  await liveWorker(t3.id);
  expect((await status(t4.id)).queuePosition).toBe(0);
  expect((await status(t5.id)).queuePosition).toBe(1);

  f2.fail("crashed");
  await liveWorker(t4.id);
  expect((await status(t5.id)).queuePosition).toBe(0);
  expect(fakes.workers.has(t5.id)).toBe(false);
  expect(f1.closeCalls).toBe(1);
});

test("a failed task keeps its error and frees its slot for the next queued task", async () => {
  const { id: t1, fake: f1 } = await startRunning("one");
  await startRunning("two");
  const t3 = tm.startTask({ prompt: "three" }).id;
  f1.fail("boom exit");
  await waitForState(t1, "failed");
  expect(await status(t1)).toMatchObject({
    state: "failed",
    error: "boom exit",
  });
  await liveWorker(t3);
});

test("a launch failure fails the task and closes any process it started", async () => {
  tm = new TaskManager({
    maxWorkers: 1,
    runnerFactory: (options) => {
      const worker = new FakeWorker(options.events);
      worker.nextPromptError = new Error("command rejected");
      fakes.workers.set(options.taskId, worker);
      return worker;
    },
  });
  const id = tm.startTask({ prompt: "one" }).id;
  await waitForState(id, "failed");
  expect((await status(id)).error).toBe("launch failed: command rejected");
  await until(
    () => fakes.workers.get(id)!.closeCalls === 1,
    3000,
    "worker closed",
  );
});

test("a background run start moves an idle task to running without a message", async () => {
  const { id: t1, fake } = await startIdle("one");

  fake.runStart();
  await waitForState(t1, "running");
  expect((await status(t1)).activity).toBe("background");

  fake.settle(completedTurn("bg result"));
  await waitForState(t1, "idle");
  expect((await status(t1)).lastTurn?.text).toBe("bg result");
  expect(fake.promptCalls).toHaveLength(1);
  expect(fake.steerCalls).toHaveLength(0);
});

test("messages to running tasks steer by default and follow up on request", async () => {
  const { id: t1, fake } = await startRunning("one");
  expect((await tm.sendMessage(t1, "change course")).disposition).toBe(
    "queued",
  );
  expect(
    (await tm.sendMessage(t1, "afterwards", "follow_up")).disposition,
  ).toBe("queued");
  expect(fake.steerCalls).toEqual(["change course"]);
  expect(fake.followUpCalls).toEqual(["afterwards"]);
});

test("a handled prompt from idle stays idle and keeps the previous lastTurn", async () => {
  const { id: t1, fake } = await startRunning("one");
  const original = completedTurn("first turn");
  fake.settle(original);
  await waitForState(t1, "idle");

  fake.nextPromptDisposition = "handled";
  const result = await tm.sendMessage(t1, "/do-a-thing");
  expect(result.disposition).toBe("handled");
  expect(result.status.state).toBe("idle");
  const after = await status(t1);
  expect(after.state).toBe("idle");
  expect(after.lastTurn).toEqual(original);
});

test("a handled extension command that opens a dialog is running until answered", async () => {
  const { id: t1, fake } = await startIdle("one");

  fake.nextPromptDisposition = "handled";
  await tm.sendMessage(t1, "/confirm-thing");
  fake.dialog({ interactionId: "ui-c", method: "confirm", title: "Sure?" });
  await waitForState(t1, "running");
  expect((await status(t1)).activity).toBe("dialog");

  await tm.respondToTask(t1, "ui-c", { confirmed: true });
  await waitForState(t1, "idle");
  expect((await status(t1)).lastTurn?.text).toBe("one done");
});

test("a message while idle starts a new turn on the same live process", async () => {
  const { id: t1, fake } = await startIdle("one");

  const result = await tm.sendMessage(t1, "next please");
  expect(result.disposition).toBe("started");
  expect(result.status.state).toBe("running");
  expect(fake.promptCalls.map((call) => call.message)).toEqual([
    "one",
    "next please",
  ]);
  expect(fakes.workers.get(t1)).toBe(fake);
});

test("a message that races a settle is serialized after it", async () => {
  const { id: t1, fake } = await startRunning("one");

  const sending = tm.sendMessage(t1, "mid-turn note");
  fake.settle(completedTurn("settled"));
  await sending;

  // The message was steered into the turn that was still running when it was sent.
  expect(fake.steerCalls).toEqual(["mid-turn note"]);
  await waitForState(t1, "idle");
  expect((await status(t1)).lastTurn?.text).toBe("settled");
});

test("messages are rejected for queued and failed tasks and for unknown ids", async () => {
  const { id: failed, fake } = await startRunning("four");
  await startRunning("two");
  const queued = tm.startTask({ prompt: "three" }).id;
  await expect(tm.sendMessage(queued, "x")).rejects.toThrow(/queued/);
  fake.fail("dead");
  await waitForState(failed, "failed");

  await expect(tm.sendMessage(failed, "x")).rejects.toThrow(/failed: dead/);
  await expect(tm.sendMessage("missing", "x")).rejects.toThrow(/unknown task/);
});

test("stopTask cancels dialogs, clears the queue, aborts, and settles as aborted", async () => {
  const { id: t1, fake } = await startRunning("one");
  fake.dialog(selectDialog());
  await waitForDialogs(t1, 1);

  const stopped = await tm.stopTask(t1);
  expect(stopped.state).toBe("running");
  expect(fake.clearQueueCalls).toBe(1);
  expect(fake.abortCalls).toBe(1);
  expect(fake.dialogResponses).toEqual([
    { dialog: selectDialog(), response: { cancelled: true } },
  ]);
  expect((await status(t1)).pendingDialogs).toHaveLength(0);

  fake.settle(abortedTurn("stopped"));
  await waitForState(t1, "idle");
  expect((await status(t1)).lastTurn?.outcome).toBe("aborted");
});

test("stopTask on an idle task returns it unchanged without aborting", async () => {
  const { id: t1, fake } = await startIdle("one");
  const before = await status(t1);
  const after = await tm.stopTask(t1);
  expect(after).toEqual(before);
  expect(fake.abortCalls).toBe(0);
});

test("closeTask removes a queued task without touching any worker", async () => {
  tm.startTask({ prompt: "one" });
  tm.startTask({ prompt: "two" });
  const t3 = tm.startTask({ prompt: "three" }).id;
  const closed = await tm.closeTask(t3);
  expect(closed).toMatchObject({ id: t3, state: "queued" });
  expect(await tm.getTask(t3)).toBeUndefined();
  expect(fakes.workers.has(t3)).toBe(false);
});

test("closeTask on a live task cancels dialogs, aborts, closes, deletes session files, and frees the slot", async () => {
  const { id: t1, fake } = await startRunning("one");
  fake.dialog(selectDialog());
  await waitForDialogs(t1, 1);
  const sessionDir = fakes.sessionDirs.get(t1)!;
  const { id: t2 } = await startRunning("two");
  const t3 = tm.startTask({ prompt: "three" }).id;
  expect((await status(t3)).state).toBe("queued");

  const closed = await tm.closeTask(t1);
  expect(closed?.state).toBe("running");
  expect(fake.dialogResponses).toHaveLength(1);
  expect(fake.abortCalls).toBe(1);
  expect(fake.closeCalls).toBe(1);
  expect(existsSync(sessionDir)).toBe(false);
  expect(await tm.getTask(t1)).toBeUndefined();
  await liveWorker(t3);
  expect(await tm.closeTask(t1)).toBeNull();
  expect((await status(t2)).state).toBe("running");
});

test("closing an unknown or already closed task returns null", async () => {
  expect(await tm.closeTask("missing")).toBeNull();
  const t1 = tm.startTask({ prompt: "one" }).id;
  await tm.closeTask(t1);
  expect(await tm.closeTask(t1)).toBeNull();
  expect(await tm.getTask(t1)).toBeUndefined();
  expect(tm.listTasks()).toHaveLength(0);
});

test("dialog responses are validated against the pending dialog", async () => {
  const { id: t1, fake } = await startRunning("one");
  await expect(
    tm.respondToTask(t1, "missing", { value: "Allow" }),
  ).rejects.toThrow(/no pending dialog/);

  fake.dialog(selectDialog());
  await waitForDialogs(t1, 1);
  await expect(tm.respondToTask(t1, "ui-1", { value: "Deny" })).rejects.toThrow(
    /offered options/,
  );
  await expect(
    tm.respondToTask(t1, "ui-1", { confirmed: true }),
  ).rejects.toThrow(/only valid for confirm/);
  await expect(
    tm.respondToTask(t1, "ui-1", { value: 42 as unknown as string }),
  ).rejects.toThrow(/must be a string/);
  expect(fake.dialogResponses).toHaveLength(0);

  const answered = await tm.respondToTask(t1, "ui-1", { value: "Allow" });
  expect(answered.pendingDialogs).toHaveLength(0);
  expect(fake.dialogResponses).toEqual([
    { dialog: selectDialog(), response: { value: "Allow" } },
  ]);
});

test("confirm and input dialogs accept only their own response shapes; cancel works for all", async () => {
  const { id: t1, fake } = await startRunning("one");

  fake.dialog({ interactionId: "ui-c", method: "confirm", title: "Sure?" });
  await waitForDialogs(t1, 1);
  await expect(tm.respondToTask(t1, "ui-c", { value: "yes" })).rejects.toThrow(
    /confirmed/,
  );
  await expect(
    tm.respondToTask(t1, "ui-c", { confirmed: "yes" as unknown as boolean }),
  ).rejects.toThrow(/boolean/);
  await tm.respondToTask(t1, "ui-c", { confirmed: false });
  expect(fake.dialogResponses.at(-1)!.response).toEqual({ confirmed: false });

  fake.dialog({ interactionId: "ui-i", method: "input", title: "Type" });
  await waitForDialogs(t1, 1);
  await expect(
    tm.respondToTask(t1, "ui-i", { confirmed: true }),
  ).rejects.toThrow(/only valid for confirm/);
  await tm.respondToTask(t1, "ui-i", { cancelled: true });
  expect(fake.dialogResponses.at(-1)!.response).toEqual({ cancelled: true });
  expect((await status(t1)).pendingDialogs).toHaveLength(0);
});

test("a message while a dialog is pending and no turn is running is rejected", async () => {
  const { id: t1, fake } = await startIdle("one");
  fake.nextPromptDisposition = "handled";
  await tm.sendMessage(t1, "/confirm-thing");
  fake.dialog(selectDialog());
  await waitForDialogs(t1, 1);
  await expect(tm.sendMessage(t1, "hello")).rejects.toThrow(
    /waiting for a dialog/,
  );
});

test("getTask resolves on a settle before the wait cap expires", async () => {
  const { id: t1, fake } = await startRunning("one");
  const waiting = tm.getTask(t1, 10);
  await sleep(20);
  fake.settle(completedTurn("done"));
  const result = await waiting;
  expect(result?.state).toBe("idle");
  expect(result?.lastTurn?.text).toBe("done");
});

test("getTask resolves when a dialog is added and at the cap otherwise", async () => {
  const { id: t1, fake } = await startRunning("one");
  const waiting = tm.getTask(t1, 10);
  await sleep(20);
  fake.dialog(selectDialog());
  expect((await waiting)?.pendingDialogs).toHaveLength(1);

  const capped = await tm.getTask(t1, 0.05);
  expect(capped?.pendingDialogs).toHaveLength(1);
});

test("getTask resolves undefined when the waited task is closed", async () => {
  tm.startTask({ prompt: "one" });
  tm.startTask({ prompt: "two" });
  const t3 = tm.startTask({ prompt: "three" }).id;
  const waiting = tm.getTask(t3, 10);
  await tm.closeTask(t3);
  expect(await waiting).toBeUndefined();
});

test("getTask caps the wait at 30 seconds", async () => {
  const { id: t1, fake } = await startRunning("one");
  const delays: number[] = [];
  const realSetTimeout = globalThis.setTimeout;
  const recordingSetTimeout = (handler: () => void, ms?: number) => {
    delays.push(ms ?? 0);
    return realSetTimeout(handler, ms);
  };
  globalThis.setTimeout = recordingSetTimeout as unknown as typeof setTimeout;
  try {
    const waiting = tm.getTask(t1, 1000);
    fake.settle(completedTurn("done"));
    await waiting;
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
  expect(delays).toContain(30_000);
  expect(delays).not.toContain(1_000_000);
});

test("getTask on an unknown id is undefined and waitless snapshots return immediately", async () => {
  expect(await tm.getTask("missing")).toBeUndefined();
  const t1 = tm.startTask({ prompt: "one" }).id;
  const started = Date.now();
  expect((await tm.getTask(t1, 0))?.state).toBe("running");
  expect(Date.now() - started).toBeLessThan(500);
  await liveWorker(t1);
});

test("snapshots stay concise: no prompt text and no tool arguments", async () => {
  const { id: t1, fake } = await startRunning("secret prompt words");
  fake.tools(["bash"]);
  fake.dialog(selectDialog());
  await waitForDialogs(t1, 1);
  const snapshot = await status(t1);
  expect(JSON.stringify(snapshot)).not.toContain("secret prompt words");
  expect(snapshot.activeTools).toEqual(["bash"]);
  expect(snapshot.pendingDialogs[0]).toMatchObject({
    method: "select",
    options: ["Allow", "Block"],
  });
  expect(Object.keys(snapshot).sort()).toEqual([
    "activeTools",
    "activity",
    "createdAt",
    "cwd",
    "id",
    "lastTurn",
    "pendingDialogs",
    "state",
    "updatedAt",
  ]);
});

test("lifecycle events are emitted in order for a full task lifecycle", async () => {
  const events: TaskLifecycleEvent[] = [];
  tm.subscribe((event) => events.push(event));
  const { id: t1, fake } = await startRunning("one");
  fake.tools(["bash"]);
  fake.dialog(selectDialog());
  await waitForDialogs(t1, 1);
  await tm.respondToTask(t1, "ui-1", { value: "Allow" });
  fake.settle(completedTurn("done"));
  await waitForState(t1, "idle");
  await tm.closeTask(t1);

  const types = events
    .filter((event) => event.taskId === t1)
    .map((event) => event.type);
  expect(types).toEqual([
    "task_started",
    "turn_started",
    "tool_started",
    "dialog_added",
    "dialog_answered",
    "tool_ended",
    "turn_settled",
    "closed",
  ]);
});

test("lifecycle events include queued, failed, and dialog cancellation", async () => {
  const events: TaskLifecycleEvent[] = [];
  tm.subscribe((event) => events.push(event));
  const { id: t1, fake } = await startRunning("one");
  await startRunning("two");
  const t3 = tm.startTask({ prompt: "three" }).id;
  fake.dialog(selectDialog());
  await waitForDialogs(t1, 1);
  await tm.stopTask(t1);
  fake.fail("dead");
  await waitForState(t1, "failed");

  const types = events.map(
    (event) =>
      `${event.taskId === t3 ? "t3" : event.taskId === t1 ? "t1" : "t2"}:${event.type}`,
  );
  expect(types).toContain("t3:queued");
  expect(types).toContain("t1:dialog_added");
  expect(types).toContain("t1:dialog_cancelled");
  expect(types).toContain("t1:failed");
});

test("an unexpected exit while a dialog is open fails the task and drops its dialogs", async () => {
  const { id: t1, fake } = await startRunning("one");
  fake.dialog(selectDialog());
  await waitForDialogs(t1, 1);
  fake.fail("pi exited unexpectedly (code=7)");
  await waitForState(t1, "failed");
  expect((await status(t1)).pendingDialogs).toHaveLength(0);
  await expect(
    tm.respondToTask(t1, "ui-1", { value: "Allow" }),
  ).rejects.toThrow(/failed/);
});

test("rejects empty messages before touching the worker", async () => {
  const { id, fake } = await startIdle("one");
  await expect(tm.sendMessage(id, "")).rejects.toThrow(/non-empty/);
  expect(fake.promptCalls).toHaveLength(1);
});

test("idle messages pass a streaming behavior to Pi", async () => {
  const { id, fake } = await startIdle("one");
  await tm.sendMessage(id, "next");
  expect(fake.promptCalls.at(-1)).toEqual({
    message: "next",
    streamingBehavior: "steer",
  });
  fake.settle(completedTurn("next done"));
  await waitForState(id, "idle");
  await tm.sendMessage(id, "later", "follow_up");
  expect(fake.promptCalls.at(-1)).toEqual({
    message: "later",
    streamingBehavior: "followUp",
  });
});

test("a handled first prompt leaves the task idle without a turn", async () => {
  const workers: FakeWorker[] = [];
  const factory: PiWorkerFactory = (options) => {
    const worker = new FakeWorker(options.events);
    worker.nextPromptDisposition = "handled";
    workers.push(worker);
    return worker;
  };
  const manager = new TaskManager({ maxWorkers: 1, runnerFactory: factory });
  const events: TaskLifecycleEvent[] = [];
  manager.subscribe((event) => events.push(event));
  try {
    const { id } = manager.startTask({ prompt: "/handled" });
    await until(() => workers[0]?.promptCalls.length === 1, 3000, "prompt");
    await until(
      async () => (await manager.getTask(id))?.state === "idle",
      3000,
      "idle",
    );
    const current = await manager.getTask(id);
    expect(current?.lastTurn).toBeNull();
    expect(events.some((event) => event.type === "turn_started")).toBe(false);
  } finally {
    await manager.shutdown();
  }
});

test("stopTask cancels a dialog-only task without aborting a turn", async () => {
  const { id, fake } = await startIdle("one");
  fake.dialog(selectDialog());
  await waitForDialogs(id, 1);
  const stopped = await tm.stopTask(id);
  expect(stopped.state).toBe("idle");
  expect(fake.abortCalls).toBe(0);
  expect(fake.dialogResponses).toEqual([
    { dialog: selectDialog(), response: { cancelled: true } },
  ]);
});

test("a run start during an active turn does not duplicate the turn", async () => {
  const events: TaskLifecycleEvent[] = [];
  tm.subscribe((event) => events.push(event));
  const { id, fake } = await startRunning("one");
  fake.runStart();
  await sleep(20);
  expect((await status(id)).activity).toBe("message");
  expect(
    events.filter(
      (event) => event.taskId === id && event.type === "turn_started",
    ),
  ).toHaveLength(1);
});

test("a failed task emits dialog cancellation and ignores late worker events", async () => {
  const events: TaskLifecycleEvent[] = [];
  tm.subscribe((event) => events.push(event));
  const { id, fake } = await startRunning("one");
  fake.dialog(selectDialog());
  await waitForDialogs(id, 1);
  fake.fail("dead");
  await waitForState(id, "failed");
  expect(
    events.find(
      (event) => event.type === "dialog_cancelled" && event.taskId === id,
    ),
  ).toMatchObject({ reason: "failed" });
  const count = events.length;
  fake.settle(completedTurn("late"));
  fake.dialog(selectDialog("ui-late"));
  await sleep(20);
  expect(events).toHaveLength(count);
  expect((await status(id)).pendingDialogs).toHaveLength(0);
});

test("closing a failed task does not release its slot twice", async () => {
  const { id: t1 } = await startRunning("one");
  const { id: t2, fake: f2 } = await startRunning("two");
  const sessionDir = fakes.sessionDirs.get(t2)!;
  f2.fail("dead");
  await waitForState(t2, "failed");
  await tm.closeTask(t2);
  expect(existsSync(sessionDir)).toBe(false);
  const t3 = tm.startTask({ prompt: "three" });
  const t4 = tm.startTask({ prompt: "four" });
  expect(t3.status.state).toBe("running");
  expect(t4.status.state).toBe("queued");
  expect(t1).toBeTruthy();
});

test("a launch failure releases its slot for the next task", async () => {
  let attempts = 0;
  const factory: PiWorkerFactory = (options) => {
    attempts += 1;
    if (attempts === 1) throw new Error("launch boom");
    return new FakeWorker(options.events);
  };
  const manager = new TaskManager({ maxWorkers: 1, runnerFactory: factory });
  try {
    const first = manager.startTask({ prompt: "one" }).id;
    await until(
      async () => (await manager.getTask(first))?.state === "failed",
      3000,
      "failed launch",
    );
    const second = manager.startTask({ prompt: "two" });
    expect(second.status.state).toBe("running");
  } finally {
    await manager.shutdown();
  }
});

test("stopTask fails a worker that never settles after abort", async () => {
  const workers: FakeWorker[] = [];
  const factory: PiWorkerFactory = (options) => {
    const worker = new FakeWorker(options.events);
    workers.push(worker);
    return worker;
  };
  const manager = new TaskManager({
    maxWorkers: 1,
    runnerFactory: factory,
    stopSettleTimeoutMs: 20,
  });
  try {
    const id = manager.startTask({ prompt: "one" }).id;
    await until(() => workers[0]?.promptCalls.length === 1, 3000, "prompt");
    await manager.stopTask(id);
    await until(
      async () => (await manager.getTask(id))?.state === "failed",
      3000,
      "stop timeout failure",
    );
    expect((await manager.getTask(id))?.error).toContain("did not settle");
  } finally {
    await manager.shutdown();
  }
});

test("a failed dialog write keeps the dialog pending", async () => {
  const events: TaskLifecycleEvent[] = [];
  tm.subscribe((event) => events.push(event));
  const { id, fake } = await startRunning("one");
  fake.dialog(selectDialog());
  await waitForDialogs(id, 1);
  fake.respondError = new Error("write failed");
  await expect(
    tm.respondToTask(id, "ui-1", { value: "Allow" }),
  ).rejects.toThrow(/write failed/);
  expect((await status(id)).pendingDialogs).toHaveLength(1);
  expect(events.some((event) => event.type === "dialog_answered")).toBe(false);
});

test("getTask waits until its cap when nothing changes", async () => {
  const { id } = await startIdle("one");
  const started = Date.now();
  const current = await tm.getTask(id, 0.05);
  expect(Date.now() - started).toBeGreaterThanOrEqual(40);
  expect(current?.state).toBe("idle");
});

test("rejects a non-string cwd before starting a worker", () => {
  expect(() =>
    tm.startTask({ prompt: "one", cwd: 42 as unknown as string }),
  ).toThrow(/cwd must be a string/);
  expect(fakes.workers.size).toBe(0);
});

test("rejects a missing start input and a non-finite wait", async () => {
  expect(() => tm.startTask(undefined as never)).toThrow(
    /input must be an object/,
  );
  const { id } = await startIdle("one");
  await expect(tm.getTask(id, Number.NaN)).rejects.toThrow(/finite number/);
});

test("a stop timeout does not fail a later healthy turn", async () => {
  const workers: FakeWorker[] = [];
  const factory: PiWorkerFactory = (options) => {
    const worker = new FakeWorker(options.events);
    workers.push(worker);
    return worker;
  };
  const manager = new TaskManager({
    maxWorkers: 1,
    runnerFactory: factory,
    stopSettleTimeoutMs: 50,
  });
  try {
    const id = manager.startTask({ prompt: "one" }).id;
    await until(() => workers[0]?.promptCalls.length === 1, 3000, "prompt");
    await manager.stopTask(id);
    workers[0]!.settle(abortedTurn());
    await until(
      async () => (await manager.getTask(id))?.state === "idle",
      3000,
      "idle",
    );
    await manager.sendMessage(id, "next");
    await sleep(80);
    expect((await manager.getTask(id))?.state).toBe("running");
  } finally {
    await manager.shutdown();
  }
});

test("closing a stopped task before its timer keeps slot accounting intact", async () => {
  const workers: FakeWorker[] = [];
  const factory: PiWorkerFactory = (options) => {
    const worker = new FakeWorker(options.events);
    workers.push(worker);
    return worker;
  };
  const manager = new TaskManager({
    maxWorkers: 1,
    runnerFactory: factory,
    stopSettleTimeoutMs: 50,
  });
  try {
    const first = manager.startTask({ prompt: "one" }).id;
    await until(() => workers[0]?.promptCalls.length === 1, 3000, "prompt");
    await manager.stopTask(first);
    await manager.closeTask(first);
    const second = manager.startTask({ prompt: "two" });
    expect(second.status.state).toBe("running");
    await sleep(80);
    const third = manager.startTask({ prompt: "three" });
    expect(third.status.state).toBe("queued");
  } finally {
    await manager.shutdown();
  }
});

test("concurrent dialogs on one task are tracked and answered independently", async () => {
  const { id, fake } = await startRunning("one");
  fake.dialog(selectDialog("ui-1"));
  fake.dialog({
    interactionId: "ui-2",
    method: "confirm",
    title: "Clear?",
  });
  await waitForDialogs(id, 2);
  await tm.respondToTask(id, "ui-1", { value: "Allow" });
  expect((await status(id)).pendingDialogs.map((d) => d.interactionId)).toEqual(
    ["ui-2"],
  );
  await expect(tm.respondToTask(id, "ui-2", { value: "yes" })).rejects.toThrow(
    /confirmed/,
  );
  await tm.respondToTask(id, "ui-2", { confirmed: true });
  expect((await status(id)).pendingDialogs).toHaveLength(0);
});

test("dialog cancellation events carry stop, response, and close reasons", async () => {
  const events: TaskLifecycleEvent[] = [];
  tm.subscribe((event) => events.push(event));
  const stopped = await startRunning("one");
  stopped.fake.dialog(selectDialog("ui-stop"));
  await waitForDialogs(stopped.id, 1);
  await tm.stopTask(stopped.id);
  await tm.closeTask(stopped.id);
  const answered = await startIdle("two");
  answered.fake.dialog(selectDialog("ui-answer"));
  await waitForDialogs(answered.id, 1);
  await tm.respondToTask(answered.id, "ui-answer", { cancelled: true });
  await tm.closeTask(answered.id);
  const closed = await startIdle("three");
  closed.fake.dialog(selectDialog("ui-close"));
  await waitForDialogs(closed.id, 1);
  await tm.closeTask(closed.id);

  const reasons = events
    .filter((event) => event.type === "dialog_cancelled")
    .map((event) => event.reason);
  expect(reasons).toEqual(["stop", "response", "close"]);
});

test("getTask wait ignores tool activity changes", async () => {
  const { id, fake } = await startRunning("one");
  const started = Date.now();
  const waiting = tm.getTask(id, 0.2);
  await sleep(20);
  fake.tools(["bash"]);
  const current = await waiting;
  expect(Date.now() - started).toBeGreaterThanOrEqual(180);
  expect(current?.activeTools).toEqual(["bash"]);
});

test("closing a running task wakes queued waiters when their position moves", async () => {
  const workers: FakeWorker[] = [];
  const factory: PiWorkerFactory = (options) => {
    const worker = new FakeWorker(options.events);
    workers.push(worker);
    return worker;
  };
  const manager = new TaskManager({ maxWorkers: 1, runnerFactory: factory });
  try {
    const first = manager.startTask({ prompt: "one" }).id;
    await until(() => workers[0]?.promptCalls.length === 1, 3000, "prompt");
    const second = manager.startTask({ prompt: "two" }).id;
    const third = manager.startTask({ prompt: "three" }).id;
    const started = Date.now();
    const waiting = manager.getTask(third, 5);
    await sleep(20);
    await manager.closeTask(first);
    const current = await waiting;
    expect(Date.now() - started).toBeLessThan(1000);
    expect(current?.queuePosition).toBe(0);
    expect(second).toBeTruthy();
  } finally {
    await manager.shutdown();
  }
});

test("a task_started listener that closes the task runs after launch", async () => {
  const workers: FakeWorker[] = [];
  const factory: PiWorkerFactory = (options) => {
    const worker = new FakeWorker(options.events);
    workers.push(worker);
    return worker;
  };
  const manager = new TaskManager({ maxWorkers: 1, runnerFactory: factory });
  try {
    const closings: Promise<TaskStatus | null>[] = [];
    manager.subscribe((event) => {
      if (event.type === "task_started")
        closings.push(manager.closeTask(event.taskId));
    });
    manager.startTask({ prompt: "one" });
    await Promise.all(closings);
    expect(workers[0]?.promptCalls.map((call) => call.message)).toEqual([
      "one",
    ]);
    expect(workers[0]?.closeCalls).toBe(1);
    expect(manager.listTasks()).toHaveLength(0);
    expect(manager.startTask({ prompt: "two" }).status.state).toBe("running");
  } finally {
    await manager.shutdown();
  }
});

test("shutdown closes every task, removes their session files, and rejects new starts", async () => {
  const { id: t1, fake } = await startRunning("one");
  const t2 = (await startRunning("two")).id;
  const t3 = tm.startTask({ prompt: "three" }).id;
  const sessionDir = fakes.sessionDirs.get(t1)!;
  await tm.shutdown();
  expect(fake.closeCalls).toBe(1);
  expect(existsSync(sessionDir)).toBe(false);
  expect(await tm.getTask(t1)).toBeUndefined();
  expect(await tm.getTask(t2)).toBeUndefined();
  expect(await tm.getTask(t3)).toBeUndefined();
  expect(() => tm.startTask({ prompt: "late" })).toThrow(/shutting down/);
});
