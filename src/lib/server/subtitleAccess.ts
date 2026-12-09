import "server-only";
import { adminDb } from "@/lib/server/firebaseAdmin";

/** Who may use subtitle jobs: a workspace owner or admin (or the Super Admin). Every request names its workspace and is checked against the member record. */
export async function managerOf(uid: string, workspaceId: string): Promise<{ ok: true; displayName: string; photoURL: string | null; email: string } | { ok: false }> {
  const [member, user] = await Promise.all([adminDb().collection("members").doc(`${workspaceId}_${uid}`).get(), adminDb().collection("users").doc(uid).get()]);
  const role = member.data()?.role as string | undefined;
  const isSuper = user.data()?.platformRole === "super_admin";
  if (!(isSuper || (member.exists && (role === "owner" || role === "admin")))) return { ok: false };
  const m = member.data() ?? {};
  return { ok: true, displayName: (m.displayName as string) || "Member", photoURL: (m.photoURL as string | null | undefined) ?? null, email: (m.email as string) || "" };
}
