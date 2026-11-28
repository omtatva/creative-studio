# Cloud Run Job runbook v6 — video processor, Option 1 (backend-mediated)

STATUS: nothing in this document has been run. Every section needs its own explicit approval. A6 (project-level Firestore access for the job) is NOT approved and is not part of this design.

Architecture (see `docs/video-processing.md`): the job's service account holds **no roles at all** — no Firestore, no Storage, no signing. It calls the backend's `/api/internal/video-processing/{claim,heartbeat,complete,fail}` with a Google-signed ID token from the Cloud Run metadata server; the backend (App Hosting runtime identity) does every read, write and signature, scoped to the one file.

Fixed identifiers (copy exactly; no spaces anywhere):
- project `creative-studio-176c0`, job region `asia-south1`, bucket `creative-studio-176c0.firebasestorage.app`, backend `creative-studio-backend` (asia-southeast1), site `https://otdfeedo.omtatvadigitals.com`
- Artifact Registry repo `feedo` (exists, created in A1 — keep), image `video-processor`
- job service account `feedo-video-processor@creative-studio-176c0.iam.gserviceaccount.com` (exists, created in A2 — keep; it must stay WITHOUT any role binding)
- backend runtime service account `firebase-app-hosting-compute@creative-studio-176c0.iam.gserviceaccount.com`
- callback base URL and token audience (same string): `https://otdfeedo.omtatvadigitals.com/api/internal/video-processing`
- Image to push: local `feedo-vp:opt1`, image id `sha256:d6954aa801b10fa66d5658d0a6c30e13593be14806cbcbd086d7453d74342ba9` (Node 22 + Debian ffmpeg 5.1.9, zero npm dependencies, non-root; worker sources verified byte-identical to the committed `workers/video-processor/src`). Superseded and NOT to be pushed: `feedo-vp:local` (`613ad6a0…`, old direct-access worker), `e755438c…`, and the earlier `feedo-vp:opt1` build `9505d57b…`. The `omtatva-ai` image belongs to another product and must never be used.

## Minimum IAM (complete list)
| Identity | Permission | Scope | Status |
|---|---|---|---|
| job SA `feedo-video-processor` | **none** (an ID token for itself comes from the metadata server and needs no grant) | — | keep it with zero bindings |
| backend runtime SA | Firestore read/write/delete, `storage.objects.get/create/delete/list`, `iam.serviceAccounts.signBlob` on itself | existing | already in place (see "Runtime identity evidence") |
| backend runtime SA | `run.jobs.run` + `run.jobs.runWithOverrides` (to start the job with a `FILE_ID` override) | the job resource ONLY | NEW, section F (custom role `feedoJobTrigger`; predefined alternative `roles/run.jobsExecutorWithOverrides` adds `run.executions.cancel`) |
| Cloud Run service agent | pull the image from `feedo` in the same project | existing default | nothing to add |
| your account (deployer) | push to `feedo`; `run.jobs.create/get/run/runWithOverrides`; `iam.serviceAccounts.actAs` on the job SA only; `iam.roles.create/delete`; `run.jobs.setIamPolicy` (section F only) | as listed | check with `docs/infra/preflight-identity.sh` items 1, 2, 4, 5, 6 (item 3 — bucket/project IAM — is no longer needed) |

Runtime identity evidence (read-only, 2026-11-28): Firestore get/list/create/update/delete and Storage list/delete are proven by production behaviour — IT Support's deletions on 2026-11-26 went through `/api/files/delete` (record + activity-log writes, `deleteFiles(prefix)`) and left zero objects; Storage get + `signBlob` are proven by production direct downloads. `storage.objects.create` has no production exercise yet (multipart is off). Of all predefined roles that grant `storage.objects.delete`, only `roles/storage.expressModeServiceOutput` lacks `create`; App Hosting's own `roles/firebaseapphosting.computeRunner` includes get/create/delete/list. Confirm exactly (read-only) with:
```bash
gcloud projects get-iam-policy creative-studio-176c0 --flatten="bindings[].members" --filter="bindings.members:serviceAccount:firebase-app-hosting-compute@creative-studio-176c0.iam.gserviceaccount.com" --format="table(bindings.role,bindings.condition.title)"
```
Expected: `roles/firebaseapphosting.computeRunner` and/or a Firebase admin role, no condition. The first controlled run (section D) exercises `create` for real.

## R. Delete the three unused custom roles (approved; references checked first)
`feedoOriginalReader`, `feedoDerivedWriter`, `feedoJobFirestore` were made for the rejected direct-access design. Read-only check (my read-only probe on 2026-11-28 found no binding on the bucket — the only policy readable to it; project / service-account / repository policies need your account):
```bash
PROJECT=creative-studio-176c0; BUCKET=creative-studio-176c0.firebasestorage.app
SA=feedo-video-processor@$PROJECT.iam.gserviceaccount.com; RT=firebase-app-hosting-compute@$PROJECT.iam.gserviceaccount.com
for R in feedoOriginalReader feedoDerivedWriter feedoJobFirestore; do
  ROLE=projects/$PROJECT/roles/$R; echo "== $R"
  gcloud iam roles describe $R --project=$PROJECT --format="value(name,stage,deleted)"
  echo "project:  $(gcloud projects get-iam-policy $PROJECT --flatten='bindings[]' --filter="bindings.role=$ROLE" --format='value(bindings.members)')"
  echo "bucket:   $(gcloud storage buckets get-iam-policy gs://$BUCKET --flatten='bindings[]' --filter="bindings.role=$ROLE" --format='value(bindings.members)')"
  echo "job SA:   $(gcloud iam service-accounts get-iam-policy $SA --flatten='bindings[]' --filter="bindings.role=$ROLE" --format='value(bindings.members)')"
  echo "runtime:  $(gcloud iam service-accounts get-iam-policy $RT --flatten='bindings[]' --filter="bindings.role=$ROLE" --format='value(bindings.members)')"
  echo "repo:     $(gcloud artifacts repositories get-iam-policy feedo --location=asia-south1 --flatten='bindings[]' --filter="bindings.role=$ROLE" --format='value(bindings.members)')"
done
gcloud run jobs list --region=asia-south1 --format="value(name)"      # expected: empty (no job exists yet, so no job policy can reference them)
```
Delete ONLY if every `project/bucket/job SA/runtime/repo` line is empty:
```bash
gcloud iam roles delete feedoOriginalReader --project=$PROJECT --quiet
gcloud iam roles delete feedoDerivedWriter  --project=$PROJECT --quiet
gcloud iam roles delete feedoJobFirestore   --project=$PROJECT --quiet
gcloud iam roles list --project=$PROJECT --show-deleted --format="table(name,deleted)"   # the three show deleted=True
```
The service account and the `feedo` repository are NOT deleted. A deleted custom role can be restored with `gcloud iam roles undelete` for 7 days; its ID cannot be reused for about 37 days.

## B. Push the verified image (this machine, PowerShell) — no rebuild
Get a 1-hour token in Cloud Shell (`gcloud auth print-access-token`), then:
```powershell
docker image inspect feedo-vp:opt1 --format '{{.Id}}'     # must print sha256:d6954aa801b10fa66d5658d0a6c30e13593be14806cbcbd086d7453d74342ba9
$env:AR_TOKEN = "<paste token>"
$env:AR_TOKEN | docker login -u oauth2accesstoken --password-stdin asia-south1-docker.pkg.dev
docker tag feedo-vp:opt1 asia-south1-docker.pkg.dev/creative-studio-176c0/feedo/video-processor:v2-opt1
docker push asia-south1-docker.pkg.dev/creative-studio-176c0/feedo/video-processor:v2-opt1     # copy the "digest: sha256:..." line
docker logout asia-south1-docker.pkg.dev; Remove-Item Env:AR_TOKEN
```

## C. Backend first (code, rules, env) — job stays unused
1. Push the local commits to `main` (App Hosting rolls out). Without the env below the internal routes answer 404 and nothing changes for users.
2. Firestore rules (adds `processing_claims` deny-all; everything else identical to the live release):
   `npx firebase deploy --only firestore:rules --project creative-studio-176c0`
3. `apphosting.yaml` (RUNTIME only), committed + pushed:
```yaml
  - variable: VIDEO_PROCESSOR_CALLER
    value: feedo-video-processor@creative-studio-176c0.iam.gserviceaccount.com
    availability: [RUNTIME]
  - variable: VIDEO_PROCESSOR_AUDIENCE
    value: https://otdfeedo.omtatvadigitals.com/api/internal/video-processing
    availability: [RUNTIME]
```
   These enable ONLY the authenticated callback routes. `VIDEO_PROCESSOR_JOB` stays unset, so uploads are not queued and no job is started by the app.
4. Verify: `curl -s -o /dev/null -w "%{http_code}\n" -X POST https://otdfeedo.omtatvadigitals.com/api/internal/video-processing/claim` → `401` (before step 3: `404`).

## C2. Create the job (Cloud Shell)
```bash
PROJECT=creative-studio-176c0; REGION=asia-south1; SA=feedo-video-processor@$PROJECT.iam.gserviceaccount.com
CB=https://otdfeedo.omtatvadigitals.com/api/internal/video-processing
DIGEST=sha256:<from the push output>
IMAGE=$REGION-docker.pkg.dev/$PROJECT/feedo/video-processor@$DIGEST
gcloud run jobs create feedo-video-processor --image=$IMAGE --region=$REGION --service-account=$SA \
  --cpu=4 --memory=8Gi --task-timeout=2h --max-retries=0 --tasks=1 --parallelism=1 \
  --set-env-vars=VIDEO_PROCESSOR_CALLBACK_URL=$CB,VIDEO_PROCESSOR_AUDIENCE=$CB,FFMPEG_THREADS=4 --labels=app=feedo,purpose=video-processing
gcloud run jobs describe feedo-video-processor --region=$REGION --format="yaml(spec.template.spec.template.spec.serviceAccountName,spec.template.spec.template.spec.containers[0].image,spec.template.spec.template.spec.containers[0].env,spec.template.spec.template.spec.maxRetries,spec.template.spec.template.spec.timeoutSeconds)"
# the job SA must still have NO role anywhere (expect both empty):
gcloud projects get-iam-policy $PROJECT --flatten="bindings[].members" --filter="bindings.members:serviceAccount:$SA" --format="value(bindings.role)"
gcloud storage buckets get-iam-policy gs://creative-studio-176c0.firebasestorage.app --flatten="bindings[].members" --filter="bindings.members:serviceAccount:$SA" --format="value(bindings.role)"
```
`--task-timeout=2h` must stay below the 3 h signed-URL lifetime. No secrets, no key file: the token comes from the metadata server.

## D. One controlled run (separate approval)
The earlier QA input (`lYv8l1J9N63Q3xJAtIOj`) was deleted on 2026-11-26. Upload one QA video in the production UI to the Feedo Integration TEST project, then:
1. me: `node scripts/qa/large-files/job_test.cjs snapshot <fileId>` (SHA-256/size/generation of the original + record + object list)
2. you: `gcloud run jobs execute feedo-video-processor --region=asia-south1 --update-env-vars=FILE_ID=<fileId> --wait`
3. you: `gcloud logging read 'resource.type="cloud_run_job" AND resource.labels.job_name="feedo-video-processor"' --limit=50 --freshness=1h --format='value(timestamp,severity,textPayload)'`
4. me: `node scripts/qa/large-files/job_test.cjs verify <fileId>` — original byte-identical, only `derived/{claimId}/thumb.jpg` + `proxy-720p.mp4` added, record changed only in `processing`, one attempt, proxy/thumbnail validated with ffprobe, no claim record left.
On any 401/403 in the log: stop and report; no widening of permissions.

## E. Enabling MULTIPART uploads in production (separate approval)
Unchanged from v5: `NEXT_PUBLIC_MULTIPART_UPLOADS="1"` with `availability: [BUILD, RUNTIME]` in `apphosting.yaml`; verify `/api/uploads/init` → 401 instead of `MULTIPART_DISABLED`; then production browser QA. Rollback: set `"0"` and push, or roll back the rollout in the console.

## F. Enabling VIDEO PROCESSING in production (separate approval; only after D passes)
```bash
gcloud iam roles create feedoJobTrigger --project=$PROJECT --stage=GA --title="Feedo job trigger" \
  --description="Start the video-processor job with a FILE_ID override" --permissions=run.jobs.run,run.jobs.runWithOverrides
gcloud run jobs add-iam-policy-binding feedo-video-processor --region=$REGION \
  --member=serviceAccount:firebase-app-hosting-compute@$PROJECT.iam.gserviceaccount.com --role=projects/$PROJECT/roles/feedoJobTrigger
gcloud run jobs get-iam-policy feedo-video-processor --region=$REGION --format=yaml      # verify: exactly this one binding
gcloud run jobs update feedo-video-processor --region=$REGION --max-retries=1
```
Then `apphosting.yaml` (RUNTIME): `VIDEO_PROCESSOR_JOB=feedo-video-processor`, `VIDEO_PROCESSOR_REGION=asia-south1`; commit + push. Verify with one QA upload: queued → processing → ready, one execution, proxy plays, original unchanged.

## Rollback
- Processing off: remove `VIDEO_PROCESSOR_JOB`/`VIDEO_PROCESSOR_REGION` (push) — new uploads get no `processing` field. Then `gcloud run jobs remove-iam-policy-binding feedo-video-processor --region=$REGION --member=serviceAccount:firebase-app-hosting-compute@$PROJECT.iam.gserviceaccount.com --role=projects/$PROJECT/roles/feedoJobTrigger` and `gcloud iam roles delete feedoJobTrigger --project=$PROJECT --quiet`.
- Callbacks off: remove `VIDEO_PROCESSOR_CALLER`/`VIDEO_PROCESSOR_AUDIENCE` (push) — the internal routes return 404; a running job then fails its callbacks and changes nothing.
- Job: `gcloud run jobs delete feedo-video-processor --region=$REGION --quiet`. The image can stay in `feedo` (a few cents/month) or be deleted with `gcloud artifacts docker images delete $REGION-docker.pkg.dev/$PROJECT/feedo/video-processor@$DIGEST --quiet`.
- Rules: redeploying the previous rules file only removes the explicit `processing_claims` deny; the default-deny still applies.
- Data: derivatives live only under `files/{id}/derived/`; deleting a file removes them. Leftover claim records are harmless and are cleared by reconciliation.

## Cost
Billed only while an execution runs: 4 vCPU + 8 GiB ≈ US$0.42 per hour; a short QA video ≈ US$0.01–0.02; worst case per execution capped by the 2 h timeout ≈ US$0.85. Artifact Registry ≈ US$0.10 per GB-month for the ~256 MB image.
