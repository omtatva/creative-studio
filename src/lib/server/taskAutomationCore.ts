import { FieldValue, type Firestore } from "firebase-admin/firestore";
import { assetStatusToSet, eventCreatesTask, flowKeyOf, flowPath, resolveFlowStatus, type FlowEvent, type StatusLike } from "../taskFlow";

/**
 * The review → task automation, with its dependencies handed in (the Firestore instance and the notification writer) so it can be exercised
 * against a real database without the Next.js server. The server wrapper (taskAutomation.ts) supplies the real ones.
 *
 * One task per creative asset (all its versions): id `rf_<assetGroupId>`, so a retried or concurrent event can never create a second one.
 * Every change is made in a transaction that re-reads the task, so a person moving the card at the same moment is never overwritten
 * with a stale status, and every automatic move is written to the task's own activity trail so it is always explainable.
 */

export interface AutoDeps {
  db: Firestore;
  notify: (workspaceId: string, recipientUid: string, eventKey: string, input: { title: string; body: string; link: string; type: string; projectId?: string }) => Promise<unknown>;
  taskLink: (taskId: string) => string;
}

export interface AutoFile {
  id: string;
  workspaceId: string;
  projectId: string;
  fileName: string;
  assetGroupId: string;
  versionNumber: number;
  uploadedBy: { uid: string; displayName?: string; photoURL?: string | null; email?: string };
}

export interface FlowInput {
  event: FlowEvent;
  file: AutoFile;
  /** Identifies the thing that happened (a comment id, a round id, a file id) so its notifications are delivered once. */
  eventId: string;
}

interface Actor { uid: string; displayName: string; photoURL: string | null; email: string }
const SYSTEM: Actor = { uid: "system:review-flow", displayName: "Review flow", photoURL: null, email: "" };

export const taskIdForAsset = (assetGroupId: string) => `rf_${assetGroupId}`;

/** Off unless the workspace turned it on (Settings → Task Settings). */
export async function reviewFlowEnabled(deps: AutoDeps, workspaceId: string): Promise<boolean> {
  const snap = await deps.db.collection("settings").doc(workspaceId).get();
  return (snap.data()?.taskDefaults as { reviewFlowAutomation?: boolean } | undefined)?.reviewFlowAutomation === true;
}

const DEFAULT_STATUSES: StatusLike[] = [
  { id: "backlog", label: "Backlog" },
  { id: "todo", label: "Todo" },
  { id: "in_progress", label: "In Progress" },
  { id: "review", label: "Review" },
  { id: "approved", label: "Approved" },
  { id: "completed", label: "Completed", isCompletedStatus: true },
];

const DEFAULT_ASSET_STATUSES: StatusLike[] = [
  { id: "no_status", label: "No Status" }, { id: "in_progress", label: "In Progress" }, { id: "needs_review", label: "Needs Review" },
  { id: "reviewing", label: "Reviewing" }, { id: "needs_changes", label: "Needs Changes" }, { id: "approved", label: "Approved" },
];

async function loadSettings(deps: AutoDeps, workspaceId: string) {
  const data = (await deps.db.collection("settings").doc(workspaceId).get()).data();
  const assetStatuses = ((data?.assetOptions as { statuses?: (StatusLike & { isEnabled?: boolean })[] } | undefined)?.statuses ?? DEFAULT_ASSET_STATUSES) as StatusLike[];
  const statuses = ((data?.taskOptions as { statuses?: StatusLike[] } | undefined)?.statuses ?? DEFAULT_STATUSES) as (StatusLike & { isCompletedStatus: boolean })[];
  const priority = (data?.taskDefaults as { defaultPriority?: string } | undefined)?.defaultPriority ?? "medium";
  return { statuses, priority, assetStatuses };
}

/** Everyone who is a member of THIS project (not merely of the workspace), owners first, with the profile the app already keeps per workspace member. */
export async function projectMemberActors(deps: AutoDeps, workspaceId: string, projectId: string): Promise<Actor[]> {
  const memberships = (await deps.db.collection("project_members").where("projectId", "==", projectId).get()).docs
    .map((d) => d.data() as { uid: string; role?: string; workspaceId?: string; addedAt?: string })
    .filter((m) => m.uid && (!m.workspaceId || m.workspaceId === workspaceId));
  const order = (role?: string) => (role === "owner" ? 0 : role === "manager" ? 1 : 2);
  // Stable and meaningful: owner, then managers, then in the order people joined the project (uid breaks exact ties).
  memberships.sort((a, b) => order(a.role) - order(b.role) || (a.addedAt ?? "").localeCompare(b.addedAt ?? "") || a.uid.localeCompare(b.uid));
  const actors: Actor[] = [];
  for (const m of memberships) {
    const rec = (await deps.db.collection("members").doc(`${workspaceId}_${m.uid}`).get()).data();
    if (!rec) continue; // no longer a member of the workspace
    actors.push({ uid: m.uid, displayName: (rec.displayName as string) || "Member", photoURL: (rec.photoURL as string | null | undefined) ?? null, email: (rec.email as string) || "" });
  }
  return actors;
}

const sameUids = (a: Actor[], b: Actor[]) => a.length === b.length && a.every((x, i) => x.uid === b[i]?.uid);

/** Sets the asset's newest version to the status that mirrors its task's, when it doesn't already say that. */
async function syncAssetStatus(deps: AutoDeps, file: AutoFile, assetStatuses: StatusLike[], taskStatuses: StatusLike[], taskStatusId: string): Promise<void> {
  if (!taskStatusId) return;
  const group = await deps.db.collection("files").where("workspaceId", "==", file.workspaceId).where("assetGroupId", "==", file.assetGroupId).where("isLatestVersion", "==", true).get();
  const docs = group.docs.length > 0 ? group.docs : [await deps.db.collection("files").doc(file.id).get()].filter((d) => d.exists && d.data()?.workspaceId === file.workspaceId);
  for (const d of docs) {
    const current = (d.data()?.statusId as string | undefined) ?? "no_status";
    const next = assetStatusToSet(taskStatuses, taskStatusId, assetStatuses, current);
    if (!next) continue;
    await d.ref.update({ statusId: next.id, updatedAt: FieldValue.serverTimestamp() });
    const prev = assetStatuses.find((s) => s.id === current)?.label ?? current;
    await deps.db.collection("workspaces").doc(file.workspaceId).collection("activity_logs").add({ actorId: SYSTEM.uid, actorName: SYSTEM.displayName, action: `changed status from ${prev} to ${next.label}`, targetType: "file", targetId: d.id, createdAt: FieldValue.serverTimestamp() });
  }
}

export interface FlowResult {
  taskId: string;
  created: boolean;
  /** The stage ids the task passed through, in order (empty when it was left alone). */
  moved: string[];
}

/** Applies one event to the asset's task. Returns null when the automation is off or the event doesn't apply. Never throws for the caller to handle: see the wrapper. */
export async function applyFlowEvent(deps: AutoDeps, input: FlowInput): Promise<FlowResult | null> {
  const { event, file, eventId } = input;
  if (!(await reviewFlowEnabled(deps, file.workspaceId))) return null;

  const { statuses, priority, assetStatuses } = await loadSettings(deps, file.workspaceId);
  const taskId = taskIdForAsset(file.assetGroupId);
  const ref = deps.db.collection("tasks").doc(taskId);
  const members = await projectMemberActors(deps, file.workspaceId, file.projectId);

  const result = await deps.db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const task = snap.data() as { workspaceId?: string; statusId?: string; isArchived?: boolean; autoAssignees?: boolean; assignees?: Actor[]; title?: string } | undefined;

    if (!snap.exists || !task) {
      if (!eventCreatesTask(event)) return null;
      const review = resolveFlowStatus(statuses, "review");
      if (!review) return null; // this workspace has no Review stage — nothing sensible to create
      const reporter: Actor = { uid: file.uploadedBy.uid, displayName: file.uploadedBy.displayName || "Unknown", photoURL: file.uploadedBy.photoURL ?? null, email: file.uploadedBy.email ?? "" };
      tx.create(ref, {
        id: taskId, workspaceId: file.workspaceId, projectId: file.projectId, title: file.fileName, descriptionHtml: "",
        assignee: members[0] ?? null, assignees: members, autoAssignees: true, reviewFlow: true,
        reporter, statusId: review.id, priorityId: priority, startDate: null, dueDate: null, estimatedMinutes: null, actualMinutes: null,
        tags: [], labelIds: [], parentTaskId: null, sourceFileId: file.id, sourceCommentId: null,
        subtaskCount: 0, completedSubtaskCount: 0, checklist: [], progress: 0, boardOrder: Date.now(),
        commentCount: 0, attachmentCount: 0, isArchived: false, isCompleted: !!review.isCompletedStatus, createdBy: reporter.uid,
        createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
      });
      return { created: true as const, moved: [review.id], statusLabels: [review.label], assignees: members, title: file.fileName, statusId: review.id };
    }

    // Another workspace's / an archived task is never touched.
    if (task.workspaceId !== file.workspaceId || task.isArchived) return null;

    const current = flowKeyOf(statuses, task.statusId ?? "");
    const stages = flowPath(event, current).map((key) => resolveFlowStatus(statuses, key)).filter((s): s is NonNullable<typeof s> => !!s);
    const patch: Record<string, unknown> = {};
    if (event === "uploaded" || event === "new_version") patch.sourceFileId = file.id; // the task follows the newest version
    // Members added to the project since the task was made are picked up — unless someone reassigned the task by hand.
    const keepAssignees = task.autoAssignees !== false;
    if (keepAssignees && members.length > 0 && !sameUids(task.assignees ?? [], members)) {
      patch.assignees = members;
      patch.assignee = members[0];
    }
    const last = stages[stages.length - 1];
    if (last && last.id !== task.statusId) {
      patch.statusId = last.id;
      patch.isCompleted = !!last.isCompletedStatus;
      patch.boardOrder = Date.now();
    }
    if (Object.keys(patch).length === 0) return { created: false as const, moved: [] as string[], statusLabels: [] as string[], assignees: task.assignees ?? [], title: task.title ?? file.fileName, statusId: task.statusId ?? "" };
    tx.update(ref, { ...patch, updatedAt: FieldValue.serverTimestamp() });
    const moved = last && last.id !== task.statusId ? stages.map((s) => s.id) : [];
    return { created: false as const, moved, statusLabels: moved.length ? stages.map((s) => s.label) : [], assignees: (patch.assignees as Actor[] | undefined) ?? task.assignees ?? [], title: task.title ?? file.fileName, statusId: (patch.statusId as string | undefined) ?? task.statusId ?? "" };
  });

  if (!result) return null;

  // The video's own Status (the dropdown in the review workspace) mirrors the task / board column, so all three always say the same thing.
  await syncAssetStatus(deps, file, assetStatuses, statuses, result.statusId);

  // Everything below is the trail + the heads-up; the task change is already committed.
  const reason: Record<FlowEvent, string> = {
    uploaded: "a file was uploaded", new_version: `version ${file.versionNumber} was uploaded`, sent_for_review: "it was sent for review",
    client_feedback: "the client left feedback", changes_requested: "changes were requested", approved: "the review was approved",
  };
  const logs: string[] = [];
  if (result.created) logs.push(`created this task automatically — ${reason[event]}`);
  if (result.moved.length) {
    result.statusLabels.forEach((label, i) => { if (!(result.created && i === 0)) logs.push(`moved to "${label}" — ${reason[event]}`); });
  }
  for (const message of logs) {
    const a = deps.db.collection("tasks").doc(taskId).collection("activity").doc();
    await a.set({ id: a.id, actor: SYSTEM, action: result.created && message.startsWith("created") ? "task_created" : "status_changed", message, metadata: { event, eventId }, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() });
  }
  if (result.created) {
    await deps.db.collection("workspaces").doc(file.workspaceId).collection("activity_logs").add({ actorId: SYSTEM.uid, actorName: SYSTEM.displayName, action: `created task "${result.title}" for review`, targetType: "task", targetId: taskId, createdAt: FieldValue.serverTimestamp() });
  }
  if (result.moved.length && (event === "approved")) {
    await deps.db.collection("workspaces").doc(file.workspaceId).collection("activity_logs").add({ actorId: SYSTEM.uid, actorName: SYSTEM.displayName, action: `completed task "${result.title}"`, targetType: "task", targetId: taskId, createdAt: FieldValue.serverTimestamp() });
  }

  // Heads-up for the people on the task (never the uploader about their own upload).
  const notifyAll = async (title: string, body: string, type: string, skipUid?: string) => {
    for (const a of result.assignees) {
      if (a.uid === skipUid) continue;
      await deps.notify(file.workspaceId, a.uid, `taskflow:${taskId}:${event}:${eventId}:${a.uid}`, { title, body, link: deps.taskLink(taskId), type, projectId: file.projectId });
    }
  };
  if (result.created) await notifyAll("New task to review", `"${result.title}" was uploaded and is waiting for review.`, "task_assigned", file.uploadedBy.uid);
  else if (result.moved.length && (event === "client_feedback" || event === "changes_requested")) await notifyAll("Feedback to address", `"${result.title}" has feedback and moved back to To Do.`, "review_decided");
  else if (result.moved.length && event === "approved") await notifyAll("Approved", `"${result.title}" was approved and is now complete.`, "review_decided");

  return { taskId, created: result.created, moved: result.moved };
}
