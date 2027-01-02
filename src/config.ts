import { realpathSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { parseArgs } from "node:util";

import { errorText } from "./domain.js";

export interface ServerConfig {
  root: string;
  maxWorkers: number;
  piExecutable: string;
  extensionPaths: string[];
  exclusiveExtensions: boolean;
  rpcDialogs: boolean;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export const USAGE = `Usage: pi-mcp --root <path> [options]

Options:
  --root <path>              Workspace root for delegated tasks (required)
  --max-workers <n>          Maximum live workers, including idle ones (default: 4)
  --pi <executable>          Pi executable to spawn (default: pi)
  --extension <path>         Extra Pi extension path, repeatable
  --exclusive-extensions     Load only the explicit extension paths
  --rpc-dialogs              Pass --rpc-dialogs to Pi for RPC plan approval
  --help                     Show this help
`;

// Workers spawn with a task cwd inside the workspace root, so a relative executable path
// would be resolved against each task's directory instead of the server's. Bare command
// names stay unresolved so Pi keeps resolving them through PATH.
function resolveExecutable(value: string): string {
  if (value.includes("/") || value.includes(sep)) return resolve(value);
  return value;
}

function parsePositiveInteger(value: string, flag: string): number {
  if (!/^[1-9]\d*$/.test(value)) {
    throw new ConfigError(`${flag} must be a positive integer`);
  }
  const parsed = Number(value);
  if (parsed > 1024) {
    throw new ConfigError(`${flag} must be between 1 and 1024`);
  }
  return parsed;
}

export function parseConfig(argv: string[]): ServerConfig {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        root: { type: "string" },
        "max-workers": { type: "string" },
        pi: { type: "string" },
        extension: { type: "string", multiple: true },
        "exclusive-extensions": { type: "boolean" },
        "rpc-dialogs": { type: "boolean" },
      },
      strict: true,
      allowPositionals: false,
    });
  } catch (error) {
    throw new ConfigError(errorText(error));
  }

  const rootArg = parsed.values.root;
  if (!rootArg) throw new ConfigError("--root <path> is required");
  let root: string;
  try {
    root = realpathSync(resolve(rootArg));
  } catch {
    throw new ConfigError(`workspace root does not exist: ${rootArg}`);
  }
  if (!statSync(root).isDirectory()) {
    throw new ConfigError(`workspace root is not a directory: ${rootArg}`);
  }

  const maxWorkers =
    parsed.values["max-workers"] !== undefined
      ? parsePositiveInteger(parsed.values["max-workers"], "--max-workers")
      : 4;
  const piArg = parsed.values.pi ?? "pi";
  if (piArg.length === 0) {
    throw new ConfigError("--pi must not be empty");
  }
  const piExecutable = resolveExecutable(piArg);
  const extensionPaths = (parsed.values.extension ?? []).map((path) => {
    if (path.trim().length === 0) {
      throw new ConfigError("--extension must not be empty");
    }
    return path.startsWith("builtin:") ? path : resolve(path);
  });

  return {
    root,
    maxWorkers,
    piExecutable,
    extensionPaths,
    exclusiveExtensions: parsed.values["exclusive-extensions"] === true,
    rpcDialogs: parsed.values["rpc-dialogs"] === true,
  };
}
