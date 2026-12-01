"use client";

import { useEffect, useRef, useState } from "react";
import { useSecurePreview } from "@/hooks/useSecurePreview";
import type { ProjectFile } from "@/types/file.types";

/**
 * The first picture of a video that has no stored thumbnail (e.g. it came in through the n8n integration, or a browser that couldn't capture one).
 * It lays a paused, muted <video> over whatever is already there (the icon placeholder): the browser fetches just the start of the file through the
 * same ticketed preview URL the player uses (re-authorized per request) and paints one frame. Nothing is written or generated; a failure leaves the
 * placeholder untouched. The preview ticket is only requested once the tile is near the viewport, so a long stage list doesn't fire a request per card.
 */
export function VideoFrame({ file }: { file: Pick<ProjectFile, "id" | "workspaceId"> }) {
  const ref = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (typeof IntersectionObserver === "undefined") { setVisible(true); return; }
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) { setVisible(true); io.disconnect(); }
    }, { rootMargin: "200px" });
    io.observe(el);
    return () => io.disconnect();
  }, []);

  return (
    <div ref={ref} className="absolute inset-0">
      {visible && <Frame file={file} />}
    </div>
  );
}

function Frame({ file }: { file: Pick<ProjectFile, "id" | "workspaceId"> }) {
  const { url } = useSecurePreview(file);
  const [failed, setFailed] = useState(false);
  if (!url || failed) return null;
  return (
    <video
      src={`${url}#t=0.5`}
      preload="metadata"
      muted
      playsInline
      tabIndex={-1}
      aria-hidden
      onError={() => setFailed(true)}
      className="pointer-events-none h-full w-full object-cover"
    />
  );
}
