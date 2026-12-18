"use client";

import { useEffect, useState } from "react";
import { SettingsSection } from "@/components/settings/SettingsSection";
import { PermissionMatrix } from "@/components/settings/PermissionMatrix";
import { PageAccessEditor } from "@/components/settings/PageAccessEditor";
import { ToggleSwitch } from "@/components/ui/ToggleSwitch";
import { Button } from "@/components/ui/Button";
import { Loader } from "@/components/ui/Loader";
import { useCustomRoles } from "@/hooks/useCustomRoles";
import { SuperAdminOnly } from "@/components/auth/SuperAdminOnly";
import { useCurrentMemberRole } from "@/hooks/useCurrentMemberRole";
import { useWorkspaceSettings } from "@/hooks/useWorkspaceSettings";
import { useWorkspaceContext } from "@/contexts/WorkspaceContext";
import { useAuthContext } from "@/contexts/AuthContext";
import { useToast } from "@/hooks/useToast";
import { updateRole } from "@/services/roleService";
import { DEFAULT_SIDEBAR_CONFIG, DEFAULT_FIELD_SECURITY_SETTINGS } from "@/lib/constants/settingsDefaults";
import { SidebarConfigSettings, FieldSecuritySettings } from "@/types/settings.types";

/** A workspace saved before a page existed (e.g. Subtitles) has no entry for it: add the missing ones, where the sidebar already shows them. */
function withAllPages(config: SidebarConfigSettings): SidebarConfigSettings {
  const have = new Set(config.items.map((i) => i.key));
  const missing = DEFAULT_SIDEBAR_CONFIG.items
    .filter((d) => !have.has(d.key))
    .map((d) => ({ ...d, order: d.key === "subtitles" ? 11.5 : 999 })); // the same place Sidebar.tsx puts it
  return missing.length ? { ...config, items: [...config.items, ...missing] } : config;
}
import { TaskActor } from "@/types/task.types";

const WIDGET_LABELS: Record<string, string> = {
  welcomeBanner: "Welcome banner", analyticsCards: "Status cards and video pipeline", recentProjects: "Recent projects",
  pendingReviews: "What needs attention", myTasks: "My tasks", quickActions: "Banner buttons (upload, new project)", storageUsage: "Storage usage",
};

const FIELD_TOGGLES: { key: keyof FieldSecuritySettings; label: string; wired: boolean }[] = [
  { key: "hideStorage", label: "Hide Storage", wired: true },
  { key: "hideReviews", label: "Hide Reviews", wired: true },
  { key: "hideAI", label: "Hide AI", wired: true },
  { key: "hideSalary", label: "Hide Salary", wired: false },
  { key: "hideCost", label: "Hide Cost", wired: false },
  { key: "hideBilling", label: "Hide Billing", wired: false },
];

/**
 * Everything here is dynamic — no hardcoded permission list
 * (PERMISSION_CATALOG is generated from PERMISSION_MODULES ×
 * PERMISSION_ACTIONS) and no hardcoded roles (roles come from
 * useCustomRoles, the same Firestore-backed roles the Roles page
 * manages). This page edits the SAME CustomRole.permissions array
 * Roles' form modal edits — one role, one permissions field, two
 * different editing surfaces.
 */
function AccessControlPageContent() {
  const { roles, isLoading: isLoadingRoles } = useCustomRoles();
  const { settings, isLoading: isLoadingSettings, save } = useWorkspaceSettings();
  const { canManageMembers, isLoading: isLoadingRole } = useCurrentMemberRole();
  const { workspaceId } = useWorkspaceContext();
  const { firebaseUser, profile } = useAuthContext();
  const toast = useToast();

  const actor: TaskActor = {
    uid: firebaseUser?.uid ?? "",
    displayName: profile?.displayName ?? firebaseUser?.displayName ?? "Unknown",
    photoURL: profile?.photoURL ?? firebaseUser?.photoURL ?? null,
    email: profile?.email ?? firebaseUser?.email ?? "",
  };

  const [selectedRoleId, setSelectedRoleId] = useState<string | null>(null);
  const [sidebarDraft, setSidebarDraft] = useState<SidebarConfigSettings>(DEFAULT_SIDEBAR_CONFIG);
  const [fieldDraft, setFieldDraft] = useState<FieldSecuritySettings>(DEFAULT_FIELD_SECURITY_SETTINGS);
  const [isSavingSidebar, setIsSavingSidebar] = useState(false);

  useEffect(() => {
    if (roles.length > 0 && !selectedRoleId) setSelectedRoleId(roles[0]?.id ?? null);
  }, [roles, selectedRoleId]);

  useEffect(() => {
    if (settings) {
      setSidebarDraft(withAllPages(settings.sidebarConfig ?? DEFAULT_SIDEBAR_CONFIG));
      setFieldDraft(settings.fieldSecurity ?? DEFAULT_FIELD_SECURITY_SETTINGS);
    }
  }, [settings]);

  const selectedRole = roles.find((r) => r.id === selectedRoleId) ?? null;

  async function handleTogglePermission(key: string) {
    if (!selectedRole || !workspaceId) return;
    const previousPermissions = selectedRole.permissions;
    const next = previousPermissions.includes(key)
      ? previousPermissions.filter((k) => k !== key)
      : [...previousPermissions, key];
    try {
      await updateRole(workspaceId, selectedRole.id, { permissions: next }, actor, previousPermissions);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't update permission");
    }
  }

  async function handleToggleModule(moduleKeys: string[], grantAll: boolean) {
    if (!selectedRole || !workspaceId) return;
    const previousPermissions = selectedRole.permissions;
    const withoutModule = previousPermissions.filter((k) => !moduleKeys.includes(k));
    const next = grantAll ? [...withoutModule, ...moduleKeys] : withoutModule;
    try {
      await updateRole(workspaceId, selectedRole.id, { permissions: next }, actor, previousPermissions);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't update permissions");
    }
  }

  async function handleSaveSidebar() {
    setIsSavingSidebar(true);
    try {
      await save({ sidebarConfig: sidebarDraft, fieldSecurity: fieldDraft });
      toast.success("Access control settings saved");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't save settings");
    } finally {
      setIsSavingSidebar(false);
    }
  }

  if (isLoadingSettings || isLoadingRole) return <Loader label="Loading access control..." />;

  if (!canManageMembers) {
    return (
      <div className="flex flex-col gap-2">
        <h1 className="text-xl font-semibold text-foreground">Access Control</h1>
        <p className="text-sm text-foreground-muted">Only the platform administrator can view this page.</p>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-xl font-semibold text-foreground">Access Control</h1>
        <p className="mt-1 text-sm text-foreground-muted">Module permissions, page visibility, and field-level security.</p>
      </div>

      <SettingsSection title="Module permissions" description="Pick a role, then grant permissions per module and action.">
        {isLoadingRoles ? (
          <Loader label="Loading roles..." />
        ) : (
          <div className="flex flex-col gap-4">
            <select
              value={selectedRoleId ?? ""}
              onChange={(e) => setSelectedRoleId(e.target.value)}
              className="h-10 w-full max-w-xs rounded-theme border border-border bg-surface px-3 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-primary/50"
            >
              {roles.map((role) => (
                <option key={role.id} value={role.id}>{role.name}</option>
              ))}
            </select>

            {selectedRole && (
              <PermissionMatrix granted={selectedRole.permissions} onToggle={handleTogglePermission} onToggleModule={handleToggleModule} />
            )}
          </div>
        )}
      </SettingsSection>

      <SettingsSection
        title="Page access"
        description="Hide, disable, rename, or reorder sidebar items — applied to every member's sidebar."
        action={<Button size="sm" onClick={handleSaveSidebar} isLoading={isSavingSidebar}>Save changes</Button>}
      >
        <PageAccessEditor items={sidebarDraft.items} onChange={(items) => setSidebarDraft({ ...sidebarDraft, items })} />
      </SettingsSection>

      <SettingsSection
        title="Subtitles for members"
        description="Owners and admins always have Subtitles. Switch this on to give it to this workspace's members too, without changing their role."
        action={<Button size="sm" onClick={handleSaveSidebar} isLoading={isSavingSidebar}>Save changes</Button>}
      >
        <ToggleSwitch
          checked={fieldDraft.membersUseSubtitles === true}
          onChange={(v) => setFieldDraft({ ...fieldDraft, membersUseSubtitles: v })}
          label="Members can use Subtitles"
          description="They can start subtitle and upscale jobs (every job has a cost) and cancel their own. Viewers never can."
        />
      </SettingsSection>

      <SettingsSection title="Dashboard widgets" description="Hide individual dashboard widgets workspace-wide.">
        <div className="flex flex-col gap-3">
          {/* workspaces saved before the dashboard redesign may still list widgets that no longer exist */}
          {sidebarDraft.widgets.filter((w) => w.key in WIDGET_LABELS).map((widget) => (
            <ToggleSwitch
              key={widget.key}
              checked={!widget.isHidden}
              onChange={(checked) =>
                setSidebarDraft({
                  ...sidebarDraft,
                  widgets: sidebarDraft.widgets.map((w) => (w.key === widget.key ? { ...w, isHidden: !checked } : w)),
                })
              }
              label={WIDGET_LABELS[widget.key] ?? widget.key}
            />
          ))}
        </div>
      </SettingsSection>

      <SettingsSection title="Field-level security" description="Hide entire feature areas workspace-wide.">
        <div className="flex flex-col gap-4">
          {FIELD_TOGGLES.map(({ key, label, wired }) => (
            <div key={key}>
              <ToggleSwitch checked={fieldDraft[key] === true} onChange={(v) => setFieldDraft({ ...fieldDraft, [key]: v })} label={label} />
              {!wired && <p className="mt-1 text-xs text-foreground-muted">No corresponding data exists in this app yet — stored for future use, not currently enforced.</p>}
            </div>
          ))}
        </div>
      </SettingsSection>
    </div>
  );
}

/** Roles, module permissions, page/widget/field access: platform Super Admin only — see SuperAdminOnly. */
export default function AccessControlPage() {
  return (
    <SuperAdminOnly title="Access Control">
      <AccessControlPageContent />
    </SuperAdminOnly>
  );
}
