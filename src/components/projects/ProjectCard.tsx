"use client";

import Link from "next/link";
import { motion } from "framer-motion";
import { Calendar, Pin, Upload } from "lucide-react";
import { Card } from "@/components/ui/Card";
import { ProjectQuickActionsMenu } from "./ProjectQuickActionsMenu";
import { Project } from "@/types/project.types";
import { ProjectStatusOption, ProjectPriorityOption } from "@/types/settings.types";
import { ProjectMetrics } from "@/hooks/useProjectMetrics";
import { projectRoute } from "@/lib/constants/routes";
import { formatDueDate, timeAgo } from "@/lib/utils/date";
import { usePlatformAppearance } from "@/hooks/usePlatformAppearance";
import { projectHeaderBackground } from "@/lib/constants/projectAppearance";
import { VideoFrame } from "@/components/creative/VideoFrame";

interface ProjectCardProps {
  project: Project;
  status: ProjectStatusOption | undefined;
  priority: ProjectPriorityOption | undefined;
  currentUid: string;
  metrics?: ProjectMetrics;
  onEdit: () => void;
  onDuplicate: () => void;
  onArchive: () => void;
  onRestore: () => void;
  onDelete: () => void;
  onToggleFavorite: () => void;
  onTogglePinned: () => void;
}

/**
 * Grid-view card. The picture, in order: the cover image chosen in the project form; else ONE still picture from the project's newest video
 * (its thumbnail, or its first frame for files that came in without one); else, for an empty project, the project's colour with an upload mark.
 * The bar is real: approved files out of all files in the project.
 */
export function ProjectCard({
  project,
  currentUid,
  metrics,
  onEdit,
  onDuplicate,
  onArchive,
  onRestore,
  onDelete,
  onToggleFavorite,
  onTogglePinned,
}: ProjectCardProps) {
  const { appearance } = usePlatformAppearance();
  const isPinned = project.pinnedBy.includes(currentUid);

  function stop(e: React.MouseEvent) {
    e.stopPropagation();
    e.preventDefault();
  }

  const cover = metrics?.cover ?? null;
  const total = metrics?.fileCount ?? 0;
  const approved = metrics?.approvedCount ?? 0;
  const noun = total > 0 && metrics?.videoCount === total ? "video" : "file";
  const newComments = metrics?.newCommentCount ?? 0;

  return (
    <motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      whileHover={{ y: -6 }}
      transition={{ duration: 0.18 }}
    >
      <Link href={projectRoute(project.id)}>
        <Card noPadding className="group overflow-hidden border-border shadow-[0_6px_0_rgb(var(--color-border)),0_18px_22px_-16px_rgb(var(--color-primary)/0.55)] transition-colors hover:border-primary/30">
          <div className="relative h-40 w-full overflow-hidden">
            {project.coverImageUrl ? (
              <div className="absolute inset-0 bg-cover bg-center transition-transform duration-300 group-hover:scale-105" style={{ backgroundImage: `url(${project.coverImageUrl})` }} />
            ) : (
              <div className="absolute inset-0 transition-transform duration-300 group-hover:scale-105" style={{ background: projectHeaderBackground(project, appearance) }}>
                {cover?.thumbnailUrl ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={cover.thumbnailUrl} alt="" loading="lazy" className="h-full w-full object-cover" />
                ) : cover ? (
                  <VideoFrame file={cover} />
                ) : (
                  <div aria-hidden className="flex h-full items-center justify-center [perspective:500px]">
                    <div className="relative h-16 w-24 [transform-style:preserve-3d] [transform:rotateY(-26deg)_rotateX(10deg)]">
                      <span className="absolute inset-0 translate-x-5 -translate-y-3.5 rounded-lg bg-white/30" />
                      <span className="absolute inset-0 translate-x-2.5 -translate-y-[7px] rounded-lg bg-white/50" />
                      <span className="absolute inset-0 flex items-center justify-center rounded-lg bg-white text-primary shadow-[-8px_12px_16px_-8px_rgba(8,30,70,0.55)]">
                        <Upload className="h-5 w-5" />
                      </span>
                    </div>
                  </div>
                )}
              </div>
            )}

            {total > 0 && (
              <span className="absolute bottom-2.5 left-2.5 rounded-full bg-black/65 px-2.5 py-0.5 text-[11px] font-medium text-white">
                {total} {noun}{total === 1 ? "" : "s"}
              </span>
            )}

            <div className="absolute right-3 top-3 flex items-center gap-1.5" onClick={stop}>
              {isPinned && (
                <span className="flex h-7 w-7 items-center justify-center rounded-full bg-cards/90 text-warning shadow-soft backdrop-blur-glass">
                  <Pin className="h-3.5 w-3.5 fill-current" />
                </span>
              )}
              <div className="rounded-full bg-cards/90 shadow-soft backdrop-blur-glass">
                <ProjectQuickActionsMenu
                  project={project}
                  currentUid={currentUid}
                  onEdit={onEdit}
                  onDuplicate={onDuplicate}
                  onArchive={onArchive}
                  onRestore={onRestore}
                  onDelete={onDelete}
                  onToggleFavorite={onToggleFavorite}
                  onTogglePinned={onTogglePinned}
                />
              </div>
            </div>
          </div>

          <div className="p-4">
            <h3 className="truncate text-sm font-semibold text-foreground">{project.name}</h3>

            <div className="mb-1.5 mt-3 h-1.5 w-full overflow-hidden rounded-full bg-surface-muted">
              <div className="h-full rounded-full bg-success transition-all" style={{ width: `${total ? Math.round((approved / total) * 100) : 0}%` }} />
            </div>

            <div className="flex items-center justify-between gap-2 text-xs text-foreground-muted">
              <span>{total === 0 ? `No ${noun}s yet` : `${approved} of ${total} approved`}</span>
              {newComments > 0 ? (
                <span className="font-medium text-error">{newComments} new comment{newComments === 1 ? "" : "s"}</span>
              ) : (
                <span>Updated {timeAgo(project.updatedAt)}</span>
              )}
            </div>
            {project.dueDate && (
              <p className="mt-1.5 flex items-center gap-1 text-xs text-foreground-muted">
                <Calendar className="h-3.5 w-3.5" />
                {formatDueDate(project.dueDate)}
              </p>
            )}
          </div>
        </Card>
      </Link>
    </motion.div>
  );
}
