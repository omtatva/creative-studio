import type { ID } from "./common.types";
import type { TaskActor } from "./task.types";

/**
 * What a subtitle job makes for each episode:
 *  - show:   the SRT run as the client set it up: subtitles burned at 1080x1080 in the show's look, into the show's own finals folder and file names
 *  - resize: a 1080x1080 copy, no subtitles
 *  - burn:   a 1080x1080 copy with subtitles, generic "Finals" folder and "EP 7" names
 *  - srt:    the .srt file only (older jobs; no longer offered)
 *  - upscale:      the client's UpscaleKit run without subtitles: AI-enhanced 1080x1080 (about 480 MB, under 500 MB, original audio) in "Upscaled"
 *  - upscale_show: the same plus the subtitled copy and the .srt in "Upscaled + SRT" (GPU worker)
 * resize and burn are no longer offered (Upscale replaced them); old jobs keep showing.
 */
export type SubtitleMode = "show" | "resize" | "burn" | "srt" | "upscale" | "upscale_show";
export const UPSCALE_MODES: SubtitleMode[] = ["upscale", "upscale_show"];
export const isUpscaleMode = (m: SubtitleMode) => m === "upscale" || m === "upscale_show";
export type SubtitleStyle = "yellow" | "solid" | "house";

/** The choices offered when starting a job. */
export const SUBTITLE_MODES: { key: SubtitleMode; label: string; hint: string }[] = [
  { key: "show", label: "SRT", hint: "Subtitled 1080x1080 video in the show's style." },
  // "Upscale" alone is not offered any more (2026-12-11): Upscale + SRT already delivers the clean upscaled video too. Old jobs still show.
  { key: "upscale_show", label: "Upscale + SRT", hint: "Two folders: the upscaled video without subtitles, and the upscaled video with subtitles + the .srt." },
];
export const SUBTITLE_MODE_LABEL: Record<SubtitleMode, string> = {
  show: "SRT", resize: "Resize to 1080", burn: "Resize + subtitles", srt: "SRT file only", upscale: "Upscale", upscale_show: "Upscale + SRT",
};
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

/** Per-show folders and file naming of the upscale modes (the kit's "Upscaled", "Upscaled + SRT" and "Ep_7"). */
export interface SubtitleUpscaleSettings {
  upscaleDir: string;
  upscaleSrtDir: string;
  upscaleNameFormat: string;
}

export const UPSCALE_DEFAULTS: SubtitleUpscaleSettings = { upscaleDir: "Upscaled", upscaleSrtDir: "Upscaled + SRT", upscaleNameFormat: "Ep_{ep}" };

/** Save the finished files in <folder>/<project>/<dir> (the Studio drive: Shows/<project>/<dir>) instead of the show's finals folder. The project folder must exist. */
export interface SubtitleSaveTo {
  folderId: string;
  /** A folder level between folderId and dir that older jobs had; "" = dir is made directly in folderId. */
  project: string;
  dir: string;
}

export interface SubtitleShow extends SubtitleShowSettings, Partial<SubtitleUpscaleSettings> {
  id: ID;
  workspaceId: ID;
  name: string;
  /** The show's default look, once someone chose to save one. */
  style: SubtitleStyle | null;
  sheetId: string | null;
  folderId: string | null;
  saveTo?: SubtitleSaveTo | null;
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
  /** The looks, and with an upscale preview also "upscale": the centre of the frame before | after the AI enhance. */
  images: Partial<Record<SubtitleStyle | "upscale", string>> | null;
  error: string | null;
}

export type SubtitleJobStatus = "queued" | "running" | "done" | "cancelled" | "failed";
/** waiting: has a video, not started · no_video: nothing to process yet · running · ok: delivered · flagged: a check failed (reason shown) · failed: the worker could not finish · cancelled */
export type SubtitleEpisodeStatus = "waiting" | "no_video" | "running" | "ok" | "flagged" | "failed" | "cancelled";

/** The episode list: every episode once per show, across all of the workspace's jobs. */
export interface SubtitleReportShow {
  name: string;
  done: number[];
  /** Video length in seconds of each done episode that has one. */
  lengths: Record<number, number>;
  running: number[];
  problems: { episode: number; status: "flagged" | "failed" | "no_video"; reason: string; at: string }[];
  /** Numbers between the show's first and last episode that no job has a result for. */
  missing: number[];
}

/** Episodes that look like one video: `episodes` of show `a` against `others` (in the same order) of show `b`. */
export interface SubtitleRepeat {
  a: string;
  b: string;
  episodes: number[];
  others: number[];
  /** Length of these episodes together, counted once. */
  seconds: number;
}

export interface SubtitleReport {
  at: string;
  shows: SubtitleReportShow[];
  repeats: SubtitleRepeat[];
}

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
  /** Upscale + SRT: the folder of the clean upscaled video (finalDir is then the subtitled one's). */
  upscaleDir?: string | null;
  saveTo?: SubtitleSaveTo | null;
}

/** The kit's verdict on an upscale episode: GREEN deliver · AMBER delivered, no script (names may be misspelled) · RED not delivered. */
export type SubtitleGrade = "GREEN" | "AMBER" | "RED";

export interface SubtitleOutput {
  kind: "video" | "srt" | "draft_srt";
  /** Upscale + SRT: which folder it went to ("upscaled" = the clean video). */
  folder?: "upscaled" | "final";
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
  /** Upscale modes only. */
  grade?: SubtitleGrade | null;
  warnings?: string[];
  /** A subtitle proof sheet was made (8 frames with the line that should be on each); fetched separately. */
  hasProof?: boolean;
}
