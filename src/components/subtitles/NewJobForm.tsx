"use client";

import { useEffect, useRef, useState } from "react";
import { FileVideo, ImageIcon, RefreshCw, Settings2, Sparkles, Volume2 } from "lucide-react";
import { Card, CardHeader, CardTitle } from "@/components/ui/Card";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { ToggleSwitch } from "@/components/ui/ToggleSwitch";
import { DriveConnection } from "@/components/subtitles/DriveConnection";
import { cn } from "@/lib/utils/cn";
import { formatEpisodeList, parseEpisodeList } from "@/lib/utils/episodeList";
import { SUBTITLE_MODES, SUBTITLE_STYLES, UPSCALE_DEFAULTS, isUpscaleMode, type SubtitleJob, type SubtitleMode, type SubtitlePreview, type SubtitleShow, type SubtitleStyle } from "@/types/subtitle.types";
import { createSubtitlePreview, getSubtitlePreview, type NewSubtitleJob } from "@/services/subtitleService";

const LOOK_SAMPLE: Record<SubtitleStyle, string> = {
  yellow: "text-[#fae007] [text-shadow:0_0_2px_#000,0_0_2px_#000,0_0_3px_#000]",
  solid: "bg-white text-black px-1",
  house: "bg-white/50 text-black px-1",
};

const label = "mb-1 block text-xs font-medium text-foreground-muted";
const NAME_FORMAT_RE = /^[^{}/\\]*\{ep(?::0[1-4]d)?\}[^{}/\\]*$/;
const DEFAULTS = { finalDir: "Final with SRT", nameFormat: "EP {ep}", kbps: "1800", crop16x9: false };
const keyOf = (name: string) => name.trim().replace(/\s+/g, " ").toLowerCase();
/** An earlier job to run again: the form is filled from it. `episodes` empty = everything it asked for; `elsewhere` = its folder could not be written to. */
export interface JobRetry { nonce: number; job: SubtitleJob; episodes: number[]; elsewhere: boolean }
const MAX_PARALLEL = 20;
const MAX_UPSCALE_PARALLEL = 5;

/** "Ep {ep:02d}" -> "Ep 07" (what the worker will name episode 7). */
function exampleName(fmt: string, n = 7): string | null {
  if (!NAME_FORMAT_RE.test(fmt)) return null;
  return fmt.replace(/\{ep(?::0([1-4])d)?\}/, (_m, pad?: string) => (pad ? String(n).padStart(Number(pad), "0") : String(n)));
}

/**
 * Starts a job: which show (Drive folder + script sheet), which episodes, and what to make. "SRT" is the client's SRT run: the show's own
 * finals folder, file names and look, with a preview of the looks on a real frame first. "Upscale" and "Upscale + SRT" are the client's UpscaleKit
 * run on the GPU worker: the AI-enhanced video into "Upscaled", and with subtitles also the subtitled copy and the .srt into "Upscaled + SRT".
 * The server checks everything again.
 */
export function NewJobForm({ workspaceId, shows, onCreate, isCreating, workerConfigured, upscaleConfigured, retry }: {
  workspaceId: string | null;
  shows: SubtitleShow[];
  onCreate: (job: Omit<NewSubtitleJob, "workspaceId">) => Promise<string | null>;
  isCreating: boolean;
  workerConfigured: boolean;
  upscaleConfigured: boolean;
  retry?: JobRetry | null;
}) {
  const [showName, setShowName] = useState("");
  const [sheetUrl, setSheetUrl] = useState("");
  const [folderUrl, setFolderUrl] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [pick, setPick] = useState(false);   // false: first..last episode; true: a typed list like "3, 7, 12-14"
  const [list, setList] = useState("");
  const [mode, setMode] = useState<SubtitleMode>("show");
  const [style, setStyle] = useState<SubtitleStyle>("yellow");
  const [finalDir, setFinalDir] = useState(DEFAULTS.finalDir);
  const [nameFormat, setNameFormat] = useState(DEFAULTS.nameFormat);
  const [kbps, setKbps] = useState(DEFAULTS.kbps);
  const [crop16x9, setCrop16x9] = useState(DEFAULTS.crop16x9);
  const [upscaleDir, setUpscaleDir] = useState(UPSCALE_DEFAULTS.upscaleDir);
  const [upscaleSrtDir, setUpscaleSrtDir] = useState(UPSCALE_DEFAULTS.upscaleSrtDir);
  const [upscaleNameFormat, setUpscaleNameFormat] = useState(UPSCALE_DEFAULTS.upscaleNameFormat);
  const [saveStyle, setSaveStyle] = useState(true);
  const [saveChoice, setSaveElsewhere] = useState<boolean | null>(null);   // null: not touched, the default below applies
  const [saveUrl, setSaveUrl] = useState("");
  const [saveProject, setSaveProject] = useState("");
  const [saveDir, setSaveDir] = useState("SRT");
  const [parallel, setParallel] = useState(5);
  const [alsoSrt, setAlsoSrt] = useState(false);
  const [redo, setRedo] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<SubtitlePreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const filledFor = useRef<string | null>(null);

  const saved = shows.find((s) => keyOf(s.name) === keyOf(showName)) ?? null;

  // A saved show fills in its own settings (once per show name typed), and its saved look when it has one.
  useEffect(() => {
    if (!saved || filledFor.current === saved.id) return;
    filledFor.current = saved.id;
    setFinalDir(saved.finalDir);
    setNameFormat(saved.nameFormat);
    setKbps(String(saved.kbps));
    setCrop16x9(saved.crop16x9);
    if (saved.upscaleDir) setUpscaleDir(saved.upscaleDir);
    if (saved.upscaleSrtDir) setUpscaleSrtDir(saved.upscaleSrtDir);
    if (saved.upscaleNameFormat) setUpscaleNameFormat(saved.upscaleNameFormat);
    if (saved.style) setStyle(saved.style);
    setSaveElsewhere(null);
    setSaveProject(saved.saveTo?.project ?? "");
    if (saved.saveTo) {
      setSaveUrl(`https://drive.google.com/drive/folders/${saved.saveTo.folderId}`);
      setSaveDir(saved.saveTo.dir);
    }
    if (saved.sheetId) setSheetUrl((cur) => cur || `https://docs.google.com/spreadsheets/d/${saved.sheetId}/edit`);
    if (saved.folderId) setFolderUrl((cur) => cur || `https://drive.google.com/drive/folders/${saved.folderId}`);
  }, [saved]);

  // The destination folder (Studio "Shows") is the same for every show. Once the workspace has used it, it is on by default, except
  // for a show that was last run with it off.
  const lastSaveTo = shows.filter((s) => s.saveTo).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]?.saveTo;
  const saveElsewhere = saveChoice ?? (saved?.saveTo !== null && !!(saved?.saveTo ?? lastSaveTo));
  useEffect(() => {
    if (!saveElsewhere || saveUrl || !lastSaveTo) return;
    setSaveUrl(`https://drive.google.com/drive/folders/${lastSaveTo.folderId}`);
    setSaveDir(lastSaveTo.dir);
  }, [saveElsewhere, saveUrl, lastSaveTo]);

  useEffect(() => {
    if (!retry) return;
    const { job, episodes, elsewhere } = retry;
    filledFor.current = shows.find((s) => keyOf(s.name) === keyOf(job.showName))?.id ?? null;   // the job's settings, not the show's saved ones
    setShowName(job.showName);
    setSheetUrl(`https://docs.google.com/spreadsheets/d/${job.sheetId}/edit`);
    setFolderUrl(`https://drive.google.com/drive/folders/${job.folderId}`);
    const listed = episodes.length ? episodes : job.episodes;
    setPick(!!listed);
    setList(listed ? formatEpisodeList(listed) : "");
    setFrom(String(job.episodeFrom ?? ""));
    setTo(String(job.episodeTo ?? ""));
    setMode(job.mode);
    setStyle(job.style);
    if (job.mode === "show") {
      if (job.finalDir) setFinalDir(job.finalDir);
      if (job.nameFormat) setNameFormat(job.nameFormat);
    } else {
      if (job.finalDir) setUpscaleSrtDir(job.finalDir);
      if (job.upscaleDir) setUpscaleDir(job.upscaleDir);
      if (job.nameFormat) setUpscaleNameFormat(job.nameFormat);
    }
    if (job.kbps) setKbps(String(job.kbps));
    setCrop16x9(job.crop16x9 === true);
    setAlsoSrt(job.alsoSrt);
    setRedo(false);
    setSaveElsewhere(job.saveTo || elsewhere ? true : null);
    if (job.saveTo) {
      setSaveUrl(`https://drive.google.com/drive/folders/${job.saveTo.folderId}`);
      setSaveProject(job.saveTo.project);
      setSaveDir(job.saveTo.dir);
    }
    setError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per press of Retry
  }, [retry?.nonce]);

  const upscale = isUpscaleMode(mode);
  const maxParallel = upscale ? MAX_UPSCALE_PARALLEL : MAX_PARALLEL;

  // Upscale + SRT uses the client kit's look (House) unless the show has its own saved look; a preview is per kind of run.
  useEffect(() => {
    if (mode === "upscale_show" && !saved?.style) setStyle("house");
    setParallel((p) => Math.min(p, maxParallel));
  }, [mode, saved?.style, maxParallel]);
  useEffect(() => setPreview(null), [upscale]);

  // Poll the preview while the worker makes it.
  useEffect(() => {
    if (!preview || preview.status !== "running") return;
    const id = setInterval(async () => {
      try {
        setPreview((await getSubtitlePreview(preview.id)).preview);
      } catch {
        // the next poll tries again
      }
    }, 4000);
    return () => clearInterval(id);
  }, [preview]);

  const picked = pick ? parseEpisodeList(list) : null;
  const listError = picked && !picked.ok && list.trim() !== "" ? picked.error : null;
  const listNote = listError ?? (picked?.ok ? `${picked.episodes.length} episode${picked.episodes.length === 1 ? "" : "s"}: ${formatEpisodeList(picked.episodes)}` : "Only the ones you type: 3, 7, 12-14");
  /** Which episodes were asked for: a range, or a list (the first listed episode stands in for the range of a preview). */
  const chosen = (): { episodeFrom: number; episodeTo: number; episodes?: number[] } | null => {
    if (picked) return picked.ok ? { episodeFrom: picked.episodes[0]!, episodeTo: picked.episodes[0]!, episodes: picked.episodes } : null;
    const a = Number(from), b = Number(to);
    return from && to && Number.isInteger(a) && Number.isInteger(b) ? { episodeFrom: a, episodeTo: b } : null;
  };

  async function makePreview() {
    const r = chosen();
    if (!workspaceId) return setPreviewError("Choose a workspace first.");
    if (!showName.trim() || !sheetUrl.trim() || !folderUrl.trim() || !r) return setPreviewError("Fill in the show, the episodes and both links first.");
    setPreviewError(null);
    try {
      const res = await createSubtitlePreview({
        workspaceId, showName, sheetUrl, folderUrl, episodeFrom: r.episodeFrom, episodeTo: r.episodeTo, finalDir, nameFormat, kbps: Number(kbps), crop16x9,
        ...(upscale ? { upscale: true, upscaleDir, upscaleSrtDir, upscaleNameFormat } : {}),
      });
      setPreview(res.preview);
    } catch (err) {
      setPreviewError(err instanceof Error ? err.message : "Couldn't start the preview.");
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const r = chosen();
    if (!r) return setError(picked && !picked.ok ? picked.error : "Enter the first and last episode number.");
    if (mode === "show" && !exampleName(nameFormat)) return setError("The file name needs exactly one {ep} (or {ep:02d}), for example: EP {ep}.");
    if (upscale && !exampleName(upscaleNameFormat)) return setError("The file name needs exactly one {ep} (or {ep:02d}), for example: Ep_{ep}.");
    if (mode === "upscale_show" && keyOf(upscaleDir) === keyOf(upscaleSrtDir)) return setError("The two folders must be different: both videos have the same file name.");
    setError(null);
    if (saveElsewhere && (mode === "show" || mode === "upscale_show") && (!saveUrl.trim() || !saveDir.trim())) return setError("Fill in the other folder's link and the new folder's name, or switch that option off.");
    const elsewhere = saveElsewhere ? { saveUrl, saveProject, saveDir } : {};
    const base = { ...elsewhere, showName, sheetUrl, folderUrl, mode, style, ...(r.episodes ? { episodes: r.episodes } : { episodeFrom: r.episodeFrom, episodeTo: r.episodeTo }), parallel: upscale ? MAX_UPSCALE_PARALLEL : parallel, alsoSrt, redo };
    const err = await onCreate(
      mode === "show" ? { ...base, finalDir, nameFormat, kbps: Number(kbps), crop16x9, saveStyle }
        : upscale ? { ...base, alsoSrt: mode === "upscale_show", upscaleDir, upscaleSrtDir, upscaleNameFormat, crop16x9, saveStyle }
        : base,
    );
    if (err) setError(err);
  }

  const example = exampleName(nameFormat);
  const upExample = exampleName(upscaleNameFormat);
  const burned = mode === "show" || mode === "burn" || mode === "upscale_show";
  const canPreview = mode === "show" || upscale;
  const savedLook = saved?.style && mode !== "upscale" ? ` · saved for this show: ${SUBTITLE_STYLES.find((s) => s.key === saved.style)?.name}` : "";
  const beforeAfter = upscale && preview?.status === "ready" ? preview.images?.upscale : undefined;

  return (
    <Card className="shadow-[0_6px_0_rgb(var(--color-border)),0_18px_24px_-18px_rgb(var(--color-primary)/0.55)]">
      <CardHeader>
        <CardTitle>New job</CardTitle>
      </CardHeader>
      <form onSubmit={submit} className="flex flex-col gap-5">
        {retry && <p role="status" className="rounded-theme bg-primary/10 px-3 py-2 text-xs text-foreground">Filled from the earlier job of {retry.job.showName}. Check the folders, then press Start job.</p>}
        <div>
          <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-foreground-muted">What to make</p>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {SUBTITLE_MODES.map((m) => (
              <button type="button" key={m.key} onClick={() => setMode(m.key)} aria-pressed={mode === m.key}
                className={cn("rounded-theme border p-3 text-left transition-all", mode === m.key ? "-translate-y-0.5 border-primary bg-primary/5 shadow-[0_4px_0_rgb(var(--color-primary)/0.3)]" : "border-border hover:-translate-y-0.5 hover:bg-surface-muted")}>
                <span className="block text-sm font-medium text-foreground">{m.label}</span>
                <span className="block text-xs text-foreground-muted">{m.hint}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label className={label} htmlFor="sub-show">Show name</label>
            <Input id="sub-show" list="sub-shows" value={showName} onChange={(e) => { setShowName(e.target.value); filledFor.current = null; }} placeholder="Heir in Hiding" required />
            <datalist id="sub-shows">{shows.map((s) => <option key={s.id} value={s.name} />)}</datalist>
          </div>
          <div>
            {pick ? (
              <div>
                <label className={label} htmlFor="sub-list">Episodes</label>
                <Input id="sub-list" value={list} onChange={(e) => setList(e.target.value.replace(/[^0-9,;\s\-\u2013\u2014toTO]/g, ""))} placeholder="3, 7, 12-14" aria-invalid={listError !== null} required />
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className={label} htmlFor="sub-from">First episode</label>
                  <Input id="sub-from" inputMode="numeric" value={from} onChange={(e) => setFrom(e.target.value.replace(/\D/g, ""))} placeholder="121" required />
                </div>
                <div>
                  <label className={label} htmlFor="sub-to">Last episode</label>
                  <Input id="sub-to" inputMode="numeric" value={to} onChange={(e) => setTo(e.target.value.replace(/\D/g, ""))} placeholder="160" required />
                </div>
              </div>
            )}
            <p className={cn("mt-1 text-[11px]", listError ? "text-error" : "text-foreground-muted")}>
              {pick ? <>{listNote}{" · "}</> : null}
              <button type="button" onClick={() => setPick((v) => !v)} className="font-medium text-primary hover:underline">
                {pick ? "Use first to last instead" : "Pick specific episodes instead"}
              </button>
            </p>
          </div>
        </div>

        {mode === "show" && (
          <div className="rounded-theme bg-surface-muted p-3">
            <p className="flex items-center gap-1.5 text-sm font-medium text-foreground"><Settings2 className="h-4 w-4" /> Show settings</p>
            <p className="mb-3 text-xs text-foreground-muted">
              {saved ? "Saved for this show and filled in. Changes are saved when the job starts." : "New show: fill these in once. They're saved for next time when the job starts."}
            </p>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className={label} htmlFor="sub-final">Finals folder name</label>
                <Input id="sub-final" value={finalDir} onChange={(e) => setFinalDir(e.target.value)} placeholder="Final with SRT" required />
                <p className="mt-1 text-[11px] text-foreground-muted">{saveElsewhere ? "Not used: the files go to the other Drive folder below." : "Inside the show folder. A folder in a folder: Final Video/SRT"}</p>
              </div>
              <div>
                <label className={label} htmlFor="sub-name">File name</label>
                <Input id="sub-name" value={nameFormat} onChange={(e) => setNameFormat(e.target.value)} placeholder="EP {ep}" required />
                <p className={cn("mt-1 text-[11px]", example ? "text-foreground-muted" : "text-error")}>
                  {example ? `Example: ${example}.mp4  ({ep:02d} gives ${exampleName("{ep:02d}")})` : "Needs exactly one {ep} or {ep:02d}."}
                </p>
              </div>
              <div>
                <label className={label} htmlFor="sub-kbps">Video bitrate (kbps)</label>
                <Input id="sub-kbps" inputMode="numeric" value={kbps} onChange={(e) => setKbps(e.target.value.replace(/\D/g, ""))} placeholder="1800" />
              </div>
              <div className="flex items-end pb-1">
                <ToggleSwitch checked={crop16x9} onChange={setCrop16x9} label="Centre-crop 16:9 videos to square" description="Off: a 16:9 video is flagged instead." />
              </div>
            </div>
          </div>
        )}

        {upscale && (
          <div className="rounded-theme bg-surface-muted p-3">
            <p className="flex items-center gap-1.5 text-sm font-medium text-foreground"><Settings2 className="h-4 w-4" /> Show settings</p>
            <p className="mb-3 text-xs text-foreground-muted">
              {saved?.upscaleDir ? "Saved for this show and filled in. Changes are saved when the job starts." : "Fill these in once. They're saved for this show when the job starts."}
            </p>
            <div className={cn("grid grid-cols-1 gap-3", mode === "upscale_show" ? "sm:grid-cols-3" : "sm:grid-cols-2")}>
              <div>
                <label className={label} htmlFor="sub-updir">Upscaled folder</label>
                <Input id="sub-updir" value={upscaleDir} onChange={(e) => setUpscaleDir(e.target.value)} placeholder="Upscaled" required />
              </div>
              {mode === "upscale_show" && (
                <div>
                  <label className={label} htmlFor="sub-upsrt">Upscaled + SRT folder</label>
                  <Input id="sub-upsrt" value={upscaleSrtDir} onChange={(e) => setUpscaleSrtDir(e.target.value)} placeholder="Upscaled + SRT" required />
                </div>
              )}
              <div>
                <label className={label} htmlFor="sub-upname">File name</label>
                <Input id="sub-upname" value={upscaleNameFormat} onChange={(e) => setUpscaleNameFormat(e.target.value)} placeholder="Ep_{ep}" required />
                <p className={cn("mt-1 text-[11px]", upExample ? "text-foreground-muted" : "text-error")}>
                  {upExample ? `Example: ${upExample}.mp4${mode === "upscale_show" ? `, ${upExample}.srt` : ""}` : "Needs exactly one {ep} or {ep:02d}."}
                </p>
              </div>
            </div>
            <p className="mt-1 text-[11px] text-foreground-muted">{saveElsewhere && mode === "upscale_show" ? "The Upscaled folder is made inside the project folder of the other Drive folder below; Upscaled + SRT is not used." : "Folders are inside the show folder."}</p>
            <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-xs text-foreground-muted">
              <span className="inline-flex items-center gap-1"><Sparkles className="h-3.5 w-3.5" /> AI enhance: Vmake-like, the same for every episode</span>
              <span className="inline-flex items-center gap-1"><FileVideo className="h-3.5 w-3.5" /> 1080x1080, about 480 MB (under 500 MB)</span>
              <span className="inline-flex items-center gap-1"><Volume2 className="h-3.5 w-3.5" /> The original audio</span>
            </div>
          </div>
        )}

        <DriveConnection />

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label className={label} htmlFor="sub-sheet">Script sheet link <span className="font-normal">(Show Name, Episode, Script Link)</span></label>
            <Input id="sub-sheet" value={sheetUrl} onChange={(e) => setSheetUrl(e.target.value)} placeholder="https://docs.google.com/spreadsheets/d/…" required />
          </div>
          <div>
            <label className={label} htmlFor="sub-folder">Drive folder of the show</label>
            <Input id="sub-folder" value={folderUrl} onChange={(e) => setFolderUrl(e.target.value)} placeholder="https://drive.google.com/drive/folders/…" required />
          </div>
        </div>

        {(mode === "show" || mode === "upscale_show") && (
          <div className="rounded-theme bg-surface-muted p-3">
            <ToggleSwitch checked={saveElsewhere} onChange={setSaveElsewhere} label="Save the finished files in another Drive folder instead" description="Everything goes only there, not into the show folder. For example the Studio drive: Shows / project / your folder." />
            {saveElsewhere && (
              <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="sm:col-span-2">
                  <label className={label} htmlFor="sub-saveurl">Shows folder link</label>
                  <Input id="sub-saveurl" value={saveUrl} onChange={(e) => setSaveUrl(e.target.value)} placeholder="https://drive.google.com/drive/folders/…" required />
                </div>
                <div>
                  <label className={label} htmlFor="sub-saveproject">Project folder name</label>
                  <Input id="sub-saveproject" value={saveProject} onChange={(e) => setSaveProject(e.target.value)} placeholder={showName || "Same as the show name"} />
                  <p className="mt-1 text-[11px] text-foreground-muted">Empty = the show name. Made if it isn&apos;t there, so check the spelling.</p>
                </div>
                <div>
                  <label className={label} htmlFor="sub-savedir">New folder inside the project</label>
                  <Input id="sub-savedir" value={saveDir} onChange={(e) => setSaveDir(e.target.value)} placeholder="SRT" required />
                  <p className="mt-1 text-[11px] text-foreground-muted">Made if it isn&apos;t there.</p>
                </div>
                <p className="text-[11px] text-foreground-muted sm:col-span-2">
                  Files go only to: Shows / {saveProject.trim() || showName.trim() || "project"} / {saveDir.trim() || "folder"}. Share that Shows folder with feedo-subtitle-worker@creative-studio-176c0.iam.gserviceaccount.com (Content manager).
                </p>
              </div>
            )}
          </div>
        )}

        {(burned || upscale) && (
          <div>
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs font-medium text-foreground-muted">
                {burned ? "Look" : "AI enhance"}{preview?.status === "ready" && preview.episode ? `: preview on a real frame of EP ${preview.episode}` : ""}
                {mode !== "upscale" ? savedLook : ""}
              </p>
              {canPreview && (
                <Button type="button" variant="outline" size="sm" onClick={() => void makePreview()} isLoading={preview?.status === "running"}>
                  {preview?.status === "ready" ? <RefreshCw className="mr-1.5 h-3.5 w-3.5" /> : <ImageIcon className="mr-1.5 h-3.5 w-3.5" />}
                  {preview?.status === "running" ? `Making preview (${upscale ? "2-6" : "1-3"} min)` : preview?.status === "ready" ? "Make again" : "Preview on a real frame"}
                </Button>
              )}
            </div>
            <div className={cn("grid gap-2", upscale && burned ? "grid-cols-2 sm:max-w-3xl sm:grid-cols-5" : upscale ? "max-w-md grid-cols-1" : "grid-cols-3 sm:max-w-xl")}>
              {upscale && (
                <div className={cn("rounded-theme border border-border p-1", burned && "col-span-2")}>
                  {beforeAfter ? (
                    // eslint-disable-next-line @next/next/no-img-element -- a small data URL made by the worker
                    <img src={beforeAfter} alt="The centre of a frame before and after the AI enhance" className="aspect-[2/1] w-full rounded-md object-cover" />
                  ) : (
                    <span className="flex aspect-[2/1] w-full items-center justify-center rounded-md bg-surface-muted text-[11px] text-foreground-muted">Before | after</span>
                  )}
                  <span className="mt-1 block text-center text-[11px] text-foreground-muted">Upscale: before | after</span>
                </div>
              )}
              {burned && SUBTITLE_STYLES.map((s) => {
                const img = canPreview && preview?.status === "ready" ? preview.images?.[s.key] : undefined;
                return (
                  <button type="button" key={s.key} onClick={() => setStyle(s.key)} aria-pressed={style === s.key} title={s.label}
                    className={cn("rounded-theme border-2 p-1 text-left transition-colors", style === s.key ? "border-primary bg-primary/5" : "border-transparent hover:bg-surface-muted")}>
                    {img ? (
                      // eslint-disable-next-line @next/next/no-img-element -- a small data URL made by the worker
                      <img src={img} alt={`${s.name} look on a frame of the episode`} className="aspect-square w-full rounded-md object-cover" />
                    ) : (
                      <span className="flex aspect-square w-full items-end justify-center rounded-md bg-gradient-to-br from-slate-600 to-amber-700/70 pb-3">
                        <span className={cn("font-[Poppins,sans-serif] text-[10px] font-bold", LOOK_SAMPLE[s.key])}>at the foot of her bed</span>
                      </span>
                    )}
                    <span className="mt-1 block text-center text-[11px] text-foreground-muted">{s.name}</span>
                  </button>
                );
              })}
            </div>
            {preview?.status === "failed" && <p role="alert" className="mt-2 text-xs text-error">{preview.error ?? "The preview couldn't be made."}</p>}
            {previewError && <p role="alert" className="mt-2 text-xs text-error">{previewError}</p>}
            {(mode === "show" || mode === "upscale_show") && (
              <div className="mt-2"><ToggleSwitch checked={saveStyle} onChange={setSaveStyle} label="Make this the show's default look" /></div>
            )}
          </div>
        )}

        <div className="flex flex-col gap-4 border-t border-border pt-4 sm:flex-row sm:items-center sm:gap-6">
          {upscale ? (
            <p className="text-sm text-foreground-muted sm:w-56">Up to {MAX_UPSCALE_PARALLEL} episodes at the same time (one GPU each).</p>
          ) : (
            <div className="sm:w-56">
              <label className={label} htmlFor="sub-par">At the same time: {parallel} episode{parallel === 1 ? "" : "s"}</label>
              <input id="sub-par" type="range" min={1} max={maxParallel} value={parallel} onChange={(e) => setParallel(Number(e.target.value))} className="w-full accent-[rgb(var(--color-primary))]" />
            </div>
          )}
          {burned && mode !== "upscale_show" && <ToggleSwitch checked={alsoSrt} onChange={setAlsoSrt} label="Also upload the .srt file" />}
          <ToggleSwitch checked={redo} onChange={setRedo} label="Redo episodes that already have a final" description="Off: a finished final is never overwritten." />
        </div>

        {upscale && !upscaleConfigured && <p className="rounded-theme bg-warning/10 px-3 py-2 text-xs text-warning">The upscale (GPU) worker isn&apos;t set up on this server yet. A job is saved and waits until it is.</p>}
        {!upscale && !workerConfigured && <p className="rounded-theme bg-warning/10 px-3 py-2 text-xs text-warning">The subtitle worker isn&apos;t set up on this server yet. A job is saved and waits until it is.</p>}
        {error && <p role="alert" className="text-xs text-error">{error}</p>}
        <div className="flex justify-end">
          <Button type="submit" isLoading={isCreating} className="shadow-[0_4px_0_rgb(var(--color-primary)/0.45)]">Start job</Button>
        </div>
      </form>
    </Card>
  );
}
