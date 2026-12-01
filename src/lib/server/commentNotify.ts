import "server-only";
import { adminDb } from "@/lib/server/firebaseAdmin";
import { createNotificationOnce } from "@/lib/server/notifications";
import { resolveProjectAccess } from "@/lib/server/projectAccess";
import { fileReviewRoute } from "@/lib/constants/routes";

/**
 * "Someone commented on this video": every person on the project is told (except whoever wrote the comment), so feedback is never missed.
 * Recipients are the project's members plus the person who uploaded the file, and each must still be able to open the project. Delivered once
 * per (comment, person); best-effort — it must never make saving a comment fail. The notification carries the file id so the app can also mark
 * the video itself ("new comment") until it is opened.
 */
export async function notifyFileComment(args: {
  workspaceId: string;
  projectId: string;
  fileId: string;
  commentId: string;
  /** The writer's uid when it is a team member; null for an outside reviewer (everyone is told). */
  authorUid: string | null;
  authorName: string;
  text: string;
  /** People who already get their own alert for this comment (e.g. the person who sent the review link). */
  skipUids?: string[];
}): Promise<void> {
  try {
    const { workspaceId, projectId, fileId, commentId, authorUid, authorName, text, skipUids = [] } = args;
    const db = adminDb();
    const fileSnap = await db.collection("files").doc(fileId).get();
    const file = fileSnap.data();
    if (!fileSnap.exists || !file || file.workspaceId !== workspaceId || file.projectId !== projectId) return;

    const members = await db.collection("project_members").where("projectId", "==", projectId).get();
    const recipients = new Set<string>(members.docs.map((d) => d.data().uid as string).filter(Boolean));
    const uploader = (file.uploadedBy as { uid?: string } | undefined)?.uid;
    if (uploader) recipients.add(uploader);
    recipients.delete(authorUid ?? "");
    for (const uid of skipUids) recipients.delete(uid);

    const link = `${fileReviewRoute(projectId, (file.stageId as string | null | undefined) ?? "none", fileId)}?comment=${encodeURIComponent(commentId)}`;
    const preview = text.replace(/\s+/g, " ").trim().slice(0, 140);
    for (const uid of recipients) {
      if (!uid || uid.startsWith("system:") || uid.startsWith("ext:")) continue;
      const access = await resolveProjectAccess(uid, workspaceId, projectId);
      if (!access.canRead) continue;
      await createNotificationOnce(workspaceId, uid, `file_comment:${commentId}:${uid}`, {
        title: `New comment on "${(file.fileName as string) || "a video"}"`,
        body: `${authorName}: ${preview}`,
        link, type: "file_comment", projectId, fileId,
      });
    }
  } catch (err) {
    console.error("[commentNotify] failed (non-fatal):", err instanceof Error ? err.message : err);
  }
}
