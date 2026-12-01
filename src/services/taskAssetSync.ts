import { getDoc, serverTimestamp, updateDoc } from "firebase/firestore";
import { fileDoc, taskDoc } from "@/lib/firebase/firestore";
import { getWorkspaceSettings } from "@/services/settingsService";
import { logTaskActivity } from "@/services/taskActivityService";
import { DEFAULT_ASSET_OPTIONS } from "@/lib/constants/assetOptions";
import { DEFAULT_TASK_OPTIONS } from "@/lib/constants/taskOptions";
import { assetStatusToSet, taskStatusToSet } from "@/lib/taskFlow";
import type { ProjectFile } from "@/types/file.types";
import type { Task, TaskActor } from "@/types/task.types";

/**
 * Keeps a video's own Status (the dropdown in the review workspace), its task and its board column saying the same thing when a PERSON changes one
 * of them by hand. (The review flow's automatic moves keep them in step on the server — see lib/server/taskAutomationCore.ts.)
 * Only tasks the review flow created are involved (`reviewFlow`), so ordinary tasks are never touched. Best-effort: the change the person made
 * has already succeeded, so a refusal here (a role that can't edit the other record) is logged and never thrown at them. Both directions check
 * "does the other side already agree?" first, so the two writes can never bounce back and forth.
 */

const taskIdForAsset = (assetGroupId: string) => `rf_${assetGroupId}`;

/** A person moved the task (board drag, status menu): bring the video's Status in line. */
export async function syncAssetFromTask(workspaceId: string, task: Task, newTaskStatusId: string): Promise<void> {
  try {
    if (!task.reviewFlow || !task.sourceFileId) return;
    const [settings, fileSnap] = await Promise.all([getWorkspaceSettings(workspaceId), getDoc(fileDoc(task.sourceFileId))]);
    const file = fileSnap.data();
    if (!fileSnap.exists() || !file || file.workspaceId !== workspaceId) return;
    const taskStatuses = settings?.taskOptions?.statuses ?? DEFAULT_TASK_OPTIONS.statuses;
    const assetStatuses = settings?.assetOptions?.statuses ?? DEFAULT_ASSET_OPTIONS.statuses;
    const next = assetStatusToSet(taskStatuses, newTaskStatusId, assetStatuses, file.statusId ?? "no_status");
    if (next) await updateDoc(fileDoc(file.id), { statusId: next.id, updatedAt: serverTimestamp() });
  } catch (err) {
    console.error("[taskAssetSync] couldn't update the video's status (non-fatal):", err);
  }
}

/** A person changed the video's Status: bring its review-flow task (and so its board column) in line. */
export async function syncTaskFromAsset(workspaceId: string, file: ProjectFile, newAssetStatusId: string, actor: TaskActor): Promise<void> {
  try {
    const taskSnap = await getDoc(taskDoc(taskIdForAsset(file.assetGroupId || file.id)));
    const task = taskSnap.data();
    if (!taskSnap.exists() || !task || !task.reviewFlow || task.workspaceId !== workspaceId || task.isArchived) return;
    const settings = await getWorkspaceSettings(workspaceId);
    const taskStatuses = settings?.taskOptions?.statuses ?? DEFAULT_TASK_OPTIONS.statuses;
    const assetStatuses = settings?.assetOptions?.statuses ?? DEFAULT_ASSET_OPTIONS.statuses;
    const next = taskStatusToSet(taskStatuses, task.statusId, assetStatuses, newAssetStatusId);
    if (!next) return;
    await updateDoc(taskDoc(task.id), { statusId: next.id, isCompleted: next.isCompletedStatus, boardOrder: Date.now(), updatedAt: serverTimestamp() });
    await logTaskActivity(task.id, actor, "status_changed", `changed status to "${next.label}" (the video's status was changed)`);
  } catch (err) {
    console.error("[taskAssetSync] couldn't update the task (non-fatal):", err);
  }
}
