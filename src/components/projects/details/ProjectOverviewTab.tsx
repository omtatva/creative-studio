"use client";

import Link from "next/link";
import { useMemo } from "react";
import { Calendar, CheckSquare, FileText, Activity, Users, AlertCircle } from "lucide-react";
import { Card, CardHeader, CardTitle } from "@/components/ui/Card";
import { Avatar } from "@/components/ui/Avatar";
import { EmptyState } from "@/components/ui/EmptyState";
import { ActivityFeed } from "@/components/activity/ActivityFeed";
import { formatDate, isOverdue, timeAgo } from "@/lib/utils/date";
import { formatBytes } from "@/lib/utils/fileFormat";
import { projectRoute } from "@/lib/constants/routes";
import { useTasks } from "@/hooks/useTasks";
import { useFiles } from "@/hooks/useFiles";
import { useProjectDetailsContext } from "@/contexts/ProjectDetailsContext";
import { projectAccentRgb } from "@/lib/constants/projectAppearance";

/**
 * Overview tab: completion, task summary, recent files, recent activity, members, upcoming deadline.
 * Everything is live: tasks, files and activity come from the same realtime hooks the Tasks / Files / Activity tabs use,
 * so uploading a file or finishing a task shows up here without a refresh. Completion is the share of this project's
 * (non-archived) tasks that are completed; a project without tasks falls back to its stored `progress` value.
 */
export function ProjectOverviewTab() {
  const { project } = useProjectDetailsContext();
  const { allTasksForCounts: tasks, isLoading: tasksLoading } = useTasks(project?.id);
  const { files, isLoading: filesLoading } = useFiles(project?.id);

  const taskStats = useMemo(() => {
    const done = tasks.filter((t) => t.isCompleted).length;
    const overdue = tasks.filter((t) => !t.isCompleted && isOverdue(t.dueDate)).length;
    return { total: tasks.length, done, overdue, open: tasks.length - done };
  }, [tasks]);
  const recentFiles = useMemo(() => files.filter((f) => f.isLatestVersion).slice(0, 5), [files]);

  const activityTargets = useMemo(() => [project?.id ?? "", ...files.map((f) => f.id), ...tasks.map((t) => t.id)], [project?.id, files, tasks]);

  if (!project) return null;
  const progress = taskStats.total > 0 ? Math.round((taskStats.done / taskStats.total) * 100) : project.progress;

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
      <div className="flex flex-col gap-6 lg:col-span-2">
        <Card>
          <CardHeader>
            <CardTitle>Completion</CardTitle>
          </CardHeader>
          <div className="flex items-center gap-4">
            <div className="relative flex h-20 w-20 shrink-0 items-center justify-center rounded-full bg-surface-muted">
              <svg className="absolute inset-0 -rotate-90" viewBox="0 0 80 80">
                <circle cx="40" cy="40" r="34" fill="none" stroke="rgb(var(--color-border))" strokeWidth="8" />
                <circle
                  cx="40"
                  cy="40"
                  r="34"
                  fill="none"
                  stroke={`rgb(${projectAccentRgb(project)})`}
                  strokeWidth="8"
                  strokeDasharray={2 * Math.PI * 34}
                  strokeDashoffset={2 * Math.PI * 34 * (1 - progress / 100)}
                  strokeLinecap="round"
                />
              </svg>
              <span className="text-sm font-semibold text-foreground">{progress}%</span>
            </div>
            <div className="text-sm text-foreground-muted">
              <p className="font-medium text-foreground">
                {progress === 100 ? "Project complete" : "In progress"}
              </p>
              <p>Started {project.startDate ? formatDate(project.startDate) : "—"}</p>
              <p className={isOverdue(project.dueDate) && progress < 100 ? "text-red-500" : ""}>
                Due {formatDate(project.dueDate)}
              </p>
            </div>
          </div>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Task Summary</CardTitle>
            <CheckSquare className="h-4 w-4 text-foreground-muted" />
          </CardHeader>
          {tasksLoading ? (
            <div className="h-16 animate-pulse rounded-theme bg-surface-muted" />
          ) : taskStats.total === 0 ? (
            <EmptyState title="No tasks yet" description="Tasks created in this project will be summarized here." />
          ) : (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              {[
                { label: "Total", value: taskStats.total, tone: "text-foreground" },
                { label: "Open", value: taskStats.open, tone: "text-foreground" },
                { label: "Completed", value: taskStats.done, tone: "text-success" },
                { label: "Overdue", value: taskStats.overdue, tone: taskStats.overdue ? "text-red-500" : "text-foreground" },
              ].map((s) => (
                <Link key={s.label} href={projectRoute(project.id, "tasks")} className="rounded-theme bg-surface-muted px-3 py-2.5 hover:bg-surface-muted/70">
                  <p className={`text-xl font-semibold ${s.tone}`}>{s.value}</p>
                  <p className="text-xs text-foreground-muted">{s.label}</p>
                </Link>
              ))}
            </div>
          )}
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Recent Files</CardTitle>
            <FileText className="h-4 w-4 text-foreground-muted" />
          </CardHeader>
          {filesLoading ? (
            <div className="h-16 animate-pulse rounded-theme bg-surface-muted" />
          ) : recentFiles.length === 0 ? (
            <EmptyState title="No files yet" description="Files uploaded to this project will show up here." />
          ) : (
            <div className="flex flex-col gap-2">
              {recentFiles.map((f) => (
                <Link key={f.id} href={projectRoute(project.id, "files")} className="flex items-center gap-3 rounded-theme px-2 py-1.5 hover:bg-surface-muted">
                  <FileText className="h-4 w-4 shrink-0 text-foreground-muted" />
                  <span className="min-w-0 flex-1 truncate text-sm text-foreground">{f.originalName || f.fileName}</span>
                  <span className="shrink-0 text-xs text-foreground-muted">{formatBytes(f.sizeBytes)} · {timeAgo(f.createdAt)}</span>
                </Link>
              ))}
              {files.filter((f) => f.isLatestVersion).length > recentFiles.length && (
                <Link href={projectRoute(project.id, "files")} className="px-2 pt-1 text-xs font-medium text-primary hover:underline">View all files</Link>
              )}
            </div>
          )}
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Recent Activity</CardTitle>
            <Activity className="h-4 w-4 text-foreground-muted" />
          </CardHeader>
          <ActivityFeed take={100} filterTargetIds={activityTargets} limit={6} />
        </Card>
      </div>

      <div className="flex flex-col gap-6">
        <Card>
          <CardHeader>
            <CardTitle>Members</CardTitle>
            <Users className="h-4 w-4 text-foreground-muted" />
          </CardHeader>
          <div className="flex flex-col gap-2.5">
            {project.members.map((member) => (
              <div key={member.uid} className="flex items-center gap-2.5">
                <Avatar name={member.displayName} src={member.photoURL} size="sm" />
                <div className="min-w-0">
                  <p className="truncate text-sm text-foreground">{member.displayName}</p>
                  <p className="truncate text-xs capitalize text-foreground-muted">{member.role}</p>
                </div>
              </div>
            ))}
          </div>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Upcoming Deadline</CardTitle>
            <Calendar className="h-4 w-4 text-foreground-muted" />
          </CardHeader>
          {project.dueDate ? (
            <div className="flex items-center gap-2">
              {isOverdue(project.dueDate) && progress < 100 && (
                <AlertCircle className="h-4 w-4 text-red-500" />
              )}
              <p className="text-sm text-foreground">{formatDate(project.dueDate)}</p>
            </div>
          ) : (
            <p className="text-sm text-foreground-muted">No due date set.</p>
          )}
        </Card>
      </div>
    </div>
  );
}
