import { NextRequest, NextResponse } from "next/server";
import { FieldValue } from "firebase-admin/firestore";
import { adminDb } from "@/lib/server/firebaseAdmin";
import { readOAuthState, InvalidOAuthStateError } from "@/lib/server/oauthState";
import { DRIVE_SCOPE, saveDriveConnection } from "@/lib/server/driveConnection";
import { encryptSecret } from "@/lib/server/secretCrypto";

export const runtime = "nodejs";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const USERINFO_URL = "https://www.googleapis.com/oauth2/v2/userinfo";

function appUrl(): string {
  return (process.env.NEXT_PUBLIC_APP_URL || "https://otdfeedo.omtatvadigitals.com").replace(/\/$/, "");
}

/** Redirects back into the app with a short, non-sensitive result code — read client-side via plain `window.location.search` (not next/navigation's useSearchParams, which would require a Suspense boundary on that page for no real benefit here) by GmailConnectionSection. Never puts token material or verbose error detail in the URL. */
function resultRedirect(status: "connected" | "error", reason?: string) {
  const url = new URL("/settings/users", appUrl());
  url.searchParams.set("gmail", status);
  if (reason) url.searchParams.set("reason", reason);
  return NextResponse.redirect(url);
}

/** The same, back to the Subtitles page, for Connect Google Drive. */
function driveRedirect(status: "connected" | "error", reason?: string) {
  const url = new URL("/subtitles", appUrl());
  url.searchParams.set("drive", status);
  if (reason) url.searchParams.set("reason", reason);
  const response = NextResponse.redirect(url);
  response.cookies.set("drive_oauth", "", { path: "/api/auth/google", maxAge: 0 });
  return response;
}

/**
 * Step 2 of the Gmail Connect flow — Google redirects the user's
 * browser here after they approve (or deny) the consent screen. Exchanges
 * the one-time `code` for real tokens, records which Gmail address was
 * actually granted, and stores the connection encrypted under the UID
 * that /api/auth/google's signed `state` proves initiated this flow —
 * never a UID read from the query string or any client-supplied value.
 */
export async function GET(request: NextRequest) {
  const { searchParams } = request.nextUrl;

  // Which page to go back to; the state is verified properly below before anything is stored.
  let isDrive = false;
  try {
    isDrive = readOAuthState(searchParams.get("state")).purpose === "drive";
  } catch {
    // handled below
  }
  const back = isDrive ? driveRedirect : resultRedirect;

  const googleError = searchParams.get("error");
  if (googleError) {
    console.warn("[auth/google/callback] Google returned an error:", googleError);
    return back("error", googleError === "access_denied" ? "denied" : "google_error");
  }

  const code = searchParams.get("code");
  if (!code) {
    return back("error", "missing_code");
  }

  let uid: string;
  let nonce: string;
  try {
    ({ uid, nonce } = readOAuthState(searchParams.get("state")));
  } catch (err) {
    console.error("[auth/google/callback] state verification failed:", err instanceof InvalidOAuthStateError ? err.message : err);
    return back("error", "invalid_state");
  }
  if (isDrive && (!nonce || request.cookies.get("drive_oauth")?.value !== nonce)) {
    console.error("[auth/google/callback] Drive consent did not start in this browser, uid:", uid);
    return back("error", "different_browser");
  }

  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  const redirectUri = process.env.GOOGLE_REDIRECT_URI;
  if (!clientId || !clientSecret || !redirectUri) {
    console.error("[auth/google/callback] GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET/GOOGLE_REDIRECT_URI not configured.");
    return back("error", "server_not_configured");
  }

  let tokenResponse: Response;
  try {
    tokenResponse = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        code,
        redirect_uri: redirectUri,
        grant_type: "authorization_code",
      }),
    });
  } catch (err) {
    console.error("[auth/google/callback] network error exchanging code:", err instanceof Error ? err.message : err);
    return back("error", "token_exchange_failed");
  }

  if (!tokenResponse.ok) {
    const body = await tokenResponse.json().catch(() => null);
    // Google's token-exchange error body is safe to log in full — it's
    // an error CODE/description (e.g. "invalid_grant",
    // "redirect_uri_mismatch"), never token material.
    console.error("[auth/google/callback] token exchange rejected:", {
      status: tokenResponse.status,
      error: body?.error,
      error_description: body?.error_description,
    });
    return back("error", "token_exchange_failed");
  }

  const tokenData = await tokenResponse.json();
  const refreshToken: string | undefined = tokenData.refresh_token;
  const accessToken: string | undefined = tokenData.access_token;

  if (!accessToken) {
    console.error("[auth/google/callback] token response missing access_token.");
    return back("error", "token_exchange_failed");
  }
  if (!refreshToken) {
    // Shouldn't happen — the initiate route always sends
    // access_type=offline&prompt=consent — but Google's behavior
    // here isn't 100% guaranteed, so fail loudly with a clear,
    // actionable reason rather than silently storing nothing.
    console.error("[auth/google/callback] token response missing refresh_token for uid:", uid);
    return back("error", "no_refresh_token");
  }

  let userInfoResponse: Response;
  try {
    userInfoResponse = await fetch(USERINFO_URL, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
  } catch (err) {
    console.error("[auth/google/callback] network error fetching userinfo:", err instanceof Error ? err.message : err);
    return back("error", "userinfo_failed");
  }

  if (!userInfoResponse.ok) {
    // Body is Google's own error JSON (e.g. {"error":{"code":403,
    // "message":"Request had insufficient authentication scopes."}})
    // — never token material, safe to log in full for diagnosis. This
    // exact 403 is what "insufficient scope" looks like — see
    // GMAIL_OAUTH_SCOPES's comment in ../route.ts for why openid/
    // email/profile must be requested for this call to succeed at all.
    const body = await userInfoResponse.text().catch(() => "");
    console.error("[auth/google/callback] userinfo request failed:", {
      status: userInfoResponse.status,
      body: body.slice(0, 500),
    });
    return back("error", "userinfo_failed");
  }

  const userInfo = await userInfoResponse.json();
  const gmailEmail: string | undefined = userInfo.email;
  if (!gmailEmail) {
    console.error("[auth/google/callback] userinfo response missing email.");
    return back("error", "userinfo_failed");
  }

  if (isDrive) {
    // Google lets a person untick a permission on the consent screen.
    if (!String(tokenData.scope ?? "").split(" ").includes(DRIVE_SCOPE)) return back("error", "drive_not_allowed");
    try {
      await saveDriveConnection(uid, gmailEmail, refreshToken);
    } catch (err) {
      console.error("[auth/google/callback] Drive connection not saved for uid:", uid, err instanceof Error ? err.message : err);
      return back("error", "storage_failed");
    }
    console.log("[auth/google/callback] Drive connected", { uid });
    return back("connected");
  }

  const encryptedRefreshToken = encryptSecret(refreshToken);

  try {
    const docRef = adminDb().collection("gmail_connections").doc(uid);
    const existing = await docRef.get();
    await docRef.set(
      {
        uid,
        gmailEmail,
        refreshToken: encryptedRefreshToken,
        updatedAt: FieldValue.serverTimestamp(),
        ...(existing.exists ? {} : { createdAt: FieldValue.serverTimestamp() }),
      },
      { merge: true }
    );
  } catch (err) {
    console.error("[auth/google/callback] Firestore write failed for uid:", uid, err instanceof Error ? err.message : err);
    return back("error", "storage_failed");
  }

  console.log("[auth/google/callback] Gmail connected", { uid, gmailEmail });
  return resultRedirect("connected");
}
