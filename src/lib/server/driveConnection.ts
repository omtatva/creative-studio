import "server-only";
import { FieldValue } from "firebase-admin/firestore";
import { adminDb } from "@/lib/server/firebaseAdmin";
import { decryptSecret, encryptSecret, type EncryptedSecret } from "@/lib/server/secretCrypto";

/**
 * A person's own Google Drive, connected so that subtitle jobs they start can READ what they can open (the script sheet, the script docs and the
 * episode videos) without sharing each one with the worker's service account. Read only; the worker still writes with its own account.
 * The refresh token is encrypted, lives in drive_connections/{uid} (no client access: Firestore denies what no rule allows) and never leaves the
 * server: the worker is handed short-lived access tokens only.
 */
export const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.readonly";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const doc = (uid: string) => adminDb().collection("drive_connections").doc(uid);

export async function driveConnectionEmail(uid: string): Promise<string | null> {
  const snap = await doc(uid).get();
  return snap.exists ? ((snap.data()?.email as string | undefined) ?? "") : null;
}

export async function saveDriveConnection(uid: string, email: string, refreshToken: string): Promise<void> {
  const ref = doc(uid);
  const existing = await ref.get();
  await ref.set(
    { uid, email, refreshToken: encryptSecret(refreshToken), updatedAt: FieldValue.serverTimestamp(), ...(existing.exists ? {} : { createdAt: FieldValue.serverTimestamp() }) },
    { merge: true }
  );
}

/** A fresh access token (about an hour) for this person's Drive, or null when it isn't connected or Google no longer accepts the permission. */
export async function driveAccessToken(uid: string): Promise<{ accessToken: string; expiresIn: number } | null> {
  const snap = await doc(uid).get();
  const clientId = process.env.GOOGLE_CLIENT_ID, clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  if (!snap.exists || !clientId || !clientSecret) return null;
  try {
    const refreshToken = decryptSecret(snap.data()?.refreshToken as EncryptedSecret);
    const res = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: "refresh_token" }),
    });
    const data = (await res.json().catch(() => null)) as { access_token?: unknown; expires_in?: unknown; error?: unknown } | null;
    if (!res.ok || typeof data?.access_token !== "string") {
      console.error("[drive] token refresh failed", { uid, status: res.status, error: data?.error });
      return null;
    }
    return { accessToken: data.access_token, expiresIn: typeof data.expires_in === "number" ? data.expires_in : 3000 };
  } catch (err) {
    console.error("[drive] token refresh failed", { uid, message: err instanceof Error ? err.message : String(err) });
    return null;
  }
}

/**
 * Revoking a token at Google ends EVERY permission that Google account gave this app, so it is skipped while the other connection (Gmail or Drive)
 * of this person uses the same Google account: only the stored token is deleted then.
 */
export async function disconnectDrive(uid: string): Promise<void> {
  const [snap, gmail] = await Promise.all([doc(uid).get(), adminDb().collection("gmail_connections").doc(uid).get()]);
  if (!snap.exists) return;
  if (!(gmail.exists && gmail.data()?.gmailEmail === snap.data()?.email)) {
    try {
      await fetch(`${REVOKE_URL}?token=${encodeURIComponent(decryptSecret(snap.data()?.refreshToken as EncryptedSecret))}`, { method: "POST" });
    } catch (err) {
      console.error("[drive] revoke failed (the connection is still deleted)", { uid, message: err instanceof Error ? err.message : String(err) });
    }
  }
  await doc(uid).delete();
}
