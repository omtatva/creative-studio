"use client";

import { ChevronDown, ExternalLink } from "lucide-react";
import { Card } from "@/components/ui/Card";
import { Badge } from "@/components/ui/Badge";
import { cn } from "@/lib/utils/cn";
import { timeAgo } from "@/lib/utils/date";
import { SUBTITLE_MODE_LABEL, SUBTITLE_STYLES, type SubtitleEpisode, type SubtitleEpisodeStatus, type SubtitleJob, type SubtitleJobStatus } from "@/types/subtitle.types";

const JOB_BADGE: Record<SubtitleJobStatus, { label: string; variant: "default" | "success" | "warning" | "danger" | "info" }> = {
  queued: { label: "Waiting to start", variant: "default" },
  running: { label: "Running", variant: "info" },
  done: { label: "Done", variant: "success" },
  cancelled: { label: "Cancelled", variant: "default" },
  failed: { label: "Failed", variant: "danger" },
};
const EP_BADGE: Record<SubtitleEpisodeStatus, { label: string; variant: "default" | "success" | "warning" | "danger" | "info" }> = {
  waiting: { label: "Waiting", variant: "default" },
  no_video: { label: "No video yet", variant: "default" },
  running: { label: "Running", variant: "info" },
  ok: { label: "Delivered", variant: "success" },
  flagged: { label: "Flagged", variant: "warning" },
  failed: { label: "Failed", variant: "danger" },
  cancelled: { label: "Cancelled", variant: "default" },
};

const mins = (s: number | undefined) => (s === undefined ? "–" : s >= 60 ? `${Math.floor(s / 60)}m ${Math.round(s % 60)}s` : `${Math.round(s)}s`);

/** One job: progress, a short summary, and (when opened) every episode with its status and the reason if it was flagged. */
export function JobCard({ job, episodes, isOpen, onToggle, onCancel }: { job: SubtitleJob; episodes: SubtitleEpisode[] | null; isOpen: boolean; onToggle: () => void; onCancel: () => void }) {
  const c = job.counts;
  const total = Math.max(1, c.total);
  const pct = (n: number) => `${(n / total) * 100}%`;
  const range = job.episodes ? `${job.episodes.length} episodes` : `EP ${job.episodeFrom}–${job.episodeTo}`;
  const modeLabel = SUBTITLE_MODE_LABEL[job.mode] ?? job.mode;
  const look = SUBTITLE_STYLES.find((s) => s.key === job.style)?.name ?? job.style;
  const live = job.status === "queued" || job.status === "running";
  const badge = JOB_BADGE[job.status];

  return (
    <Card className={cn("shadow-[0_5px_0_rgb(var(--color-border)),0_16px_22px_-18px_rgb(var(--color-primary)/0.5)] transition-colors", isOpen && "border-primary/40")}>
      <div className="flex items-start gap-3">
        <button type="button" onClick={onToggle} aria-expanded={isOpen} className="min-w-0 flex-1 text-left">
          <p className="truncate text-sm font-semibold text-foreground">{job.showName} · {range}</p>
          <p className="text-xs text-foreground-muted">{modeLabel}{job.mode === "burn" || job.mode === "show" ? ` · ${look}` : ""}{job.mode === "show" && job.finalDir ? ` · into ${job.finalDir}` : ""} · started {timeAgo(job.createdAt)} by {job.createdBy.displayName}</p>
        </button>
        <Badge variant={badge.variant}>{badge.label}</Badge>
        <button type="button" onClick={onToggle} aria-label={isOpen ? "Hide episodes" : "Show episodes"} className="rounded-theme p-1 text-foreground-muted hover:bg-surface-muted">
          <ChevronDown className={cn("h-4 w-4 transition-transform", isOpen && "rotate-180")} />
        </button>
      </div>

      <div className="mt-3 flex h-2.5 overflow-hidden rounded-full bg-surface-muted" role="img" aria-label={`${c.ok} delivered, ${c.flagged} flagged, ${c.running} running, ${c.waiting} waiting`}>
        <div className="bg-success" style={{ width: pct(c.ok) }} />
        <div className="bg-warning" style={{ width: pct(c.flagged + c.failed) }} />
        <div className="bg-primary" style={{ width: pct(c.running) }} />
      </div>
      <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-foreground-muted">
        <span className="text-success"><b className="font-semibold">{c.ok}</b> delivered</span>
        {c.flagged > 0 && <span className="text-warning"><b className="font-semibold">{c.flagged}</b> flagged</span>}
        {c.failed > 0 && <span className="text-error">{c.failed} failed</span>}
        {c.running > 0 && <span className="text-primary"><b className="font-semibold">{c.running}</b> running</span>}
        <span><b className="font-semibold">{c.waiting}</b> waiting</span>
        {c.no_video > 0 && <span>{c.no_video} without a video</span>}
        {live && <button type="button" onClick={onCancel} className="ml-auto font-medium text-error hover:underline">Cancel</button>}
      </div>
      {job.message && <p className="mt-2 text-xs text-warning">{job.message}</p>}

      {isOpen && (
        <div className="mt-3 overflow-x-auto">
          {!episodes ? (
            <div className="h-16 animate-pulse rounded-theme bg-surface-muted" />
          ) : episodes.length === 0 ? (
            <p className="py-3 text-xs text-foreground-muted">No episodes yet. They appear once the worker has read the sheet and the folder.</p>
          ) : (
            <table className="w-full text-xs">
              <thead>
                <tr className="text-left text-foreground-muted">
                  <th className="py-1.5 pr-3 font-normal">Episode</th><th className="py-1.5 pr-3 font-normal">Status</th><th className="py-1.5 pr-3 font-normal">Script match</th><th className="py-1.5 pr-3 font-normal">Time</th><th className="py-1.5 font-normal">Files</th>
                </tr>
              </thead>
              <tbody>
                {episodes.map((e) => {
                  const b = EP_BADGE[e.status];
                  return (
                    <tr key={e.id} className="border-t border-border align-top">
                      <td className="py-2 pr-3 font-medium text-foreground">{e.name}</td>
                      <td className="py-2 pr-3">
                        <Badge variant={b.variant}>{b.label}</Badge>
                        {e.reasons.length > 0 && <p className="mt-1 max-w-xs text-[11px] text-warning">{e.reasons.join(" ")}</p>}
                      </td>
                      <td className="py-2 pr-3 text-foreground-muted">{e.matchPct === null ? "–" : `${e.matchPct}%`}</td>
                      <td className="py-2 pr-3 text-foreground-muted">{mins(e.timings?.total_s)}</td>
                      <td className="py-2">
                        {e.outputs.length === 0 ? <span className="text-foreground-muted">–</span> : (
                          <span className="flex flex-wrap gap-x-3 gap-y-1">
                            {e.outputs.map((o) => o.driveFileId ? (
                              <a key={o.name} href={`https://drive.google.com/file/d/${o.driveFileId}/view`} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-primary hover:underline">
                                {o.kind === "video" ? "Video" : o.kind === "srt" ? "SRT" : "Draft SRT"} <ExternalLink className="h-3 w-3" />
                              </a>
                            ) : <span key={o.name} className="text-foreground-muted">{o.kind === "video" ? "Video" : o.kind === "srt" ? "SRT" : "Draft SRT"}</span>)}
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      )}
    </Card>
  );
}
