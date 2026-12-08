import { redirect } from "next/navigation";
import { projectRoute } from "@/lib/constants/routes";

/** The Overview tab was removed. Old links, bookmarks and notifications that point here land on the Creative Workspace. */
export default async function ProjectOverviewRedirect({ params }: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await params;
  redirect(projectRoute(projectId));
}
