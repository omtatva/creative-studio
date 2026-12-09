import { getCurrentUser } from "@/lib/firebase/auth";
import type { SubtitleEpisode, SubtitleJob, SubtitleMode, SubtitleStyle } from "@/types/subtitle.types";

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const user = getCurrentUser();
  if (!user) throw new Error("You must be signed in.");
  const token = await user.getIdToken();
  const res = await fetch(path, { ...init, headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, ...(init?.headers ?? {}) } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(typeof data?.error === "string" ? data.error : "Something went wrong. Try again.");
  return data as T;
}

export interface NewSubtitleJob {
  workspaceId: string;
  showName: string;
  sheetUrl: string;
  folderUrl: string;
  mode: SubtitleMode;
  style: SubtitleStyle;
  episodeFrom: number;
  episodeTo: number;
  parallel: number;
  alsoSrt: boolean;
  redo: boolean;
}

export const listSubtitleJobs = (workspaceId: string) => call<{ jobs: SubtitleJob[]; workerConfigured: boolean }>(`/api/subtitles/jobs?workspaceId=${encodeURIComponent(workspaceId)}`);
export const createSubtitleJob = (job: NewSubtitleJob) => call<{ job: SubtitleJob; started: boolean }>("/api/subtitles/jobs", { method: "POST", body: JSON.stringify(job) });
export const getSubtitleJob = (jobId: string) => call<{ job: SubtitleJob; episodes: SubtitleEpisode[] }>(`/api/subtitles/jobs/${encodeURIComponent(jobId)}`);
export const cancelSubtitleJob = (jobId: string) => call<{ job: SubtitleJob }>(`/api/subtitles/jobs/${encodeURIComponent(jobId)}`, { method: "POST", body: JSON.stringify({ action: "cancel" }) });
