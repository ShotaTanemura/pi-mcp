import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import {
  type DialogResponse,
  MESSAGE_DELIVERIES,
  TaskOperationError,
  errorText,
} from "./domain.js";
import { formatStatus } from "./status.js";
import { TaskManager } from "./task-manager.js";
import { resolveTaskCwd } from "./workspace.js";

const INSTRUCTIONS = `Delegate tasks to Pi coding agent workers in the configured workspace root.

Workers are addressable Pi sessions. A settled turn is a yield: read lastTurn, then send a follow-up or close the worker. Idle workers keep their Pi process and hold a worker slot, so close workers you no longer need to free capacity.

The workspace root controls which project a task targets. It is not a sandbox. Pi runs with the user's permissions and can reach paths outside the root.

Extension dialogs such as AskUserQuestion and plan approval appear in pendingDialogs. Answer them with respond_to_task.`;

const dialogResponseSchema = z.union([
  z.object({ kind: z.literal("value"), value: z.string() }).strict(),
  z.object({ kind: z.literal("confirm"), confirmed: z.boolean() }).strict(),
  z.object({ kind: z.literal("cancel") }).strict(),
]);

function textResult(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
  };
}

function errorResult(error: unknown) {
  const message =
    error instanceof TaskOperationError
      ? `${error.code}: ${error.message}`
      : errorText(error);
  return {
    isError: true,
    content: [{ type: "text" as const, text: message }],
  };
}

async function run(operation: () => Promise<unknown> | unknown) {
  try {
    return textResult(await operation());
  } catch (error) {
    return errorResult(error);
  }
}

function toDialogResponse(
  response: z.infer<typeof dialogResponseSchema>,
): DialogResponse {
  switch (response.kind) {
    case "value":
      return { value: response.value };
    case "confirm":
      return { confirmed: response.confirmed };
    case "cancel":
      return { cancelled: true };
  }
}

export function createServer(manager: TaskManager, root: string): McpServer {
  const server = new McpServer(
    { name: "pi-mcp", version: "0.1.0" },
    { instructions: INSTRUCTIONS },
  );

  server.registerTool(
    "start_task",
    {
      description:
        "Start a Pi worker with a prompt. Returns immediately with a queued or running task. The prompt is passed verbatim.",
      inputSchema: {
        prompt: z.string().min(1),
        cwd: z.string().optional(),
      },
    },
    async ({ prompt, cwd }) =>
      run(async () => {
        const taskCwd = await resolveTaskCwd(root, cwd);
        const started = manager.startTask({ prompt, cwd: taskCwd });
        return formatStatus(root, started.status);
      }),
  );

  server.registerTool(
    "get_task",
    {
      description:
        "Read concise task status, including pending dialogs and the last completed turn. Optionally wait up to 30 seconds for a change.",
      inputSchema: {
        taskId: z.string().min(1),
        waitSeconds: z.number().min(0).max(30).optional(),
      },
    },
    async ({ taskId, waitSeconds }) =>
      run(async () => {
        const status = await manager.getTask(taskId, waitSeconds ?? 0);
        if (!status) {
          throw new TaskOperationError(
            "unknown_task",
            `unknown task: ${taskId}`,
          );
        }
        return formatStatus(root, status);
      }),
  );

  server.registerTool(
    "list_tasks",
    {
      description:
        "List concise statuses for all tasks, including failed ones.",
    },
    async () =>
      run(() => ({
        tasks: manager.listTasks().map((status) => formatStatus(root, status)),
      })),
  );

  server.registerTool(
    "send_message",
    {
      description:
        "Send a message to a worker. While running, steer or follow up. From idle, start a new turn. Extension commands such as /plan are passed to Pi.",
      inputSchema: {
        taskId: z.string().min(1),
        message: z.string().min(1),
        delivery: z.enum(MESSAGE_DELIVERIES).optional(),
      },
    },
    async ({ taskId, message, delivery }) =>
      run(async () => {
        const result = await manager.sendMessage(
          taskId,
          message,
          delivery ?? "steer",
        );
        return {
          disposition: result.disposition,
          status: formatStatus(root, result.status),
        };
      }),
  );

  server.registerTool(
    "respond_to_task",
    {
      description:
        "Answer a pending extension dialog. Use value for select, input, or editor dialogs, confirm for confirm dialogs, or cancel.",
      inputSchema: {
        taskId: z.string().min(1),
        interactionId: z.string().min(1),
        response: dialogResponseSchema,
      },
    },
    async ({ taskId, interactionId, response }) =>
      run(async () => {
        const status = await manager.respondToTask(
          taskId,
          interactionId,
          toDialogResponse(response),
        );
        return formatStatus(root, status);
      }),
  );

  server.registerTool(
    "stop_task",
    {
      description:
        "Cancel pending dialogs, clear queued messages, and abort the active turn. The worker stays alive and becomes idle.",
      inputSchema: {
        taskId: z.string().min(1),
      },
    },
    async ({ taskId }) =>
      run(async () => formatStatus(root, await manager.stopTask(taskId))),
  );

  server.registerTool(
    "close_task",
    {
      description:
        "End a worker, terminate its Pi process group, and delete its managed session. Closing frees a worker slot.",
      inputSchema: {
        taskId: z.string().min(1),
      },
    },
    async ({ taskId }) =>
      run(async () => {
        const closed = await manager.closeTask(taskId);
        if (!closed) {
          throw new TaskOperationError(
            "unknown_task",
            `unknown task: ${taskId}`,
          );
        }
        return { taskId, closed: true };
      }),
  );

  return server;
}
