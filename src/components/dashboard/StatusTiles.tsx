"use client";

import { CheckCircle2, Eye, Loader2, MessageSquare, PencilLine } from "lucide-react";
import { cn } from "@/lib/utils/cn";
import { VIDEO_BUCKETS, type VideoBucket } from "@/hooks/useVideoBuckets";
import type { AssetGroup } from "@/lib/utils/assetVersions";

export const BUCKET_META: Record<VideoBucket, { label: string; empty: string; icon: typeof Eye; color: string; depth: string }> = {
  comments: { label: "New comments", empty: "No unread comments.", icon: MessageSquare, color: "text-error", depth: "shadow-[0_6px_0_rgb(var(--color-error)/0.35),0_16px_20px_-14px_rgb(var(--color-error)/0.8)]" },
  changes: { label: "Needs changes", empty: "Nothing is waiting for changes.", icon: PencilLine, color: "text-warning", depth: "shadow-[0_6px_0_rgb(var(--color-warning)/0.4),0_16px_20px_-14px_rgb(var(--color-warning)/0.8)]" },
  review: { label: "In review", empty: "Nothing is waiting for review.", icon: Eye, color: "text-primary", depth: "shadow-[0_6px_0_rgb(var(--color-primary)/0.35),0_16px_20px_-14px_rgb(var(--color-primary)/0.8)]" },
  progress: { label: "In progress", empty: "Nothing is being worked on.", icon: Loader2, color: "text-info", depth: "shadow-[0_6px_0_rgb(var(--color-info)/0.35),0_16px_20px_-14px_rgb(var(--color-info)/0.8)]" },
  approved: { label: "Approved", empty: "Nothing approved yet.", icon: CheckCircle2, color: "text-success", depth: "shadow-[0_6px_0_rgb(var(--color-success)/0.35),0_16px_20px_-14px_rgb(var(--color-success)/0.8)]" },
};

/** Five raised status cards. Tapping one shows those videos in the list below. */
export function StatusTiles({ buckets, active, onPick, isLoading }: { buckets: Record<VideoBucket, AssetGroup[]>; active: VideoBucket; onPick: (b: VideoBucket) => void; isLoading: boolean }) {
  return (
    <div className="grid grid-cols-2 gap-3 [perspective:800px] sm:grid-cols-3 lg:grid-cols-5">
      {VIDEO_BUCKETS.map((key) => {
        const meta = BUCKET_META[key];
        return (
          <button
            key={key}
            type="button"
            onClick={() => onPick(key)}
            aria-pressed={active === key}
            className={cn(
              "rounded-theme border bg-surface p-3.5 text-left transition-transform duration-200 motion-safe:hover:[transform:translateY(-5px)_rotateX(7deg)]",
              meta.depth,
              active === key ? "border-primary motion-safe:[transform:translateY(-5px)_rotateX(7deg)]" : "border-border"
            )}
          >
            <meta.icon className={cn("h-5 w-5", meta.color)} />
            <p className="mt-1 text-2xl font-semibold text-foreground">{isLoading ? "–" : buckets[key].length}</p>
            <p className="text-xs text-foreground-muted">{meta.label}</p>
          </button>
        );
      })}
    </div>
  );
}
