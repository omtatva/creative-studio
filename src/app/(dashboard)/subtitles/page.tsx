"use client";

import { Loader } from "@/components/ui/Loader";
import { EmptyState } from "@/components/ui/EmptyState";
import { Captions } from "lucide-react";
import { SubtitlesView } from "@/components/subtitles/SubtitlesView";
import { useSubtitleJobs } from "@/hooks/useSubtitleJobs";
import { useSubtitleAccess } from "@/hooks/useSubtitleAccess";
import { useAuthContext } from "@/contexts/AuthContext";

/** Owners and admins, plus members where Access Control allows it (the server enforces it too: every route re-checks the member record). */
export default function SubtitlesPage() {
  const { level, isLoading } = useSubtitleAccess();
  const { firebaseUser } = useAuthContext();
  const s = useSubtitleJobs();
  if (isLoading) return <Loader label="Loading…" />;
  if (!level) {
    return <EmptyState icon={<Captions className="h-8 w-8" />} title="You don't have access to Subtitles" description="Ask your administrator to switch it on for members." />;
  }
  return <SubtitlesView {...s} onCreate={s.create} onToggle={s.toggle} onCancel={(id) => void s.cancel(id)} ownJobsOnly={level === "member" ? firebaseUser?.uid : undefined} />;
}
