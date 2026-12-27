import { randomUUID } from "node:crypto";

import {
  type DialogResponse,
  type Disposition,
  type PendingDialog,
  type PiWorker,
  type PiWorkerFactory,
  type PiWorkerStartOptions,
  type TurnOutcome,
  type TurnResult,
  type WorkerEvents,
  errorText,
} from "./domain.js";
import {
  isRecord,
  PiRpcClient,
  type ExtensionUiRequest,
  type PiExitInfo,
} from "./pi-rpc-client.js";

export interface PiRunnerOptions {
  executable?: string;
  extensionPaths?: string[];
  exclusiveExtensions?: boolean;
  startupTimeoutMs?: number;
  closeGraceMs?: number;
  commandTimeoutMs?: number;
  rpcDialogs?: boolean;
}

const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
const DEFAULT_CLOSE_GRACE_MS = 3_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 10_000;
const TERMINATE_COMMAND_TIMEOUT_MS = 1_000;
const KILL_WAIT_MS = 1_000;

class TimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TimeoutError";
  }
}

export function buildPiArgs(options: {
  sessionDir: string;
  sessionId: string;
  extensionPaths?: string[];
  exclusiveExtensions?: boolean;
  rpcDialogs?: boolean;
}): string[] {
  return [
    "--mode",
    "rpc",
    "--session-dir",
    options.sessionDir,
    "--session-id",
    options.sessionId,
    ...(options.exclusiveExtensions ? ["--no-extensions"] : []),
    ...(options.extensionPaths ?? []).flatMap((path) => ["--extension", path]),
    ...(options.rpcDialogs ? ["--rpc-dialogs"] : []),
  ];
}

interface AssistantSnapshot {
  text: string;
  stopReason?: string;
  errorMessage?: string;
}

function assistantText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((block: unknown) =>
      isRecord(block) && block.type === "text" && typeof block.text === "string"
        ? [block.text]
        : [],
    )
    .join("");
}

function readAssistant(message: unknown): AssistantSnapshot | null {
  if (!isRecord(message) || message.role !== "assistant") return null;
  return {
    text: assistantText(message.content),
    stopReason:
      typeof message.stopReason === "string" ? message.stopReason : undefined,
    errorMessage:
      typeof message.errorMessage === "string"
        ? message.errorMessage
        : undefined,
  };
}

function toPendingDialog(request: ExtensionUiRequest): PendingDialog {
  return {
    interactionId: request.id,
    method: request.method,
    title: request.title ?? "",
    message: request.message,
    options: request.options,
    placeholder: request.placeholder,
    prefill: request.prefill,
  };
}

function describeExit(info: PiExitInfo): string {
  if (info.error) return info.error;
  return `code=${info.code ?? "none"}, signal=${info.signal ?? "none"}`;
}

function parseDisposition(value: unknown): Disposition {
  if (value === "started" || value === "queued" || value === "handled")
    return value;
  throw new Error(`unexpected pi disposition: ${String(value)}`);
}

async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  what: string,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new TimeoutError(`${what} timed out after ${ms}ms`)),
      ms,
    );
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function waitUntil(
  condition: () => boolean,
  ms: number,
): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() >= deadline) return false;
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
  return true;
}

export class PiWorkerRunner {
  constructor(private readonly options: PiRunnerOptions = {}) {}

  start(startOptions: PiWorkerStartOptions): PiWorker {
    return new RealPiWorker(startOptions, this.options);
  }
}

export function createPiWorkerFactory(
  options: PiRunnerOptions = {},
): PiWorkerFactory {
  const runner = new PiWorkerRunner(options);
  return (startOptions) => runner.start(startOptions);
}

class RealPiWorker implements PiWorker {
  private readonly client: PiRpcClient;
  private readonly events: WorkerEvents;
  private readonly closeGraceMs: number;
  private readonly commandTimeoutMs: number;
  private readonly ready: Promise<void>;
  private readonly activeTools = new Map<string, string>();
  private lastAssistant: AssistantSnapshot | null = null;
  private started = false;
  private alive = true;
  private failure: string | null = null;
  private closing: Promise<void> | null = null;

  constructor(
    startOptions: PiWorkerStartOptions,
    runnerOptions: PiRunnerOptions,
  ) {
    this.events = startOptions.events;
    this.closeGraceMs = runnerOptions.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS;
    this.commandTimeoutMs =
      runnerOptions.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    this.client = new PiRpcClient({
      executable: runnerOptions.executable ?? "pi",
      args: buildPiArgs({
        sessionDir: startOptions.sessionDir,
        sessionId: randomUUID(),
        extensionPaths: runnerOptions.extensionPaths,
        exclusiveExtensions: runnerOptions.exclusiveExtensions,
        rpcDialogs: runnerOptions.rpcDialogs,
      }),
      cwd: startOptions.cwd,
      onEvent: (record) => this.handleEvent(record),
      onDialog: (request) => this.events.onDialog(toPendingDialog(request)),
      onStderr: (line) => this.events.onStderr?.(line),
      onExit: (info) => this.handleExit(info),
    });
    this.client.spawn();
    this.ready = withTimeout(
      this.client.request({ type: "get_state" }),
      runnerOptions.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS,
      "pi startup",
    ).then(
      () => {
        this.started = true;
      },
      (error: unknown) => {
        const reason = `pi startup failed: ${errorText(error)}`;
        this.failWorker(reason);
        throw new Error(reason);
      },
    );
    this.ready.catch(() => undefined);
  }

  async prompt(
    message: string,
    options?: { streamingBehavior?: "steer" | "followUp" },
  ): Promise<Disposition> {
    const data = await this.command<{ disposition?: unknown } | undefined>({
      type: "prompt",
      message,
      ...(options?.streamingBehavior
        ? { streamingBehavior: options.streamingBehavior }
        : {}),
    });
    return parseDisposition(data?.disposition);
  }

  async steer(message: string): Promise<Disposition> {
    const data = await this.command<{ disposition?: unknown } | undefined>({
      type: "steer",
      message,
    });
    return parseDisposition(data?.disposition);
  }

  async followUp(message: string): Promise<Disposition> {
    const data = await this.command<{ disposition?: unknown } | undefined>({
      type: "follow_up",
      message,
    });
    return parseDisposition(data?.disposition);
  }

  async clearQueue(): Promise<{ steering: string[]; followUp: string[] }> {
    const data = await this.command<
      { steering?: unknown; followUp?: unknown } | undefined
    >({
      type: "clear_queue",
    });
    const strings = (value: unknown): string[] =>
      Array.isArray(value)
        ? value.filter((item): item is string => typeof item === "string")
        : [];
    return {
      steering: strings(data?.steering),
      followUp: strings(data?.followUp),
    };
  }

  async abort(): Promise<void> {
    await this.command({ type: "abort" });
  }

  async respondToDialog(
    dialog: PendingDialog,
    response: DialogResponse,
  ): Promise<void> {
    await this.ensureReady();
    try {
      await withTimeout(
        this.client.respondToDialog(dialog.interactionId, response),
        this.commandTimeoutMs,
        "pi dialog response",
      );
    } catch (error) {
      if (error instanceof TimeoutError) {
        const reason = `pi dialog response failed: ${error.message}`;
        this.failWorker(reason);
        throw new Error(reason);
      }
      throw error;
    }
  }

  close(): Promise<void> {
    this.closing ??= this.terminate();
    return this.closing;
  }

  private async command<T>(command: Record<string, unknown>): Promise<T> {
    await this.ensureReady();
    try {
      return await withTimeout(
        this.client.request<T>(command),
        this.commandTimeoutMs,
        `pi command ${String(command.type)}`,
      );
    } catch (error) {
      if (error instanceof TimeoutError) {
        const reason = `pi command failed: ${error.message}`;
        this.failWorker(reason);
        throw new Error(reason);
      }
      throw error;
    }
  }

  private async ensureReady(): Promise<void> {
    await this.ready;
    if (!this.alive) throw new Error(this.failure ?? "pi worker is closed");
  }

  private async terminate(): Promise<void> {
    this.alive = false;
    this.client.markExitExpected();
    await withTimeout(
      this.client.cancelOpenDialogs(),
      TERMINATE_COMMAND_TIMEOUT_MS,
      "cancel dialogs",
    ).catch(() => undefined);
    await withTimeout(
      this.client.request({ type: "clear_queue" }),
      TERMINATE_COMMAND_TIMEOUT_MS,
      "clear_queue",
    ).catch(() => undefined);
    await withTimeout(
      this.client.request({ type: "abort" }),
      TERMINATE_COMMAND_TIMEOUT_MS,
      "abort",
    ).catch(() => undefined);
    this.client.closeStdin();
    await waitUntil(() => this.client.exited, this.closeGraceMs);
    // Sweep the whole group: nested agents can outlive the main process.
    this.client.killGroup("SIGTERM");
    if (!(await waitUntil(() => !this.client.groupAlive(), KILL_WAIT_MS))) {
      this.client.killGroup("SIGKILL");
      await waitUntil(() => !this.client.groupAlive(), KILL_WAIT_MS);
    }
  }

  private handleEvent(record: Record<string, unknown>): void {
    switch (record.type) {
      case "agent_start":
        this.lastAssistant = null;
        this.events.onRunStart();
        return;
      case "message_end": {
        const assistant = readAssistant(record.message);
        if (assistant) this.lastAssistant = assistant;
        return;
      }
      case "tool_execution_start":
        if (typeof record.toolCallId === "string") {
          this.activeTools.set(
            record.toolCallId,
            typeof record.toolName === "string" ? record.toolName : "unknown",
          );
          this.reportTools();
        }
        return;
      case "tool_execution_end":
        if (typeof record.toolCallId === "string") {
          this.activeTools.delete(record.toolCallId);
          this.reportTools();
        }
        return;
      case "agent_settled":
        this.settleTurn(record.aborted === true);
        return;
      default:
        return;
    }
  }

  private reportTools(): void {
    this.events.onToolsChanged([...new Set(this.activeTools.values())]);
  }

  private settleTurn(aborted: boolean): void {
    const assistant = this.lastAssistant;
    this.lastAssistant = null;
    const stopReason = assistant?.stopReason;
    const outcome: TurnOutcome =
      stopReason === "error"
        ? "error"
        : aborted || stopReason === "aborted"
          ? "aborted"
          : "completed";
    const result: TurnResult = {
      outcome,
      text: assistant?.text ?? "",
      finishedAt: new Date().toISOString(),
    };
    if (outcome !== "completed") result.stopDetail = stopReason ?? outcome;
    if (outcome === "error")
      result.error = assistant?.errorMessage ?? "assistant turn failed";
    if (this.activeTools.size > 0) {
      this.activeTools.clear();
      this.reportTools();
    }
    this.events.onTurnSettled(result);
  }

  private handleExit(info: PiExitInfo): void {
    // Startup failures are reported by the handshake in the constructor.
    if (info.expected || !this.started) return;
    this.failWorker(`pi exited unexpectedly (${describeExit(info)})`);
  }

  private failWorker(reason: string): void {
    if (!this.alive) return;
    this.alive = false;
    this.failure = reason;
    this.events.onFailed(reason);
    void this.close();
  }
}
