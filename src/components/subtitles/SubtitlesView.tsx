"use client";

import { useRef, useState } from "react";
import { Captions } from "lucide-react";
import { EmptyState } from "@/components/ui/EmptyState";
import { JobCard } from "./JobCard";
import { EpisodeList } from "./EpisodeList";
import { UNFINISHED, freeEpisodes, liveJobsOfShow, rerunInput } from "@/lib/utils/subtitleRerun";
import { NewJobForm, type JobRetry } from "./NewJobForm";
import { getSubtitleJob, type NewSubtitleJob } from "@/services/subtitleService";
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
  /** A member's uid: they are offered Cancel on their own jobs only. */
  ownJobsOnly?: string;
}) {
  const { workspaceId, shows, jobs, workerConfigured, upscaleConfigured, openJobId, episodes, isCreating, onCreate, onToggle, onCancel, ownJobsOnly } = props;
  const [retry, setRetry] = useState<JobRetry | null>(null);
  const [tab, setTab] = useState<"jobs" | "episodes">("jobs");
  const formRef = useRef<HTMLDivElement>(null);
  // Retry fills the form from the job with only the episodes that did not get through; the person checks it (and can change the folder) and starts it.
  const startRetry = async (job: SubtitleJob) => {
    const missed = await getSubtitleJob(job.id)
      .then((r) => r.episodes.filter((e) => e.status === "failed" || e.status === "flagged"))
      .catch(() => []);
    setRetry({ nonce: Date.now(), job, episodes: missed.map((e) => e.episode) });
    formRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  };
  const [checking, setChecking] = useState<string | null>(null);
  const [checkNote, setCheckNote] = useState<{ jobId: string; text: string } | null>(null);
  /** The same job again for its flagged and missing episodes, as a job of its own: whatever is running carries on. */
  const checkDrive = async (job: SubtitleJob) => {
    setChecking(job.id);
    setCheckNote(null);
    const note = (text: string) => setCheckNote({ jobId: job.id, text });
    try {
      const unfinished = (await getSubtitleJob(job.id)).episodes.filter((e) => UNFINISHED.includes(e.status)).map((e) => e.episode);
      const live = await Promise.all(liveJobsOfShow(jobs ?? [], job.showName).map(async (j) => ({ job: j, episodes: (await getSubtitleJob(j.id)).episodes })));
      const episodes = freeEpisodes(unfinished, live);
      if (!episodes.length) return note("Nothing to start: those episodes are already in a running job, or are done.");
      const input = rerunInput(job, episodes);
      if (!input) { // a job from the older form: the upload link has to be given once
        setRetry({ nonce: Date.now(), job, episodes });
        formRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
        return;
      }
      note((await onCreate(input)) ?? `Started a new job for ${episodes.length === 1 ? "1 episode" : `${episodes.length} episodes`}: see the top of the list.`);
    } catch (err) {
      note(err instanceof Error ? err.message : "Couldn't check Drive.");
    } finally {
      setChecking(null);
    }
  };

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
      <div ref={formRef} className="scroll-mt-4">
        <NewJobForm workspaceId={workspaceId} shows={shows} onCreate={onCreate} isCreating={isCreating} workerConfigured={workerConfigured} upscaleConfigured={upscaleConfigured} retry={retry} />
      </div>
      <div className="flex flex-col gap-3">
        <div role="tablist" className="flex gap-1">
          {(["jobs", "episodes"] as const).map((t) => (
            <button key={t} type="button" role="tab" aria-selected={tab === t} onClick={() => setTab(t)} className={`rounded-theme px-3 py-1.5 text-xs font-semibold uppercase tracking-wide ${tab === t ? "bg-primary/10 text-primary" : "text-foreground-muted hover:bg-surface-muted"}`}>
              {t === "jobs" ? "Jobs" : "Episode list"}
            </button>
          ))}
        </div>
        {tab === "episodes" ? (
          <EpisodeList workspaceId={workspaceId} />
        ) : jobs === null ? (
          <div className="h-24 animate-pulse rounded-theme bg-surface-muted" />
        ) : jobs.length === 0 ? (
          <EmptyState icon={<Captions className="h-8 w-8" />} title="No jobs yet" description="Fill in the form above and start one. Progress shows up here." />
        ) : (
          jobs.map((j) => <JobCard key={j.id} job={j} episodes={openJobId === j.id ? episodes : null} isOpen={openJobId === j.id} onToggle={() => onToggle(j.id)} onCancel={() => onCancel(j.id)} canCancel={!ownJobsOnly || j.createdBy.uid === ownJobsOnly} onRetry={() => void startRetry(j)} onCheckDrive={() => void checkDrive(j)} isChecking={checking !== null} checkNote={checkNote?.jobId === j.id ? checkNote.text : undefined} />)
        )}
      </div>
    </div>
  );
}
