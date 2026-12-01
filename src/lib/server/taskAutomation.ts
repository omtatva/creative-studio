import "server-only";
import { adminDb } from "@/lib/server/firebaseAdmin";
import { createNotificationOnce } from "@/lib/server/notifications";
import { taskRoute } from "@/lib/constants/routes";
import { applyFlowEvent, type AutoDeps, type AutoFile } from "@/lib/server/taskAutomationCore";
import type { FlowEvent } from "@/lib/taskFlow";
import type { Review } from "@/types/review.types";

/**
 * Entry points the upload and review code call. Each one is best-effort: whatever goes wrong here is logged and swallowed, so the upload,
 * the comment or the approval the person actually did can never fail because of the task bookkeeping. Off unless the workspace enabled it.
 */
const deps = (): AutoDeps => ({ db: adminDb(), notify: createNotificationOnce, taskLink: (id) => taskRoute(id) });

async function run(event: FlowEvent, file: AutoFile, eventId: string): Promise<void> {
  try {
    await applyFlowEvent(deps(), { event, file, eventId });
  } catch (err) {
    console.error(`[taskAutomation] ${event} failed (non-fatal):`, err instanceof Error ? err.message : err);
  }
}

/** A file finished uploading (first version → creates the task; a later version → back to Review). */
export function taskFlowForUpload(file: AutoFile): Promise<void> {
  return run(file.versionNumber > 1 ? "new_version" : "uploaded", file, file.id);
}

/** A review round event for the round's own file: sent, client feedback, changes requested, approved. */
export async function taskFlowForRound(round: Pick<Review, "id" | "workspaceId" | "projectId" | "fileId" | "assetGroupId">, event: FlowEvent, eventId: string = round.id): Promise<void> {
  try {
    if (!round.fileId) return;
    const snap = await adminDb().collection("files").doc(round.fileId).get();
    const f = snap.data();
    if (!snap.exists || !f || f.workspaceId !== round.workspaceId) return;
    await run(event, {
      id: round.fileId, workspaceId: round.workspaceId, projectId: round.projectId, fileName: (f.fileName as string) || "Untitled",
      assetGroupId: ((f.assetGroupId as string | undefined) || round.fileId), versionNumber: (f.versionNumber as number | undefined) ?? 1,
      uploadedBy: (f.uploadedBy as AutoFile["uploadedBy"]) ?? { uid: "" },
    }, eventId);
  } catch (err) {
    console.error(`[taskAutomation] ${event} (round ${round.id}) failed (non-fatal):`, err instanceof Error ? err.message : err);
  }
}
