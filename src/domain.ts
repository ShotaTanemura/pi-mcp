export type TaskId = string;

export class TaskOperationError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "TaskOperationError";
  }
}

export type DialogMethod = "select" | "confirm" | "input" | "editor";

export const DIALOG_METHODS: readonly DialogMethod[] = [
  "select",
  "confirm",
  "input",
  "editor",
];

export interface PendingDialog {
  interactionId: string;
  method: DialogMethod;
  title: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
}

export type DialogResponse =
  { value: string } | { confirmed: boolean } | { cancelled: true };

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function validateDialogResponse(
  dialog: PendingDialog,
  response: unknown,
): string | null {
  if (
    typeof response !== "object" ||
    response === null ||
    Array.isArray(response)
  ) {
    return "response must be an object";
  }
  const record = response as Record<string, unknown>;
  const keys = Object.keys(record);
  if (
    keys.length !== 1 ||
    !["value", "confirmed", "cancelled"].includes(keys[0] ?? "")
  ) {
    return "response must carry exactly one of value, confirmed, or cancelled";
  }
  if ("cancelled" in record) {
    return record.cancelled === true ? null : "cancelled must be true";
  }
  if ("confirmed" in record) {
    if (dialog.method !== "confirm") {
      return `confirmed response is only valid for confirm dialogs, not ${dialog.method}`;
    }
    return typeof record.confirmed === "boolean"
      ? null
      : "confirmed must be a boolean";
  }
  if (dialog.method === "confirm") {
    return "confirm dialogs require a {confirmed: boolean} response";
  }
  if (typeof record.value !== "string") {
    return "value must be a string";
  }
  if (dialog.method === "select" && !dialog.options?.includes(record.value)) {
    const offered = dialog.options?.join(", ") ?? "(none)";
    return `value must be one of the offered options: ${offered}`;
  }
  return null;
}

export type TurnOutcome = "completed" | "error" | "aborted";

export interface TurnResult {
  outcome: TurnOutcome;
  text: string;
  stopDetail?: string;
  error?: string;
  finishedAt: string;
}

export type TaskState = "queued" | "running" | "idle" | "failed";

export type TaskActivity = "starting" | "message" | "background" | "dialog";

export interface TaskStatus {
  id: TaskId;
  state: TaskState;
  cwd: string;
  createdAt: string;
  updatedAt: string;
  queuePosition?: number;
  activeTools?: string[];
  activity?: TaskActivity;
  pendingDialogs: PendingDialog[];
  lastTurn: TurnResult | null;
  error?: string;
}

export const MESSAGE_DELIVERIES = ["steer", "follow_up"] as const;

export type MessageDelivery = (typeof MESSAGE_DELIVERIES)[number];

export type Disposition = "started" | "queued" | "handled";

export interface StartTaskInput {
  prompt: string;
  cwd?: string;
}

export interface StartTaskResult {
  id: TaskId;
  status: TaskStatus;
}

export interface SendMessageResult {
  disposition: Disposition;
  status: TaskStatus;
}

export type TurnStartSource = "message" | "background";

export type TaskLifecycleEvent =
  | { type: "queued"; taskId: TaskId; at: string }
  | { type: "task_started"; taskId: TaskId; at: string }
  | {
      type: "turn_started";
      taskId: TaskId;
      at: string;
      source: TurnStartSource;
    }
  | { type: "tool_started"; taskId: TaskId; at: string; toolName: string }
  | { type: "tool_ended"; taskId: TaskId; at: string; toolName: string }
  | { type: "turn_settled"; taskId: TaskId; at: string; outcome: TurnOutcome }
  | {
      type: "dialog_added";
      taskId: TaskId;
      at: string;
      interactionId: string;
      method: DialogMethod;
    }
  | {
      type: "dialog_answered";
      taskId: TaskId;
      at: string;
      interactionId: string;
    }
  | {
      type: "dialog_cancelled";
      taskId: TaskId;
      at: string;
      interactionId: string;
      reason: "stop" | "close" | "response" | "failed" | "settled";
    }
  | { type: "failed"; taskId: TaskId; at: string; error: string }
  | { type: "closed"; taskId: TaskId; at: string };

export interface WorkerEvents {
  onRunStart(): void;
  onTurnSettled(result: TurnResult): void;
  onDialog(dialog: PendingDialog): void;
  onToolsChanged(activeToolNames: string[]): void;
  onFailed(reason: string): void;
  onStderr?(line: string): void;
}

export interface PiWorkerStartOptions {
  taskId: TaskId;
  cwd: string;
  sessionDir: string;
  events: WorkerEvents;
}

export interface PiWorker {
  prompt(
    message: string,
    options?: { streamingBehavior?: "steer" | "followUp" },
  ): Promise<Disposition>;
  steer(message: string): Promise<Disposition>;
  followUp(message: string): Promise<Disposition>;
  clearQueue(): Promise<{ steering: string[]; followUp: string[] }>;
  abort(): Promise<void>;
  respondToDialog(
    dialog: PendingDialog,
    response: DialogResponse,
  ): Promise<void>;
  close(): Promise<void>;
}

export type PiWorkerFactory = (options: PiWorkerStartOptions) => PiWorker;
