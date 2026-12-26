import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type { TurnResult } from "../src/domain.js";

export const STUB_PI = fileURLToPath(
  new URL("./fixtures/stub-pi.mjs", import.meta.url),
);

export const SILENT_PI = fileURLToPath(
  new URL("./fixtures/silent-pi.mjs", import.meta.url),
);

export const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function until(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 3000,
  what = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

export function makeTempDir(prefix = "pi-mcp-test-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function completedTurn(text: string): TurnResult {
  return { outcome: "completed", text, finishedAt: new Date().toISOString() };
}

export function abortedTurn(text = ""): TurnResult {
  return {
    outcome: "aborted",
    text,
    stopDetail: "aborted",
    finishedAt: new Date().toISOString(),
  };
}
