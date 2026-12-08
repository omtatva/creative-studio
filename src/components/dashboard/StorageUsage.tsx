"use client";

import Link from "next/link";
import { HardDrive } from "lucide-react";
import { Card, CardHeader, CardTitle } from "@/components/ui/Card";
import { useEntitlements } from "@/contexts/EntitlementsContext";
import { formatFileLimit } from "@/lib/constants/creativeFiles";
import { ROUTES } from "@/lib/constants/routes";

/** Dashboard storage widget — used and total both come from the resolved entitlement policy (no local fallback limit). */
export function StorageUsage() {
  const { entitlements } = useEntitlements();
  const used = entitlements?.storage.usedBytes ?? 0;
  const limit = entitlements?.storage.limitBytes ?? null;
  const percent = limit ? Math.min(100, (used / limit) * 100) : 0;

  return (
    <Link href={ROUTES.settingsStorage}>
      <Card className="transition-colors hover:bg-surface-muted">
        <CardHeader>
          <CardTitle>Storage Usage</CardTitle>
          <HardDrive className="h-4 w-4 text-foreground-muted" />
        </CardHeader>
        <div className="flex items-center gap-4">
          <div
            className="flex h-14 w-14 shrink-0 items-center justify-center rounded-full shadow-[0_5px_0_rgb(var(--color-primary)/0.3)]"
            style={{ background: `conic-gradient(rgb(var(--color-primary)) 0 ${percent}%, rgb(var(--color-border)) 0)` }}
          >
            <span className="flex h-9 w-9 items-center justify-center rounded-full bg-surface text-[11px] font-medium text-foreground">{limit ? `${Math.round(percent)}%` : "∞"}</span>
          </div>
          <p className="text-xs text-foreground-muted">
            {entitlements ? `${formatFileLimit(used)} of ${limit ? formatFileLimit(limit) : "unlimited"} used` : "Loading..."}
          </p>
        </div>
      </Card>
    </Link>
  );
}
