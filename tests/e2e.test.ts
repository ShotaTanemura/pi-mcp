import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { STUB_PI, until } from "./helpers.js";

const MAIN = fileURLToPath(new URL("../dist/main.js", import.meta.url));

interface ToolResult {
  isError?: boolean;
  content: { type: string; text?: string }[];
}

function parseResult(result: unknown): Record<string, unknown> {
  const value = result as ToolResult;
  const text = value.content[0]?.text ?? "";
  return JSON.parse(text) as Record<string, unknown>;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function expectInvalidInput(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<void> {
  try {
    const result = (await client.callTool({
      name,
      arguments: args,
    })) as ToolResult;
    expect(result.isError).toBe(true);
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
  }
}

function startTransport(root: string): StdioClientTransport {
  return new StdioClientTransport({
    command: "node",
    args: [
      MAIN,
      "--root",
      root,
      "--pi",
      STUB_PI,
      "--max-workers",
      "2",
      "--extension",
      "/tmp/fake-ext",
      "--exclusive-extensions",
      "--rpc-dialogs",
    ],
    stderr: "pipe",
  });
}

test("MCP stdio server drives a worker through tools and dialogs", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-mcp-e2e-"));
  mkdirSync(join(root, "sub"));
  const client = new Client({ name: "pi-mcp-test", version: "0.1.0" });
  const transport = startTransport(root);
  const transportErrors: Error[] = [];
  transport.onerror = (error) => transportErrors.push(error);

  try {
    await client.connect(transport);
    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name).sort()).toEqual([
      "close_task",
      "get_task",
      "list_tasks",
      "respond_to_task",
      "send_message",
      "start_task",
      "stop_task",
    ]);

    const started = parseResult(
      await client.callTool({
        name: "start_task",
        arguments: { prompt: "hello" },
      }),
    );
    const taskId = String(started.taskId);
    expect(taskId.length).toBeGreaterThan(0);
    expect(started.cwd).toBe(".");

    let status = parseResult(
      await client.callTool({
        name: "get_task",
        arguments: { taskId, waitSeconds: 1 },
      }),
    );
    expect(status.state).toBe("idle");
    expect((status.lastTurn as { text: string }).text).toBe("echo: hello");

    await client.callTool({
      name: "send_message",
      arguments: { taskId, message: "/slow 100" },
    });
    const followed = parseResult(
      await client.callTool({
        name: "send_message",
        arguments: { taskId, message: "later", delivery: "follow_up" },
      }),
    );
    expect(followed.disposition).toBe("queued");
    status = parseResult(
      await client.callTool({
        name: "get_task",
        arguments: { taskId, waitSeconds: 1 },
      }),
    );
    expect((status.lastTurn as { text: string }).text).toBe("follow-up: later");

    await client.callTool({
      name: "send_message",
      arguments: { taskId, message: "/argv" },
    });
    status = parseResult(
      await client.callTool({
        name: "get_task",
        arguments: { taskId, waitSeconds: 1 },
      }),
    );
    const argv = JSON.parse(
      (status.lastTurn as { text: string }).text,
    ) as string[];
    expect(argv).toContain("--rpc-dialogs");
    expect(argv).toContain("--no-extensions");
    expect(argv).toContain("--extension");
    expect(argv).toContain("/tmp/fake-ext");

    const second = parseResult(
      await client.callTool({
        name: "start_task",
        arguments: { prompt: "two", cwd: "sub" },
      }),
    );
    expect(second.cwd).toBe("sub");
    const secondId = String(second.taskId);
    await client.callTool({
      name: "get_task",
      arguments: { taskId: secondId, waitSeconds: 1 },
    });
    const third = parseResult(
      await client.callTool({
        name: "start_task",
        arguments: { prompt: "three" },
      }),
    );
    expect(third.state).toBe("queued");
    await client.callTool({
      name: "close_task",
      arguments: { taskId: String(third.taskId) },
    });
    await client.callTool({
      name: "close_task",
      arguments: { taskId: secondId },
    });

    await client.callTool({
      name: "send_message",
      arguments: { taskId, message: "/dialog select" },
    });
    status = parseResult(
      await client.callTool({
        name: "get_task",
        arguments: { taskId, waitSeconds: 1 },
      }),
    );
    const dialogs = status.pendingDialogs as { interactionId: string }[];
    expect(dialogs).toHaveLength(1);
    await expectInvalidInput(client, "respond_to_task", {
      taskId,
      interactionId: dialogs[0]!.interactionId,
      response: { kind: "cancel", extra: 1 },
    });
    const invalidSelect = (await client.callTool({
      name: "respond_to_task",
      arguments: {
        taskId,
        interactionId: dialogs[0]!.interactionId,
        response: { kind: "value", value: "Deny" },
      },
    })) as ToolResult;
    expect(invalidSelect.isError).toBe(true);
    expect(invalidSelect.content[0]?.text).toContain("invalid_response");
    await client.callTool({
      name: "respond_to_task",
      arguments: {
        taskId,
        interactionId: dialogs[0]!.interactionId,
        response: { kind: "value", value: "Allow" },
      },
    });
    status = parseResult(
      await client.callTool({
        name: "get_task",
        arguments: { taskId, waitSeconds: 1 },
      }),
    );
    expect((status.lastTurn as { text: string }).text).toContain(
      "dialog:select",
    );

    await client.callTool({
      name: "send_message",
      arguments: { taskId, message: "/dialog confirm" },
    });
    status = parseResult(
      await client.callTool({
        name: "get_task",
        arguments: { taskId, waitSeconds: 1 },
      }),
    );
    const confirmDialog = (
      status.pendingDialogs as { interactionId: string }[]
    )[0]!;
    const invalidConfirm = (await client.callTool({
      name: "respond_to_task",
      arguments: {
        taskId,
        interactionId: confirmDialog.interactionId,
        response: { kind: "value", value: "yes" },
      },
    })) as ToolResult;
    expect(invalidConfirm.isError).toBe(true);
    expect(invalidConfirm.content[0]?.text).toContain("invalid_response");
    await client.callTool({
      name: "respond_to_task",
      arguments: {
        taskId,
        interactionId: confirmDialog.interactionId,
        response: { kind: "confirm", confirmed: true },
      },
    });
    status = parseResult(
      await client.callTool({
        name: "get_task",
        arguments: { taskId, waitSeconds: 1 },
      }),
    );
    expect((status.lastTurn as { text: string }).text).toContain(
      'dialog:confirm:{"confirmed":true}',
    );

    await client.callTool({
      name: "send_message",
      arguments: { taskId, message: "/dialog confirm" },
    });
    status = parseResult(
      await client.callTool({
        name: "get_task",
        arguments: { taskId, waitSeconds: 1 },
      }),
    );
    const cancelDialog = (
      status.pendingDialogs as { interactionId: string }[]
    )[0]!;
    await client.callTool({
      name: "respond_to_task",
      arguments: {
        taskId,
        interactionId: cancelDialog.interactionId,
        response: { kind: "cancel" },
      },
    });
    status = parseResult(
      await client.callTool({
        name: "get_task",
        arguments: { taskId, waitSeconds: 1 },
      }),
    );
    expect((status.lastTurn as { text: string }).text).toContain(
      'dialog:confirm:{"cancelled":true}',
    );

    await client.callTool({
      name: "send_message",
      arguments: { taskId, message: "/hang" },
    });
    await client.callTool({
      name: "get_task",
      arguments: { taskId, waitSeconds: 1 },
    });
    await client.callTool({
      name: "stop_task",
      arguments: { taskId },
    });
    status = parseResult(
      await client.callTool({
        name: "get_task",
        arguments: { taskId, waitSeconds: 1 },
      }),
    );
    expect(status.state).toBe("idle");
    expect((status.lastTurn as { outcome: string }).outcome).toBe("aborted");

    const bad = (await client.callTool({
      name: "start_task",
      arguments: { prompt: "escape", cwd: ".." },
    })) as ToolResult;
    expect(bad.isError).toBe(true);
    expect(bad.content[0]?.text).toContain("invalid_cwd");

    const missing = (await client.callTool({
      name: "get_task",
      arguments: { taskId: "missing" },
    })) as ToolResult;
    expect(missing.isError).toBe(true);
    expect(missing.content[0]?.text).toContain("unknown_task");
    const missingClose = (await client.callTool({
      name: "close_task",
      arguments: { taskId: "missing" },
    })) as ToolResult;
    expect(missingClose.isError).toBe(true);
    expect(missingClose.content[0]?.text).toContain("unknown_task");

    await expectInvalidInput(client, "get_task", {
      taskId,
      waitSeconds: 31,
    });
    await expectInvalidInput(client, "send_message", {
      taskId,
      message: "x",
      delivery: "nope",
    });

    const closed = parseResult(
      await client.callTool({
        name: "close_task",
        arguments: { taskId },
      }),
    );
    expect(closed).toEqual({ taskId, closed: true });
    const listed = parseResult(
      await client.callTool({ name: "list_tasks", arguments: {} }),
    );
    expect(listed.tasks).toEqual([]);
    expect(transportErrors).toEqual([]);
  } finally {
    await client.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test("closing the client shuts down a server with a live worker", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-mcp-e2e-shutdown-"));
  const client = new Client({ name: "pi-mcp-test", version: "0.1.0" });
  const transport = startTransport(root);
  const stderrLines: string[] = [];
  transport.stderr?.on("data", (chunk) => stderrLines.push(chunk.toString()));
  try {
    await client.connect(transport);
    const serverPid = transport.pid;
    expect(serverPid).toBeGreaterThan(0);
    const started = parseResult(
      await client.callTool({
        name: "start_task",
        arguments: { prompt: "/spawnchild" },
      }),
    );
    await client.callTool({
      name: "get_task",
      arguments: { taskId: String(started.taskId), waitSeconds: 1 },
    });
    await until(
      () => stderrLines.join("").includes("childpid:"),
      3000,
      "child pid",
    );
    const childPid = Number(
      /childpid:(\d+)/.exec(stderrLines.join(""))?.[1] ?? 0,
    );
    expect(childPid).toBeGreaterThan(0);
    expect(processAlive(childPid)).toBe(true);
    await client.close();
    await until(
      () => serverPid !== null && !processAlive(serverPid),
      5000,
      "server exit",
    );
    await until(() => !processAlive(childPid), 5000, "worker child exit");
  } finally {
    await client.close().catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
