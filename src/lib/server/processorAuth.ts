import "server-only";
import { createPublicKey, createVerify, type JsonWebKey } from "crypto";

/**
 * Authenticates the video-processor Cloud Run Job when it calls back into the backend.
 *
 * The job sends a GOOGLE-SIGNED ID token for its own service account (minted by the Cloud Run metadata server; no key, no IAM grant needed).
 * This verifies it with Node's crypto against Google's published signing keys — no extra dependency:
 *   RS256 signature by a current Google key · iss accounts.google.com · aud == VIDEO_PROCESSOR_AUDIENCE · not expired · email == VIDEO_PROCESSOR_CALLER · email_verified.
 * When either env var is unset the callback API is DISABLED (404), so nothing is exposed until it is deliberately configured.
 */
const GOOGLE_CERTS = "https://www.googleapis.com/oauth2/v3/certs";
const ISSUERS = new Set(["https://accounts.google.com", "accounts.google.com"]);
const CLOCK_SKEW_S = 60;

let jwksCache: { keys: Record<string, JsonWebKey>; until: number } | null = null;
async function googleKeys(force = false): Promise<Record<string, JsonWebKey>> {
  if (!force && jwksCache && jwksCache.until > Date.now()) return jwksCache.keys;
  const res = await fetch(GOOGLE_CERTS);
  if (!res.ok) throw new Error(`Google certs ${res.status}`);
  const body = (await res.json()) as { keys: (JsonWebKey & { kid: string })[] };
  const maxAge = Number(/max-age=(\d+)/.exec(res.headers.get("cache-control") ?? "")?.[1] ?? 3600);
  jwksCache = { keys: Object.fromEntries(body.keys.map((k) => [k.kid, k])), until: Date.now() + Math.min(maxAge, 6 * 3600) * 1000 };
  return jwksCache.keys;
}

const b64url = (s: string) => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");

export function processorCallbacksConfigured(): boolean {
  return !!(process.env.VIDEO_PROCESSOR_CALLER && process.env.VIDEO_PROCESSOR_AUDIENCE);
}

export type CallerCheck = { ok: true } | { ok: false; status: number; error: string };

export async function verifyProcessorCaller(request: Request): Promise<CallerCheck> {
  return verifyGoogleCaller(request, process.env.VIDEO_PROCESSOR_CALLER, process.env.VIDEO_PROCESSOR_AUDIENCE);
}

/** The subtitle worker authenticates the same way, with its own service account and audience (SUBTITLE_WORKER_CALLER / SUBTITLE_WORKER_AUDIENCE). */
export async function verifySubtitleWorkerCaller(request: Request): Promise<CallerCheck> {
  return verifyGoogleCaller(request, process.env.SUBTITLE_WORKER_CALLER, process.env.SUBTITLE_WORKER_AUDIENCE);
}

async function verifyGoogleCaller(request: Request, caller: string | undefined, audience: string | undefined): Promise<CallerCheck> {
  if (!caller || !audience) return { ok: false, status: 404, error: "Not found." };
  const header = request.headers.get("authorization") ?? "";
  if (!header.startsWith("Bearer ")) return { ok: false, status: 401, error: "Missing token." };
  const parts = header.slice(7).trim().split(".");
  if (parts.length !== 3) return { ok: false, status: 401, error: "Invalid token." };
  const [h64, p64, s64] = parts as [string, string, string];
  try {
    const head = JSON.parse(b64url(h64).toString("utf8")) as { alg?: string; kid?: string };
    const claims = JSON.parse(b64url(p64).toString("utf8")) as { iss?: string; aud?: string; exp?: number; iat?: number; email?: string; email_verified?: boolean };
    if (head.alg !== "RS256" || !head.kid) return { ok: false, status: 401, error: "Invalid token." };
    let jwk = (await googleKeys())[head.kid];
    if (!jwk) jwk = (await googleKeys(true))[head.kid]; // key rotation
    if (!jwk) return { ok: false, status: 401, error: "Invalid token." };
    const verifier = createVerify("RSA-SHA256");
    verifier.update(`${h64}.${p64}`);
    if (!verifier.verify(createPublicKey({ key: jwk, format: "jwk" }), b64url(s64))) return { ok: false, status: 401, error: "Invalid token." };
    const now = Math.floor(Date.now() / 1000);
    if (!claims.iss || !ISSUERS.has(claims.iss) || claims.aud !== audience || typeof claims.exp !== "number" || claims.exp + CLOCK_SKEW_S < now || (claims.iat ?? 0) - CLOCK_SKEW_S > now) {
      return { ok: false, status: 401, error: "Invalid token." };
    }
    if (claims.email !== caller || claims.email_verified !== true) return { ok: false, status: 403, error: "Caller not allowed." };
    return { ok: true };
  } catch {
    return { ok: false, status: 401, error: "Invalid token." };
  }
}
