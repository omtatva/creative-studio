"use client";

import { useCurrentMemberRole } from "@/hooks/useCurrentMemberRole";
import { useWorkspaceSettings } from "@/hooks/useWorkspaceSettings";
import { subtitleAccessLevel } from "@/lib/utils/subtitleAccess";

/** For the menu and the page only; every route checks again. */
export function useSubtitleAccess() {
  const { role, isSuperAdmin, isLoading } = useCurrentMemberRole();
  const { settings, isLoading: isLoadingSettings } = useWorkspaceSettings();
  const level = isLoading ? null : subtitleAccessLevel({ role, isSuperAdmin, membersAllowed: settings?.fieldSecurity?.membersUseSubtitles === true });
  return { level, isLoading: isLoading || (role === "member" && isLoadingSettings) };
}
