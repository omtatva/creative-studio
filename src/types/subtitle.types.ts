import type { ID } from "./common.types";
import type { TaskActor } from "./task.types";

/**
 * What a subtitle job makes for each episode:
 *  - show:   the SRT run as the client set it up: subtitles burned at 1080x1080 in the show's look, into the show's own finals folder and file names
 *  - resize: a 1080x1080 copy, no subtitles
 *  - burn:   a 1080x1080 copy with subtitles, generic "Finals" folder and "EP 7" names
 *  - srt:    the .srt file only (older jobs; no longer offered)
 */
export type SubtitleMode = "show" | "resize" | "burn" | "srt";
export type SubtitleStyle = "yellow" | "solid" | "house";

/** The choices offered when starting a job. */
export const SUBTITLE_MODES: { key: SubtitleMode; label: string; hint: string }[] = [
  { key: "show", label: "SRT", hint: "Subtitled 1080x1080 video in the show's style, in the show's finals folder." },
  { key: "resize", label: "Resize to 1080", hint: "A 1080x1080 copy, no subtitles." },
  { key: "burn", label: "Resize + subtitles", hint: "A 1080x1080 copy with the subtitles burned in." },
];
export const SUBTITLE_MODE_LABEL: Record<SubtitleMode, string> = { show: "SRT", resize: "Resize to 1080", burn: "Resize + subtitles", srt: "SRT file only" };
export const SUBTITLE_STYLES: { key: SubtitleStyle; label: string; name: string }[] = [
  { key: "yellow", label: "Yellow text, dark outline", name: "Yellow" },
  { key: "solid", label: "Black text on a white box", name: "Solid" },
  { key: "house", label: "One line on a see-through box", name: "House" },
];

/** Per-show delivery settings, saved the first time a show is run (mode "show") and filled in for it afterwards. */
export interface SubtitleShowSettings {
  /** Finals folder inside the show folder; "Final Video/SRT" is a folder inside a folder. */
  finalDir: string;
  /** File name of a final: {ep} = episode number, {ep:02d} pads it to 2 digits. */
  nameFormat: string;
  /** Video bitrate of the finals (kbps). */
  kbps: number;
  /** Cut 16:9 videos to their centre square instead of flagging them. */
  crop16x9: boolean;
}

export interface SubtitleShow extends SubtitleShowSettings {
  id: ID;
  workspaceId: ID;
  name: string;
  /** The show's default look, once someone chose to save one. */
  style: SubtitleStyle | null;
  sheetId: string | null;
  folderId: string | null;
  updatedAt: string;
}

export type SubtitlePreviewStatus = "running" | "ready" | "failed";

/** One frame of a real episode with each look drawn on it, made by the worker before a run. Images are small JPEGs (data URLs). */
export interface SubtitlePreview {
  id: ID;
  workspaceId: ID;
  showName: string;
  status: SubtitlePreviewStatus;
  createdAt: string;
  episode: number | null;
  videoName: string | null;
  line: string | null;
  images: Partial<Record<SubtitleStyle, string>> | null;
  error: string | null;
}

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
  /** Also upload the .srt next to the video (modes show and burn). */
  alsoSrt: boolean;
  /** Redo episodes that already have a final. Off by default: a finished final is never overwritten. */
  redo: boolean;
  status: SubtitleJobStatus;
  counts: SubtitleCounts;
  /** A short, user-safe note (e.g. why the job has not started). */
  message: string | null;
  /** Show settings (mode "show"); null for the other modes, which use "Finals" and "EP {ep}". */
  finalDir?: string | null;
  nameFormat?: string | null;
  kbps?: number | null;
  crop16x9?: boolean;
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
