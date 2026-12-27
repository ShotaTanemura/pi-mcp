import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const MAIN = fileURLToPath(new URL("../dist/main.js", import.meta.url));

test("--help prints usage to stdout and exits 0", () => {
  const result = spawnSync("node", [MAIN, "--help"], { encoding: "utf8" });
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("Usage: pi-mcp");
  expect(result.stderr).toBe("");
});

test("config errors print to stderr and exit 1", () => {
  const result = spawnSync("node", [MAIN], { encoding: "utf8" });
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("--root <path> is required");
  expect(result.stderr).toContain("Usage: pi-mcp");
});

test("a bin symlink runs the entry point", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-mcp-bin-"));
  try {
    const link = join(dir, "pi-mcp");
    symlinkSync(MAIN, link);
    const result = spawnSync("node", [link, "--help"], { encoding: "utf8" });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Usage: pi-mcp");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
