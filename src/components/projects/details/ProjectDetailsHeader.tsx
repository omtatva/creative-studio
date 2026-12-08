"use client";

import { useState } from "react";
import { Pencil } from "lucide-react";
import { ProjectQuickActionsMenu } from "@/components/projects/ProjectQuickActionsMenu";
import { ProjectFormModal } from "@/components/projects/ProjectFormModal";
import { ConfirmModal } from "@/components/shared/ConfirmModal";
import { useProjectDetailsContext } from "@/contexts/ProjectDetailsContext";
import { useProjectActions } from "@/hooks/useProjectActions";
import { useAuthContext } from "@/contexts/AuthContext";
import { useToast } from "@/hooks/useToast";
import { useFeatureAccess } from "@/hooks/useFeatureAccess";
import { ProjectFormValues } from "@/lib/validations/project.schema";

/** Name + quick actions for a single project, above its tabs. Shared by every tab via the [projectId] layout. */
export function ProjectDetailsHeader() {
  const { project } = useProjectDetailsContext();
  const { firebaseUser } = useAuthContext();
  const actions = useProjectActions();
  const toast = useToast();
  const { can } = useFeatureAccess();

  const [isFormOpen, setIsFormOpen] = useState(false);
  const [isArchiveOpen, setIsArchiveOpen] = useState(false);
  const [isDeleteOpen, setIsDeleteOpen] = useState(false);

  if (!project) return null;

  const uid = firebaseUser?.uid ?? "";

  async function handleFormSubmit(values: ProjectFormValues & { coverImageFile: File | null }) {
    const result = await actions.update(project!.id, {
      name: values.name,
      description: values.description,
      color: values.color,
      icon: values.icon,
      statusId: values.statusId,
      priorityId: values.priorityId,
      startDate: values.startDate,
      dueDate: values.dueDate,
      tags: values.tags,
    });
    if (result.error === null) {
      toast.success("Project updated");
      setIsFormOpen(false);
    } else {
      toast.error(result.error ?? "Couldn't update project. Please try again.");
    }
  }

  return (
    <>
      {/* One slim line: which project you are in, and its actions. The banner, icon, description and progress bar were removed on request. */}
      <div className="flex items-center gap-2">
        <h1 className="min-w-0 truncate text-lg font-semibold text-foreground">{project.name}</h1>
        {can("projects.edit") && (
          <button
            onClick={() => setIsFormOpen(true)}
            className="rounded-theme p-1 text-foreground-muted hover:bg-surface-muted"
            aria-label="Edit project"
          >
            <Pencil className="h-3.5 w-3.5" />
          </button>
        )}
        <div className="ml-auto">
            <ProjectQuickActionsMenu
              project={project}
              currentUid={uid}
              onEdit={() => setIsFormOpen(true)}
              onDuplicate={async () => {
                const result = await actions.duplicate(project.id);
                if (result.error === null) toast.success(`Duplicated "${project.name}"`);
                else toast.error(result.error ?? "Couldn't duplicate project. Please try again.");
              }}
              onArchive={() => setIsArchiveOpen(true)}
              onRestore={async () => {
                const result = await actions.restore(project.id);
                if (result.error === null) toast.success("Project restored");
                else toast.error(result.error ?? "Couldn't restore project. Please try again.");
              }}
              onDelete={() => setIsDeleteOpen(true)}
              onToggleFavorite={async () => {
                const result = await actions.toggleFavorite(project.id, project.favoritedBy.includes(uid));
                if (result.error !== null) toast.error(result.error ?? "Couldn't update favorite. Please try again.");
              }}
              onTogglePinned={async () => {
                const result = await actions.togglePinned(project.id, project.pinnedBy.includes(uid));
                if (result.error !== null) toast.error(result.error ?? "Couldn't update pin. Please try again.");
              }}
            />
        </div>
      </div>

      <ProjectFormModal
        isOpen={isFormOpen}
        onClose={() => setIsFormOpen(false)}
        project={project}
        onSubmit={handleFormSubmit}
        isSubmitting={actions.isSubmitting}
      />

      <ConfirmModal
        isOpen={isArchiveOpen}
        onClose={() => setIsArchiveOpen(false)}
        onConfirm={async () => {
          const result = await actions.archive(project.id);
          if (result.error === null) toast.success("Project archived");
          else toast.error(result.error ?? "Couldn't archive project. Please try again.");
          setIsArchiveOpen(false);
        }}
        title="Archive project?"
        description={`"${project.name}" will move to the Archive section. You can restore it anytime.`}
        confirmLabel="Archive"
        isSubmitting={actions.isSubmitting}
      />

      <ConfirmModal
        isOpen={isDeleteOpen}
        onClose={() => setIsDeleteOpen(false)}
        onConfirm={async () => {
          const result = await actions.remove(project.id, true);
          if (result.error === null) toast.success("Project deleted");
          else toast.error(result.error ?? "Couldn't delete project. Please try again.");
          setIsDeleteOpen(false);
        }}
        title="Delete project?"
        description={`This permanently deletes "${project.name}" and its cover image. This can't be undone.`}
        confirmLabel="Delete"
        isDanger
        isSubmitting={actions.isSubmitting}
      />
    </>
  );
}
