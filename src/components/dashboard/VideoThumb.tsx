"use client";

import { Play } from "lucide-react";
import { FileTypeIcon } from "@/components/files/FileTypeIcon";
import { VideoFrame } from "@/components/creative/VideoFrame";
import { cn } from "@/lib/utils/cn";
import type { ProjectFile } from "@/types/file.types";

/** A video's picture wherever the dashboard names it: its stored thumbnail, else its first frame (e.g. files that came in through n8n), with a play mark. */
export function VideoThumb({ file, className }: { file: ProjectFile; className?: string }) {
  return (
    <span className={cn("relative flex shrink-0 items-center justify-center overflow-hidden rounded-lg bg-surface-muted text-foreground-muted", className)}>
      {file.thumbnailUrl ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={file.thumbnailUrl} alt="" loading="lazy" className="h-full w-full object-cover" />
      ) : (
        <FileTypeIcon contentType={file.contentType} className="h-4 w-4" />
      )}
      {file.assetType === "video" && !file.thumbnailUrl && <VideoFrame file={file} />}
      {file.assetType === "video" && (
        <span className="absolute inset-0 flex items-center justify-center">
          <span className="flex h-5 w-5 items-center justify-center rounded-full bg-black/55 text-white">
            <Play className="h-2.5 w-2.5" fill="currentColor" />
          </span>
        </span>
      )}
    </span>
  );
}
