"use client";

import { useEffect, useState } from "react";
import { HardDrive } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { connectDrive, disconnectDrive, getDriveConnection } from "@/services/subtitleService";

const REASONS: Record<string, string> = {
  denied: "You didn't allow access.",
  drive_not_allowed: "The Drive permission was not ticked. Connect again and allow it.",
  different_browser: "Start the connection again from this page, at the usual Feedo address.",
};

/** The person's own Google Drive: with it connected, their jobs can read whatever they can open, without sharing each link. */
export function DriveConnection() {
  const [email, setEmail] = useState<string | null>(null);
  const [connected, setConnected] = useState<boolean | null>(null);   // null: not known yet
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    if (q.get("drive") === "error") setError(REASONS[q.get("reason") ?? ""] ?? "Couldn't connect Google Drive. Try again.");
    getDriveConnection()
      .then((s) => { setConnected(s.connected); setEmail(s.email); })
      .catch(() => setConnected(false));
  }, []);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong. Try again.");
    }
    setBusy(false);
  }

  return (
    <div className="rounded-theme bg-surface-muted p-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="flex items-center gap-1.5 text-sm font-medium text-foreground"><HardDrive className="h-4 w-4" /> Google Drive</p>
          <p className="text-xs text-foreground-muted">
            {connected
              ? `Connected: ${email}. Your jobs read any sheet, script and video this account can open. Read only.`
              : "Connect yours and your jobs read any sheet, script and video you can open, with nothing to share. Read only."}
          </p>
        </div>
        {connected ? (
          <Button type="button" variant="outline" size="sm" isLoading={busy} onClick={() => void run(async () => { await disconnectDrive(); setConnected(false); setEmail(null); })}>Disconnect</Button>
        ) : (
          <Button type="button" size="sm" isLoading={busy} disabled={connected === null} onClick={() => void run(connectDrive)}>Connect Google Drive</Button>
        )}
      </div>
      {error && <p role="alert" className="mt-2 text-xs text-error">{error}</p>}
    </div>
  );
}
