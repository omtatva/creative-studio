/**
 * The creative review → task flow, as pure rules (no I/O), shared by the server automation and its tests.
 *
 *   file uploaded ............ task is created in Review
 *   client comments / asks
 *   for changes .............. Review → To Do          (only from Review: someone already working keeps their status)
 *   assignee starts .......... In Progress              (done by hand on the board — never automatic)
 *   new version / sent for
 *   review ................... → Review
 *   review approved .......... → Approved → Completed
 *
 * A workspace can rename or replace its task statuses, so the five stages are FOUND by id first, then by a recognisable label.
 * A workspace that has no matching status for a step simply doesn't get that step (nothing is invented or forced).
 */

export type FlowKey = "todo" | "in_progress" | "review" | "approved" | "completed";
export type FlowEvent = "uploaded" | "new_version" | "sent_for_review" | "client_feedback" | "changes_requested" | "approved";

export interface StatusLike {
  id: string;
  label: string;
  isCompletedStatus?: boolean;
}

const ALIASES: Record<FlowKey, string[]> = {
  todo: ["todo", "to do"],
  in_progress: ["in progress"],
  review: ["review", "in review"],
  approved: ["approved"],
  completed: ["completed", "complete", "done"],
};

const norm = (s: string) => s.trim().toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");

export function resolveFlowStatus<T extends StatusLike>(statuses: T[], key: FlowKey): T | null {
  const byId = statuses.find((s) => norm(s.id) === norm(key));
  if (byId) return byId;
  const byLabel = statuses.find((s) => ALIASES[key].includes(norm(s.label)));
  if (byLabel) return byLabel;
  return key === "completed" ? statuses.find((s) => s.isCompletedStatus) ?? null : null;
}

/** Which of the five stages a status is (null for Backlog and any custom status). */
export function flowKeyOf(statuses: StatusLike[], statusId: string): FlowKey | null {
  for (const key of ["todo", "in_progress", "review", "approved", "completed"] as FlowKey[]) {
    if (resolveFlowStatus(statuses, key)?.id === statusId) return key;
  }
  return null;
}

/** The stages a task passes through for an event, in order (empty = leave it where it is). The last one is where it ends up. */
export function flowPath(event: FlowEvent, current: FlowKey | null): FlowKey[] {
  switch (event) {
    case "uploaded":
    case "new_version":
    case "sent_for_review":
      return current === "review" ? [] : ["review"];
    case "client_feedback":
    case "changes_requested":
      return current === "review" ? ["todo"] : [];
    case "approved":
      return current === "completed" ? [] : ["approved", "completed"];
  }
}

/** Whether an event may create the task when none exists yet (feedback/approval about an asset that never had one must not invent history). */
export const eventCreatesTask = (event: FlowEvent): boolean => event === "uploaded" || event === "new_version" || event === "sent_for_review";

/* ───────────── the file's own workflow status (the "Status" dropdown) kept in step with the task / board column ───────────── */

export type AssetFlowKey = "no_status" | "in_progress" | "needs_review" | "reviewing" | "needs_changes" | "approved";

const ASSET_ALIASES: Record<AssetFlowKey, string[]> = {
  no_status: ["no status"],
  in_progress: ["in progress"],
  needs_review: ["needs review", "review", "in review"],
  reviewing: ["reviewing"],
  needs_changes: ["needs changes", "changes requested"],
  approved: ["approved", "done", "completed"],
};

export function resolveAssetStatus<T extends StatusLike>(statuses: T[], key: AssetFlowKey): T | null {
  return statuses.find((s) => norm(s.id) === norm(key)) ?? statuses.find((s) => ASSET_ALIASES[key].includes(norm(s.label))) ?? null;
}

export function assetKeyOf(statuses: StatusLike[], statusId: string): AssetFlowKey | null {
  for (const key of Object.keys(ASSET_ALIASES) as AssetFlowKey[]) if (resolveAssetStatus(statuses, key)?.id === statusId) return key;
  return null;
}

/** The task stage → the file status that mirrors it. Backlog (null) mirrors nothing. */
const ASSET_FOR_FLOW: Record<FlowKey, AssetFlowKey> = { todo: "needs_changes", in_progress: "in_progress", review: "needs_review", approved: "approved", completed: "approved" };
export const assetKeyForFlow = (flow: FlowKey | null): AssetFlowKey | null => (flow ? ASSET_FOR_FLOW[flow] : null);

/** The file status → the task stage it moves to ("No Status" moves nothing). Approved means the work is done. */
const FLOW_FOR_ASSET: Record<AssetFlowKey, FlowKey | null> = { no_status: null, in_progress: "in_progress", needs_review: "review", reviewing: "review", needs_changes: "todo", approved: "completed" };
export const flowKeyForAssetKey = (key: AssetFlowKey | null): FlowKey | null => (key ? FLOW_FOR_ASSET[key] : null);

/**
 * What the file's status should become when its task is in `taskStatusId`, or null if it already says the same thing
 * (e.g. "Reviewing" while the task is in Review, "Approved" while the task is Approved or Completed) or the workspace has no matching status.
 */
export function assetStatusToSet<A extends StatusLike>(taskStatuses: StatusLike[], taskStatusId: string, assetStatuses: A[], currentAssetStatusId: string): A | null {
  const wanted = assetKeyForFlow(flowKeyOf(taskStatuses, taskStatusId));
  if (!wanted) return null;
  const current = assetKeyOf(assetStatuses, currentAssetStatusId);
  if (current && (current === wanted || (current === "reviewing" && wanted === "needs_review"))) return null;
  const target = resolveAssetStatus(assetStatuses, wanted);
  return target && target.id !== currentAssetStatusId ? target : null;
}

/** What the task's status should become when its file is set to `assetStatusId`, or null if the task already agrees / the file status maps to nothing. */
export function taskStatusToSet<T extends StatusLike>(taskStatuses: T[], currentTaskStatusId: string, assetStatuses: StatusLike[], assetStatusId: string): T | null {
  const wanted = flowKeyForAssetKey(assetKeyOf(assetStatuses, assetStatusId));
  if (!wanted) return null;
  const current = flowKeyOf(taskStatuses, currentTaskStatusId);
  if (current && assetKeyForFlow(current) === assetKeyForFlow(wanted)) return null;
  const target = resolveFlowStatus(taskStatuses, wanted);
  return target && target.id !== currentTaskStatusId ? target : null;
}
