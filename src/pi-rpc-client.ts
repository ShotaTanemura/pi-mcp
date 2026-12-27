import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

import {
  DIALOG_METHODS,
  type DialogMethod,
  type DialogResponse,
  errorText,
} from "./domain.js";

export interface ExtensionUiRequest {
  id: string;
  method: DialogMethod;
  title?: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
}

export interface PiExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
  expected: boolean;
  error?: string;
}

export interface PiRpcClientOptions {
  executable: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  onEvent(record: Record<string, unknown>): void;
  onDialog?(request: ExtensionUiRequest): void;
  onStderr?(line: string): void;
  onExit?(info: PiExitInfo): void;
}

export class PiCommandError extends Error {
  constructor(
    readonly command: string,
    readonly detail: string,
  ) {
    super(`pi command failed (${command}): ${detail}`);
    this.name = "PiCommandError";
  }
}

interface PendingRequest {
  resolve(data: unknown): void;
  reject(error: Error): void;
}

const LF = 0x0a;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDialogMethod(value: unknown): value is DialogMethod {
  return (
    typeof value === "string" &&
    (DIALOG_METHODS as readonly string[]).includes(value)
  );
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export class PiRpcClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private spawnError: string | undefined;
  private stdoutBuffer: Buffer = Buffer.alloc(0);
  private readonly stderrDecoder = new StringDecoder("utf8");
  private stderrBuffer = "";
  private readonly pending = new Map<string, PendingRequest>();
  private readonly openDialogIds = new Set<string>();
  private nextId = 0;
  private expectedExit = false;
  private exitInfo: PiExitInfo | null = null;
  private resolveExit!: (info: PiExitInfo) => void;
  readonly whenExited: Promise<PiExitInfo>;

  constructor(private readonly options: PiRpcClientOptions) {
    this.whenExited = new Promise<PiExitInfo>((resolve) => {
      this.resolveExit = resolve;
    });
  }

  spawn(): void {
    const child = spawn(this.options.executable, this.options.args, {
      cwd: this.options.cwd,
      env: this.options.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    this.child = child;
    child.stdout.on("data", (chunk: Buffer) => this.onStdout(chunk));
    child.stderr.on("data", (chunk: Buffer) => this.onStderr(chunk));
    child.stdin.on("error", () => undefined);
    child.on("error", (error: Error) => {
      this.spawnError = error.message;
    });
    // "close" fires after stdout and stderr are drained, so no trailing records are lost.
    child.on("close", (code, signal) => {
      this.settleExit({
        code,
        signal,
        expected: this.expectedExit,
        error: this.spawnError,
      });
    });
  }

  get exited(): boolean {
    return this.exitInfo !== null;
  }

  markExitExpected(): void {
    this.expectedExit = true;
  }

  async request<T = unknown>(command: Record<string, unknown>): Promise<T> {
    if (this.exitInfo) throw new Error("pi process has exited");
    const id = `cmd-${++this.nextId}`;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (data: unknown) => void,
        reject,
      });
      this.writeLine({ ...command, id }).catch((error: unknown) => {
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(errorText(error)));
      });
    });
  }

  async send(record: Record<string, unknown>): Promise<void> {
    await this.writeLine(record);
  }

  async respondToDialog(
    requestId: string,
    response: DialogResponse,
  ): Promise<void> {
    this.openDialogIds.delete(requestId);
    await this.writeLine({
      type: "extension_ui_response",
      id: requestId,
      ...response,
    });
  }

  async cancelOpenDialogs(): Promise<void> {
    for (const id of [...this.openDialogIds]) {
      await this.respondToDialog(id, { cancelled: true }).catch(
        () => undefined,
      );
    }
  }

  closeStdin(): void {
    this.child?.stdin.end();
  }

  killGroup(signal: NodeJS.Signals): void {
    const child = this.child;
    if (!child?.pid) return;
    if (process.platform === "win32") {
      child.kill(signal);
      return;
    }
    try {
      process.kill(-child.pid, signal);
    } catch {
      // the group has no members left
    }
  }

  groupAlive(): boolean {
    const child = this.child;
    if (!child?.pid) return false;
    if (process.platform === "win32") return !this.exited;
    try {
      process.kill(-child.pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  private async writeLine(record: Record<string, unknown>): Promise<void> {
    const stdin = this.child?.stdin;
    if (!stdin || !stdin.writable || this.exitInfo)
      throw new Error("pi stdin is closed");
    if (stdin.write(`${JSON.stringify(record)}\n`)) return;
    await new Promise<void>((resolve) => {
      stdin.once("drain", () => resolve());
      void this.whenExited.then(() => resolve());
    });
  }

  private onStdout(chunk: Buffer): void {
    this.stdoutBuffer = Buffer.concat([this.stdoutBuffer, chunk]);
    let index = this.stdoutBuffer.indexOf(LF);
    while (index !== -1) {
      let line = this.stdoutBuffer.subarray(0, index).toString("utf8");
      this.stdoutBuffer = this.stdoutBuffer.subarray(index + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line.length > 0) this.dispatchLine(line);
      index = this.stdoutBuffer.indexOf(LF);
    }
  }

  private dispatchLine(line: string): void {
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch (error) {
      this.reportParseError(errorText(error));
      return;
    }
    if (!isRecord(record)) {
      this.reportParseError("record is not a JSON object");
      return;
    }
    this.dispatch(record);
  }

  private reportParseError(detail: string): void {
    this.options.onStderr?.(`pi parse error: ${detail}`);
    this.options.onEvent({
      type: "response",
      command: "parse",
      success: false,
      error: detail,
    });
  }

  private dispatch(record: Record<string, unknown>): void {
    if (record.type === "response" && typeof record.id === "string") {
      const entry = this.pending.get(record.id);
      if (entry) {
        this.pending.delete(record.id);
        if (record.success === true) {
          entry.resolve(record.data);
        } else {
          entry.reject(
            new PiCommandError(
              String(record.command ?? "unknown"),
              String(record.error ?? "unknown error"),
            ),
          );
        }
        return;
      }
    }
    if (record.type === "extension_ui_request") {
      this.handleUiRequest(record);
      return;
    }
    this.options.onEvent(record);
  }

  private handleUiRequest(record: Record<string, unknown>): void {
    // Fire-and-forget methods (notify, setStatus, ...) are intentionally not surfaced.
    if (
      !isDialogMethod(record.method) ||
      typeof record.id !== "string" ||
      record.id === ""
    )
      return;
    const options = Array.isArray(record.options)
      ? record.options.filter(
          (option): option is string => typeof option === "string",
        )
      : undefined;
    if (record.method === "select" && (!options || options.length === 0)) {
      void this.respondToDialog(record.id, { cancelled: true }).catch(
        () => undefined,
      );
      return;
    }
    this.openDialogIds.add(record.id);
    this.options.onDialog?.({
      id: record.id,
      method: record.method,
      title: optionalString(record.title),
      message: optionalString(record.message),
      options,
      placeholder: optionalString(record.placeholder),
      prefill: optionalString(record.prefill),
    });
  }

  private onStderr(chunk: Buffer): void {
    this.stderrBuffer += this.stderrDecoder.write(chunk);
    let index = this.stderrBuffer.indexOf("\n");
    while (index !== -1) {
      this.emitStderrLine(this.stderrBuffer.slice(0, index));
      this.stderrBuffer = this.stderrBuffer.slice(index + 1);
      index = this.stderrBuffer.indexOf("\n");
    }
  }

  private emitStderrLine(raw: string): void {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.length > 0) this.options.onStderr?.(line);
  }

  private settleExit(info: PiExitInfo): void {
    if (this.exitInfo) return;
    this.exitInfo = info;
    if (this.stdoutBuffer.length > 0) {
      let line = this.stdoutBuffer.toString("utf8");
      this.stdoutBuffer = Buffer.alloc(0);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line.length > 0) this.dispatchLine(line);
    }
    if (this.stderrBuffer.length > 0) this.emitStderrLine(this.stderrBuffer);
    this.stderrBuffer = "";
    const detail = info.error ? `: ${info.error}` : "";
    for (const entry of this.pending.values()) {
      entry.reject(new Error(`pi process exited before responding${detail}`));
    }
    this.pending.clear();
    this.openDialogIds.clear();
    this.resolveExit(info);
    this.options.onExit?.(info);
  }
}
