import { afterEach, expect, test } from "bun:test";

import type { TaskLifecycleEvent } from "../src/domain.js";
import { createPiWorkerFactory } from "../src/pi-worker-runner.js";
import { TaskManager } from "../src/task-manager.js";
import { STUB_PI, until } from "./helpers.js";

const managers: TaskManager[] = [];

afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.shutdown();
});

function makeManager(): TaskManager {
  const manager = new TaskManager({
    maxWorkers: 2,
    runnerFactory: createPiWorkerFactory({
      executable: STUB_PI,
      commandTimeoutMs: 500,
    }),
  });
  managers.push(manager);
  return manager;
}

async function waitState(
  manager: TaskManager,
  id: string,
  state: string,
): Promise<void> {
  await until(
    async () => (await manager.getTask(id))?.state === state,
    5000,
    `state ${state}`,
  );
}

test("task manager drives a real Pi RPC worker through its lifecycle", async () => {
  const manager = makeManager();
  const events: TaskLifecycleEvent[] = [];
  manager.subscribe((event) => events.push(event));
  const { id } = manager.startTask({ prompt: "hello" });
  await waitState(manager, id, "idle");
  expect((await manager.getTask(id))?.lastTurn?.text).toBe("echo: hello");
  expect(
    events.filter(
      (event) => event.taskId === id && event.type === "turn_started",
    ),
  ).toEqual([expect.objectContaining({ source: "message" })]);

  await manager.sendMessage(id, "/slow 100");
  await waitState(manager, id, "running");
  expect(await manager.sendMessage(id, "steer me")).toMatchObject({
    disposition: "queued",
  });
  await waitState(manager, id, "idle");
  expect((await manager.getTask(id))?.lastTurn?.text).toBe("steered: steer me");

  await manager.sendMessage(id, "/dialog select");
  await until(
    async () => (await manager.getTask(id))?.pendingDialogs.length === 1,
    5000,
    "dialog",
  );
  const dialog = (await manager.getTask(id))!.pendingDialogs[0]!;
  await manager.respondToTask(id, dialog.interactionId, { value: "Allow" });
  await waitState(manager, id, "idle");
  expect((await manager.getTask(id))?.lastTurn?.text).toContain(
    "dialog:select",
  );

  await manager.sendMessage(id, "/hang");
  await waitState(manager, id, "running");
  await manager.stopTask(id);
  await waitState(manager, id, "idle");
  expect((await manager.getTask(id))?.lastTurn?.outcome).toBe("aborted");

  const closed = await manager.closeTask(id);
  expect(closed?.id).toBe(id);
  expect(await manager.getTask(id)).toBeUndefined();
});
