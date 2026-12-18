import "server-only";
import { adminDb } from "@/lib/server/firebaseAdmin";
import { subtitleAccessLevel } from "@/lib/utils/subtitleAccess";

/** Who may use subtitle jobs (see subtitleAccessLevel). Every request names its workspace and is checked against the member record. */
export async function subtitleUserOf(uid: string, workspaceId: string): Promise<{ ok: true; level: "manager" | "member"; displayName: string; photoURL: string | null; email: string } | { ok: false }> {
  const [member, user, settings] = await Promise.all([
    adminDb().collection("members").doc(`${workspaceId}_${uid}`).get(),
    adminDb().collection("users").doc(uid).get(),
    adminDb().collection("settings").doc(workspaceId).get(),
  ]);
  const m = member.data() ?? {};
  const level = subtitleAccessLevel({
    role: member.exists ? (m.role as string) : null,
    status: m.status as string | undefined,
    isSuperAdmin: user.data()?.platformRole === "super_admin",
    membersAllowed: settings.data()?.fieldSecurity?.membersUseSubtitles === true,
  });
  if (!level) return { ok: false };
  return { ok: true, level, displayName: (m.displayName as string) || "Member", photoURL: (m.photoURL as string | null | undefined) ?? null, email: (m.email as string) || "" };
}
