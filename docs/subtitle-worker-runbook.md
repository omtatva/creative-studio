# Subtitle worker: production runbook

STATUS (2026-12-10): steps 1-4 done with the owner's approval. Drive + Sheets APIs on (Cloud Build was already on); service account feedo-subtitle-worker created with NO project roles and only Token Creator on itself; image built with Cloud Build: asia-south1-docker.pkg.dev/creative-studio-176c0/feedo/subtitle-worker@sha256:3a788f77619c5fa5b4f4a48a40977eec053110988e1bce47f4582a5501ecf9f1 (tag v1, build 4m29s). The build needed three temporary grants to the Compute default SA (objectViewer on the cloudbuild bucket, artifactregistry.writer on repo feedo, logging.logWriter) - all removed afterwards and verified. Job feedo-subtitle-worker created in asia-south1 pinned to that digest (4 CPU, 8Gi, task timeout 21600 s, max retries 0, parallelism 20, 3 env vars, job IAM policy empty, no executions). A first create attempt ran against another project (decoded-reducer-498215-u2) because the Cloud Shell project was not set; it was refused (actAs) and nothing was created there. Steps 5-7 not run. The code is `workers/subtitle-worker/` (Python) and `src/lib/server/subtitleJobs*.ts` + `/api/subtitles/*` +
`/api/internal/subtitle-jobs/*` (Feedo). Every step that changes production needs its own explicit approval; the exact permission is shown in the step.


UPDATE (2026-12-10): steps 5-6 done (feedoJobTrigger on this job for the App Hosting SA; the four SUBTITLE_WORKER_* variables pushed). First real runs: a sheet not shared with the worker gave 403; durations in the sheet are decimal minutes (fixed, image v2 sha256:cf71c603d2d39a61a278b0bbe1a727e7c2dfc017234a512410bc0cccf4d490e9); an upload into a My Drive folder is refused by Google ("Service Accounts do not have storage quota"), so show folders must be in a Shared drive where the worker is a Content manager. EP 1 of a real show then went through (97.4% script match, SRT 163 s, burned 1080 362 s).
Next (image v3, after approval): the "SRT" mode is the client's SRT run - subtitles burned in the show's look (Poppins Bold, sizes measured on delivered finals; pixel-identical to the client setup), into the show's own finals folder and file names, with a per-show settings record (`subtitle_shows`), a style preview on a real frame (`subtitle_previews`, worker env PREVIEW_ID, one task, nothing written to Drive), 16:9 centre crop per show, a "looks like EP N" hint for a wrong script, job-start errors shown on the job, and no retries when Google refuses access. Deploy order: worker v3 first (it works with the current Feedo), then the Feedo push (its SRT mode and previews need v3).
## What runs where
- Feedo (App Hosting) creates a job document and starts the Cloud Run Job `feedo-subtitle-worker` with `taskCount` = "episodes at the same time" and `JOB_ID`.
- Each task: reads the tracker sheet and the show's Drive folder, task 0 registers the episodes, every task claims one episode at a time from Feedo
  (`/api/internal/subtitle-jobs/*`, Google ID token of the worker's service account), downloads the video, makes the SRT / 1080x1080 copy / burned copy,
  uploads to a `Finals` folder inside the show's folder, and reports. The original video is only read. A finished final is never overwritten unless the job says redo.
- `subtitle_jobs/*` is server-only: Firestore has no client rule for it, so clients are denied by default; all access goes through the owner/admin-only routes.

## Identities and permissions (complete list)
| Identity | Permission | Scope | Why |
|---|---|---|---|
| NEW service account `feedo-subtitle-worker` | none on the project, none on the bucket, no Firestore | - | it reaches Feedo with an ID token (no grant) and Drive/Sheets only through what people share with it |
| same service account | `roles/iam.serviceAccountTokenCreator` | ON ITSELF only | to mint its own Drive/Sheets access token (Cloud Run tokens do not carry Drive scopes) |
| backend runtime SA `firebase-app-hosting-compute` | custom role `feedoSubtitleTrigger` = `run.jobs.run` + `run.jobs.runWithOverrides` | the job `feedo-subtitle-worker` ONLY | to start a run with `taskCount` and `JOB_ID` |
| people | share the tracker sheet (Viewer) and the show's Drive folder (Editor) with the service account's email | those items only | the worker reads the sheet, reads videos/scripts, writes the Finals folder |

No Owner, Editor, Storage Admin or key file. APIs to enable: Google Drive API, Google Sheets API.

## Steps (each one asks for approval first)
1. **Enable APIs** (`drive.googleapis.com`, `sheets.googleapis.com`).
2. **Service account**: `gcloud iam service-accounts create feedo-subtitle-worker --display-name="Feedo subtitle worker"`; then
   `gcloud iam service-accounts add-iam-policy-binding feedo-subtitle-worker@creative-studio-176c0.iam.gserviceaccount.com --member=serviceAccount:feedo-subtitle-worker@creative-studio-176c0.iam.gserviceaccount.com --role=roles/iam.serviceAccountTokenCreator`
3. **Image** (about 3.5 GB with both speech models): build `workers/subtitle-worker` and push `asia-south1-docker.pkg.dev/creative-studio-176c0/feedo/subtitle-worker:v1` (pin by digest, as the video processor).
4. **Job**: `gcloud run jobs create feedo-subtitle-worker --image=<digest> --region=asia-south1 --service-account=feedo-subtitle-worker@creative-studio-176c0.iam.gserviceaccount.com --cpu=4 --memory=8Gi --task-timeout=3600 --max-retries=0 --tasks=1 --parallelism=20 --set-env-vars=FEEDO_BASE_URL=https://otdfeedo.omtatvadigitals.com,SUBTITLE_WORKER_AUDIENCE=https://otdfeedo.omtatvadigitals.com/api/internal/subtitle-jobs,SUBTITLE_SA_EMAIL=feedo-subtitle-worker@creative-studio-176c0.iam.gserviceaccount.com`.
   Check the region's Cloud Run CPU quota first: 20 tasks x 4 vCPU = 80 vCPU at once (request a raise if it is lower).
5. **Trigger permission**: create `feedoSubtitleTrigger` (the two permissions above) and bind it to `firebase-app-hosting-compute` on that job only; verify the job's policy has exactly that one binding.
6. **Feedo variables** in `apphosting.yaml` (RUNTIME): `SUBTITLE_WORKER_JOB=feedo-subtitle-worker`, `SUBTITLE_WORKER_REGION=asia-south1`, `SUBTITLE_WORKER_CALLER=<the SA email>`, `SUBTITLE_WORKER_AUDIENCE=https://otdfeedo.omtatvadigitals.com/api/internal/subtitle-jobs`; commit and push (automatic rollout).
7. **Share** one test show's sheet and folder with the service account; run ONE episode (a short one, mode SRT first), check the Drive result, then a small range.

## Cost (measured on a local PC, to be re-measured in the cloud)
About 3 to 6 minutes of 4 vCPU per 9-10 minute episode: roughly US$0.02 to 0.04 per episode (`small` model; the heavier model only runs when the script match is 50 to 90 percent).

## Rollback
Remove the four Feedo variables and push (nothing is started any more; jobs stay "waiting"); `gcloud run jobs delete feedo-subtitle-worker`; remove the two IAM bindings; delete the service account.

## Known gaps
- The Drive/Sheets REST code is tested only against recorded request shapes, never against Google; step 7 is the first real contact.
- Naming (`EP {ep}`, folder `Finals`) can be changed with EPISODE_NAME / FINAL_DIR_NAME; the sheet is read only (no status is written back).
- Drive downloads count against the Drive account's daily quota; a very large day may need spreading out.
