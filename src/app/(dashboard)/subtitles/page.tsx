"use client";

import { Loader } from "@/components/ui/Loader";
import { EmptyState } from "@/components/ui/EmptyState";
import { Captions } from "lucide-react";
import { SubtitlesView } from "@/components/subtitles/SubtitlesView";
import { useSubtitleJobs } from "@/hooks/useSubtitleJobs";
import { useCurrentMemberRole } from "@/hooks/useCurrentMemberRole";

/** Owners and admins only (the server enforces it too: every route re-checks the member record). */
export default function SubtitlesPage() {
  const { canAdministerWorkspace, isLoading } = useCurrentMemberRole();
  const s = useSubtitleJobs();
  if (isLoading) return <Loader label="Loading…" />;
  if (!canAdministerWorkspace) {
    return <EmptyState icon={<Captions className="h-8 w-8" />} title="Only workspace owners and admins can use Subtitles" description="Ask an owner or admin to run subtitle jobs." />;
  }
  return <SubtitlesView {...s} onCreate={s.create} onToggle={s.toggle} onCancel={(id) => void s.cancel(id)} />;
}
