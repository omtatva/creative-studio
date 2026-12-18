import type { SubtitleEpisodeStatus, SubtitleJob } from "@/types/subtitle.types";
import type { NewSubtitleJob } from "@/services/subtitleService";

/** The episodes a "Check Drive again" looks at: the ones without a final (flagged, failed, or no video when the job ran). */
export const UNFINISHED: SubtitleEpisodeStatus[] = ["flagged", "failed", "no_video"];

/** The same job again for those episodes, without the form. null when the job's save folder can't be sent again (made before "upload link + folder name"). */
export function rerunInput(job: SubtitleJob, episodes: number[]): Omit<NewSubtitleJob, "workspaceId"> | null {
  if ((job.mode !== "show" && job.mode !== "upscale_show") || job.saveTo?.project || !episodes.length || !job.finalDir || !job.nameFormat) return null;
  const base = {
    ...(job.saveTo ? { saveUrl: `https://drive.google.com/drive/folders/${job.saveTo.folderId}`, saveDir: job.saveTo.dir } : {}),
    showName: job.showName,
    sheetUrl: `https://docs.google.com/spreadsheets/d/${job.sheetId}/edit`,
    folderUrl: `https://drive.google.com/drive/folders/${job.folderId}`,
    mode: job.mode, style: job.style, episodes, parallel: job.parallel, alsoSrt: job.alsoSrt, redo: false, saveStyle: false, crop16x9: job.crop16x9 === true,
  };
  if (job.mode === "show") return { ...base, finalDir: job.finalDir, nameFormat: job.nameFormat, kbps: job.kbps ?? 1800 };
  return job.upscaleDir ? { ...base, upscaleDir: job.upscaleDir, upscaleSrtDir: job.finalDir, upscaleNameFormat: job.nameFormat } : null;
}

const showKey = (name: string) => name.trim().replace(/\s+/g, " ").toLowerCase();
export const isLive = (job: SubtitleJob) => job.status === "queued" || job.status === "running";
/** The other jobs that could be working on the same episodes right now. */
export const liveJobsOfShow = (jobs: SubtitleJob[], show: string) => jobs.filter((j) => isLive(j) && showKey(j.showName) === showKey(show));

/** Leaves out the episodes a running job still has in hand, so nothing is ever made twice at once. A job that hasn't listed its episodes yet holds all it asked for. */
export function freeEpisodes(wanted: number[], live: { job: SubtitleJob; episodes: { episode: number; status: SubtitleEpisodeStatus }[] }[]): number[] {
  return wanted.filter((n) => !live.some(({ job, episodes }) => episodes.length
    ? episodes.some((e) => e.episode === n && (e.status === "waiting" || e.status === "running"))
    : job.episodes ? job.episodes.includes(n) : n >= (job.episodeFrom ?? 0) && n <= (job.episodeTo ?? -1)));
}
