import { cn } from "@/lib/utils/cn";
import type { AssetStatusOption } from "@/types/settings.types";

/** A video's workflow Status (the one in the review workspace's dropdown) as a small coloured chip — the same label and colour everywhere. */
export function AssetWorkflowChip({ status, className }: { status: Pick<AssetStatusOption, "label" | "color">; className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-1.5 rounded-full border border-border bg-surface px-2 py-0.5 text-xs font-medium text-foreground", className)}>
      <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: `rgb(${status.color})` }} />
      {status.label}
    </span>
  );
}

/** "New comment" mark: shown on a video/stage while the person has unread comment alerts about it. */
export function NewCommentMark({ count, className }: { count: number; className?: string }) {
  if (count <= 0) return null;
  return (
    <span className={cn("inline-flex items-center gap-1 rounded-full bg-error px-2 py-0.5 text-[11px] font-semibold text-white shadow-soft", className)} title={`${count} new comment${count === 1 ? "" : "s"}`}>
      <span className="relative flex h-1.5 w-1.5"><span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-white opacity-75 motion-reduce:animate-none" /><span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-white" /></span>
      {count > 1 ? `${count} new comments` : "New comment"}
    </span>
  );
}
