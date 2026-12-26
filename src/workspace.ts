import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

import { TaskOperationError } from "./domain.js";

export async function resolveTaskCwd(
  root: string,
  cwd: string | undefined,
): Promise<string> {
  const candidate = cwd === undefined ? root : resolve(root, cwd);
  let target: string;
  try {
    target = await realpath(candidate);
  } catch {
    throw new TaskOperationError(
      "invalid_cwd",
      `working directory does not exist: ${cwd ?? "."}`,
    );
  }
  const rel = relative(root, target);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new TaskOperationError(
      "invalid_cwd",
      `working directory must stay inside the workspace root: ${cwd ?? "."}`,
    );
  }
  if (!(await stat(target)).isDirectory()) {
    throw new TaskOperationError(
      "invalid_cwd",
      `working directory is not a directory: ${cwd ?? "."}`,
    );
  }
  return target;
}

export function relativeCwd(root: string, cwd: string): string {
  const rel = relative(root, cwd);
  return rel === "" ? "." : rel;
}
