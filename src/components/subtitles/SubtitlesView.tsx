"use client";

import { Captions } from "lucide-react";
import { EmptyState } from "@/components/ui/EmptyState";
import { JobCard } from "./JobCard";
import { NewJobForm } from "./NewJobForm";
import type { NewSubtitleJob } from "@/services/subtitleService";
import type { SubtitleEpisode, SubtitleJob, SubtitleShow } from "@/types/subtitle.types";

/** The page's content, with no data fetching of its own (the container supplies the data and the actions). */
export function SubtitlesView(props: {
  workspaceId: string | null;
  shows: SubtitleShow[];
  jobs: SubtitleJob[] | null;
  workerConfigured: boolean;
  upscaleConfigured: boolean;
  openJobId: string | null;
  episodes: SubtitleEpisode[] | null;
  isCreating: boolean;
  onCreate: (job: Omit<NewSubtitleJob, "workspaceId">) => Promise<string | null>;
  onToggle: (jobId: string) => void;
  onCancel: (jobId: string) => void;
}) {
  const { workspaceId, shows, jobs, workerConfigured, upscaleConfigured, openJobId, episodes, isCreating, onCreate, onToggle, onCancel } = props;
  return (
    <div className="flex flex-col gap-6">
      <div className="flex items-start gap-3">
        <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-theme bg-primary/10 text-primary shadow-[0_4px_0_rgb(var(--color-primary)/0.2)]">
          <Captions className="h-5 w-5" />
        </span>
        <div>
          <h1 className="text-xl font-semibold text-foreground">Subtitles</h1>
          <p className="mt-0.5 text-sm text-foreground-muted">Subtitle a range of episodes in the show&apos;s look, or upscale them with AI (with or without subtitles), and put the finals in the show&apos;s Drive.</p>
        </div>
      </div>
      <NewJobForm workspaceId={workspaceId} shows={shows} onCreate={onCreate} isCreating={isCreating} workerConfigured={workerConfigured} upscaleConfigured={upscaleConfigured} />
      <div className="flex flex-col gap-3">
        <h2 className="text-xs font-semibold uppercase tracking-wide text-foreground-muted">Jobs</h2>
        {jobs === null ? (
          <div className="h-24 animate-pulse rounded-theme bg-surface-muted" />
        ) : jobs.length === 0 ? (
          <EmptyState icon={<Captions className="h-8 w-8" />} title="No jobs yet" description="Fill in the form above and start one. Progress shows up here." />
        ) : (
          jobs.map((j) => <JobCard key={j.id} job={j} episodes={openJobId === j.id ? episodes : null} isOpen={openJobId === j.id} onToggle={() => onToggle(j.id)} onCancel={() => onCancel(j.id)} />)
        )}
      </div>
    </div>
  );
}
