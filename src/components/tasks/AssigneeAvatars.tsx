import { Avatar } from "@/components/ui/Avatar";
import { taskAssignees } from "@/lib/utils/taskAssignees";
import type { Task } from "@/types/task.types";

/** The assignee's avatar — or, when several people are assigned, up to three overlapping avatars and a "+N". */
export function AssigneeAvatars({ task, max = 3 }: { task: Pick<Task, "assignee"> & { assignees?: Task["assignee"][] }; max?: number }) {
  const people = taskAssignees(task as Task);
  if (people.length === 0) return null;
  if (people.length === 1) return <Avatar name={people[0]!.displayName} src={people[0]!.photoURL} size="sm" />;
  const shown = people.slice(0, max);
  const extra = people.length - shown.length;
  return (
    <div className="flex items-center" title={people.map((p) => p.displayName).join(", ")}>
      {shown.map((p, i) => (
        <Avatar key={p.uid} name={p.displayName} src={p.photoURL} size="sm" className={i > 0 ? "-ml-2 ring-2 ring-surface" : "ring-2 ring-surface"} />
      ))}
      {extra > 0 && <span className="-ml-2 flex h-7 min-w-7 items-center justify-center rounded-full bg-surface-muted px-1 text-[10px] font-medium text-foreground-muted ring-2 ring-surface">+{extra}</span>}
    </div>
  );
}
