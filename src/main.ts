#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { parseConfig, USAGE } from "./config.js";
import { errorText } from "./domain.js";
import { createServer } from "./server.js";
import { TaskManager } from "./task-manager.js";

export async function main(argv = process.argv.slice(2)): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(USAGE);
    return 0;
  }

  let config;
  try {
    config = parseConfig(argv);
  } catch (error) {
    process.stderr.write(`pi-mcp: ${errorText(error)}\n\n${USAGE}`);
    return 1;
  }

  const manager = new TaskManager({
    maxWorkers: config.maxWorkers,
    piExecutable: config.piExecutable,
    extensionPaths: config.extensionPaths,
    exclusiveExtensions: config.exclusiveExtensions,
    rpcDialogs: config.rpcDialogs,
    onWorkerStderr: (taskId, line) =>
      process.stderr.write(`pi-mcp[${taskId}]: ${line}\n`),
  });
  const server = createServer(manager, config.root);
  const transport = new StdioServerTransport();

  let shuttingDown = false;
  const shutdown = async (code: number): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await server.close();
    } catch (error) {
      process.stderr.write(
        `pi-mcp: server close failed: ${errorText(error)}\n`,
      );
    }
    try {
      await manager.shutdown();
    } catch (error) {
      process.stderr.write(`pi-mcp: shutdown failed: ${errorText(error)}\n`);
    }
    process.exit(code);
  };

  process.on("SIGINT", () => void shutdown(0));
  process.on("SIGTERM", () => void shutdown(0));
  process.on("SIGHUP", () => void shutdown(0));
  process.stdin.on("end", () => void shutdown(0));
  process.stdin.on("close", () => void shutdown(0));

  try {
    await server.connect(transport);
  } catch (error) {
    process.stderr.write(`pi-mcp: failed to start: ${errorText(error)}\n`);
    await manager.shutdown().catch(() => undefined);
    return 1;
  }
  return 0;
}

if (process.argv[1]) {
  let isEntry = false;
  try {
    isEntry =
      realpathSync(fileURLToPath(import.meta.url)) ===
      realpathSync(process.argv[1]);
  } catch {
    isEntry = false;
  }
  if (isEntry) {
    const code = await main();
    if (code !== 0) process.exit(code);
  }
}
