import type { Task, TaskActor } from "@/types/task.types";

type WithAssignees = Pick<Task, "assignee"> & { assignees?: TaskActor[] };

/** Everyone a task is assigned to. A task made before multi-assignee only has `assignee`, which keeps working unchanged. */
export function taskAssignees(task: WithAssignees): TaskActor[] {
  return task.assignees && task.assignees.length > 0 ? task.assignees : task.assignee ? [task.assignee] : [];
}

export const isAssignedTo = (task: WithAssignees, uid: string): boolean => taskAssignees(task).some((a) => a.uid === uid);
