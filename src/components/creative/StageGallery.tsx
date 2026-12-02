"use client";

import { useEffect, useState } from "react";
import { Archive, Layers, LayoutGrid, LayoutList, MoreVertical, Pencil, Play, Settings2, Upload } from "lucide-react";
import { cn } from "@/lib/utils/cn";
import { Stage } from "@/types/stage.types";
import { AssetStatus, ProjectFile } from "@/types/file.types";
import { useDismissableMenu } from "@/hooks/useDismissableMenu";
import { useFeatureAccess } from "@/hooks/useFeatureAccess";
import { FileTypeIcon } from "@/components/files/FileTypeIcon";
import { AssetStatusBadge } from "./AssetStatusBadge";
import { AssetWorkflowChip, NewCommentMark } from "./AssetWorkflowChip";
import type { AssetStatusOption } from "@/types/settings.types";
import { VideoFrame } from "./VideoFrame";
import { formatBytes } from "@/lib/utils/fileFormat";
import { timeAgo } from "@/lib/utils/date";

/** Everything a stage tile/row shows, computed from the project's real files (nothing here is stored separately). */
export interface StageSummary {
  stage: Stage;
  /** The newest asset in the stage that has a picture (image, or a video's captured frame) — the tile's cover. Null when none has one yet. */
  cover: ProjectFile | null;
  assetCount: number;
  versionCount: number;
  sizeBytes: number;
  lastUpdate: string | null;
  /** One status for the whole stage: changes requested > in review > approved (all assets) > draft; null when the stage is empty. */
  status: AssetStatus | null;
  /** The stage's workflow Status (the review workspace's dropdown, which also mirrors the task / board column) — preferred over `status` when set. */
  workflow: AssetStatusOption | null;
  /** Unread "new comment" alerts about any video in this stage, for the signed-in person. */
  newComments: number;
}

export type StageViewMode = "grid" | "list";
export type StageProp = "status" | "assets" | "versions" | "lastUpdate" | "size" | "description";

const PROPS: { key: StageProp; label: string }[] = [
  { key: "status", label: "Status" },
  { key: "assets", label: "Assets" },
  { key: "versions", label: "Versions" },
  { key: "lastUpdate", label: "Last update" },
  { key: "size", label: "Size" },
  { key: "description", label: "Description" },
];
const DEFAULT_PROPS: StageProp[] = ["status", "assets", "lastUpdate"];
const STORAGE_KEY = "feedo.stageView.v1";

/** The person's chosen layout + properties, remembered in this browser only (a convenience — everything works without it). */
export function useStageViewPrefs() {
  const [viewMode, setViewMode] = useState<StageViewMode>("grid");
  const [props, setProps] = useState<StageProp[]>(DEFAULT_PROPS);

  useEffect(() => {
    try {
      const saved = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "null") as { viewMode?: string; props?: string[] } | null;
      if (saved?.viewMode === "grid" || saved?.viewMode === "list") setViewMode(saved.viewMode);
      if (Array.isArray(saved?.props)) setProps(PROPS.map((p) => p.key).filter((k) => saved!.props!.includes(k)));
    } catch {
      // storage unavailable or corrupt: keep the defaults
    }
  }, []);

  const save = (next: { viewMode: StageViewMode; props: StageProp[] }) => {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // not remembered this time — fine
    }
  };

  return {
    viewMode,
    props,
    setViewMode: (m: StageViewMode) => { setViewMode(m); save({ viewMode: m, props }); },
    toggleProp: (k: StageProp) => {
      const next = props.includes(k) ? props.filter((p) => p !== k) : PROPS.map((p) => p.key).filter((p) => p === k || props.includes(p));
      setProps(next);
      save({ viewMode, props: next });
    },
  };
}

interface GalleryProps {
  summaries: StageSummary[];
  activeStageId: string | null;
  viewMode: StageViewMode;
  props: StageProp[];
  onViewMode: (m: StageViewMode) => void;
  onToggleProp: (k: StageProp) => void;
  /** Click / double-click on a stage: opens its video (one asset) or its assets + upload area (none or several). */
  onOpen: (stageId: string) => void;
  /** Menu: open the stage's upload area and assets panel. */
  onManage: (stageId: string) => void;
  onRename: (stageId: string, name: string) => void;
  onArchive: (stage: Stage) => void;
}

/** The stage list of the Creative Workspace: cover-picture tiles (Grid) or compact rows (List), with a settings popover for the layout and what each shows. */
export function StageGallery({ summaries, activeStageId, viewMode, props, onViewMode, onToggleProp, onOpen, onManage, onRename, onArchive }: GalleryProps) {
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-foreground-muted">Stages</h3>
        <ViewSettings viewMode={viewMode} props={props} onViewMode={onViewMode} onToggleProp={onToggleProp} />
      </div>

      {viewMode === "grid" ? (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
          {summaries.map((s) => (
            <StageTile key={s.stage.id} summary={s} props={props} isActive={activeStageId === s.stage.id} onOpen={onOpen} onManage={onManage} onRename={onRename} onArchive={onArchive} />
          ))}
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {summaries.map((s) => (
            <StageRow key={s.stage.id} summary={s} props={props} isActive={activeStageId === s.stage.id} onOpen={onOpen} onManage={onManage} onRename={onRename} onArchive={onArchive} />
          ))}
        </div>
      )}
    </div>
  );
}

function ViewSettings({ viewMode, props, onViewMode, onToggleProp }: Pick<GalleryProps, "viewMode" | "props" | "onViewMode" | "onToggleProp">) {
  const [open, setOpen] = useState(false);
  const ref = useDismissableMenu<HTMLDivElement>(open, () => setOpen(false));
  return (
    <div ref={ref} className="relative">
      <button
        onClick={() => setOpen((v) => !v)}
        aria-label="View settings"
        aria-expanded={open}
        className={cn("flex h-8 w-8 items-center justify-center rounded-theme border border-border text-foreground-muted hover:bg-surface-muted", open && "bg-surface-muted text-foreground")}
      >
        <Settings2 className="h-4 w-4" />
      </button>
      {open && (
        <div className="absolute right-0 top-full z-30 mt-2 w-72 rounded-theme border border-border bg-surface p-3 shadow-soft-lg">
          <p className="mb-2 text-xs font-medium text-foreground-muted">View by</p>
          <div className="grid grid-cols-2 gap-1 rounded-theme bg-surface-muted p-1">
            {([["grid", "Grid", LayoutGrid], ["list", "List", LayoutList]] as const).map(([key, label, Icon]) => (
              <button
                key={key}
                onClick={() => onViewMode(key)}
                className={cn("flex items-center justify-center gap-1.5 rounded-theme py-1.5 text-sm", viewMode === key ? "bg-surface font-medium text-foreground shadow-soft" : "text-foreground-muted hover:text-foreground")}
              >
                <Icon className="h-4 w-4" /> {label}
              </button>
            ))}
          </div>
          <p className="mb-2 mt-4 text-xs font-medium text-foreground-muted">Display properties</p>
          <div className="flex flex-wrap gap-1.5">
            {PROPS.map((p) => (
              <button
                key={p.key}
                onClick={() => onToggleProp(p.key)}
                aria-pressed={props.includes(p.key)}
                className={cn("rounded-theme border px-2.5 py-1 text-xs", props.includes(p.key) ? "border-primary/40 bg-primary/10 font-medium text-primary" : "border-border text-foreground-muted hover:bg-surface-muted")}
              >
                {p.label}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

interface ItemProps {
  summary: StageSummary;
  props: StageProp[];
  isActive: boolean;
  onOpen: (stageId: string) => void;
  onManage: (stageId: string) => void;
  onRename: (stageId: string, name: string) => void;
  onArchive: (stage: Stage) => void;
}

/** A stage's cover: its newest picture (a video shows its captured frame with a play mark), else an icon. */
function Cover({ cover, className, iconClass, newComments = 0 }: { cover: ProjectFile | null; className?: string; iconClass?: string; newComments?: number }) {
  return (
    <div className={cn("relative flex items-center justify-center overflow-hidden bg-surface-muted text-foreground-muted", className)}>
      {cover?.thumbnailUrl ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={cover.thumbnailUrl} alt="" loading="lazy" className="h-full w-full object-cover" />
      ) : cover ? (
        <FileTypeIcon contentType={cover.contentType} className={iconClass ?? "h-8 w-8"} />
      ) : (
        <Layers className={iconClass ?? "h-8 w-8"} />
      )}
      {cover?.assetType === "video" && !cover.thumbnailUrl && <VideoFrame file={cover} />}
      {newComments > 0 && <NewCommentMark count={newComments} className="absolute left-1.5 top-1.5 z-10" />}
      {cover?.assetType === "video" && (
        <span className="absolute bottom-1.5 left-1.5 flex h-5 w-5 items-center justify-center rounded-full bg-black/60 text-white">
          <Play className="h-2.5 w-2.5" fill="currentColor" />
        </span>
      )}
    </div>
  );
}

function StatusCell({ summary }: { summary: StageSummary }) {
  if (summary.workflow) return <AssetWorkflowChip status={summary.workflow} />;
  return summary.status ? <AssetStatusBadge status={summary.status} /> : <span className="text-xs text-foreground-muted">No assets</span>;
}

function propValue(key: StageProp, s: StageSummary): string {
  switch (key) {
    case "assets": return `${s.assetCount} asset${s.assetCount === 1 ? "" : "s"}`;
    case "versions": return `${s.versionCount} version${s.versionCount === 1 ? "" : "s"}`;
    case "lastUpdate": return s.lastUpdate ? timeAgo(s.lastUpdate) : "—";
    case "size": return s.sizeBytes ? formatBytes(s.sizeBytes) : "—";
    default: return "";
  }
}

const PROP_LABEL: Record<StageProp, string> = { status: "Status", assets: "Assets", versions: "Versions", lastUpdate: "Updated", size: "Size", description: "Description" };

function StageName({ summary, onRename, isRenaming, stopRenaming }: { summary: StageSummary; onRename: ItemProps["onRename"]; isRenaming: boolean; stopRenaming: () => void }) {
  const [draft, setDraft] = useState(summary.stage.name);
  useEffect(() => { if (isRenaming) setDraft(summary.stage.name); }, [isRenaming, summary.stage.name]);
  if (!isRenaming) return <p className="truncate text-sm font-semibold text-foreground">{summary.stage.name}</p>;
  const submit = () => {
    const t = draft.trim();
    if (t && t !== summary.stage.name) onRename(summary.stage.id, t);
    stopRenaming();
  };
  return (
    <input
      autoFocus
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => { if (e.key === "Enter") submit(); if (e.key === "Escape") stopRenaming(); }}
      onBlur={submit}
      className="h-6 w-full rounded border border-primary bg-surface px-1 text-sm font-semibold text-foreground outline-none"
    />
  );
}

function StageMenu({ summary, onStartRename, onArchive, onManage, className, onCover }: { summary: StageSummary; onStartRename: () => void; onArchive: ItemProps["onArchive"]; onManage: () => void; className?: string; /** The trigger sits on a cover picture (light-on-dark) instead of the plain row background. */ onCover?: boolean }) {
  const { can } = useFeatureAccess();
  const canRename = can("stages.edit");
  const canArchive = can("stages.delete");
  const [open, setOpen] = useState(false);
  const ref = useDismissableMenu<HTMLDivElement>(open, () => setOpen(false));
  return (
    <div ref={ref} className={cn("relative", className)}>
      <button
        onClick={(e) => { e.stopPropagation(); setOpen((v) => !v); }}
        className={cn("rounded-theme p-1", onCover ? "bg-black/40 text-white hover:bg-black/60" : "text-foreground-muted hover:bg-surface-muted")}
        aria-label="Stage options"
      >
        <MoreVertical className="h-3.5 w-3.5" />
      </button>
      {open && (
        <div className="absolute right-0 top-full z-30 mt-1 w-44 rounded-theme border border-border bg-surface py-1 shadow-soft-lg">
          <button onClick={(e) => { e.stopPropagation(); setOpen(false); onManage(); }} className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-foreground hover:bg-surface-muted">
            <Upload className="h-3.5 w-3.5" /> Upload &amp; assets
          </button>
          {canRename && (
            <button onClick={(e) => { e.stopPropagation(); setOpen(false); onStartRename(); }} className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-foreground hover:bg-surface-muted">
              <Pencil className="h-3.5 w-3.5" /> Rename
            </button>
          )}
          {canArchive && (
            <button onClick={(e) => { e.stopPropagation(); setOpen(false); onArchive(summary.stage); }} className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-foreground-muted hover:bg-error/10 hover:text-error">
              <Archive className="h-3.5 w-3.5" /> Archive
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function StageTile({ summary, props, isActive, onOpen, onManage, onRename, onArchive }: ItemProps) {
  const [renaming, setRenaming] = useState(false);
  const shown = props.filter((p) => p !== "status" && p !== "description");
  return (
    <div className={cn("relative flex flex-col rounded-theme border bg-surface transition-all hover:-translate-y-0.5 hover:shadow-soft", isActive ? "border-primary ring-1 ring-primary/40 shadow-soft" : "border-border")}>
      <button onClick={() => onOpen(summary.stage.id)} className="flex flex-1 flex-col text-left" title={summary.assetCount === 1 ? "Open this video" : "Open this stage"}>
        <Cover cover={summary.cover} className="aspect-video w-full rounded-t-theme" newComments={summary.newComments} />
        <div className="flex flex-1 flex-col gap-2 p-3">
          <StageName summary={summary} onRename={onRename} isRenaming={renaming} stopRenaming={() => setRenaming(false)} />
          {props.includes("description") && <p className="line-clamp-2 text-xs text-foreground-muted">{summary.stage.description || "No description"}</p>}
          {props.includes("status") && <div><StatusCell summary={summary} /></div>}
          {shown.length > 0 && (
            <dl className="mt-auto flex flex-col gap-1 text-xs">
              {shown.map((p) => (
                <div key={p} className="flex items-center justify-between gap-2">
                  <dt className="text-foreground-muted">{PROP_LABEL[p]}</dt>
                  <dd className="text-foreground">{propValue(p, summary)}</dd>
                </div>
              ))}
            </dl>
          )}
        </div>
      </button>
      <StageMenu summary={summary} onStartRename={() => setRenaming(true)} onArchive={onArchive} onManage={() => onManage(summary.stage.id)} className="absolute right-1.5 top-1.5" onCover />
    </div>
  );
}

function StageRow({ summary, props, isActive, onOpen, onManage, onRename, onArchive }: ItemProps) {
  const [renaming, setRenaming] = useState(false);
  const cols = props.filter((p) => p !== "description");
  return (
    <div className={cn("flex items-center gap-1 rounded-theme border bg-surface pr-1.5 transition-colors hover:bg-surface-muted/60", isActive ? "border-primary ring-1 ring-primary/40" : "border-border")}>
      <button onClick={() => onOpen(summary.stage.id)} className="flex min-w-0 flex-1 items-center gap-3 px-3 py-2 text-left" title={summary.assetCount === 1 ? "Open this video" : "Open this stage"}>
        <Cover cover={summary.cover} className="h-11 w-16 shrink-0 rounded-theme" iconClass="h-5 w-5" newComments={0} />
        <div className="min-w-0 flex-1">
          <StageName summary={summary} onRename={onRename} isRenaming={renaming} stopRenaming={() => setRenaming(false)} />
          {props.includes("description") && <p className="truncate text-xs text-foreground-muted">{summary.stage.description || "No description"}</p>}
        </div>
        <NewCommentMark count={summary.newComments} className="shrink-0" />
        <div className="hidden shrink-0 items-center gap-5 text-xs text-foreground-muted md:flex">
          {cols.map((p) => (
            <span key={p} className={cn(p === "status" ? "w-32" : "w-20", "truncate text-foreground")}>
              {p === "status" ? <StatusCell summary={summary} /> : propValue(p, summary)}
            </span>
          ))}
        </div>
      </button>
      <StageMenu summary={summary} onStartRename={() => setRenaming(true)} onArchive={onArchive} onManage={() => onManage(summary.stage.id)} />
    </div>
  );
}
