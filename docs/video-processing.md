# Background video processing (Cloud Run Job + FFmpeg, backend-mediated)

## What it does
After an upload is **final** (multipart `/api/uploads/complete` or classic `/api/files/finalize`), the server marks the file `processing.status = "queued"` and starts a **Cloud Run Job** that reads the **original** and produces:

| Output | Where | Notes |
|---|---|---|
| Metadata | `files/{id}.processing.metadata` | duration, width × height, frame rate, video/audio codec, container, bit rate (ffprobe), sanitized by the backend |
| Thumbnail | `…/files/{id}/derived/{claimId}/thumb.jpg` | 640 px JPEG (separate from the client-made `thumbnailUrl`) |
| Playback proxy | `…/files/{id}/derived/{claimId}/proxy-720p.mp4` | H.264/AAC, ≤720p, ≤3 Mbps, **same frame timing** (`-fps_mode passthrough`), `+faststart` |

The **original object is only read, never written**. `storagePath` always points at the original; downloads (`/api/files/download`, external reviewers) only ever resolve `storagePath`. Deleting a file deletes the whole `files/{id}/` folder including `derived/`.

States (`files/{id}.processing.status`): `queued → processing → ready | failed | unsupported`. In the UI: Uploading / Finalizing, **Processing**, ready (no badge), **Processing failed** (+ Retry). `unsupported` (corrupt / no video stream) is final.

## Architecture (Option 1: the job holds NO data permissions)
The job's service account (`feedo-video-processor@…`) has **no Firestore, no Storage and no signing permission**. Everything goes through the backend:

```
App Hosting backend (runtime SA)                           Cloud Run Job (feedo-video-processor SA, no roles)
  enqueue: files/{id}.processing = queued, run job(FILE_ID) ─▶ main.mjs
  /api/internal/video-processing/claim      ◀── ID token ── claim(fileId)
     tx: -> processing, claimId, lease 15 min; processing_claims/{claimId}
     returns READ URL (original) + 2 WRITE URLs pinned to derived/{claimId}/…, valid 3 h
                                                             ffprobe / ffmpeg stream the READ URL, PUT outputs to the WRITE URLs
  /heartbeat   (every 5 min, current claim only)   ◀───────
  /complete    verifies outputs exist in GCS, publishes  ◀─ metadata + proxy generated | skip-reason code
  /fail        fixed server-side messages, deletes outputs ◀ code: corrupt | no_video | timeout | error
  /reconcile   housekeeping (also runs on every claim and, throttled, on enqueue/retry)
```

- **Caller authentication** (`src/lib/server/processorAuth.ts`): a Google-signed ID token (RS256, Google JWKS, `iss` accounts.google.com, `aud` = `VIDEO_PROCESSOR_AUDIENCE`, `email` = `VIDEO_PROCESSOR_CALLER` and verified, `exp`/`iat` with 60 s skew). In Cloud Run the job gets this token from the metadata server — no key, no IAM grant. Unset env ⇒ the routes answer 404.
- **The request only names the file and echoes the opaque `claimId`**; every path, status and message is derived from the file record. A file whose `storagePath` is not directly inside its own `workspaces/{ws}/projects/{p}/files/{id}/` folder is refused.
- **Per-claim output folders**: a superseded worker (lease lapsed, someone else took over) can only ever write its own `derived/{claimId}/` folder, which is never published and is deleted at takeover / on its next callback / by reconciliation. Published outputs cannot be overwritten.
- **`processing_claims/{claimId}`** (server-only, Firestore rules deny all client access) records exactly which two objects a claim may produce. It is removed only by `complete`, `fail` or reconciliation — deliberately **no TTL**, so outputs can always be found and cleaned.
- **Reconciliation** (crash-after-upload safety net): a claim older than the signed-URL lifetime + 20 min (3 h 20 min) can no longer write. Then: published claim → keep outputs, forget record; still `processing` (worker died) → file marked `failed` ("Processing stopped unexpectedly.", retryable), outputs deleted; anything else (superseded, failed, file deleted) → outputs deleted. Idempotent.
- **Published result is preserved until replaced**: `processing.{metadata,thumbnailPath,proxyPath,proxyBytes,proxyContentType,proxySkipped,publishedClaimId,publishedAt}` is the PUBLISHED result. Queueing, retry, claim, heartbeat, failure, supersession and reconciliation never change it (field-path updates / carried over), so a file that is being reprocessed — or whose reprocessing failed — keeps playing its last good proxy. Only a successful `complete` replaces it, in ONE transaction (thumbnail, proxy and `publishedClaimId` switch together).
- **Replaced objects outlive open players**: the same transaction writes `processing_cleanups/{claimId}` (server-only, deny-all rules) listing the replaced objects with `cleanupAfter = publishedAt + 4 h` (the preview-ticket lifetime). Reconciliation deletes them after that. A ticket issued before the swap keeps streaming the old proxy until then; afterwards it gets 404 and the player falls back to the original. Every deletion re-reads the file and never deletes an object the record currently references.
- **Idempotency / retries**: duplicate `complete`/`fail` → 200 `already`; lost responses are retried by the worker (network errors and 5xx, 4 attempts; 4xx never), 410 = file deleted, 409 = claim no longer current (stop, upload nothing more). Attempts are capped at 3 per file; a person can press Retry (`POST /api/files/processing`).
- File deleted mid-run → 410 on the next callback, the claim's outputs are deleted, its record is kept until reconciliation (catches uploads made after that).

## Playback
`POST /api/files/preview` returns a proxy ticket whenever the file has a PUBLISHED proxy (inside its own `derived/` folder; its duration was verified against the original, ±max(0.25 s, 1 %), before publishing) — also while a newer run is queued, processing or failed. The ticket stream accepts this file's own `derived/{claimId}/proxy-720p.mp4` objects, so a ticket issued before a swap keeps working while the replaced proxy is kept. Otherwise — or if the player's `<video>` errors on the proxy (the page then re-requests `quality:"original"`) — the original is played. Comments/markers are stored in **seconds on the original's timeline**. Version comparison and external reviewer playback still use the original.

## Limits
- Sources longer than 4 h or already small (≤720p and < 3.5 Mbps) get metadata + thumbnail and a recorded `proxySkipped` reason.
- Signed URLs live 3 h; the job's task timeout must stay below that (2 h). A run killed by the timeout sends no callback: its lease lapses (another attempt may take over) and reconciliation marks it failed after 3 h 20 min.
- The proxy is built on the job's memory-backed temp disk: memory ≥ proxy size (3 Mbps ⇒ ~1.35 GB per hour of video).

## Deploy
See `docs/cloud-run-job-runbook.md` (v7, Option 1) and the read-only pre-deploy check `docs/infra/verify-before-deploy.sh`. Nothing there is applied without explicit approval.

## Local development / tests
The dev server needs `VIDEO_PROCESSOR_CALLER` (client e-mail of the local test key), `VIDEO_PROCESSOR_AUDIENCE` (e.g. `feedo-local-processor-test`) and `VIDEO_PROCESSOR_LOCAL_CMD`, e.g. the worker image with the key mounted read-only:
`docker run --rm -v "<key>:/key.json:ro" -e GOOGLE_APPLICATION_CREDENTIALS=/key.json -e VIDEO_PROCESSOR_CALLBACK_URL=http://host.docker.internal:3000/api/internal/video-processing -e VIDEO_PROCESSOR_AUDIENCE -e FILE_ID feedo-vp:opt1`
(the key file is used ONLY to mint the worker's ID token locally; the production job has no key).
Tests: `scripts/qa/large-files/proc_callback_e2e.cjs` (auth, scope, ownership, supersede, reconciliation), `callbacks_retry_test.cjs`, `proc_e2e.cjs` (full pipeline via the app), `race_delete_repro.cjs`, `rules_emulator_test.cjs`.
