"use client";

import { useCallback, useEffect, useState } from "react";
import { ChevronDown, ChevronRight, Download, ListChecks, RefreshCw } from "lucide-react";
import { EmptyState } from "@/components/ui/EmptyState";
import { getSubtitleReport } from "@/services/subtitleService";
import { clock, doneLength, episodeRanges, subtitleReportCsv } from "@/lib/utils/subtitleReport";
import type { SubtitleReport, SubtitleReportShow } from "@/types/subtitle.types";

const BUTTON = "inline-flex items-center gap-1.5 rounded-theme border border-border px-3 py-1.5 text-sm text-foreground hover:bg-surface-muted disabled:opacity-50";
const STATUS_LABEL = { flagged: "Flagged", failed: "Failed", no_video: "No video" } as const;

function download(report: SubtitleReport) {
  const url = URL.createObjectURL(new Blob([subtitleReportCsv(report)], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = `SRT episode list ${new Date(report.at).toLocaleDateString("en-CA")}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

function ShowRows({ show }: { show: SubtitleReportShow }) {
  const [open, setOpen] = useState(false);
  const Icon = open ? ChevronDown : ChevronRight;
  return (
    <>
      <tr className="border-t border-border">
        <td className="py-2.5 pr-2">
          <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} className="flex items-center gap-1.5 text-left font-medium text-foreground">
            <Icon className="h-4 w-4 shrink-0 text-foreground-muted" />
            <span className="break-words">{show.name}</span>
          </button>
        </td>
        <td className="py-2.5 text-right tabular-nums">{show.done.length}</td>
        <td className="py-2.5 text-right tabular-nums">{clock(doneLength(show).seconds)}</td>
        <td className={`py-2.5 text-right tabular-nums ${show.problems.length ? "font-semibold text-red-600" : ""}`}>{show.problems.length}</td>
        <td className="py-2.5 text-right tabular-nums">{show.running.length}</td>
      </tr>
      {open && (
        <tr>
          <td colSpan={5} className="pb-3 pl-6">
            <div className="flex flex-col gap-1.5 rounded-theme bg-surface-muted px-3 py-2.5 text-sm">
              {show.problems.map((p) => (
                <p key={p.episode} className="break-words text-foreground">
                  <span className="font-semibold">{p.episode}</span> · {STATUS_LABEL[p.status]}{p.reason ? `: ${p.reason}` : ""}
                </p>
              ))}
              {show.running.length > 0 && <p className="text-foreground-muted">Running: {episodeRanges(show.running)}</p>}
              {show.done.length > 0 && <p className="text-foreground-muted">Done: {episodeRanges(show.done)}</p>}
              {show.done.length > 0 && (
                <ul aria-label="Length of each done episode" className="grid max-h-48 grid-cols-[repeat(auto-fill,minmax(7rem,1fr))] gap-x-3 overflow-y-auto tabular-nums text-foreground-muted">
                  {show.done.map((n) => <li key={n}><span className="text-foreground">{n}</span> · {show.lengths[n] ? clock(show.lengths[n]!) : "no length"}</li>)}
                </ul>
              )}
              {doneLength(show).unknown > 0 && <p className="text-foreground-muted">{doneLength(show).unknown} done without a length, not in the total.</p>}
              {show.missing.length > 0 && <p className="text-foreground-muted">No record: {episodeRanges(show.missing)}</p>}
            </div>
          </td>
        </tr>
      )}
    </>
  );
}

/** Show by show: how many episodes are done, flagged or running, and why the flagged ones were. */
export function EpisodeList({ workspaceId }: { workspaceId: string | null }) {
  const [report, setReport] = useState<SubtitleReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const load = useCallback(async () => {
    if (!workspaceId) return;
    setLoading(true);
    setError(null);
    try {
      setReport(await getSubtitleReport(workspaceId));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't load the list.");
    } finally {
      setLoading(false);
    }
  }, [workspaceId]);
  useEffect(() => {
    setReport(null);   // never show another workspace's list while this one loads
    void load();
  }, [load]);

  const total = (f: (s: SubtitleReportShow) => number) => report?.shows.reduce((t, s) => t + f(s), 0) ?? 0;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-foreground-muted">{report ? `As of ${new Date(report.at).toLocaleString()}` : " "}</p>
        <div className="flex gap-2">
          <button type="button" className={BUTTON} onClick={() => void load()} disabled={loading}>
            <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} /> Refresh
          </button>
          <button type="button" className={BUTTON} onClick={() => report && download(report)} disabled={!report?.shows.length}>
            <Download className="h-4 w-4" /> Download sheet
          </button>
        </div>
      </div>
      {error && <p className="text-sm text-red-600">{error}</p>}
      {report && report.repeats.length > 0 && (
        <div role="status" className="rounded-theme border border-amber-500/50 bg-amber-500/10 px-3 py-2.5 text-sm text-foreground">
          <p className="font-semibold">Possible same video</p>
          {report.repeats.map((r) => (
            <p key={`${r.a}|${r.b}|${r.others[0]}`} className="mt-1 break-words">
              <span className="font-medium">{r.a}</span> EP {episodeRanges(r.episodes)} and <span className="font-medium">{r.b}</span> EP {episodeRanges(r.others)}
              <span className="text-foreground-muted"> ({r.episodes.length} episodes, {clock(r.seconds)})</span>
            </p>
          ))}
          <p className="mt-1.5 text-xs text-foreground-muted">Only the lengths are compared. Play one pair to be sure.</p>
        </div>
      )}
      {!report ? (
        !error && <div className="h-24 animate-pulse rounded-theme bg-surface-muted" />
      ) : report.shows.length === 0 ? (
        <EmptyState icon={<ListChecks className="h-8 w-8" />} title="No episodes yet" description="Start a job and its episodes are listed here." />
      ) : (
        <div className="overflow-x-auto rounded-theme border border-border px-3">
          <table className="w-full min-w-[520px] text-sm">
            <thead>
              <tr className="text-xs uppercase tracking-wide text-foreground-muted">
                <th className="py-2 text-left font-semibold">Show</th>
                <th className="w-20 py-2 text-right font-semibold">Done</th>
                <th className="w-28 py-2 text-right font-semibold">Duration</th>
                <th className="w-24 py-2 text-right font-semibold">Flagged</th>
                <th className="w-20 py-2 text-right font-semibold">Running</th>
              </tr>
            </thead>
            <tbody>
              {report.shows.map((s) => <ShowRows key={s.name} show={s} />)}
              <tr className="border-t border-border font-semibold">
                <td className="py-2.5">Total</td>
                <td className="py-2.5 text-right tabular-nums">{total((s) => s.done.length)}</td>
                <td className="py-2.5 text-right tabular-nums">{clock(total((s) => doneLength(s).seconds))}</td>
                <td className="py-2.5 text-right tabular-nums">{total((s) => s.problems.length)}</td>
                <td className="py-2.5 text-right tabular-nums">{total((s) => s.running.length)}</td>
              </tr>
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
