"use client";

import { useMemo } from "react";
import { Card } from "@/components/ui/Card";
import { ActivityFeed } from "@/components/activity/ActivityFeed";
import { useProjectDetailsContext } from "@/contexts/ProjectDetailsContext";
import { useFiles } from "@/hooks/useFiles";
import { useTasks } from "@/hooks/useTasks";

export default function ProjectActivityPage() {
  const { project } = useProjectDetailsContext();
  const { files } = useFiles(project?.id);
  const { allTasksForCounts: tasks } = useTasks(project?.id);
  // activity about a project's files and tasks is logged against the file / task id, so include those with the project's own
  const targets = useMemo(() => [project?.id ?? "", ...files.map((f) => f.id), ...tasks.map((t) => t.id)], [project?.id, files, tasks]);
  if (!project) return null;
  return (
    <Card>
      <ActivityFeed take={100} filterTargetIds={targets} />
    </Card>
  );
}
