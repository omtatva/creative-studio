"use client";

import { useState } from "react";
import { Card, CardHeader, CardTitle } from "@/components/ui/Card";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { ToggleSwitch } from "@/components/ui/ToggleSwitch";
import { cn } from "@/lib/utils/cn";
import { SUBTITLE_MODES, SUBTITLE_STYLES, type SubtitleMode, type SubtitleStyle } from "@/types/subtitle.types";
import type { NewSubtitleJob } from "@/services/subtitleService";

const LOOK_SAMPLE: Record<SubtitleStyle, string> = {
  yellow: "text-[#ffe600] [text-shadow:0_0_2px_#000,0_0_2px_#000,0_0_3px_#000]",
  solid: "bg-white text-black px-1",
  house: "bg-white/60 text-black px-1",
};

const label = "mb-1 block text-xs font-medium text-foreground-muted";

/** Starts a job: which show (Drive folder + tracker sheet), which episodes, and what to make. The server checks everything again. */
export function NewJobForm({ onCreate, isCreating, workerConfigured }: { onCreate: (job: Omit<NewSubtitleJob, "workspaceId">) => Promise<string | null>; isCreating: boolean; workerConfigured: boolean }) {
  const [showName, setShowName] = useState("");
  const [sheetUrl, setSheetUrl] = useState("");
  const [folderUrl, setFolderUrl] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [mode, setMode] = useState<SubtitleMode>("burn");
  const [style, setStyle] = useState<SubtitleStyle>("yellow");
  const [parallel, setParallel] = useState(10);
  const [alsoSrt, setAlsoSrt] = useState(true);
  const [redo, setRedo] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const a = Number(from), b = Number(to);
    if (!Number.isInteger(a) || !Number.isInteger(b)) return setError("Enter the first and last episode number.");
    setError(null);
    const err = await onCreate({ showName, sheetUrl, folderUrl, mode, style, episodeFrom: a, episodeTo: b, parallel, alsoSrt, redo });
    if (err) setError(err);
  }

  return (
    <Card className="shadow-[0_6px_0_rgb(var(--color-border)),0_18px_24px_-18px_rgb(var(--color-primary)/0.55)]">
      <CardHeader>
        <CardTitle>New job</CardTitle>
      </CardHeader>
      <form onSubmit={submit} className="flex flex-col gap-5">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label className={label}>Show name</label>
            <Input value={showName} onChange={(e) => setShowName(e.target.value)} placeholder="Heir in Hiding" required />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className={label}>First episode</label>
              <Input inputMode="numeric" value={from} onChange={(e) => setFrom(e.target.value.replace(/\D/g, ""))} placeholder="121" required />
            </div>
            <div>
              <label className={label}>Last episode</label>
              <Input inputMode="numeric" value={to} onChange={(e) => setTo(e.target.value.replace(/\D/g, ""))} placeholder="160" required />
            </div>
          </div>
          <div>
            <label className={label}>Script sheet link <span className="font-normal">(Show Name, Episode, Script Link)</span></label>
            <Input value={sheetUrl} onChange={(e) => setSheetUrl(e.target.value)} placeholder="https://docs.google.com/spreadsheets/d/…" required />
          </div>
          <div>
            <label className={label}>Drive folder with the videos</label>
            <Input value={folderUrl} onChange={(e) => setFolderUrl(e.target.value)} placeholder="https://drive.google.com/drive/folders/…" required />
          </div>
        </div>

        <div>
          <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-foreground-muted">What to make</p>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            {SUBTITLE_MODES.map((m) => (
              <button type="button" key={m.key} onClick={() => setMode(m.key)} aria-pressed={mode === m.key}
                className={cn("rounded-theme border p-3 text-left transition-all", mode === m.key ? "-translate-y-0.5 border-primary bg-primary/5 shadow-[0_4px_0_rgb(var(--color-primary)/0.3)]" : "border-border hover:-translate-y-0.5 hover:bg-surface-muted")}>
                <span className="block text-sm font-medium text-foreground">{m.label}</span>
                <span className="block text-xs text-foreground-muted">{m.hint}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-[1.4fr_1fr] sm:items-end">
          {mode === "burn" && (
            <div>
              <p className={label}>Look</p>
              <div className="grid grid-cols-3 gap-2">
                {SUBTITLE_STYLES.map((s) => (
                  <button type="button" key={s.key} onClick={() => setStyle(s.key)} aria-pressed={style === s.key} title={s.label}
                    className={cn("rounded-theme border p-1.5 text-left transition-colors", style === s.key ? "border-primary bg-primary/5" : "border-border hover:bg-surface-muted")}>
                    <span className="flex h-10 items-end justify-center rounded-md bg-gradient-to-br from-slate-600 to-amber-700/70 pb-1">
                      <span className={cn("text-[10px] font-semibold", LOOK_SAMPLE[s.key])}>at the foot of her bed</span>
                    </span>
                    <span className="mt-1 block text-[11px] text-foreground-muted">{s.key === "yellow" ? "Yellow" : s.key === "solid" ? "White box" : "One line"}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
          <div>
            <label className={label}>At the same time: {parallel} episode{parallel === 1 ? "" : "s"}</label>
            <input type="range" min={1} max={20} value={parallel} onChange={(e) => setParallel(Number(e.target.value))} className="w-full accent-[rgb(var(--color-primary))]" />
          </div>
        </div>

        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-6">
          {mode === "burn" && <ToggleSwitch checked={alsoSrt} onChange={setAlsoSrt} label="Also upload the .srt file" />}
          <ToggleSwitch checked={redo} onChange={setRedo} label="Redo episodes that already have a final" description="Off: a finished final is never overwritten." />
        </div>

        {!workerConfigured && <p className="rounded-theme bg-warning/10 px-3 py-2 text-xs text-warning">The subtitle worker isn&apos;t set up on this server yet. A job is saved and waits until it is.</p>}
        {error && <p role="alert" className="text-xs text-error">{error}</p>}
        <div className="flex justify-end">
          <Button type="submit" isLoading={isCreating} className="shadow-[0_4px_0_rgb(var(--color-primary)/0.45)]">Start job</Button>
        </div>
      </form>
    </Card>
  );
}
