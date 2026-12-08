"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { TrialBanner } from "@/components/dashboard/TrialBanner";
import { RecentProjects } from "@/components/dashboard/RecentProjects";
import { VideoAttention } from "@/components/dashboard/VideoAttention";
import { DashboardHero } from "@/components/dashboard/DashboardHero";
import { StatusTiles } from "@/components/dashboard/StatusTiles";
import { VideoPipeline } from "@/components/dashboard/VideoPipeline";
import { useVideoBuckets, VIDEO_BUCKETS, type VideoBucket } from "@/hooks/useVideoBuckets";
import { MyTasks } from "@/components/dashboard/MyTasks";
import { StorageUsage } from "@/components/dashboard/StorageUsage";
import { Loader } from "@/components/ui/Loader";
import { useWorkspaceSettings } from "@/hooks/useWorkspaceSettings";
import { useWorkspaceContext } from "@/contexts/WorkspaceContext";
import { useAuthContext } from "@/contexts/AuthContext";
import { isSuperAdminUser } from "@/lib/constants/itSupport";
import { ROUTES } from "@/lib/constants/routes";
import { DEFAULT_SIDEBAR_CONFIG } from "@/lib/constants/settingsDefaults";

/**
 * Widget visibility reads from settings.sidebarConfig.widgets (see
 * the Access Control settings page's "Hide Widgets" control) —
 * real enforcement, not just a stored flag nobody checks.
 */
export default function DashboardPage() {
  const router = useRouter();
  const { settings } = useWorkspaceSettings();
  const { workspace, isLoading: isLoadingWorkspace } = useWorkspaceContext();
  const { profile } = useAuthContext();
  const isSuperAdmin = isSuperAdminUser(profile);
  const widgets = settings?.sidebarConfig?.widgets ?? DEFAULT_SIDEBAR_CONFIG.widgets;
  const isHidden = (key: string) => widgets.find((w) => w.key === key)?.isHidden ?? false;
  const videos = useVideoBuckets();
  const [picked, setPicked] = useState<VideoBucket | null>(null);

  // Super Admin has no tenant of its own to show a personal dashboard
  // for — "everything" for this account IS the /super-admin section,
  // so land it there directly instead of an empty/broken per-workspace
  // dashboard (this also covers the case where its own activeWorkspaceId
  // points at a workspace it just deleted).
  useEffect(() => {
    if (!isLoadingWorkspace && isSuperAdmin && !workspace) {
      router.replace(ROUTES.superAdmin);
    }
  }, [isLoadingWorkspace, isSuperAdmin, workspace, router]);

  if (isSuperAdmin && !workspace) return <Loader fullScreen label="Loading..." />;

  // The chosen status card; until one is picked, the most urgent list that has something in it.
  const active: VideoBucket = picked ?? VIDEO_BUCKETS.find((b) => videos.buckets[b].length > 0) ?? "review";

  return (
    <div className="flex flex-col gap-7">
      <TrialBanner />
      {!isHidden("welcomeBanner") && <DashboardHero needAttention={videos.needAttention} isLoading={videos.isLoading} groups={videos.groups} showActions={!isHidden("quickActions")} />}
      {!isHidden("analyticsCards") && <StatusTiles buckets={videos.buckets} active={active} onPick={setPicked} isLoading={videos.isLoading} />}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        <div className="flex flex-col gap-6 lg:col-span-2">
          {!isHidden("pendingReviews") && <VideoAttention bucket={active} list={videos.buckets[active]} newComments={videos.newComments} isLoading={videos.isLoading} />}
          {!isHidden("recentProjects") && <RecentProjects groups={videos.groups} />}
        </div>
        <div className="flex flex-col gap-6">
          {!isHidden("analyticsCards") && <VideoPipeline buckets={videos.buckets} isLoading={videos.isLoading} />}
          {!isHidden("myTasks") && <MyTasks groups={videos.groups} />}
          {!isHidden("storageUsage") && <StorageUsage />}
        </div>
      </div>
    </div>
  );
}
