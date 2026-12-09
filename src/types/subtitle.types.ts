import type { ID } from "./common.types";
import type { TaskActor } from "./task.types";

/** What a subtitle job makes for each episode: just the .srt, just a 1080x1080 copy, or the 1080x1080 copy with the subtitles burned in. */
export type SubtitleMode = "srt" | "resize" | "burn";
export type SubtitleStyle = "yellow" | "solid" | "house";

export const SUBTITLE_MODES: { key: SubtitleMode; label: string; hint: string }[] = [
  { key: "srt", label: "SRT only", hint: "Only the .srt file. The video is not touched." },
  { key: "resize", label: "Resize to 1080", hint: "A 1080x1080 copy, no subtitles." },
  { key: "burn", label: "Resize + subtitles", hint: "A 1080x1080 copy with the subtitles burned in." },
];
export const SUBTITLE_STYLES: { key: SubtitleStyle; label: string }[] = [
  { key: "yellow", label: "Yellow text, dark outline" },
  { key: "solid", label: "Black text on a white box" },
  { key: "house", label: "One line on a see-through box" },
];

export type SubtitleJobStatus = "queued" | "running" | "done" | "cancelled" | "failed";
/** waiting: has a video, not started · no_video: nothing to process yet · running · ok: delivered · flagged: a check failed (reason shown) · failed: the worker could not finish · cancelled */
export type SubtitleEpisodeStatus = "waiting" | "no_video" | "running" | "ok" | "flagged" | "failed" | "cancelled";

export interface SubtitleCounts {
  total: number;
  waiting: number;
  no_video: number;
  running: number;
  ok: number;
  flagged: number;
  failed: number;
  cancelled: number;
}

export interface SubtitleJob {
  id: ID;
  workspaceId: ID;
  createdBy: TaskActor;
  createdAt: string;
  updatedAt: string;
  showName: string;
  sheetId: string;
  folderId: string;
  mode: SubtitleMode;
  style: SubtitleStyle;
  /** Either a range of episode numbers or an explicit list. */
  episodeFrom: number | null;
  episodeTo: number | null;
  episodes: number[] | null;
  /** How many episodes may be processed at the same time (1-20). */
  parallel: number;
  /** Also upload the .srt next to the video (mode burn). */
  alsoSrt: boolean;
  /** Redo episodes that already have a final. Off by default: a finished final is never overwritten. */
  redo: boolean;
  status: SubtitleJobStatus;
  counts: SubtitleCounts;
  /** A short, user-safe note (e.g. why the job has not started). */
  message: string | null;
}

export interface SubtitleOutput {
  kind: "video" | "srt" | "draft_srt";
  name: string;
  driveFileId: string | null;
  bytes: number | null;
}

export interface SubtitleEpisode {
  id: ID;
  jobId: ID;
  workspaceId: ID;
  episode: number;
  name: string;
  status: SubtitleEpisodeStatus;
  attempts: number;
  reasons: string[];
  matchPct: number | null;
  outputs: SubtitleOutput[];
  seconds: number | null;
  timings: Record<string, number> | null;
  updatedAt: string;
}
