"use client";

import Link from "next/link";
import { FolderKanban, Plus } from "lucide-react";
import { Card, CardHeader, CardTitle } from "@/components/ui/Card";
import { EmptyState } from "@/components/ui/EmptyState";
import { Button } from "@/components/ui/Button";
import { getProjectIcon } from "@/lib/constants/projectIconMap";
import { useProjects } from "@/hooks/useProjects";
import { projectRoute, ROUTES } from "@/lib/constants/routes";
import { useFeatureAccess } from "@/hooks/useFeatureAccess";
import { projectHeaderBackground } from "@/lib/constants/projectAppearance";
import { usePlatformAppearance } from "@/hooks/usePlatformAppearance";
import type { AssetGroup } from "@/lib/utils/assetVersions";

/** Now backed by the live, workspace-scoped project list (see useProjects) instead of a static placeholder. */
export function RecentProjects({ groups }: { groups: AssetGroup[] }) {
  const { appearance } = usePlatformAppearance();
  const { allProjectsForCounts, isLoading } = useProjects();
  const { can } = useFeatureAccess();
  const recent = allProjectsForCounts.filter((p) => !p.isArchived).slice(0, 4);

  return (
    <Card>
      <CardHeader>
        <CardTitle>Recent Projects</CardTitle>
        {recent.length > 0 && (
          <Link href={ROUTES.projects} className="text-xs font-medium text-primary hover:underline">
            View all
          </Link>
        )}
      </CardHeader>

      {isLoading ? (
        <div className="space-y-2">
          {Array.from({ length: 3 }).map((_, i) => (
            <div key={i} className="h-12 w-full animate-pulse rounded-theme bg-surface-muted" />
          ))}
        </div>
      ) : recent.length === 0 ? (
        <EmptyState
          icon={<FolderKanban className="h-8 w-8" />}
          title="No projects yet"
          description="Projects you create or join will show up here."
          action={
            can("projects.create") ? (
              <Link href={ROUTES.projects}>
                <Button size="sm">
                  <Plus className="h-4 w-4" />
                  New Project
                </Button>
              </Link>
            ) : undefined
          }
        />
      ) : (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          {recent.map((project) => {
            const Icon = getProjectIcon(project.icon);
            const count = groups.filter((g) => g.latest.projectId === project.id).length;
            return (
              <Link
                key={project.id}
                href={projectRoute(project.id)}
                className="relative overflow-hidden rounded-theme text-white shadow-[4px_5px_0_rgb(var(--color-border))] transition-transform hover:-translate-y-1"
                style={{ background: projectHeaderBackground(project, appearance) }}
              >
                <span className="block bg-black/25 p-3.5">
                  <Icon className="h-5 w-5" />
                  <span className="mt-2 block truncate text-sm font-semibold">{project.name}</span>
                  <span className="block text-xs text-white/85">{count} video{count === 1 ? "" : "s"} &amp; files</span>
                </span>
              </Link>
            );
          })}
        </div>
      )}
    </Card>
  );
}
