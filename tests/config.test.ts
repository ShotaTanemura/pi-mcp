import { expect, test } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ConfigError, parseConfig } from "../src/config.js";
import { TaskOperationError } from "../src/domain.js";
import { relativeCwd, resolveTaskCwd } from "../src/workspace.js";

function tempRoot(): string {
  return mkdtempSync(join(tmpdir(), "pi-mcp-adapter-test-"));
}

test("parseConfig resolves the root and defaults", () => {
  const root = tempRoot();
  try {
    const config = parseConfig(["--root", root]);
    expect(config).toMatchObject({
      root: realpathSync(root),
      maxWorkers: 4,
      piExecutable: "pi",
      extensionPaths: [],
      exclusiveExtensions: false,
      rpcDialogs: false,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("parseConfig parses worker, extension, and dialog options", () => {
  const root = tempRoot();
  try {
    const config = parseConfig([
      "--root",
      root,
      "--max-workers",
      "2",
      "--pi",
      "/bin/pi",
      "--extension",
      "/ext/a.ts",
      "--extension",
      "builtin:mcp",
      "--exclusive-extensions",
      "--rpc-dialogs",
    ]);
    expect(config).toMatchObject({
      maxWorkers: 2,
      piExecutable: "/bin/pi",
      extensionPaths: ["/ext/a.ts", "builtin:mcp"],
      exclusiveExtensions: true,
      rpcDialogs: true,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("parseConfig rejects missing or invalid values", () => {
  const root = tempRoot();
  try {
    expect(() => parseConfig([])).toThrow(ConfigError);
    expect(() => parseConfig(["--root", join(root, "missing")])).toThrow(
      /does not exist/,
    );
    expect(() => parseConfig(["--root", root, "--max-workers", "0"])).toThrow(
      /positive integer/,
    );
    for (const value of ["abc", "2.5", "-1", ""]) {
      expect(() =>
        parseConfig(["--root", root, `--max-workers=${value}`]),
      ).toThrow(/positive integer/);
    }
    expect(() => parseConfig(["--root", root, "--pi="])).toThrow(
      /must not be empty/,
    );
    expect(() =>
      parseConfig(["--root", root, "--max-workers", "9".repeat(400)]),
    ).toThrow(/between 1 and 1024/);
    expect(
      parseConfig(["--root", root, "--max-workers", "1024"]).maxWorkers,
    ).toBe(1024);
    expect(() =>
      parseConfig(["--root", root, "--max-workers", "1025"]),
    ).toThrow(/between 1 and 1024/);
    expect(() => parseConfig(["--root", root, "--max-workers", "04"])).toThrow(
      /positive integer/,
    );
    expect(() => parseConfig(["--root", root, "--extension", "   "])).toThrow(
      /must not be empty/,
    );
    const file = join(root, "file.txt");
    writeFileSync(file, "x");
    expect(() => parseConfig(["--root", file])).toThrow(/not a directory/);
    expect(() => parseConfig(["--root", root, "--unknown"])).toThrow(
      ConfigError,
    );
    expect(
      parseConfig(["--root", root, "--extension", "relative.ts"])
        .extensionPaths[0],
    ).toBe(join(process.cwd(), "relative.ts"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("parseConfig resolves a relative --pi path against the server directory", () => {
  const root = tempRoot();
  try {
    expect(parseConfig(["--root", root, "--pi", "./bin/pi"]).piExecutable).toBe(
      join(process.cwd(), "bin/pi"),
    );
    expect(
      parseConfig(["--root", root, "--pi", "../tools/pi"]).piExecutable,
    ).toBe(join(process.cwd(), "..", "tools/pi"));
    expect(parseConfig(["--root", root, "--pi", "pi"]).piExecutable).toBe("pi");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("resolveTaskCwd stays inside the root and rejects escapes", async () => {
  const root = tempRoot();
  const outside = tempRoot();
  try {
    const sub = join(root, "sub");
    const dotDotChild = join(root, "..cache");
    mkdirSync(sub);
    mkdirSync(dotDotChild);
    writeFileSync(join(root, "file.txt"), "x");
    symlinkSync(outside, join(root, "escape"));

    expect(await resolveTaskCwd(root, undefined)).toBe(realpathSync(root));
    expect(await resolveTaskCwd(root, "sub")).toBe(realpathSync(sub));
    expect(await resolveTaskCwd(root, "..cache")).toBe(
      realpathSync(dotDotChild),
    );
    expect(await resolveTaskCwd(root, sub)).toBe(realpathSync(sub));
    expect(relativeCwd(root, root)).toBe(".");
    expect(relativeCwd(root, sub)).toBe("sub");

    await expect(resolveTaskCwd(root, outside)).rejects.toThrow(
      /inside the workspace root/,
    );

    await expect(resolveTaskCwd(root, "..")).rejects.toBeInstanceOf(
      TaskOperationError,
    );
    await expect(resolveTaskCwd(root, "escape")).rejects.toThrow(
      /inside the workspace root/,
    );
    await expect(resolveTaskCwd(root, "file.txt")).rejects.toThrow(
      /not a directory/,
    );
    await expect(resolveTaskCwd(root, "missing")).rejects.toThrow(
      /does not exist/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});
