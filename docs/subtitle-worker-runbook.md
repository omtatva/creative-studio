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
| backend runtime SA `firebase-app-hosting-compute` | custom role `feedoJobTrigger` = `run.jobs.run` + `run.jobs.runWithOverrides` | the job `feedo-subtitle-worker` ONLY | to start a run with `taskCount` and `JOB_ID` |
| people | share the tracker sheet (Viewer) and the show's Drive folder (Editor) with the service account's email | those items only | the worker reads the sheet, reads videos/scripts, writes the Finals folder |

No Owner, Editor, Storage Admin or key file. APIs to enable: Google Drive API, Google Sheets API.

## Steps (each one asks for approval first)
1. **Enable APIs** (`drive.googleapis.com`, `sheets.googleapis.com`).
2. **Service account**: `gcloud iam service-accounts create feedo-subtitle-worker --display-name="Feedo subtitle worker"`; then
   `gcloud iam service-accounts add-iam-policy-binding feedo-subtitle-worker@creative-studio-176c0.iam.gserviceaccount.com --member=serviceAccount:feedo-subtitle-worker@creative-studio-176c0.iam.gserviceaccount.com --role=roles/iam.serviceAccountTokenCreator`
3. **Image** (about 3.5 GB with both speech models): build `workers/subtitle-worker` and push `asia-south1-docker.pkg.dev/creative-studio-176c0/feedo/subtitle-worker:v1` (pin by digest, as the video processor).
4. **Job**: `gcloud run jobs create feedo-subtitle-worker --image=<digest> --region=asia-south1 --service-account=feedo-subtitle-worker@creative-studio-176c0.iam.gserviceaccount.com --cpu=4 --memory=8Gi --task-timeout=86400 --max-retries=0 --tasks=1 --parallelism=20 --set-env-vars=FEEDO_BASE_URL=https://otdfeedo.omtatvadigitals.com,SUBTITLE_WORKER_AUDIENCE=https://otdfeedo.omtatvadigitals.com/api/internal/subtitle-jobs,SUBTITLE_SA_EMAIL=feedo-subtitle-worker@creative-studio-176c0.iam.gserviceaccount.com`.
   Check the region's Cloud Run CPU quota first: 20 tasks x 4 vCPU = 80 vCPU at once (request a raise if it is lower).
5. **Trigger permission**: create `feedoJobTrigger` (the two permissions above) and bind it to `firebase-app-hosting-compute` on that job only; verify the job's policy has exactly that one binding.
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

## Upscale worker (GPU) - NOT set up yet; every step needs its own approval
STATUS (2026-12-11): G1 quota raised to 5 L4 in asia-southeast1 (approved by Google). G2+G3 done with the owner's approval: repo `feedo` in
asia-southeast1, image asia-southeast1-docker.pkg.dev/creative-studio-176c0/feedo/upscale-worker@sha256:8eea2e2aefa9e2fc38c1cf921fdadc98d43eaacb9715a51e9978b77aa678169c
(tag v1, build 235563de-49e3-4787-a6d9-24e93854d74a, 15m37s; temporary builder grants removed and checked).
Upscale and Upscale + SRT (the client's UpscaleKit run, with our own AI enhance instead of the Vmake website) run on a SECOND Cloud Run job with an
NVIDIA L4, because Cloud Run job GPUs are not offered in asia-south1. Same code and same service account as the subtitle worker; image `Dockerfile.gpu`.
The look was finalised with the owner on 2026-12-10 ("Vmake jaisa", a little extra on the eyes) and is fixed in `subtitle_worker/enhance.py`.
Note: episodes are downloaded to and processed in Singapore (asia-southeast1); nothing is stored there after a task ends.

Per episode the task: checks the video (1:1, length, audio); for Upscale + SRT makes the subtitles FIRST (a wrong script is RED before any GPU time);
enhances every frame once into a high-quality intermediate; encodes the finals side by side (1080x1080, about 480 MB, always under 500 MB, the original
audio at AAC 192k); runs the SRT checks; makes the proof sheet (sent to Feedo, kept in `subtitle_proofs`, never put in Drive); uploads
`<Upscaled folder>/Ep_N.mp4` and `<Upscaled + SRT folder>/Ep_N.mp4` + `.srt`. Grades: GREEN deliver, AMBER no script (subtitles from the audio), RED not delivered.

G1. **GPU quota**: Google gives 3 L4 GPUs (no zonal redundancy) in a region automatically when the first GPU job is created there ("subject to
    availability"), so start with parallelism 3. For 5 at once (Feedo's maximum per upscale job) raise
    `run.googleapis.com/nvidia_l4_gpu_allocation_no_zonal_redundancy` (NvidiaL4GpuAllocNoZonalRedundancyPerProjectRegion) for asia-southeast1 to 5:
    Console > IAM & Admin > Quotas & System Limits > that quota > Edit > New value 5 > Submit request. The job's parallelism may never exceed the quota.
    (asia-south1 Mumbai has L4 for jobs only by invitation from a Google account team.)
G2. **Registry**: an Artifact Registry Docker repo `feedo` in asia-southeast1 (the image stays next to the GPUs; no cross-region pull per task).
G3. **Image**: from `subtitle-worker-src.zip` in Cloud Shell, `mv Dockerfile.gpu Dockerfile`, then `gcloud builds submit --region=asia-south1
    --tag=asia-southeast1-docker.pkg.dev/creative-studio-176c0/feedo/upscale-worker:v1 --timeout=7200s .` with the same three temporary builder
    grants as the CPU image (bucket objectViewer, logWriter, and artifactregistry.writer on the NEW repo), removed right after; pin the job by digest.
G4. **Job** (GPU jobs longer than 1 hour are a BETA feature, so the job is created with `gcloud beta`, which sets launch stage BETA; plain
    `gcloud run jobs create` fails with "'Long running GPU jobs' is not supported in the declared launch stage"): `gcloud beta run jobs create feedo-upscale-worker --project=creative-studio-176c0 --region=asia-southeast1 --image=<digest>
    --service-account=feedo-subtitle-worker@creative-studio-176c0.iam.gserviceaccount.com --gpu=1 --gpu-type=nvidia-l4 --no-gpu-zonal-redundancy
    --cpu=8 --memory=32Gi --task-timeout=10800 --max-retries=0 --tasks=1 --parallelism=5
    --set-env-vars=FEEDO_BASE_URL=https://otdfeedo.omtatvadigitals.com,SUBTITLE_WORKER_AUDIENCE=https://otdfeedo.omtatvadigitals.com/api/internal/subtitle-jobs,WORKER_THREADS=8`
    (memory is also the task's disk: source + intermediate + two finals).
G5. **Trigger permission**: bind the existing custom role `feedoJobTrigger` to `firebase-app-hosting-compute` on `feedo-upscale-worker` only.
G6. **Feedo variables** in `apphosting.yaml`: `UPSCALE_WORKER_JOB=feedo-upscale-worker`, `UPSCALE_WORKER_REGION=asia-southeast1`; commit and push.
    Until then upscale jobs are saved and wait with the note "The upscale worker isn't set up yet".
G7. **First run**: ONE short episode, Upscale + SRT; measure frames per second and the cost, check both finals and the proof sheet, then a small range.

Source-video fix (2026-12-11, commit f7da6da): our own output folders (Finals, every job's finals/upscaled folders for the show folder, the
saved show's folders) are never taken as the source. DEPLOYED 2026-12-11: subtitle-worker v4
asia-south1-docker.pkg.dev/creative-studio-176c0/feedo/subtitle-worker@sha256:fc40b001499a2dc719a7bf1c9797907caceba85b48276282b8e97066b2255dd7 and upscale-worker v3
asia-southeast1-docker.pkg.dev/creative-studio-176c0/feedo/upscale-worker@sha256:85fbf0efbd00ffbcb342b976fb464dace3891c2ccddeaddbd50c99863db25179 (also: GPU starts
while subtitles are made, channels_last); builder grants removed and checked.
One episode per task (2026-12-11): Feedo starts the GPU job with taskCount = episodes in the job and MAX_EPISODES_PER_TASK=1, so each task is one
episode (well under an hour; GPU tasks over an hour may be pre-empted) and the job's parallelism (5 = the quota) decides how many run at once. On SIGTERM
(maintenance) the worker gives its episode back to the queue and exits 1; the job has --max-retries=1, so Cloud Run starts a new task that takes it.
G4 done 2026-12-11: job on image v2 asia-southeast1-docker.pkg.dev/creative-studio-176c0/feedo/upscale-worker@sha256:de398e6517acbde84b24e4a45f3f2d0bc29883cfffc76530ee781942eefb2a57,
max-retries 1, parallelism 5, MAX_EPISODES_PER_TASK=1 (builder grants removed and checked).
G5 done 2026-12-11: feedoJobTrigger (run.jobs.run + runWithOverrides) for firebase-app-hosting-compute on feedo-upscale-worker only (one binding, checked).

Rollback: remove the two variables and push; delete the job; remove the binding.
Cost: to be measured in G7 (L4 is about US$0.67/h for the GPU, roughly US$1/h with CPU and memory). On the 4 GB laptop GPU (RTX 3050) the whole
worker ran a busy 30 s clip (faces in almost every frame) at 2.9 frames per second (face model only around the faces), about 80 minutes for a
10-minute episode; a cloud speed test comes before any large range.

## SRT finals encoded like the client's kit (subtitle-worker v5, CPU only)
x264 medium/high, the kit's bitrate rule (show bitrate, 495 MB cap, re-encode when the size is far off), the source's sound copied.
Encoding takes about 2.6x longer than v4, so the CPU job's task-timeout goes from 3600 to 86400 (one task handles many episodes).
The GPU job is unaffected (upscale finals have their own encode).
DEPLOYED 2026-12-13: asia-south1-docker.pkg.dev/creative-studio-176c0/feedo/subtitle-worker@sha256:e3732b9fca263d51626e99c0b1a1214c35f42da462f638774d08d87ba84c9092,
task-timeout 86400; builder grants removed and checked.

## Upscale finals keep the model's detail (upscale-worker v4)
The blur came from the two x264 encodes (detail kept: intermediate 0.84, final 0.77 of the model's output). Now -tune grain on
both, veryfast final, unsharp 0.25 on the picture before subtitles (measured 1.30 on a 6 s clip, same size).
DEPLOYED 2026-12-13: asia-southeast1-docker.pkg.dev/creative-studio-176c0/feedo/upscale-worker@sha256:ef8598a608ab8c33a5e191355ce7fc898204e0800b73b8019259ee02836f51aa
(builder grants removed and checked).

## Extra copy of the finals into another folder (subtitle-worker v6, upscale-worker v5)
Job form: "Also copy the finished files to another Drive folder" -> <Shows folder>/<project>/<folder>. The project folder must exist
(else the job stops before processing); the folder inside it is made by the worker. Share the Shows folder with the worker's service
account (Content manager).
DEPLOYED 2026-12-18:
asia-south1-docker.pkg.dev/creative-studio-176c0/feedo/subtitle-worker@sha256:353d16c7a6e2a775e652b153a1aed7f31513fdc3a5940e0567139ea977cd9797
asia-southeast1-docker.pkg.dev/creative-studio-176c0/feedo/upscale-worker@sha256:f6e7576ad11ae1c80a7ac7c997a6ae55a23ca01106ef3bb102819eaa3ca7ed1f
(builder grants removed and checked).

## Another Drive folder replaces the finals folder (subtitle-worker v7, upscale-worker v6)
The video and .srt go only to <Shows folder>/<project>/<folder>, the clean upscaled video to <project>/Upscaled; nothing is
written into the show folder. On by default once a workspace has used it.
DEPLOYED 2026-12-18:
asia-south1-docker.pkg.dev/creative-studio-176c0/feedo/subtitle-worker@sha256:635b2baba721597763bd316b3f8bf5ae8e7c13860f96187d77e29b0c2bd1bc9a
asia-southeast1-docker.pkg.dev/creative-studio-176c0/feedo/upscale-worker@sha256:a7e2cbc5e0a2d9f8e6e50b82d4f2f7da7248a2de61a851f344bd325d8b0c176f
(builder grants removed and checked).

## Connect Google Drive (subtitle-worker v8, upscale-worker v7)
Settings on the Subtitles form; drive.readonly, per person, stored encrypted in drive_connections/{uid}. A job reads as the person who started it
(and as the worker), and writes only as the worker, so finals need the save-elsewhere folder or a show folder shared with the worker.
The worker asks POST /api/internal/subtitle-jobs/user-token; an older web answers 400 and the worker reads as itself, so images can go first.
The OAuth consent screen must be Internal (External testing expires the permission after 7 days).
DEPLOYED 2026-12-18:
asia-south1-docker.pkg.dev/creative-studio-176c0/feedo/subtitle-worker@sha256:3dfed9562d88b2b2cd56cfa08e5b1194242943c303a2965db61c05b8d8c00ec4
asia-southeast1-docker.pkg.dev/creative-studio-176c0/feedo/upscale-worker@sha256:093db75c2c387c294dc35ddcb92769713b9b6fd1ba80e95e0c84eddde500816b
(builder grants removed and checked).

## Fixes after the first Connect Drive runs (subtitle-worker v9, upscale-worker v8)
No row for the show/episodes: the job fails with the reason (every tab is looked at). A My Drive show folder is refused before any work. The
project folder under the save folder is made if missing (task 0 only; other tasks wait). Web: "Retry failed" fills the form from the job.
DEPLOYED 2026-12-18:
asia-south1-docker.pkg.dev/creative-studio-176c0/feedo/subtitle-worker@sha256:47274fb2619eb2ff7ebecdadb66423146099dc96a3a9c41c821183ba7c4d3440
asia-southeast1-docker.pkg.dev/creative-studio-176c0/feedo/upscale-worker@sha256:c768b4618f2c1574eb3432876f81821f2fa93d4e707287f00569c9415ea06447
(builder grants removed and checked).

## Upload link + folder name form (subtitle-worker v10, upscale-worker v9)

The workers accept saveTo without a project level. DEPLOYED 2026-12-18 (before the web change was pushed):
asia-south1-docker.pkg.dev/creative-studio-176c0/feedo/subtitle-worker@sha256:6ec08f3d3a5b2b6ca2a53ab6dfb7842d09b155c61a6d00dfbcf039280ed7989e
asia-southeast1-docker.pkg.dev/creative-studio-176c0/feedo/upscale-worker@sha256:a727da6b08f885913170ab540c594894caf7e3377919d9961e1d648a02c4c535
(builder grants removed and checked: 0, 0, 0).
