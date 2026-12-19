import { getCurrentUser } from "@/lib/firebase/auth";
import type { SubtitleEpisode, SubtitleJob, SubtitleMode, SubtitlePreview, SubtitleReport, SubtitleShow, SubtitleStyle } from "@/types/subtitle.types";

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
  /** A range, or (episodes) a list of episode numbers: send one of the two. */
  episodeFrom?: number;
  episodeTo?: number;
  episodes?: number[];
  parallel: number;
  alsoSrt: boolean;
  redo: boolean;
  /** Mode "show" only. */
  finalDir?: string;
  nameFormat?: string;
  kbps?: number;
  crop16x9?: boolean;
  /** Make the chosen look the show's default. */
  saveStyle?: boolean;
  /** Modes "show" and "upscale_show": save the finished files (not into the finals folder) into <saveUrl>/<saveDir>: the upload link and the folder name. */
  saveUrl?: string;
  saveDir?: string;
  /** Modes "upscale" and "upscale_show". */
  upscaleDir?: string;
  upscaleSrtDir?: string;
  upscaleNameFormat?: string;
}

export interface NewSubtitlePreview {
  workspaceId: string;
  showName: string;
  sheetUrl: string;
  folderUrl: string;
  episodeFrom: number;
  episodeTo: number;
  finalDir: string;
  nameFormat: string;
  kbps: number;
  crop16x9: boolean;
  /** Upscale preview (GPU worker): adds a before | after image. */
  upscale?: boolean;
  upscaleDir?: string;
  upscaleSrtDir?: string;
  upscaleNameFormat?: string;
}

export const listSubtitleJobs = (workspaceId: string) => call<{ jobs: SubtitleJob[]; shows: SubtitleShow[]; workerConfigured: boolean; upscaleConfigured?: boolean }>(`/api/subtitles/jobs?workspaceId=${encodeURIComponent(workspaceId)}`);
export const createSubtitleJob = (job: NewSubtitleJob) => call<{ job: SubtitleJob; started: boolean }>("/api/subtitles/jobs", { method: "POST", body: JSON.stringify(job) });
export const getSubtitleReport = (workspaceId: string) => call<SubtitleReport>(`/api/subtitles/report?workspaceId=${encodeURIComponent(workspaceId)}`);
export const getSubtitleJob = (jobId: string)=> call<{ job: SubtitleJob; episodes: SubtitleEpisode[] }>(`/api/subtitles/jobs/${encodeURIComponent(jobId)}`);
export const cancelSubtitleJob = (jobId: string) => call<{ job: SubtitleJob }>(`/api/subtitles/jobs/${encodeURIComponent(jobId)}`, { method: "POST", body: JSON.stringify({ action: "cancel" }) });
export const createSubtitlePreview = (p: NewSubtitlePreview) => call<{ preview: SubtitlePreview }>("/api/subtitles/previews", { method: "POST", body: JSON.stringify(p) });
export const getSubtitleProof = (jobId: string, episodeId: string) => call<{ image: string }>(`/api/subtitles/jobs/${encodeURIComponent(jobId)}?proof=${encodeURIComponent(episodeId)}`);
export const getSubtitlePreview = (previewId: string) => call<{ preview: SubtitlePreview }>(`/api/subtitles/previews/${encodeURIComponent(previewId)}`);

/** The person's own Google Drive connection (read only), used by the jobs they start. */
export const getDriveConnection = () => call<{ connected: boolean; email: string | null }>("/api/auth/google/drive");
export const disconnectDrive = async () => { await call("/api/auth/google/drive", { method: "DELETE" }); };
/** Sends the browser to Google's consent screen; Google brings it back to /subtitles. */
export const connectDrive = async () => { window.location.href = (await call<{ authUrl: string }>("/api/auth/google?purpose=drive")).authUrl; };
