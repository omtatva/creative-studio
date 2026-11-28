// The worker's ONLY way to touch application state: authenticated calls to the backend's /api/internal/video-processing/{action}.
// Identity = a Google-signed ID token for the job's own service account. In Cloud Run it comes from the metadata server (no key, no IAM grant).
// GOOGLE_APPLICATION_CREDENTIALS (a key file) is supported for LOCAL TESTS ONLY; the production job has no key.
import crypto from "node:crypto";
import fs from "node:fs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function metadataIdToken(audience) {
  const r = await fetch(`http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity?audience=${encodeURIComponent(audience)}&format=full`, { headers: { "Metadata-Flavor": "Google" } });
  if (!r.ok) throw new Error(`metadata identity ${r.status}`);
  return (await r.text()).trim();
}

async function keyFileIdToken(keyFile, audience) {
  const key = JSON.parse(fs.readFileSync(keyFile, "utf8"));
  const now = Math.floor(Date.now() / 1000);
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const unsigned = `${enc({ alg: "RS256", typ: "JWT", kid: key.private_key_id })}.${enc({ iss: key.client_email, sub: key.client_email, aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600, target_audience: audience })}`;
  const sig = crypto.createSign("RSA-SHA256").update(unsigned).sign(key.private_key, "base64url");
  const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${sig}` }) });
  const j = await r.json().catch(() => ({}));
  if (!j.id_token) throw new Error(`id token exchange failed (${r.status})`);
  return j.id_token;
}

/** A cached Google-signed ID token for `audience`, refreshed 5 minutes before it expires. */
export function idTokenSource(audience, { keyFile = process.env.GOOGLE_APPLICATION_CREDENTIALS } = {}) {
  let cached = null;
  return async () => {
    if (cached && cached.exp - 300 > Date.now() / 1000) return cached.token;
    const token = keyFile ? await keyFileIdToken(keyFile, audience) : await metadataIdToken(audience);
    const exp = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()).exp ?? 0;
    cached = { token, exp };
    return token;
  };
}

/**
 * The backend API. Network errors and 5xx are retried (4 attempts, exponential backoff); 4xx are not. 410 -> { gone: true } (file deleted),
 * 409 -> { stale: true } (another attempt owns the file now). URLs and tokens are never logged.
 */
export function makeApi({ baseUrl, getToken, fetchImpl = fetch, retryBaseMs = 500 }) {
  async function call(action, body) {
    for (let attempt = 1; ; attempt++) {
      let res;
      try {
        res = await fetchImpl(`${baseUrl}/${action}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${await getToken()}` }, body: JSON.stringify(body) });
      } catch (err) {
        if (attempt >= 4) throw new Error(`callback ${action} unreachable`);
        await sleep(retryBaseMs * 2 ** attempt);
        continue;
      }
      const json = await res.json().catch(() => ({}));
      if (res.status === 410) return { gone: true };
      if (res.status === 409) return { stale: true };
      if (res.ok) return json;
      if (res.status >= 500 && attempt < 4) { await sleep(retryBaseMs * 2 ** attempt); continue; }
      throw Object.assign(new Error(`callback ${action} failed (${res.status})`), { status: res.status });
    }
  }
  return {
    claim: (fileId) => call("claim", { fileId }),
    heartbeat: (fileId, claimId) => call("heartbeat", { fileId, claimId }),
    complete: (fileId, claimId, result) => call("complete", { fileId, claimId, ...result }),
    fail: (fileId, claimId, code) => call("fail", { fileId, claimId, code }),
  };
}

/** PUT a local file to a signed upload URL (the URL is pinned to ONE object name and content type by the backend). */
export async function uploadToSignedUrl(url, filePath, contentType) {
  const size = fs.statSync(filePath).size;
  const res = await fetch(url, { method: "PUT", headers: { "Content-Type": contentType, "Content-Length": String(size) }, body: fs.createReadStream(filePath), duplex: "half" });
  await res.arrayBuffer().catch(() => undefined);
  if (!res.ok) throw new Error(`upload failed (${res.status})`);
}
