# Cloud Run Job runbook v7 — video processor, Option 1 (backend-mediated)

STATUS (2026-12-01): step 0 done (runtime SA firebase-app-hosting-compute; storage.objects.create/get/delete/list and datastore.entities.* HAS; no deny policies; automatic rollout from main: YES; none of the four variables set in the console). Step 1 done: feedoOriginalReader, feedoDerivedWriter, feedoJobFirestore deleted after check-custom-role-refs.sh found no reference in 10 policies (the only unreadable listing, Cloud Run jobs in me-central2, is blocked by LOCATION_POLICY_VIOLATED, and the Admin Activity audit log - covering the whole project lifetime since 2026-08-06 - shows no Cloud Run job ever created). Step 2 done (2026-12-01): Firestore rules release c3718b10 (previous b21d3778) = repo firestore.rules; the only change is deny-all for processing_claims and processing_cleanups, verified live (signed-in user: 403 on both, normal reads 200). Step 3 done (2026-12-01): pushed f4e7f86..e295382 (10 commits incl. the apphosting.yaml VIDEO_PROCESSOR_CALLER/AUDIENCE runtime env); automatic rollout live at 10:45 UTC (internal route 404 -> 401). Production checks 13/13: site 200, multipart MULTIPART_DISABLED, internal routes 401 for no/garbage/user tokens, finalized video gets NO processing field (VIDEO_PROCESSOR_JOB unset), direct download signed by firebase-app-hosting-compute with SHA-256 match, preview 206 original, no processing_claims/cleanups. Step 4 done: image pushed as asia-south1-docker.pkg.dev/creative-studio-176c0/feedo/video-processor:v2-opt1, registry digest sha256:d6954aa801b10fa66d5658d0a6c30e13593be14806cbcbd086d7453d74342ba9 (= local image id; containerd store; one linux/amd64 manifest). Step 5 done (2026-12-01 12:12 UTC): job feedo-video-processor created in asia-south1 pinned to that digest; SA feedo-video-processor@...; env only VIDEO_PROCESSOR_CALLBACK_URL = VIDEO_PROCESSOR_AUDIENCE = the callback URL, FFMPEG_THREADS=4; no secrets; no command/args override; 4 CPU / 8Gi, timeoutSeconds 7200, maxRetries 0, 1 task, gen2. Job IAM policy empty (etag only); job SA has no project bindings, no bucket bindings (4 bucket bindings read as JSON, none for the SA), no managed folders; no executions. Note: the bucket check was first run with an unsupported --filter flag (errored) and the pasted gate did not stop, so the job was created before that check; it was re-run correctly right after creation, before any execution, and is clean. Step 6 done (2026-12-01): execution feedo-video-processor-7vpvj on QA file nldBi1UUr5RiEkmFt8WN (Feedo Integration TEST 2, h264 1280x720, 944 kbps, 15 s, 1.77 MB) completed: status ready, 1 attempt, 2.5 s, no error, lease released; original byte-identical (SHA-256, size, generation, md5); only derived/{claimId}/thumb.jpg added (valid JPEG 640x360) - first production write through a backend-signed upload URL and first production acceptance of the job's ID token; proxy skipped BY DESIGN (source <= 720p and < 3500 kbps, confirmed independently with ffprobe); record unchanged except processing; no claim record left. Proxy GENERATION has not yet run in production (needs a > 720p or higher-bitrate source). Step 8 done (2026-12-01): pushed e295382..91043d5 (NEXT_PUBLIC_MULTIPART_UPLOADS="1", BUILD+RUNTIME, plus the docs commits); rollout live ~13:14-13:15 UTC (/api/uploads/init MULTIPART_DISABLED -> 401). Production API checks 15/15 with a disposable workspace (401/403/415 guards; 5-part upload byte-identical, uploadMethod multipart, quota settled, idempotent complete; no processing queued; direct download byte-identical; preview 200; resume sends only missing parts; tampered part URL 403; abort releases reservation) and CORS 3/3 (prod origin allowed, others refused, no wildcard). Browser QA with a refresh mid-upload pending. Step 7 done (2026-12-09, owner approved): role projects/creative-studio-176c0/roles/feedoJobTrigger (run.jobs.run + run.jobs.runWithOverrides only) bound to firebase-app-hosting-compute on the job feedo-video-processor ONLY (policy shows exactly that one binding); job max-retries 1; VIDEO_PROCESSOR_JOB=feedo-video-processor and VIDEO_PROCESSOR_REGION=asia-south1 (RUNTIME) pushed in da3ae80. Production check with a disposable workspace and a real 1.7 MB 720p video: processing record queued 4.5 s after the upload, status ready after 13-29 s, 1 attempt, no error, original SHA-256 identical, server thumbnail is a valid JPEG under derived/, proxy skipped by design, no claim left (6/6). Proxy generation for a >720p / high-bitrate source is still untested in production; videos uploaded before this date have no processing record. A6 (project-level Firestore access for the job) is NOT approved and is not part of this design.

Architecture (see `docs/video-processing.md`): the job's service account holds **no roles at all** — no Firestore, no Storage, no signing. It calls the backend's `/api/internal/video-processing/{claim,heartbeat,complete,fail}` with a Google-signed ID token from the Cloud Run metadata server; the backend (App Hosting runtime identity) does every read, write and signature, scoped to the one file. A published thumbnail/proxy is only ever replaced by an atomic swap when a newer run completes; the replaced objects are deleted 4 h later (the playback-ticket lifetime).

Fixed identifiers (copy exactly; no spaces anywhere):
- project `creative-studio-176c0`, job region `asia-south1`, bucket `creative-studio-176c0.firebasestorage.app`, App Hosting backend `creative-studio-backend` (`asia-southeast1`), site `https://otdfeedo.omtatvadigitals.com`
- Artifact Registry repo `feedo` (exists — KEEP), image `video-processor`
- job service account `feedo-video-processor@creative-studio-176c0.iam.gserviceaccount.com` (exists — KEEP; must stay WITHOUT any role binding)
- backend runtime service account `firebase-app-hosting-compute@creative-studio-176c0.iam.gserviceaccount.com` — confirmed 2026-11-30: production signs its direct-download URLs as this account (`X-Goog-Credential`), i.e. the Admin SDK runs on Application Default Credentials, no key
- callback base URL and token audience (same string): `https://otdfeedo.omtatvadigitals.com/api/internal/video-processing`
- custom roles to DELETE (unused): `projects/creative-studio-176c0/roles/feedoOriginalReader`, `projects/creative-studio-176c0/roles/feedoDerivedWriter`, `projects/creative-studio-176c0/roles/feedoJobFirestore`
- custom role to KEEP / create later (step 7): `projects/creative-studio-176c0/roles/feedoJobTrigger`
- Image to push: local `feedo-vp:opt1`, image id `sha256:d6954aa801b10fa66d5658d0a6c30e13593be14806cbcbd086d7453d74342ba9` (Node 22 + Debian ffmpeg 5.1.9, zero npm dependencies, non-root; its three worker sources are byte-identical to the committed `workers/video-processor/src`). NOT to be pushed: `feedo-vp:local` (`613ad6a0…`), `e755438c…`, `9505d57b…`, and the `omtatva-ai` image (another product).

## Minimum IAM (complete list)
| Identity | Permission | Scope | Status |
|---|---|---|---|
| job SA `feedo-video-processor` | **none** (its ID token comes from the metadata server and needs no grant) | — | keep with zero bindings |
| backend runtime SA | Firestore `datastore.entities.get/list/create/update/delete`; `storage.objects.get/create/delete/list` on the bucket; `iam.serviceAccounts.signBlob` on itself | existing | get/list/delete + signBlob proven by production behaviour; **`storage.objects.create` NOT yet verified** — step 0 decides |
| backend runtime SA | `run.jobs.run` + `run.jobs.runWithOverrides` | the job resource ONLY | NEW, step 7 (`feedoJobTrigger`) |
| Cloud Run service agent | pull from `feedo` in the same project | existing default | nothing to add |
| your account | push to `feedo`; `run.jobs.create/get/run/runWithOverrides`; `iam.serviceAccounts.actAs` on the job SA only; `iam.roles.create/delete`; `run.jobs.setIamPolicy` (step 7) | as listed | `docs/infra/preflight-identity.sh` items 1, 2, 4, 5, 6 |

## Deployment facts the order relies on
- App Hosting rolls out automatically from the live branch (`main`) — "Automatic rollouts are enabled by default" (Firebase docs); step 0 prints this backend's actual `rolloutPolicy`. One push = one build + rollout of the pushed HEAD. A failed build never replaces the serving release.
- Production's existing variables (Firebase web config, Gmail OAuth, …) are NOT in `apphosting.yaml`: they are set in the console (backend Settings > Environment). Console and `apphosting.yaml` variables are combined; for the SAME name the console wins. The two new names must therefore not already exist in the console (step 0 reminder), and adding them to `apphosting.yaml` cannot change any existing variable.
- No intermediate state is broken: code without the two variables → the internal routes answer 404 and nothing is queued (no `VIDEO_PROCESSOR_JOB`); code + variables but no job → the routes answer 401 to anyone without the job's token, still nothing queued; rules are order-independent (they only add explicit denies for two server-only collections; the backend uses the Admin SDK). Production has no `processing` data yet, so the playback change (published proxy kept across reprocessing; pre-swap tickets keep working) changes nothing for existing files.

## Execution sequence (each numbered step needs your approval; "you" = Cloud Shell / console, "me" = this machine)
**0. you — read-only verification.** Paste `docs/infra/verify-before-deploy.sh` (identity, effective permissions, rollout policy) and `docs/infra/check-custom-role-refs.sh` (fail-closed scan of every allow policy that could reference the custom roles: project, all buckets, all managed folders, all service accounts, all Artifact Registry repositories, all Cloud Run services, Cloud Run jobs in every region; Firestore has no database-level IAM policies, so per-database grants can only be conditions on project bindings, which the project read covers) into Cloud Shell, run each with `bash`, paste the outputs back. Both only describe/list/read. Also look at console → App Hosting → `creative-studio-backend` → Settings → Environment and confirm none of `VIDEO_PROCESSOR_CALLER`, `VIDEO_PROCESSOR_AUDIENCE`, `VIDEO_PROCESSOR_JOB`, `NEXT_PUBLIC_MULTIPART_UPLOADS` exist there.
Gate — continue only if: runtime SA = `firebase-app-hosting-compute@…`; `HAS` (unconditional) for all nine permissions incl. `storage.objects.create`; no deny policy; `rolloutPolicy` names `main` and is not disabled (if it is disabled, step 3 ends with a manual rollout from the console); `check-custom-role-refs.sh` ends with `VERDICT: COMPLETE` and shows `NONE` for the three unused roles. If `storage.objects.create` is MISSING: STOP — nothing is granted without a separate approval.

**1. you — delete the three unused custom roles** (only after `check-custom-role-refs.sh` shows `VERDICT: COMPLETE` and `NONE` for each; `feedoJobTrigger`, the service account and the `feedo` repository are NOT touched):
```bash
PROJECT=creative-studio-176c0
gcloud iam roles delete feedoOriginalReader --project=$PROJECT --quiet
gcloud iam roles delete feedoDerivedWriter  --project=$PROJECT --quiet
gcloud iam roles delete feedoJobFirestore   --project=$PROJECT --quiet
gcloud iam roles list --project=$PROJECT --show-deleted --format="table(name.basename(),deleted)"   # the three: deleted=True
```
Undo within 7 days: `gcloud iam roles undelete <ROLE_ID> --project=$PROJECT` (IDs cannot be reused for ~37 days).

**2. me — Firestore rules** (adds deny-all for `processing_claims` and `processing_cleanups`; every other rule identical to the live release):
`npx firebase deploy --only firestore:rules --project creative-studio-176c0` — then I confirm the live release equals the repo file.
Rollback: redeploy the previous rules file (the default deny still covers both collections).

**3. me — code + the two runtime variables in ONE rollout.** Add to `apphosting.yaml` (new top-level `env:` list; nothing else changes), commit, then push `main` (`4000986`, `1f0e0ff`, the correction commit and this env commit):
```yaml
env:
  - variable: VIDEO_PROCESSOR_CALLER
    value: feedo-video-processor@creative-studio-176c0.iam.gserviceaccount.com
    availability: [RUNTIME]
  - variable: VIDEO_PROCESSOR_AUDIENCE
    value: https://otdfeedo.omtatvadigitals.com/api/internal/video-processing
    availability: [RUNTIME]
```
Both are public identifiers (not secrets). `VIDEO_PROCESSOR_JOB` stays unset → uploads are not queued, no job is started by the app.
Verify after the rollout is live: (a) `curl -s -o /dev/null -w "%{http_code}\n" -X POST https://otdfeedo.omtatvadigitals.com/api/internal/video-processing/claim` → `401` (a 404 means the variables did not arrive); (b) site loads and sign-in works; (c) disposable direct-download probe still `direct:true` signed by the runtime SA; (d) an existing video still previews (original); (e) multipart still `MULTIPART_DISABLED`.
Rollback: console → Rollouts → roll back to the previous rollout (fastest), then revert the commits on `main`.

**4. you — push the verified image** (PowerShell on this machine; no rebuild). Token from Cloud Shell: `gcloud auth print-access-token`.
```powershell
docker image inspect feedo-vp:opt1 --format '{{.Id}}'     # must print sha256:d6954aa801b10fa66d5658d0a6c30e13593be14806cbcbd086d7453d74342ba9
$env:AR_TOKEN = "<paste token>"
$env:AR_TOKEN | docker login -u oauth2accesstoken --password-stdin asia-south1-docker.pkg.dev
docker tag feedo-vp:opt1 asia-south1-docker.pkg.dev/creative-studio-176c0/feedo/video-processor:v2-opt1
docker push asia-south1-docker.pkg.dev/creative-studio-176c0/feedo/video-processor:v2-opt1     # copy the "digest: sha256:..." line
docker logout asia-south1-docker.pkg.dev; Remove-Item Env:AR_TOKEN
```

**5. you — create the job** (no role is granted to its service account):
```bash
PROJECT=creative-studio-176c0; REGION=asia-south1; SA=feedo-video-processor@$PROJECT.iam.gserviceaccount.com
CB=https://otdfeedo.omtatvadigitals.com/api/internal/video-processing
DIGEST=sha256:<from the push output>
IMAGE=$REGION-docker.pkg.dev/$PROJECT/feedo/video-processor@$DIGEST
gcloud run jobs create feedo-video-processor --image=$IMAGE --region=$REGION --service-account=$SA \
  --cpu=4 --memory=8Gi --task-timeout=2h --max-retries=0 --tasks=1 --parallelism=1 \
  --set-env-vars=VIDEO_PROCESSOR_CALLBACK_URL=$CB,VIDEO_PROCESSOR_AUDIENCE=$CB,FFMPEG_THREADS=4 --labels=app=feedo,purpose=video-processing
gcloud run jobs describe feedo-video-processor --region=$REGION --format="yaml(spec.template.spec.template.spec.serviceAccountName,spec.template.spec.template.spec.containers[0].image,spec.template.spec.template.spec.containers[0].env,spec.template.spec.template.spec.maxRetries,spec.template.spec.template.spec.timeoutSeconds)"
gcloud projects get-iam-policy $PROJECT --flatten="bindings[].members" --filter="bindings.members:serviceAccount:$SA" --format="value(bindings.role)"                                        # expect empty
gcloud storage buckets get-iam-policy gs://creative-studio-176c0.firebasestorage.app --format=json | jq -r --arg m "serviceAccount:$SA" '.bindings[]? | select(any(.members[]?; . == $m)) | .role'   # expect empty (gcloud storage does not support --filter here)
```
`--task-timeout=2h` stays below the 3 h signed-URL lifetime. Rollback: `gcloud run jobs delete feedo-video-processor --region=$REGION --quiet`.

**6. both — one controlled run.** Upload one QA video in the production UI to the Feedo Integration TEST project (the earlier QA input was deleted on 2026-11-26), then:
1. me: `node scripts/qa/large-files/job_test.cjs snapshot <fileId>`
2. you: `gcloud run jobs execute feedo-video-processor --region=asia-south1 --update-env-vars=FILE_ID=<fileId> --wait`
3. you: `gcloud logging read 'resource.type="cloud_run_job" AND resource.labels.job_name="feedo-video-processor"' --limit=50 --freshness=1h --format='value(timestamp,severity,textPayload)'`
4. me: `node scripts/qa/large-files/job_test.cjs verify <fileId>` — original byte-identical; only `derived/{claimId}/thumb.jpg` + `proxy-720p.mp4` added (this is the first production `storage.objects.create` by the runtime SA's signed URLs); record changed only in `processing`; one attempt; ffprobe checks; no claim record left.
On any 401/403: stop and report; no widening of permissions.

**7. later, separate approval — enable processing for uploads** (only after 6 passes):
```bash
gcloud iam roles create feedoJobTrigger --project=$PROJECT --stage=GA --title="Feedo job trigger" \
  --description="Start the video-processor job with a FILE_ID override" --permissions=run.jobs.run,run.jobs.runWithOverrides
gcloud run jobs add-iam-policy-binding feedo-video-processor --region=$REGION \
  --member=serviceAccount:firebase-app-hosting-compute@$PROJECT.iam.gserviceaccount.com --role=projects/$PROJECT/roles/feedoJobTrigger
gcloud run jobs get-iam-policy feedo-video-processor --region=$REGION --format=yaml      # verify: exactly this one binding
gcloud run jobs update feedo-video-processor --region=$REGION --max-retries=1
```
then add `VIDEO_PROCESSOR_JOB=feedo-video-processor` and `VIDEO_PROCESSOR_REGION=asia-south1` (RUNTIME) to `apphosting.yaml`, commit, push. Verify with one QA upload: queued → processing → ready, one execution, proxy plays, original unchanged.
Rollback: remove the two variables (push); `gcloud run jobs remove-iam-policy-binding feedo-video-processor --region=$REGION --member=serviceAccount:firebase-app-hosting-compute@$PROJECT.iam.gserviceaccount.com --role=projects/$PROJECT/roles/feedoJobTrigger`.

**8. later, separate approval — multipart uploads.** `NEXT_PUBLIC_MULTIPART_UPLOADS="1"` with `availability: [BUILD, RUNTIME]` in `apphosting.yaml`; verify `/api/uploads/init` → 401 instead of `MULTIPART_DISABLED`; production browser QA. Rollback: `"0"` + push, or roll back the rollout.

## Rollback summary
- Callbacks off: remove `VIDEO_PROCESSOR_CALLER`/`VIDEO_PROCESSOR_AUDIENCE` (push) → internal routes 404; a running job fails its callbacks and changes nothing.
- Data: derivatives live only under `files/{id}/derived/`; deleting a file removes them. Leftover `processing_claims` / `processing_cleanups` records are harmless and are cleared by reconciliation.

## Cost
Billed only while an execution runs: 4 vCPU + 8 GiB ≈ US$0.42 per hour; a short QA video ≈ US$0.01–0.02; worst case per execution capped by the 2 h timeout ≈ US$0.85. Artifact Registry ≈ US$0.10 per GB-month for the ~256 MB image. Replaced derivatives are kept 4 h before deletion.
