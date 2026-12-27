import type { TaskStatus } from "./domain.js";
import { relativeCwd } from "./workspace.js";

export type FormattedTaskStatus = Omit<TaskStatus, "id"> & {
  taskId: string;
};

export function formatStatus(
  root: string,
  status: TaskStatus,
): FormattedTaskStatus {
  const { id: taskId, ...rest } = status;
  return { ...rest, taskId, cwd: relativeCwd(root, status.cwd) };
}
