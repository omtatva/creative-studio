"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Clapperboard, FileStack, LayoutGrid, LayoutList, LayoutTemplate, Plus, Search, Upload } from "lucide-react";
import { Card } from "@/components/ui/Card";
import { Button } from "@/components/ui/Button";
import { EmptyState } from "@/components/ui/EmptyState";
import { ProjectStatusBadge } from "@/components/projects/ProjectStatusBadge";
import { AssetCard } from "./AssetCard";
import { AssetListRow } from "./AssetListRow";
import { StageGallery, useStageViewPrefs, type StageSummary } from "./StageGallery";
import { StageFormModal } from "./StageFormModal";
import { CreativeUploadZone } from "./CreativeUploadZone";
import { pickFilesWithHandles } from "@/lib/uploads/fileHandles";
import { UploadProgressList } from "./UploadProgressList";
import { useProjectUploads, useUploads } from "@/contexts/UploadContext";
import { ConfirmModal } from "@/components/shared/ConfirmModal";
import { useFiles } from "@/hooks/useFiles";
import { useStages } from "@/hooks/useStages";
import { useFileActions } from "@/hooks/useFileActions";
import * as fileService from "@/services/fileService";
import { useStageActions } from "@/hooks/useStageActions";
import { useAssetOptions } from "@/hooks/useAssetOptions";
import { useUnreadFileComments } from "@/hooks/useNotifications";
import { assetKeyOf } from "@/lib/taskFlow";
import { useProjectDetailsContext } from "@/contexts/ProjectDetailsContext";
import { useToast } from "@/hooks/useToast";
import { groupAssetVersions, type AssetGroup } from "@/lib/utils/assetVersions";
import { useFeatureAccess } from "@/hooks/useFeatureAccess";
import { useUploadLimit } from "@/hooks/useUploadLimit";
import { getUploadValidationError, ACCEPTED_FILE_INPUT } from "@/lib/constants/creativeFiles";
import { fileReviewRoute } from "@/lib/constants/routes";
import { cn } from "@/lib/utils/cn";
import { AssetStatus } from "@/types/file.types";
import { Stage } from "@/types/stage.types";
import type { ProjectFile } from "@/types/file.types";

type SortKey = "updated" | "name" | "size";
const STATUS_FILTERS: { key: AssetStatus | "all"; label: string }[] = [
  { key: "all", label: "All statuses" },
  { key: "none", label: "Draft" },
  { key: "pending_review", label: "In Review" },
  { key: "changes_requested", label: "Changes Requested" },
  { key: "approved", label: "Approved" },
  { key: "archived", label: "Archived" },
];

/**
 * Project → Creative Workspace. The primary place a team starts
 * creative work on a project — assets grouped by stage (like Krock),
 * with search/filter/sort/grid-list, real Firebase Storage uploads
 * with progress, and every downstream integration (Files, Reviews,
 * Comments, Tasks, Activity, Downloads) wired through the SAME
 * services those modules already use. Opening an asset navigates to
 * the full-screen Creative Review Workspace
 * (projects/[projectId]/workspace/[stageId]/files/[fileId]) instead
 * of a modal.
 */
export function CreativeWorkspaceTab({ projectId }: { projectId: string }) {
  const router = useRouter();
  const { project, options } = useProjectDetailsContext();
  const { files, isLoading: isLoadingFiles } = useFiles(projectId);
  const { stages, isLoading: isLoadingStages } = useStages(projectId);
  const fileActions = useFileActions();
  const maxFileBytes = useUploadLimit();
  const stageActions = useStageActions();
  const toast = useToast();
  const { can } = useFeatureAccess();
  const canUpload = can("files.upload");

  const [activeStageId, setActiveStageId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<AssetStatus | "all">("all");
  const [sortKey, setSortKey] = useState<SortKey>("updated");
  const [viewMode, setViewMode] = useState<"grid" | "list">("grid");
  const [isStageFormOpen, setIsStageFormOpen] = useState(false);
  const [isTemplateFormOpen, setIsTemplateFormOpen] = useState(false);
  // Uploads live in the app-level upload manager (not in this component), so the same rows are here again after navigating away and back.
  const uploadManager = useUploads();
  const projectUploads = useProjectUploads(project?.workspaceId, projectId);
  const [archiveTarget, setArchiveTarget] = useState<Stage | null>(null);
  // Deleting an UPLOADED asset (a wrong video, an accidental duplicate): every version of it, after confirmation.
  const [deleteAssetTarget, setDeleteAssetTarget] = useState<AssetGroup | null>(null);
  const [isDeletingAsset, setIsDeletingAsset] = useState(false);
  const [moveToStageId, setMoveToStageId] = useState<string>("");
  const uploadInputRef = useRef<HTMLInputElement>(null);
  const stagePanelRef = useRef<HTMLDivElement>(null);
  const migratedOrphansRef = useRef(false);

  // If the review workspace's "Back" button linked here with ?stage=, pre-select that stage's filter.
  useEffect(() => {
    const fromQuery = new URLSearchParams(window.location.search).get("stage");
    if (fromQuery) setActiveStageId(fromQuery);
  }, []);

  // One-time, idempotent cleanup for assets uploaded before every
  // upload was guaranteed a stage (see fileService.uploadProjectFile).
  // Silent by design (no popup) — the next time this project's
  // Creative Workspace loads, any stageId:null file is attached to
  // the project's existing/default stage using the exact same
  // real Firestore-write path (fileActions.assignToStage) a manual
  // "move to stage" action already uses, so it's subject to the same
  // security rules as everything else — nothing bypassed.
  useEffect(() => {
    if (migratedOrphansRef.current || isLoadingFiles || isLoadingStages) return;
    const orphaned = files.filter((f) => f.stageId === null);
    if (orphaned.length === 0) {
      migratedOrphansRef.current = true;
      return;
    }
    migratedOrphansRef.current = true;
    (async () => {
      let targetStageId = stages[0]?.id ?? null;
      if (!targetStageId) {
        targetStageId = await stageActions.create(projectId, {
          name: "General",
          description: "Default stage for uploads.",
          templateKey: null,
        });
      }
      if (!targetStageId) return;
      for (const file of orphaned) {
        await fileActions.assignToStage(file.id, targetStageId);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoadingFiles, isLoadingStages, files, stages, projectId]);

  // Opening a stage's panel (it sits below the stage list) brings it into view.
  useEffect(() => {
    if (!activeStageId) return;
    const id = requestAnimationFrame(() => stagePanelRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }));
    return () => cancelAnimationFrame(id);
  }, [activeStageId]);

  const groups = useMemo(() => groupAssetVersions(files), [files]);

  const filteredGroups = useMemo(() => {
    let result = groups;
    if (statusFilter !== "all") result = result.filter((g) => g.latest.reviewStatus === statusFilter);
    if (searchQuery.trim()) {
      const q = searchQuery.trim().toLowerCase();
      result = result.filter((g) => g.latest.fileName.toLowerCase().includes(q));
    }
    const sorted = [...result];
    if (sortKey === "name") sorted.sort((a, b) => a.latest.fileName.localeCompare(b.latest.fileName));
    else if (sortKey === "size") sorted.sort((a, b) => b.latest.sizeBytes - a.latest.sizeBytes);
    else sorted.sort((a, b) => (b.latest.createdAt > a.latest.createdAt ? 1 : -1));
    return sorted;
  }, [groups, statusFilter, searchQuery, sortKey]);

  const stageView = useStageViewPrefs();
  const { options: assetOptions } = useAssetOptions();
  const unreadComments = useUnreadFileComments();
  // The video's workflow Status as the review workspace shows it; "No Status" (never set) falls back to the review-outcome badge.
  const workflowFor = useCallback((f: ProjectFile) => {
    const s = assetOptions.statuses.find((o) => o.id === f.statusId);
    return s && assetKeyOf(assetOptions.statuses, s.id) !== "no_status" ? s : null;
  }, [assetOptions]);
  const newCommentsFor = useCallback((g: AssetGroup) => g.versions.reduce((n, v) => n + (unreadComments.get(v.id) ?? 0), 0), [unreadComments]);
  // One summary per stage from the project's real files: cover picture, counts, size, last update and one overall status.
  const stageSummaries = useMemo<StageSummary[]>(
    () =>
      stages.map((stage) => {
        const inStage = groups.filter((g) => g.latest.stageId === stage.id); // newest first
        const latest = inStage.map((g) => g.latest);
        const cover: ProjectFile | null = latest.find((f) => f.thumbnailUrl) ?? latest[0] ?? null;
        const live = latest.filter((f) => f.reviewStatus !== "archived");
        const status: AssetStatus | null = latest.length === 0 ? null
          : live.some((f) => f.reviewStatus === "changes_requested") ? "changes_requested"
          : live.some((f) => f.reviewStatus === "pending_review") ? "pending_review"
          : live.length > 0 && live.every((f) => f.reviewStatus === "approved") ? "approved"
          : "none";
        // The stage's workflow status: the most urgent among its videos (changes needed > in review > in progress > none > approved).
        const RANK: Record<string, number> = { needs_changes: 0, needs_review: 1, reviewing: 1, in_progress: 2, no_status: 3, approved: 4 };
        const rankOf = (f: ProjectFile) => RANK[assetKeyOf(assetOptions.statuses, f.statusId) ?? "no_status"] ?? 3;
        const urgent = [...live].sort((a, b) => rankOf(a) - rankOf(b))[0];
        return {
          stage,
          cover,
          workflow: urgent ? workflowFor(urgent) : null,
          newComments: inStage.reduce((n, g) => n + newCommentsFor(g), 0),
          assetCount: inStage.length,
          versionCount: inStage.reduce((n, g) => n + g.versions.length, 0),
          sizeBytes: inStage.reduce((n, g) => n + g.versions.reduce((m, v) => m + (v.sizeBytes || 0), 0), 0),
          lastUpdate: latest.reduce<string | null>((m, f) => (!m || f.createdAt > m ? (f.createdAt as unknown as string) : m), null),
          status,
        };
      }),
    [stages, groups, assetOptions, workflowFor, newCommentsFor]
  );
  const activeStage = stages.find((st) => st.id === activeStageId) ?? null;
  const stageGroups = activeStage ? filteredGroups.filter((g) => g.latest.stageId === activeStage.id) : [];

  const stageAssetCount = (stageId: string) => groups.filter((g) => g.latest.stageId === stageId).length;

  // Each stage is its own accordion row — clicking one expands its upload
  // zone + assets directly beneath it (see the render below), so the
  // expanded stage IS the upload target. There's no "All stages" view left
  // to pick an arbitrary destination from.
  const uploadTargetStageId = activeStageId;

  async function handleFiles(fileList: File[]) {
    if (!canUpload) {
      toast.error("Uploading files isn't enabled for your role. Contact your administrator.");
      return;
    }
    if (!uploadTargetStageId) {
      toast.error("Select a stage before uploading.");
      return;
    }
    // Uploading a single file is a "go work on this now" action, so it jumps
    // straight into the Creative Review Workspace once the upload finishes —
    // matching Krock's upload-then-edit flow. A multi-file drop stays on this
    // grid instead, since there's no single obvious file to jump into.
    const jumpToReviewOnSuccess = fileList.length === 1;

    if (!project) {
      toast.error("Project is still loading — try again in a moment.");
      return;
    }

    for (const file of fileList) {
      const validationError = getUploadValidationError(file, maxFileBytes);
      if (validationError) {
        toast.error(validationError);
        continue;
      }

      // Hand the file to the app-level upload manager and return immediately: it keeps uploading (and finalizes into THIS project's workspace)
      // even if you leave this page, and the row below / the navbar indicator show it.
      const stageId = uploadTargetStageId;
      const started = uploadManager.start({
        workspaceId: project.workspaceId,
        projectId,
        stageId,
        file,
        onSuccess: (fileId) => {
          // Only jump into the review workspace if the person is still on this project — never yank them off another page.
          if (jumpToReviewOnSuccess && window.location.pathname.startsWith(`/projects/${projectId}`)) {
            router.push(fileReviewRoute(projectId, stageId, fileId));
          }
        },
      });
      if (!started) toast.error("You must be signed in to upload.");
    }
  }

  async function confirmDeleteAsset() {
    if (!deleteAssetTarget) return;
    setIsDeletingAsset(true);
    let deleted = 0;
    try {
      // Newest first, so if one version is refused (e.g. a teammate uploaded it) the asset is left in a sensible state.
      for (const version of [...deleteAssetTarget.versions].sort((a, b) => (b.versionNumber ?? 1) - (a.versionNumber ?? 1))) {
        await fileService.deleteProjectFile(version.workspaceId, version.id);
        deleted++;
      }
      toast.success(deleted > 1 ? `Deleted "${deleteAssetTarget.latest.fileName}" and its ${deleted} versions` : `Deleted "${deleteAssetTarget.latest.fileName}"`);
      setDeleteAssetTarget(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't delete this file. Please try again.");
      if (deleted > 0) setDeleteAssetTarget(null);
    } finally {
      setIsDeletingAsset(false);
    }
  }

  function requestArchiveStage(stage: Stage) {
    if (stageAssetCount(stage.id) === 0) {
      void doArchiveStage(stage);
      return;
    }
    setMoveToStageId(stages.find((s) => s.id !== stage.id)?.id ?? "");
    setArchiveTarget(stage);
  }

  async function doArchiveStage(stage: Stage) {
    await stageActions.archive(stage.id);
    toast.success(`Archived "${stage.name}"`);
    if (activeStageId === stage.id) setActiveStageId(null);
  }

  async function confirmMoveThenArchive() {
    if (!archiveTarget) return;
    if (moveToStageId) {
      const assetsInStage = groups.filter((g) => g.latest.stageId === archiveTarget.id);
      for (const group of assetsInStage) {
        await fileActions.assignToStage(group.latest.id, moveToStageId);
      }
    }
    await doArchiveStage(archiveTarget);
    setArchiveTarget(null);
  }

  /** Click / double-click on a stage: a stage with exactly one video opens that video (where comments are added); otherwise its assets + upload area. */
  function handleStageClick(stageId: string) {
    const inStage = groups.filter((g) => g.latest.stageId === stageId);
    if (inStage.length === 1 && inStage[0]) openAsset(inStage[0]);
    else manageStage(stageId, true);
  }

  function manageStage(stageId: string, toggle = false) {
    setActiveStageId((cur) => (toggle && cur === stageId ? null : stageId));
  }

  function openAsset(group: AssetGroup) {
    router.push(fileReviewRoute(projectId, group.latest.stageId ?? "none", group.latest.id));
  }

  const status = options.statuses.find((s) => s.id === project?.statusId);

  return (
    <div className="flex flex-col gap-5">
      <Card>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-theme bg-primary/10 text-primary">
              <Clapperboard className="h-5 w-5" />
            </div>
            <div>
              <h2 className="text-base font-semibold text-foreground">{project?.name} — Creative Workspace</h2>
              <div className="mt-0.5 flex items-center gap-2">
                <ProjectStatusBadge status={status} />
                <span className="text-xs text-foreground-muted">{groups.length} asset{groups.length === 1 ? "" : "s"} · {stages.length} stage{stages.length === 1 ? "" : "s"}</span>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {can("stages.create") && (
              <>
                <Button size="sm" variant="outline" onClick={() => setIsStageFormOpen(true)}>
                  <Plus className="h-4 w-4" />
                  Create Stage
                </Button>
                <Button size="sm" onClick={() => setIsTemplateFormOpen(true)}>
                  <LayoutTemplate className="h-4 w-4" />
                  Create from Template
                </Button>
              </>
            )}
          </div>
        </div>
      </Card>

      <input
        ref={uploadInputRef}
        type="file"
        multiple
        accept={ACCEPTED_FILE_INPUT}
        className="hidden"
        onChange={(e) => {
          if (e.target.files?.length) handleFiles(Array.from(e.target.files));
          e.target.value = "";
        }}
      />

      {isLoadingStages ? (
        <div className="flex flex-col gap-3">
          {Array.from({ length: 2 }).map((_, i) => <div key={i} className="h-20 animate-pulse rounded-theme bg-surface-muted" />)}
        </div>
      ) : stages.length === 0 ? (
        <EmptyState
          icon={<FileStack className="h-8 w-8" />}
          title="No stages yet"
          description="Create a stage above, then click it to start uploading creative files."
        />
      ) : (
        <div className="flex flex-col gap-4">
          <StageGallery
            summaries={stageSummaries}
            activeStageId={activeStageId}
            viewMode={stageView.viewMode}
            props={stageView.props}
            onViewMode={stageView.setViewMode}
            onToggleProp={stageView.toggleProp}
            onOpen={handleStageClick}
            onManage={manageStage}
            onRename={(id, name) => stageActions.rename(id, name)}
            onArchive={requestArchiveStage}
          />

          {activeStage && (
            <div ref={stagePanelRef} className="scroll-mt-20">
                                <Card className="flex flex-col gap-4">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <p className="text-sm font-semibold text-foreground">Upload to &quot;{activeStage.name}&quot;</p>
                      {canUpload && (
                        <Button size="sm" onClick={() => void pickFilesWithHandles({ multiple: true, accept: ACCEPTED_FILE_INPUT }).then((files) => (files === null ? uploadInputRef.current?.click() : files.length ? handleFiles(files) : undefined))}>
                          <Upload className="h-4 w-4" />
                          Upload Files
                        </Button>
                      )}
                    </div>

                    <CreativeUploadZone onFiles={handleFiles} disabled={!canUpload} disabledMessage="Uploading files isn't enabled for your role." />

                    {projectUploads.length > 0 && <UploadProgressList items={projectUploads} />}

                    <div className="flex flex-wrap items-center gap-2">
                      <div className="relative min-w-[200px] flex-1">
                        <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-foreground-muted" />
                        <input
                          value={searchQuery}
                          onChange={(e) => setSearchQuery(e.target.value)}
                          placeholder="Search assets..."
                          className="h-9 w-full rounded-theme border border-border bg-surface pl-8 pr-3 text-sm text-foreground placeholder:text-foreground-muted focus:outline-none focus:ring-2 focus:ring-primary/50"
                        />
                      </div>

                      <select
                        value={statusFilter}
                        onChange={(e) => setStatusFilter(e.target.value as AssetStatus | "all")}
                        className="h-9 rounded-theme border border-border bg-surface px-2.5 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-primary/50"
                      >
                        {STATUS_FILTERS.map((f) => (
                          <option key={f.key} value={f.key}>{f.label}</option>
                        ))}
                      </select>

                      <select
                        value={sortKey}
                        onChange={(e) => setSortKey(e.target.value as SortKey)}
                        className="h-9 rounded-theme border border-border bg-surface px-2.5 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-primary/50"
                      >
                        <option value="updated">Recently updated</option>
                        <option value="name">Name</option>
                        <option value="size">File size</option>
                      </select>

                      <div className="flex items-center gap-0.5 rounded-theme border border-border p-0.5">
                        <button
                          onClick={() => setViewMode("grid")}
                          className={cn("rounded-theme p-1.5", viewMode === "grid" ? "bg-primary/10 text-primary" : "text-foreground-muted hover:bg-surface-muted")}
                          aria-label="Grid view"
                        >
                          <LayoutGrid className="h-4 w-4" />
                        </button>
                        <button
                          onClick={() => setViewMode("list")}
                          className={cn("rounded-theme p-1.5", viewMode === "list" ? "bg-primary/10 text-primary" : "text-foreground-muted hover:bg-surface-muted")}
                          aria-label="List view"
                        >
                          <LayoutList className="h-4 w-4" />
                        </button>
                      </div>
                    </div>

                    {!isLoadingFiles && stageGroups.length === 0 ? (
                      <EmptyState
                        icon={<FileStack className="h-8 w-8" />}
                        title="No creative assets yet"
                        description="Upload files or drag them into the zone above to get started."
                      />
                    ) : isLoadingFiles ? (
                      <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
                        {Array.from({ length: 4 }).map((_, i) => <div key={i} className="aspect-[4/5] animate-pulse rounded-theme bg-surface-muted" />)}
                      </div>
                    ) : viewMode === "grid" ? (
                      <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
                        {stageGroups.map((group) => (
                          <AssetCard key={group.groupId} group={group} onClick={() => openAsset(group)} onDelete={() => setDeleteAssetTarget(group)} workflowStatus={workflowFor(group.latest)} newComments={newCommentsFor(group)} />
                        ))}
                      </div>
                    ) : (
                      <div className="flex flex-col gap-2">
                        {stageGroups.map((group) => (
                          <AssetListRow key={group.groupId} group={group} onClick={() => openAsset(group)} onDelete={() => setDeleteAssetTarget(group)} workflowStatus={workflowFor(group.latest)} newComments={newCommentsFor(group)} />
                        ))}
                      </div>
                    )}
                  </Card>

            </div>
          )}
        </div>
      )}

      <StageFormModal isOpen={isStageFormOpen} onClose={() => setIsStageFormOpen(false)} projectId={projectId} onCreated={setActiveStageId} />
      <StageFormModal isOpen={isTemplateFormOpen} onClose={() => setIsTemplateFormOpen(false)} projectId={projectId} startWithTemplates onCreated={setActiveStageId} />

      <ConfirmModal
        isOpen={Boolean(deleteAssetTarget)}
        onClose={() => setDeleteAssetTarget(null)}
        onConfirm={confirmDeleteAsset}
        title="Delete this file?"
        description={
          deleteAssetTarget
            ? `"${deleteAssetTarget.latest.fileName}"${deleteAssetTarget.versions.length > 1 ? ` and all ${deleteAssetTarget.versions.length} of its versions` : ""} will be permanently deleted along with comments, and any review links stop working. Storage space is given back. This can't be undone.`
            : ""
        }
        confirmLabel="Delete permanently"
        isDanger
        isSubmitting={isDeletingAsset}
      />

      <ConfirmModal
        isOpen={Boolean(archiveTarget)}
        onClose={() => setArchiveTarget(null)}
        onConfirm={confirmMoveThenArchive}
        title="This stage isn't empty"
        confirmLabel={moveToStageId ? "Move assets & archive" : "Archive anyway"}
        isDanger={!moveToStageId}
        isSubmitting={stageActions.isSubmitting || fileActions.isSubmitting}
        description={
          archiveTarget && (
            <div className="flex flex-col gap-3">
              <p>
                &quot;{archiveTarget.name}&quot; contains {stageAssetCount(archiveTarget.id)} asset{stageAssetCount(archiveTarget.id) === 1 ? "" : "s"}.
                Archiving it hides it from the stage list — move its assets to another stage first so nothing becomes hard to find.
              </p>
              {stages.filter((s) => s.id !== archiveTarget.id).length > 0 ? (
                <label className="flex flex-col gap-1 text-xs font-medium text-foreground">
                  Move assets to
                  <select
                    value={moveToStageId}
                    onChange={(e) => setMoveToStageId(e.target.value)}
                    className="h-9 rounded-theme border border-border bg-surface px-2.5 text-sm font-normal text-foreground focus:outline-none focus:ring-2 focus:ring-primary/50"
                  >
                    <option value="">Don&apos;t move — archive anyway</option>
                    {stages.filter((s) => s.id !== archiveTarget.id).map((s) => (
                      <option key={s.id} value={s.id}>{s.name}</option>
                    ))}
                  </select>
                </label>
              ) : (
                <p className="text-xs text-foreground-muted">There&apos;s no other stage to move them to yet — archiving will leave them in this archived stage.</p>
              )}
            </div>
          )
        }
      />
    </div>
  );
}
