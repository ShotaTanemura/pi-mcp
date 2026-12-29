import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  type DialogResponse,
  type MessageDelivery,
  type PendingDialog,
  type PiWorker,
  type PiWorkerFactory,
  type SendMessageResult,
  type StartTaskInput,
  type StartTaskResult,
  type TaskActivity,
  type TaskId,
  type TaskLifecycleEvent,
  type TaskState,
  type TaskStatus,
  type TurnResult,
  type TurnStartSource,
  type WorkerEvents,
  TaskOperationError,
  errorText,
  validateDialogResponse,
} from "./domain.js";
import {
  createPiWorkerFactory,
  type PiRunnerOptions,
} from "./pi-worker-runner.js";

export interface TaskManagerOptions {
  maxWorkers?: number;
  runnerFactory?: PiWorkerFactory;
  piExecutable?: string;
  extensionPaths?: string[];
  exclusiveExtensions?: boolean;
  rpcDialogs?: boolean;
  commandTimeoutMs?: number;
  stopSettleTimeoutMs?: number;
  onWorkerStderr?: (taskId: TaskId, line: string) => void;
}

const DEFAULT_MAX_WORKERS = 4;
const MAX_WAIT_SECONDS = 30;
const DIALOG_CANCEL_TIMEOUT_MS = 1_000;

// "starting" is a live slot whose worker is still launching; it only exists under the task lock.
type Phase = "queued" | "starting" | "live" | "failed";

interface TaskRecord {
  id: TaskId;
  prompt: string;
  cwd: string;
  phase: Phase;
  launching: boolean;
  turn: TurnStartSource | null;
  turnToken: number;
  closing: Promise<void> | null;
  createdAt: string;
  updatedAt: string;
  worker: PiWorker | null;
  sessionDir: string | null;
  pendingDialogs: Map<string, PendingDialog>;
  activeTools: string[];
  lastTurn: TurnResult | null;
  error: string | null;
}

function now(): string {
  return new Date().toISOString();
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function stateOf(record: TaskRecord): TaskState {
  switch (record.phase) {
    case "queued":
      return "queued";
    case "failed":
      return "failed";
    case "starting":
      return "running";
    case "live":
      return record.launching ||
        record.turn !== null ||
        record.pendingDialogs.size > 0
        ? "running"
        : "idle";
  }
}

function activityOf(record: TaskRecord): TaskActivity | undefined {
  if (record.phase === "starting" || record.launching) return "starting";
  if (record.turn !== null) return record.turn;
  if (record.pendingDialogs.size > 0) return "dialog";
  return undefined;
}

export class TaskManager {
  private readonly maxWorkers: number;
  private readonly runnerFactory: PiWorkerFactory;
  private readonly stopSettleTimeoutMs: number;
  private readonly onWorkerStderr?: (taskId: TaskId, line: string) => void;
  private readonly tasks = new Map<TaskId, TaskRecord>();
  private readonly locks = new Map<TaskId, Promise<void>>();
  private readonly waiters = new Map<TaskId, Set<() => void>>();
  private readonly listeners = new Set<(event: TaskLifecycleEvent) => void>();
  private queue: TaskId[] = [];
  private liveCount = 0;
  private shuttingDown = false;

  constructor(options: TaskManagerOptions = {}) {
    this.maxWorkers = Math.max(1, options.maxWorkers ?? DEFAULT_MAX_WORKERS);
    const runnerOptions: PiRunnerOptions = {
      executable: options.piExecutable,
      extensionPaths: options.extensionPaths,
      exclusiveExtensions: options.exclusiveExtensions,
      rpcDialogs: options.rpcDialogs,
      commandTimeoutMs: options.commandTimeoutMs,
    };
    this.runnerFactory =
      options.runnerFactory ?? createPiWorkerFactory(runnerOptions);
    this.stopSettleTimeoutMs = options.stopSettleTimeoutMs ?? 5_000;
    this.onWorkerStderr = options.onWorkerStderr;
  }

  subscribe(listener: (event: TaskLifecycleEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  startTask(input: StartTaskInput): StartTaskResult {
    if (this.shuttingDown) {
      throw new TaskOperationError(
        "shutting_down",
        "task manager is shutting down",
      );
    }
    if (typeof input !== "object" || input === null) {
      throw new TaskOperationError("invalid_input", "input must be an object");
    }
    if (typeof input.prompt !== "string" || input.prompt.length === 0) {
      throw new TaskOperationError(
        "invalid_input",
        "prompt must be a non-empty string",
      );
    }
    if (input.cwd !== undefined && typeof input.cwd !== "string") {
      throw new TaskOperationError("invalid_input", "cwd must be a string");
    }
    const stamp = now();
    const record: TaskRecord = {
      id: randomUUID(),
      prompt: input.prompt,
      cwd: input.cwd ?? process.cwd(),
      phase: "queued",
      launching: false,
      turn: null,
      turnToken: 0,
      closing: null,
      createdAt: stamp,
      updatedAt: stamp,
      worker: null,
      sessionDir: null,
      pendingDialogs: new Map(),
      activeTools: [],
      lastTurn: null,
      error: null,
    };
    this.tasks.set(record.id, record);
    if (this.queue.length === 0 && this.liveCount < this.maxWorkers) {
      this.launch(record);
    } else {
      this.queue.push(record.id);
      this.emit({ type: "queued", taskId: record.id, at: stamp });
    }
    return { id: record.id, status: this.snapshot(record) };
  }

  async sendMessage(
    taskId: TaskId,
    message: string,
    delivery: MessageDelivery = "steer",
  ): Promise<SendMessageResult> {
    if (typeof message !== "string" || message.length === 0) {
      throw new TaskOperationError(
        "invalid_input",
        "message must be a non-empty string",
      );
    }
    return this.runExclusive(taskId, async () => {
      const { record, worker } = this.liveWorker(taskId);
      if (record.turn !== null) {
        const disposition =
          delivery === "follow_up"
            ? await worker.followUp(message)
            : await worker.steer(message);
        return { disposition, status: this.snapshot(record) };
      }
      if (record.pendingDialogs.size > 0) {
        throw new TaskOperationError(
          "invalid_state",
          `task ${taskId} is waiting for a dialog response; no turn is running`,
        );
      }
      const disposition = await worker.prompt(message, {
        streamingBehavior: delivery === "follow_up" ? "followUp" : "steer",
      });
      if (disposition !== "handled" && record.turn === null)
        this.beginTurn(record, "message");
      return { disposition, status: this.snapshot(record) };
    });
  }

  async respondToTask(
    taskId: TaskId,
    interactionId: string,
    response: unknown,
  ): Promise<TaskStatus> {
    return this.runExclusive(taskId, async () => {
      const { record, worker } = this.liveWorker(taskId);
      const dialog = record.pendingDialogs.get(interactionId);
      if (!dialog) {
        throw new TaskOperationError(
          "unknown_interaction",
          `task ${taskId} has no pending dialog with interaction id ${interactionId}`,
        );
      }
      const problem = validateDialogResponse(dialog, response);
      if (problem) throw new TaskOperationError("invalid_response", problem);
      const parsed = response as DialogResponse;
      await worker.respondToDialog(dialog, parsed);
      record.pendingDialogs.delete(interactionId);
      if ("cancelled" in parsed) {
        this.emit({
          type: "dialog_cancelled",
          taskId,
          at: now(),
          interactionId,
          reason: "response",
        });
      } else {
        this.emit({
          type: "dialog_answered",
          taskId,
          at: now(),
          interactionId,
        });
      }
      this.touch(record);
      return this.snapshot(record);
    });
  }

  async stopTask(taskId: TaskId): Promise<TaskStatus> {
    return this.runExclusive(taskId, async () => {
      const { record, worker } = this.liveWorker(taskId);
      if (stateOf(record) === "idle") return this.snapshot(record);
      await this.cancelDialogs(record, "stop");
      if (record.turn !== null) {
        const turnToken = record.turnToken;
        await worker.clearQueue().catch(() => undefined);
        // The turn settles as aborted when Pi reports agent_settled.
        await worker.abort().catch(() => undefined);
        const timer = setTimeout(() => {
          void this.runExclusive(taskId, () => {
            if (
              this.tasks.get(taskId) === record &&
              record.turn !== null &&
              record.turnToken === turnToken
            ) {
              this.failRecord(record, "pi did not settle after abort");
            }
          });
        }, this.stopSettleTimeoutMs);
        timer.unref();
      }
      return this.snapshot(record);
    });
  }

  async closeTask(taskId: TaskId): Promise<TaskStatus | null> {
    return this.runExclusive(taskId, async () => {
      const record = this.tasks.get(taskId);
      if (!record) return null;
      const snapshot = this.snapshot(record);
      this.tasks.delete(taskId);
      this.notifyWaiters(taskId);
      if (record.phase === "queued") {
        this.queue = this.queue.filter((id) => id !== taskId);
      } else if (record.phase !== "failed") {
        await this.cancelDialogs(record, "close");
        if (record.turn !== null)
          await record.worker?.abort().catch(() => undefined);
        await record.worker?.close().catch(() => undefined);
        this.liveCount -= 1;
        this.drainQueue();
      }
      this.notifyQueuedWaiters();
      if (record.closing) await record.closing.catch(() => undefined);
      if (record.sessionDir) {
        await rm(record.sessionDir, { recursive: true, force: true }).catch(
          () => undefined,
        );
      }
      this.emit({ type: "closed", taskId, at: now() });
      return snapshot;
    });
  }

  async getTask(
    taskId: TaskId,
    waitSeconds = 0,
  ): Promise<TaskStatus | undefined> {
    if (typeof waitSeconds !== "number" || !Number.isFinite(waitSeconds)) {
      throw new TaskOperationError(
        "invalid_input",
        "waitSeconds must be a finite number",
      );
    }
    const record = this.tasks.get(taskId);
    if (!record) return undefined;
    const seconds = Math.min(Math.max(waitSeconds, 0), MAX_WAIT_SECONDS);
    if (seconds > 0) {
      const initial = this.waitSignature(record);
      const deadline = Date.now() + seconds * 1000;
      while (Date.now() < deadline) {
        const current = this.tasks.get(taskId);
        if (!current || this.waitSignature(current) !== initial) break;
        await new Promise<void>((resolve) => {
          const wake = () => {
            clearTimeout(timer);
            this.removeWaiter(taskId, wake);
            resolve();
          };
          const timer = setTimeout(wake, deadline - Date.now());
          this.addWaiter(taskId, wake);
        });
      }
    }
    const current = this.tasks.get(taskId);
    return current ? this.snapshot(current) : undefined;
  }

  listTasks(): TaskStatus[] {
    return [...this.tasks.values()].map((record) => this.snapshot(record));
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    this.queue = [];
    await Promise.all([...this.tasks.keys()].map((id) => this.closeTask(id)));
    this.waiters.clear();
    this.listeners.clear();
  }

  private liveWorker(taskId: TaskId): { record: TaskRecord; worker: PiWorker } {
    const record = this.tasks.get(taskId);
    if (!record)
      throw new TaskOperationError("unknown_task", `unknown task: ${taskId}`);
    if (record.phase === "queued") {
      throw new TaskOperationError(
        "invalid_state",
        `task ${taskId} is queued and has no worker yet`,
      );
    }
    if (record.phase === "failed") {
      throw new TaskOperationError(
        "invalid_state",
        `task ${taskId} failed: ${record.error ?? "unknown"}`,
      );
    }
    if (!record.worker) {
      throw new TaskOperationError(
        "invalid_state",
        `task ${taskId} has no live worker yet`,
      );
    }
    return { record, worker: record.worker };
  }

  private runExclusive<R>(
    taskId: TaskId,
    operation: () => R | Promise<R>,
  ): Promise<R> {
    const previous = this.locks.get(taskId) ?? Promise.resolve();
    const run = previous.then(operation);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.locks.set(taskId, tail);
    void tail.then(() => {
      if (this.locks.get(taskId) === tail) this.locks.delete(taskId);
    });
    return run;
  }

  private emit(event: TaskLifecycleEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // a broken listener must not break the task lifecycle
      }
    }
  }

  private touch(record: TaskRecord): void {
    record.updatedAt = now();
    this.notifyWaiters(record.id);
  }

  private addWaiter(taskId: TaskId, wake: () => void): void {
    const set = this.waiters.get(taskId) ?? new Set<() => void>();
    set.add(wake);
    this.waiters.set(taskId, set);
  }

  private removeWaiter(taskId: TaskId, wake: () => void): void {
    this.waiters.get(taskId)?.delete(wake);
  }

  private notifyWaiters(taskId: TaskId): void {
    const set = this.waiters.get(taskId);
    if (!set) return;
    this.waiters.delete(taskId);
    for (const wake of set) wake();
  }

  private launch(record: TaskRecord): void {
    record.phase = "starting";
    this.liveCount += 1;
    this.touch(record);
    // Register the launch under the task lock before emitting: a task_started
    // listener that closes or stops the task must run after the worker exists.
    void this.runExclusive(record.id, async () => {
      try {
        record.sessionDir = await mkdtemp(join(tmpdir(), "pi-mcp-session-"));
        const worker = this.runnerFactory({
          taskId: record.id,
          cwd: record.cwd,
          sessionDir: record.sessionDir,
          events: this.workerEvents(record),
        });
        record.worker = worker;
        record.phase = "live";
        record.launching = true;
        const disposition = await worker.prompt(record.prompt);
        record.launching = false;
        if (disposition !== "handled" && record.turn === null)
          this.beginTurn(record, "message");
        this.touch(record);
      } catch (error) {
        this.failRecord(record, `launch failed: ${errorText(error)}`);
      }
    });
    this.emit({
      type: "task_started",
      taskId: record.id,
      at: record.updatedAt,
    });
  }

  private beginTurn(record: TaskRecord, source: TurnStartSource): void {
    record.turn = source;
    record.turnToken += 1;
    this.touch(record);
    this.emit({
      type: "turn_started",
      taskId: record.id,
      at: record.updatedAt,
      source,
    });
  }

  private drainQueue(): void {
    while (
      !this.shuttingDown &&
      this.liveCount < this.maxWorkers &&
      this.queue.length > 0
    ) {
      const next = this.queue.shift();
      const record = next === undefined ? undefined : this.tasks.get(next);
      if (record?.phase === "queued") this.launch(record);
    }
  }

  private failRecord(record: TaskRecord, error: string): void {
    const worker = record.worker;
    record.phase = "failed";
    record.error = error;
    record.worker = null;
    record.turn = null;
    record.activeTools = [];
    const stamp = now();
    for (const dialog of record.pendingDialogs.values()) {
      this.emit({
        type: "dialog_cancelled",
        taskId: record.id,
        at: stamp,
        interactionId: dialog.interactionId,
        reason: "failed",
      });
    }
    record.pendingDialogs.clear();
    this.liveCount -= 1;
    this.touch(record);
    this.emit({
      type: "failed",
      taskId: record.id,
      at: stamp,
      error,
    });
    const sessionDir = record.sessionDir;
    record.closing = (
      worker?.close().catch(() => undefined) ?? Promise.resolve()
    ).then(async () => {
      if (sessionDir) {
        await rm(sessionDir, { recursive: true, force: true }).catch(
          () => undefined,
        );
      }
    });
    this.drainQueue();
    this.notifyQueuedWaiters();
  }

  private notifyQueuedWaiters(): void {
    for (const id of this.queue) this.notifyWaiters(id);
  }

  private async cancelDialogs(
    record: TaskRecord,
    reason: "stop" | "close",
  ): Promise<void> {
    for (const dialog of [...record.pendingDialogs.values()]) {
      record.pendingDialogs.delete(dialog.interactionId);
      const worker = record.worker;
      if (worker) {
        await withTimeout(
          worker.respondToDialog(dialog, { cancelled: true }),
          DIALOG_CANCEL_TIMEOUT_MS,
        ).catch(() => undefined);
      }
      this.emit({
        type: "dialog_cancelled",
        taskId: record.id,
        at: now(),
        interactionId: dialog.interactionId,
        reason,
      });
    }
    this.touch(record);
  }

  private setActiveTools(record: TaskRecord, tools: string[]): void {
    const previous = new Set(record.activeTools);
    const next = new Set(tools);
    for (const name of previous) {
      if (!next.has(name))
        this.emit({
          type: "tool_ended",
          taskId: record.id,
          at: now(),
          toolName: name,
        });
    }
    for (const name of next) {
      if (!previous.has(name))
        this.emit({
          type: "tool_started",
          taskId: record.id,
          at: now(),
          toolName: name,
        });
    }
    record.activeTools = [...next];
  }

  private workerEvents(record: TaskRecord): WorkerEvents {
    const taskId = record.id;
    // Worker callbacks are serialized with user operations on the same task. Events from a
    // worker that has been closed or failed are dropped.
    const whenLive = (apply: () => void) =>
      void this.runExclusive(taskId, () => {
        if (this.tasks.get(taskId) === record && record.phase === "live")
          apply();
      });
    return {
      onRunStart: () =>
        whenLive(() => {
          if (record.turn === null) this.beginTurn(record, "background");
        }),
      onTurnSettled: (result) =>
        whenLive(() => {
          if (record.turn === null) return;
          for (const dialog of record.pendingDialogs.values()) {
            this.emit({
              type: "dialog_cancelled",
              taskId,
              at: now(),
              interactionId: dialog.interactionId,
              reason: "settled",
            });
          }
          record.pendingDialogs.clear();
          this.setActiveTools(record, []);
          record.turn = null;
          record.lastTurn = result;
          this.touch(record);
          this.emit({
            type: "turn_settled",
            taskId,
            at: record.updatedAt,
            outcome: result.outcome,
          });
        }),
      onDialog: (dialog) =>
        whenLive(() => {
          record.pendingDialogs.set(dialog.interactionId, dialog);
          this.touch(record);
          this.emit({
            type: "dialog_added",
            taskId,
            at: record.updatedAt,
            interactionId: dialog.interactionId,
            method: dialog.method,
          });
        }),
      onToolsChanged: (tools) =>
        whenLive(() => {
          if (record.turn === null && !record.launching) return;
          this.setActiveTools(record, tools);
          this.touch(record);
        }),
      onFailed: (reason) => whenLive(() => this.failRecord(record, reason)),
      onStderr: (line) => this.onWorkerStderr?.(taskId, line),
    };
  }

  private waitSignature(record: TaskRecord): string {
    return JSON.stringify([
      stateOf(record),
      record.phase === "queued" ? this.queue.indexOf(record.id) : null,
      [...record.pendingDialogs.keys()],
      record.lastTurn ? record.lastTurn.finishedAt : null,
      record.error,
    ]);
  }

  private snapshot(record: TaskRecord): TaskStatus {
    const state = stateOf(record);
    const status: TaskStatus = {
      id: record.id,
      state,
      cwd: record.cwd,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      pendingDialogs: [...record.pendingDialogs.values()].map((dialog) => ({
        ...dialog,
        ...(dialog.options ? { options: [...dialog.options] } : {}),
      })),
      lastTurn: record.lastTurn ? { ...record.lastTurn } : null,
    };
    if (state === "queued")
      status.queuePosition = this.queue.indexOf(record.id);
    if (state === "running") {
      status.activeTools = [...record.activeTools];
      const activity = activityOf(record);
      if (activity !== undefined) status.activity = activity;
    }
    if (state === "failed" && record.error !== null)
      status.error = record.error;
    return status;
  }
}
