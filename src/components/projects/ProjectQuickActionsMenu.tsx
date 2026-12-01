"use client";

import { useEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import {
  MoreHorizontal,
  Pencil,
  Copy,
  Archive,
  ArchiveRestore,
  Trash2,
  Star,
  Pin,
} from "lucide-react";
import { cn } from "@/lib/utils/cn";
import { Project } from "@/types/project.types";
import { useFeatureAccess } from "@/hooks/useFeatureAccess";

interface ProjectQuickActionsMenuProps {
  project: Project;
  currentUid: string;
  onEdit: () => void;
  onDuplicate: () => void;
  onArchive: () => void;
  onRestore: () => void;
  onDelete: () => void;
  onToggleFavorite: () => void;
  onTogglePinned: () => void;
  /** "onCover": the trigger sits directly on the project banner gradient, so it uses light-on-blue instead of muted text. */
  triggerStyle?: "default" | "onCover";
}

/**
 * Shared quick-actions dropdown used by both ProjectCard (grid/list)
 * and the project details header. Stops click propagation so it
 * works safely nested inside a clickable card.
 */
export function ProjectQuickActionsMenu({
  project,
  currentUid,
  onEdit,
  onDuplicate,
  onArchive,
  onRestore,
  onDelete,
  onToggleFavorite,
  onTogglePinned,
  triggerStyle = "default",
}: ProjectQuickActionsMenuProps) {
  const [isOpen, setIsOpen] = useState(false);
  // Feature Access matrix: hide what the rules/routes would refuse. Favorite/Pin are per-user and always shown.
  const { can } = useFeatureAccess();
  const canEdit = can("projects.edit");
  const canDuplicate = can("projects.create");
  const canArchiveOrDelete = can("projects.delete");
  const isFavorited = project.favoritedBy.includes(currentUid);
  const isPinned = project.pinnedBy.includes(currentUid);
  const ref = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<CSSProperties | null>(null);

  // The menu is drawn in a portal on <body> with fixed positioning: the project card (and its banner) clip their children with overflow-hidden,
  // which cut an inline dropdown off. Placed under the trigger, right-aligned, or above it when there is no room below.
  const open = () => {
    const r = triggerRef.current?.getBoundingClientRect();
    if (!r) return;
    const right = Math.max(8, window.innerWidth - r.right);
    setPos(r.bottom + 290 > window.innerHeight && r.top > 290 ? { right, bottom: window.innerHeight - r.top + 4 } : { right, top: r.bottom + 4 });
    setIsOpen(true);
  };

  useEffect(() => {
    if (!isOpen) return;
    const close = () => setIsOpen(false);
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!ref.current?.contains(t) && !panelRef.current?.contains(t)) close();
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", close, true); // a fixed menu would otherwise float away from its trigger
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", close, true);
    };
  }, [isOpen]);

  function stop(e: React.MouseEvent) {
    e.stopPropagation();
    e.preventDefault();
  }

  return (
    <div ref={ref} className="relative" onClick={stop}>
      <button
        ref={triggerRef}
        onClick={() => (isOpen ? setIsOpen(false) : open())}
        className={cn("rounded-theme p-1.5", triggerStyle === "onCover" ? "bg-black/10 text-white hover:bg-black/20" : "text-foreground-muted hover:bg-surface-muted")}
        aria-label="Project actions"
      >
        <MoreHorizontal className="h-4 w-4" />
      </button>

      {isOpen && pos && typeof document !== "undefined" && createPortal(
        <div ref={panelRef} style={pos} className="fixed z-50 w-48 rounded-theme border border-border bg-surface p-1.5 shadow-soft-lg">
          <MenuItem icon={Star} label={isFavorited ? "Unfavorite" : "Favorite"} onClick={() => { onToggleFavorite(); setIsOpen(false); }} active={isFavorited} />
          <MenuItem icon={Pin} label={isPinned ? "Unpin" : "Pin"} onClick={() => { onTogglePinned(); setIsOpen(false); }} active={isPinned} />
          {(canEdit || canDuplicate || canArchiveOrDelete) && <div className="my-1 h-px bg-border" />}
          {canEdit && <MenuItem icon={Pencil} label="Edit" onClick={() => { onEdit(); setIsOpen(false); }} />}
          {canDuplicate && <MenuItem icon={Copy} label="Duplicate" onClick={() => { onDuplicate(); setIsOpen(false); }} />}
          {canArchiveOrDelete &&
            (project.isArchived ? (
              <MenuItem icon={ArchiveRestore} label="Restore" onClick={() => { onRestore(); setIsOpen(false); }} />
            ) : (
              <MenuItem icon={Archive} label="Archive" onClick={() => { onArchive(); setIsOpen(false); }} />
            ))}
          {canArchiveOrDelete && <div className="my-1 h-px bg-border" />}
          {canArchiveOrDelete && <MenuItem icon={Trash2} label="Delete" danger onClick={() => { onDelete(); setIsOpen(false); }} />}
        </div>,
        document.body
      )}
    </div>
  );
}

function MenuItem({
  icon: Icon,
  label,
  onClick,
  danger,
  active,
}: {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  onClick: () => void;
  danger?: boolean;
  active?: boolean;
}) {
  return (
    <button
      onClick={onClick}
      className={cn(
        "flex w-full items-center gap-2.5 rounded-theme px-2.5 py-2 text-left text-sm",
        danger ? "text-error hover:bg-error/10" : "text-foreground hover:bg-surface-muted"
      )}
    >
      <Icon className={cn("h-4 w-4", active && "fill-current")} />
      {label}
    </button>
  );
}
