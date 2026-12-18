import type { MemberRole } from "@/types/workspace.types";

/**
 * Who may use Subtitles: owners and admins (and the Super Admin) always, as "manager"; members only when the Super Admin switched it on for the
 * workspace (Settings > Access Control), as "member" (they may cancel only their own jobs). Viewers and suspended members never. The server and
 * the menu both decide with this.
 */
export function subtitleAccessLevel(a: { role?: MemberRole | string | null; status?: string | null; isSuperAdmin: boolean; membersAllowed: boolean }): "manager" | "member" | null {
  if (a.isSuperAdmin) return "manager";
  if (a.status === "suspended") return null;
  if (a.role === "owner" || a.role === "admin") return "manager";
  return a.role === "member" && a.membersAllowed ? "member" : null;
}
