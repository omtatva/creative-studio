# Cloud Run Job runbook v5 — video processor (controlled test only; NOT a feature enablement)

STATUS: nothing in this document has been run. Awaiting review/approval.

Resources created by this rollout (all new; nothing existing is modified):
- project `creative-studio-176c0`, region `asia-south1`, bucket `creative-studio-176c0.firebasestorage.app`
- Artifact Registry repo `feedo`, image `video-processor`
- service account `feedo-video-processor@creative-studio-176c0.iam.gserviceaccount.com`
- custom roles `feedoOriginalReader`, `feedoDerivedWriter`, `feedoJobFirestore`
- Cloud Run job `feedo-video-processor`
Image = the EXACT image verified locally (`feedo-vp:local`, id `sha256:613ad6a0c0294de048f4a7571e19ebdeb532c0f20a7bc868390c84b043ed6b71`, rebuilt 2026-11-28 with the delete-during-processing orphan fix; the earlier `e755438c…` image is SUPERSEDED and must not be pushed: Node 22 + Debian ffmpeg 5.1.9, libx264/aac). It is pushed, never rebuilt.
QA input (already uploaded, `processing: null`): file `lYv8l1J9N63Q3xJAtIOj` "FEEDO-QA-jobtest-1080p.webm", 5,681,345 B, SHA-256 `25f5a62bb2fcfcb8d14e181421f30b46d473923bd32bb43a5f3642fc2f3d83fe`, workspace `F6NLL0lFkM40RNhJQUu4`, project `Q9oxDTWRFMWWe74rgLNY` (Feedo Integration TEST).

Custom-role IDs must be 3-64 characters of letters, digits, `_` or `.` (no spaces): the reader role is therefore `feedoOriginalReader` (the exact literal used everywhere below; no spaces).

## Why each permission exists (from the worker source, workers/video-processor/src/processor.mjs)
| Worker operation | Code | Permission it needs | Granted by |
|---|---|---|---|
| Read the ORIGINAL (ffprobe/ffmpeg stream a signed URL; GET/HEAD/Range) | line 128 `getSignedUrl({action:"read"})`, lines 133-157 | `storage.objects.get` only | `feedoOriginalReader`, bucket level, condition: objects under `workspaces/` |
| Sign that URL with no key file | same call, via IAM Credentials `signBlob` | `iam.serviceAccounts.signBlob` on ITSELF | custom role `feedoSignBlobSelf` (only `iam.serviceAccounts.signBlob`) bound on the SA itself |
| Write thumbnail / proxy | lines 146, 162 `bucket.upload` to `derived/thumb.jpg`, `derived/proxy-720p.mp4` | `storage.objects.create` | `feedoDerivedWriter`, condition: those two names |
| Overwrite on retry / delete a half-written proxy | line 180 `file(proxyPath).delete`, re-upload to the same name | `storage.objects.delete` (GCS needs create+delete to replace an object) | `feedoDerivedWriter`, same condition |
| Claim / heartbeat / publish status on `files/{id}` | lines 93-118, 121-124, 168-174 (`tx.get`, `tx.update`, `ref.update`, `runTransaction`) | `datastore.entities.get`, `datastore.entities.update`, `datastore.databases.get` | `feedoJobFirestore`, project level |
The worker never lists objects, never lists/creates/deletes Firestore documents, never writes outside `derived/`, never impersonates another account. It is NOT granted `storage.objects.list`, so it cannot enumerate the bucket.
Permission support (checked read-only via IAM `queryTestablePermissions`): `storage.objects.get/create/delete`, `datastore.databases.get`, `datastore.entities.get/update` are all stage GA, `customRolesSupportLevel=SUPPORTED`.
Path facts the conditions rely on: the bucket has exactly one top-level prefix (`workspaces/`); every original is `workspaces/{ws}/projects/{p}/files/{id}/{fileName}` (built by the multipart route, and required by `/api/files/finalize` to start with `workspaces/{ws}/projects/{p}/`); resource-name format in IAM conditions is `projects/_/buckets/BUCKET/objects/OBJECT_PATH`. A static condition cannot pin ONE workspace or file id, so the read/write scope is "any workspace's originals (read) / the two derived names (write)".

## P. Cloud Shell — READ-ONLY preflight of YOUR identity (run before anything else)
Checks that the active Cloud Shell identity holds every permission this rollout uses, and which required APIs are enabled. It only calls `testIamPermissions` (reports what the caller holds) and `gcloud services list`; it creates, grants, enables and deletes nothing. Paste the script text into Cloud Shell (do not upload the file: Windows line endings would break it), save it as `preflight-identity.sh`, run `bash preflight-identity.sh`, and paste the output back. The same script is saved as `docs/infra/preflight-identity.sh`.
- Covers: 1 Artifact Registry repo + push/pull · 2 service account + project custom roles · 3 IAM bindings (project, service accounts, bucket) · 4 `actAs` + impersonation · 5 Cloud Run jobs create/execute · 6 logs · 7 enabling APIs, plus the state of all 9 required APIs (`run`, `artifactregistry`, `iam`, `iamcredentials`, `cloudresourcemanager`, `logging`, `firestore`, `storage`, `serviceusage`).
- Project-level results include inheritance. Resource-level grants (`actAs` on the new service account, push on the new repository) cannot exist yet, so two stage re-checks follow: `bash preflight-identity.sh repo` right after A1 and `bash preflight-identity.sh sa` right after A2.
- All 38 permission names used were validated against the IAM API (read-only): every name is accepted. The script's mechanics were tested with a different identity (it reports OK / MISSING with names / ERROR correctly).
```bash
#!/usr/bin/env bash
# READ-ONLY preflight: does the ACTIVE gcloud identity hold every permission the Cloud Run Job rollout needs?
# It only calls testIamPermissions (which reports what the caller holds, changes nothing) and `gcloud services list` (read-only). It creates, grants, enables and deletes NOTHING.
set -u
PROJECT=${PROJECT:-creative-studio-176c0}; REGION=${REGION:-asia-south1}; BUCKET=${BUCKET:-creative-studio-176c0.firebasestorage.app}
SA=${SA:-feedo-video-processor@$PROJECT.iam.gserviceaccount.com}
PY=${PY:-python3}
if [ -z "${TOKEN:-}" ]; then TOKEN=$(gcloud auth print-access-token); fi

_check() { # _check LABEL RESPONSE_JSON PERM...
  local label=$1 resp=$2; shift 2
  RESP="$resp" WANT="$*" $PY - "$label" <<'PY'
import json, os, sys
label = sys.argv[1]; want = os.environ["WANT"].split()
try: resp = json.loads(os.environ["RESP"] or "{}")
except Exception: resp = {"error": {"message": "unparseable response"}}
if "error" in resp:
    print("ERROR   %s: %s" % (label, str(resp["error"].get("message", ""))[:170])); sys.exit(0)
have = set(resp.get("permissions", [])); miss = [p for p in want if p not in have]
print(("OK      %s" % label) if not miss else ("MISSING %s:\n          - %s" % (label, "\n          - ".join(miss))))
PY
}
check_post() { # check_post LABEL URL PERM...   (POST :testIamPermissions)
  local label=$1 url=$2; shift 2
  local body; body=$($PY -c 'import json,sys;print(json.dumps({"permissions":sys.argv[1:]}))' "$@")
  _check "$label" "$(curl -s -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -d "$body" "$url")" "$@"
}
check_bucket() { # check_bucket LABEL PERM...      (GET bucket iam/testPermissions)
  local label=$1; shift; local q=""; for p in "$@"; do q="$q&permissions=$p"; done
  _check "$label" "$(curl -s -H "Authorization: Bearer $TOKEN" "https://storage.googleapis.com/storage/v1/b/$BUCKET/iam/testPermissions?${q#&}")" "$@"
}
PRJ=https://cloudresourcemanager.googleapis.com/v1/projects/$PROJECT:testIamPermissions
STAGE=${1:-all}

if [ "$STAGE" = "repo" ]; then   # run AFTER A1 (the repository exists)
  check_post "repo feedo: push + pull + list images" "https://artifactregistry.googleapis.com/v1/projects/$PROJECT/locations/$REGION/repositories/feedo:testIamPermissions" \
    artifactregistry.repositories.uploadArtifacts artifactregistry.repositories.downloadArtifacts artifactregistry.dockerimages.list artifactregistry.dockerimages.get
  exit 0
fi
if [ "$STAGE" = "sa" ]; then     # run AFTER A2 (the service account exists): resource-level grants show up here, not at project level
  check_post "service account: actAs (attach to the job) + impersonate (A8) + manage its IAM + delete" "https://iam.googleapis.com/v1/projects/$PROJECT/serviceAccounts/$SA:testIamPermissions" \
    iam.serviceAccounts.actAs iam.serviceAccounts.getAccessToken iam.serviceAccounts.getIamPolicy iam.serviceAccounts.setIamPolicy iam.serviceAccounts.delete
  exit 0
fi

echo "ACTIVE IDENTITY: $(gcloud config get-value account 2>/dev/null)   project: $PROJECT   region: $REGION"
echo "(project-level results include inheritance; a MISSING item can still be fine if a narrower grant will exist on the specific resource — see the 'repo' and 'sa' stages)"
echo
check_post "1  Artifact Registry: create repo, push/pull/list images, (rollback) delete repo" "$PRJ" \
  artifactregistry.repositories.create artifactregistry.repositories.get artifactregistry.repositories.delete \
  artifactregistry.repositories.uploadArtifacts artifactregistry.repositories.downloadArtifacts artifactregistry.dockerimages.list artifactregistry.dockerimages.get
check_post "2  Service account + project custom roles: create/get/delete" "$PRJ" \
  iam.serviceAccounts.create iam.serviceAccounts.get iam.serviceAccounts.delete \
  iam.roles.create iam.roles.get iam.roles.list iam.roles.delete
check_post "3a IAM bindings on the project and on service accounts" "$PRJ" \
  resourcemanager.projects.getIamPolicy resourcemanager.projects.setIamPolicy iam.serviceAccounts.getIamPolicy iam.serviceAccounts.setIamPolicy
check_bucket "3b IAM bindings on the bucket + A8 fixture objects" \
  storage.buckets.getIamPolicy storage.buckets.setIamPolicy storage.objects.get storage.objects.create storage.objects.delete storage.objects.list
check_post "4  actAs on service accounts (attach one to a job) + impersonation for A8" "$PRJ" \
  iam.serviceAccounts.actAs iam.serviceAccounts.getAccessToken
check_post "5  Cloud Run jobs: create/get/run (with env override)/delete, executions, operations" "$PRJ" \
  run.jobs.create run.jobs.get run.jobs.run run.jobs.runWithOverrides run.jobs.delete run.executions.get run.executions.list run.operations.get
check_post "6  Read logs (Cloud Run job logs)" "$PRJ" logging.logEntries.list
check_post "7  Enable/list APIs" "$PRJ" serviceusage.services.enable serviceusage.services.list serviceusage.services.get

echo
echo "REQUIRED APIs (state only; this script NEVER enables anything):"
REQUIRED="run.googleapis.com artifactregistry.googleapis.com iam.googleapis.com iamcredentials.googleapis.com cloudresourcemanager.googleapis.com logging.googleapis.com firestore.googleapis.com storage.googleapis.com serviceusage.googleapis.com"
ENABLED=$(gcloud services list --enabled --project="$PROJECT" --format="value(config.name)" 2>&1)
for s in $REQUIRED; do
  if echo "$ENABLED" | grep -qx "$s"; then echo "ENABLED  $s"; else echo "NOT ENABLED (or not listable)  $s"; fi
done
```

### If something is MISSING — the narrowest predefined role (membership verified against the IAM API, not from memory)
Nothing below is applied by this runbook. Each line is an IAM change to YOUR account: it needs an existing project administrator and your explicit approval. Owner/Editor are never needed. Remove them again after the rollout.
| Need (preflight item) | Narrowest role | Scope | Notes |
|---|---|---|---|
| 1. create the repository | `roles/artifactregistry.admin` | project | The ONLY predefined role containing `artifactregistry.repositories.create` (`repoAdmin` and `writer` lack it). Needed only for A1; remove afterwards. |
| 1. push/pull images | `roles/artifactregistry.writer` | repository `feedo` (after A1) | Covers upload, download and list images. |
| 2. create/delete the service account, manage its IAM | `roles/iam.serviceAccountAdmin` | project | Does NOT include `actAs`. |
| 2. create/delete custom roles | `roles/iam.roleAdmin` | project | |
| 3. bucket bindings (A4/A5) and A8 fixture objects | `roles/storage.admin` | the bucket only | Contains bucket `setIamPolicy` and object get/create/delete/list. |
| 3. project binding (A6) | `roles/resourcemanager.projectIamAdmin` | project | Powerful (it can grant any role at project level). Safer: an existing administrator runs ONLY step A6, or the role is bound with an IAM condition limiting the grantable roles to `projects/creative-studio-176c0/roles/feedoJobFirestore`. |
| 4. attach the service account to the job (`actAs`) | `roles/iam.serviceAccountUser` | the new service account only (after A2) | Do not grant it project-wide. |
| 4. impersonation for the A8 test | `roles/iam.serviceAccountTokenCreator` | the new service account only (after A2) | Optional: without it, skip A8. |
| 5. create and execute the job (with the env override) | `roles/run.developer` | project | Contains all 8 job/execution/operation permissions checked; `run.admin` is not needed. |
| 6. read job logs | `roles/logging.viewer` | project | |
| 7. enable a disabled API | `roles/serviceusage.serviceUsageAdmin` | project | Only if a required API is disabled; enabling it is a separate change needing separate approval. |

Template an administrator would use per row, only after your approval: `ME=user:$(gcloud config get-value account)`, then for example `gcloud projects add-iam-policy-binding $PROJECT --member=$ME --role=roles/run.developer --condition=None`, `gcloud iam service-accounts add-iam-policy-binding $SA --member=$ME --role=roles/iam.serviceAccountUser`, `gcloud storage buckets add-iam-policy-binding gs://$BUCKET --member=$ME --role=roles/storage.admin`.
Outside observation (inference only, from read-only probes with a different identity): none of Artifact Registry, Cloud Run, Logging, Service Usage, IAM or IAM Credentials reported "service disabled". The preflight above is the authoritative answer.

## A. Cloud Shell — create and verify each grant (only after P shows no MISSING and no unexpected NOT ENABLED)
```bash
gcloud config set project creative-studio-176c0
PROJECT=creative-studio-176c0; REGION=asia-south1; BUCKET=creative-studio-176c0.firebasestorage.app
SA=feedo-video-processor@$PROJECT.iam.gserviceaccount.com
OBJ_PREFIX="projects/_/buckets/$BUCKET/objects/workspaces/"

# A0 EXISTING-RESOURCE check (read-only) — paste the output; STOP if any of these already exist (the API check moved into section P)
gcloud artifacts repositories list --location=$REGION --format="value(name)"
gcloud iam service-accounts list --format="value(email)"
gcloud iam roles list --project=$PROJECT --format="value(name)"
gcloud run jobs list --region=$REGION --format="value(name)"

# A1 repository
gcloud artifacts repositories create feedo --repository-format=docker --location=$REGION --description="Feedo worker images"
gcloud artifacts repositories describe feedo --location=$REGION --format="value(name,format)"        # verify
bash preflight-identity.sh repo                                                                    # verify YOUR push rights on the new repository (read-only)

# A2 dedicated service account (no keys are ever created)
gcloud iam service-accounts create feedo-video-processor --display-name="Feedo video processor (Cloud Run Job)"
gcloud iam service-accounts describe $SA --format="value(email,disabled)"                            # verify
bash preflight-identity.sh sa                                                                      # verify YOUR actAs (+ impersonation for A8) on the new service account (read-only); STOP if actAs is MISSING

# A3 custom roles (narrow: only the permissions the worker uses)
gcloud iam roles create feedoOriginalReader --project=$PROJECT --stage=GA \
  --title="Feedo original reader" --description="Read object content only (storage.objects.get); no list, no write (always bound with a name condition)" \
  --permissions=storage.objects.get
gcloud iam roles create feedoDerivedWriter --project=$PROJECT --stage=GA \
  --title="Feedo derived-object writer" --description="Create/overwrite/delete derived thumbnails and proxies (always bound with a name condition)" \
  --permissions=storage.objects.create,storage.objects.delete
gcloud iam roles create feedoJobFirestore --project=$PROJECT --stage=GA \
  --title="Feedo job Firestore state" --description="Read and update existing documents (job status on files/{id}); no create/delete/list" \
  --permissions=datastore.databases.get,datastore.entities.get,datastore.entities.update
for R in feedoOriginalReader feedoDerivedWriter feedoJobFirestore; do echo "== $R"; gcloud iam roles describe $R --project=$PROJECT --format="value(includedPermissions)"; done
#   verify: feedoOriginalReader = exactly 1 (storage.objects.get); feedoDerivedWriter = exactly 2; feedoJobFirestore = exactly 3

# A3b condition files (one per conditional binding; reused unchanged by the rollback)
cat > /tmp/cond_read.json <<EOF
{"title":"originals-read-only","description":"read objects under workspaces/ only","expression":"resource.type == \"storage.googleapis.com/Object\" && resource.name.startsWith(\"$OBJ_PREFIX\")"}
EOF
cat > /tmp/cond_write.json <<EOF
{"title":"derived-outputs-only","description":"thumb.jpg and proxy-720p.mp4 under derived/ only","expression":"resource.type == \"storage.googleapis.com/Object\" && resource.name.startsWith(\"$OBJ_PREFIX\") && (resource.name.endsWith(\"/derived/thumb.jpg\") || resource.name.endsWith(\"/derived/proxy-720p.mp4\"))"}
EOF
cat /tmp/cond_read.json /tmp/cond_write.json                                                          # verify the expressions read correctly

# A4 grant 1 — READ object content under workspaces/ (bucket level, conditional)
gcloud storage buckets add-iam-policy-binding gs://$BUCKET --member=serviceAccount:$SA --role=projects/$PROJECT/roles/feedoOriginalReader --condition-from-file=/tmp/cond_read.json
# verify — expect exactly 1 row for the SA: feedoOriginalReader + originals-read-only
gcloud storage buckets get-iam-policy gs://$BUCKET --flatten="bindings[].members" --filter="bindings.members:serviceAccount:$SA" --format="table(bindings.role,bindings.condition.title,bindings.condition.expression)"

# A5 grant 2 — WRITE/DELETE only the two derivative file names (bucket level, conditional)
gcloud storage buckets add-iam-policy-binding gs://$BUCKET --member=serviceAccount:$SA --role=projects/$PROJECT/roles/feedoDerivedWriter --condition-from-file=/tmp/cond_write.json
# verify — expect exactly 2 rows: feedoOriginalReader/originals-read-only and feedoDerivedWriter/derived-outputs-only
gcloud storage buckets get-iam-policy gs://$BUCKET --flatten="bindings[].members" --filter="bindings.members:serviceAccount:$SA" --format="table(bindings.role,bindings.condition.title,bindings.condition.expression)"

# A6 grant 3 — Firestore job state. NEEDS EXPLICIT APPROVAL (breadth): Firestore has no per-collection/per-document IAM; IAM Conditions exist only at DATABASE level and
#   this project has ONE database, (default), so a database condition would not narrow anything. Effective access: get + update of ANY EXISTING document in (default)
#   (no create, no delete, no list/query). The worker only touches files/{id}.
gcloud projects add-iam-policy-binding $PROJECT --member=serviceAccount:$SA --role=projects/$PROJECT/roles/feedoJobFirestore --condition=None
# verify — expect exactly 1 row for the SA at project level
gcloud projects get-iam-policy $PROJECT --flatten="bindings[].members" --filter="bindings.members:serviceAccount:$SA" --format="table(bindings.role)"

# A7 grant 4 — sign its OWN read URL (required by the worker code, see table). Custom role with ONLY iam.serviceAccounts.signBlob (custom-role support verified: GA, SUPPORTED),
#   bound on the SA resource itself with the SA as the only member. Replaces the broader predefined Token Creator role (no token minting, no JWT/OIDC signing).
gcloud iam roles create feedoSignBlobSelf --project=$PROJECT --stage=GA \
  --title="Feedo sign-blob (self)" --description="Sign its own short-lived read URLs; bound only on the job service account itself" \
  --permissions=iam.serviceAccounts.signBlob
gcloud iam roles describe feedoSignBlobSelf --project=$PROJECT --format="value(includedPermissions)"   # verify: exactly iam.serviceAccounts.signBlob
gcloud iam service-accounts add-iam-policy-binding $SA --member=serviceAccount:$SA --role=projects/$PROJECT/roles/feedoSignBlobSelf
# verify — expect exactly 1 row: feedoSignBlobSelf, member is the SA itself
gcloud iam service-accounts get-iam-policy $SA --flatten="bindings[].members" --format="table(bindings.role,bindings.members)"

# A8 EFFECTIVE-permission test with the job identity (one raw Cloud Storage API call per check, so each HTTP code is exactly one permission decision).
#    Needs your account to be allowed to impersonate $SA (if `print-access-token` is refused, SKIP A8 and rely on the A4-A7 read-backs + the first run; do not grant yourself anything just for this).
TOKEN=$(gcloud auth print-access-token --impersonate-service-account=$SA)
enc() { python3 -c 'import sys,urllib.parse;print(urllib.parse.quote(sys.argv[1],safe=""))' "$1"; }
J=https://storage.googleapis.com/storage/v1/b/$BUCKET/o
U=https://storage.googleapis.com/upload/storage/v1/b/$BUCKET/o
code() { curl -s -o /dev/null -w "%{http_code}" "$@"; }
QA=workspaces/F6NLL0lFkM40RNhJQUu4/projects/Q9oxDTWRFMWWe74rgLNY/files/lYv8l1J9N63Q3xJAtIOj
PROBE=workspaces/qa-iam-probe/projects/probe/files/probe
OUT=qa-iam-probe-outside/readme.txt            # a throwaway object OUTSIDE workspaces/

# test fixtures created by YOU (your own identity), all throwaway; the real QA original is never a target
gcloud storage cp gs://$BUCKET/$QA/FEEDO-QA-jobtest-1080p.webm gs://$BUCKET/$PROBE/original-copy.webm   # byte-identical COPY of the original = the sacrificial "original"
echo outside | gcloud storage cp - gs://$BUCKET/$OUT
gcloud storage hash gs://$BUCKET/$PROBE/original-copy.webm --format="value(md5_hash)"                      # note it

AUTH="Authorization: Bearer $TOKEN"
echo "READ real original (Range 0-99)        EXPECT 206 : $(code -H "$AUTH" -H 'Range: bytes=0-99' "$J/$(enc $QA/FEEDO-QA-jobtest-1080p.webm)?alt=media")"
echo "READ the copy                           EXPECT 200 : $(code -H "$AUTH" "$J/$(enc $PROBE/original-copy.webm)?alt=media")"
echo "READ object outside workspaces/         EXPECT 403 : $(code -H "$AUTH" "$J/$(enc $OUT)?alt=media")"
echo "LIST objects of the file's folder       EXPECT 403 : $(code -H "$AUTH" "$J?prefix=$(enc $QA/)")"
echo "LIST the bucket                         EXPECT 403 : $(code -H "$AUTH" "$J?maxResults=1")"
echo "CREATE non-derived next to original     EXPECT 403 : $(code -H "$AUTH" -X POST -H 'Content-Type: text/plain' --data-binary x "$U?uploadType=media&name=$(enc $QA/__iam_probe.txt)")"
echo "OVERWRITE the original-copy             EXPECT 403 : $(code -H "$AUTH" -X POST -H 'Content-Type: text/plain' --data-binary x "$U?uploadType=media&name=$(enc $PROBE/original-copy.webm)")"
echo "DELETE the original-copy                EXPECT 403 : $(code -H "$AUTH" -X DELETE "$J/$(enc $PROBE/original-copy.webm)")"
echo "CREATE derived/ with another name       EXPECT 403 : $(code -H "$AUTH" -X POST -H 'Content-Type: text/plain' --data-binary x "$U?uploadType=media&name=$(enc $PROBE/derived/other.bin)")"
echo "CREATE derived/thumb.jpg (allowed name) EXPECT 200 : $(code -H "$AUTH" -X POST -H 'Content-Type: image/jpeg' --data-binary x "$U?uploadType=media&name=$(enc $PROBE/derived/thumb.jpg)")"
echo "OVERWRITE derived/thumb.jpg             EXPECT 200 : $(code -H "$AUTH" -X POST -H 'Content-Type: image/jpeg' --data-binary y "$U?uploadType=media&name=$(enc $PROBE/derived/thumb.jpg)")"
echo "DELETE derived/thumb.jpg                EXPECT 204 : $(code -H "$AUTH" -X DELETE "$J/$(enc $PROBE/derived/thumb.jpg)")"
gcloud storage hash gs://$BUCKET/$PROBE/original-copy.webm --format="value(md5_hash)"                      # EXPECT the same md5 as above (unchanged)

# cleanup of the fixtures, with YOUR identity; then confirm nothing of the test remains
gcloud storage rm gs://$BUCKET/$PROBE/original-copy.webm gs://$BUCKET/$OUT
gcloud storage ls -r gs://$BUCKET/workspaces/qa-iam-probe/ gs://$BUCKET/qa-iam-probe-outside/ 2>&1 | head -3    # EXPECT: nothing found
gcloud storage ls gs://$BUCKET/$QA/                                                                         # EXPECT: only the original + the client thumb.jpg that were there before
```
Deliberately NOT granted: `storage.objects.list`, any `storage.objects.update`/IAM-policy permission, any Firestore create/delete/list; the App Hosting runtime account is not allowed to start the job (that belongs to the later "enable the feature" step); no secrets; no keys.

## B. This machine (PowerShell) — push the verified image
Get a 1-hour token in Cloud Shell (`gcloud auth print-access-token`), then here:
```powershell
$env:AR_TOKEN = "<paste token>"
$env:AR_TOKEN | docker login -u oauth2accesstoken --password-stdin asia-south1-docker.pkg.dev
docker tag feedo-vp:local asia-south1-docker.pkg.dev/creative-studio-176c0/feedo/video-processor:v1
docker push asia-south1-docker.pkg.dev/creative-studio-176c0/feedo/video-processor:v1     # copy the "digest: sha256:..." line
docker logout asia-south1-docker.pkg.dev; Remove-Item Env:AR_TOKEN
```
Verify in Cloud Shell: `gcloud artifacts docker images list asia-south1-docker.pkg.dev/creative-studio-176c0/feedo --include-tags --format="table(package,version,tags)"`.
If Cloud Run later rejects the image's manifest type, STOP and report — do not rebuild without approval.

## C. Cloud Shell — create the job and run it exactly once
```bash
DIGEST=sha256:<from the push output>
IMAGE=$REGION-docker.pkg.dev/$PROJECT/feedo/video-processor@$DIGEST
gcloud run jobs create feedo-video-processor --image=$IMAGE --region=$REGION --service-account=$SA \
  --cpu=4 --memory=8Gi --task-timeout=2h --max-retries=0 --tasks=1 --parallelism=1 \
  --set-env-vars=STORAGE_BUCKET=$BUCKET,FFMPEG_THREADS=4 --labels=app=feedo,purpose=video-processing
# no secrets: the job authenticates as its service account (no key file)
gcloud run jobs describe feedo-video-processor --region=$REGION --format="yaml(spec.template.spec.template.spec.serviceAccount,spec.template.spec.template.spec.containers[0].image,spec.template.spec.template.spec.maxRetries,spec.template.spec.template.spec.timeoutSeconds,spec.template.spec.taskCount)"   # verify

gcloud run jobs execute feedo-video-processor --region=$REGION --update-env-vars=FILE_ID=lYv8l1J9N63Q3xJAtIOj --wait

# inspect (paste back)
gcloud run jobs executions list --job=feedo-video-processor --region=$REGION
gcloud logging read 'resource.type="cloud_run_job" AND resource.labels.job_name="feedo-video-processor"' --limit=50 --freshness=1h --format='value(timestamp,severity,textPayload)'
```
`--max-retries=0` for the test so a failure cannot silently start a second attempt (production setting later: 1).

## D. Verification I run afterwards (read-only on production data)
`node scripts/qa/large-files/job_test.cjs verify lYv8l1J9N63Q3xJAtIOj` — original SHA-256/size/generation/md5 vs the before-snapshot, only `derived/thumb.jpg` + `derived/proxy-720p.mp4` added, record unchanged except `processing`, status ready with exactly one attempt, proxy + thumbnail validated with ffprobe.
If the run fails with PERMISSION_DENIED the log names the missing permission; I stop and report (no automatic re-run, no widening).

## Cost and limits (approximate — confirm on the pricing pages)
- Billed only while an execution runs: 4 vCPU + 8 GiB ≈ US$0.42 per hour of runtime. The test should take ~1–2 minutes ≈ US$0.01–0.02. Worst case for one execution is capped by `--task-timeout=2h` ≈ US$0.85; `--tasks=1`, `--parallelism=1`, `--max-retries=0` ⇒ at most one task attempt. Nothing runs between executions.
- Artifact Registry: ~1.1 GB image (compressed less) ≈ US$0.10 per GB-month ≈ a few cents per month. Logging: negligible.

## E. Enabling MULTIPART uploads in production (separate approval; only after P–D are done or independently of them)
Prerequisites already verified in production: bucket CORS allows only `https://otdfeedo.omtatvadigitals.com` for PUT/GET/HEAD; the runtime account signs URLs (direct downloads return `direct: true`); `upload_sessions` rules are live; the 2-day abandoned-multipart lifecycle rule is live.
`NEXT_PUBLIC_MULTIPART_UPLOADS` is read by the BROWSER bundle (baked at build) and by `/api/uploads/*` at runtime, so it must be available at BUILD and RUNTIME. Change (in `apphosting.yaml`, reviewed + committed + pushed to `main`, which App Hosting rolls out):
```yaml
env:
  - variable: NEXT_PUBLIC_MULTIPART_UPLOADS
    value: "1"
    availability: [BUILD, RUNTIME]
```
Verify after the rollout: `curl -s -X POST -H "Content-Type: application/json" -d '{}' https://otdfeedo.omtatvadigitals.com/api/uploads/init` → 401 (auth required) instead of `MULTIPART_DISABLED`; then the production browser QA (small file, then a large file, size + SHA-256 of the stored object, refresh-recovery, download + review unchanged).
Rollback (fast): set the value to `"0"` (or remove the entry), commit, push → new rollout restores the classic uploader + `/api/files/finalize` (never removed). Faster still: Firebase console → App Hosting → `creative-studio-backend` → Rollouts → roll back to the previous rollout. In-flight multipart sessions simply expire; their reservations are swept and GCS discards the parts (lifecycle, 2 days).

## F. Enabling VIDEO PROCESSING in production (separate approval; only after D passes)
1. Let the App Hosting runtime account START this one job (and nothing else) — custom role, bound on the JOB resource only:
```bash
gcloud iam roles create feedoJobTrigger --project=$PROJECT --stage=GA --title="Feedo job trigger" \
  --description="Start the video-processor job with a FILE_ID override" --permissions=run.jobs.run,run.jobs.runWithOverrides
gcloud run jobs add-iam-policy-binding feedo-video-processor --region=$REGION \
  --member=serviceAccount:firebase-app-hosting-compute@$PROJECT.iam.gserviceaccount.com --role=projects/$PROJECT/roles/feedoJobTrigger
gcloud run jobs get-iam-policy feedo-video-processor --region=$REGION --format=yaml          # verify
```
2. Production retry setting: `gcloud run jobs update feedo-video-processor --region=$REGION --max-retries=1` (the worker itself also caps attempts at 3).
3. Runtime env (RUNTIME only) in `apphosting.yaml`, committed + pushed: `VIDEO_PROCESSOR_JOB=feedo-video-processor`, `VIDEO_PROCESSOR_REGION=asia-south1`.
4. Verify: upload one QA video in the production UI → `processing.status` queued → processing → ready; one job execution; proxy plays at 720p; original unchanged.
Rollback: remove the two env entries (commit + push) — new uploads get no `processing` field and behave as before; then `gcloud run jobs remove-iam-policy-binding feedo-video-processor --region=$REGION --member=serviceAccount:firebase-app-hosting-compute@$PROJECT.iam.gserviceaccount.com --role=projects/$PROJECT/roles/feedoJobTrigger` and `gcloud iam roles delete feedoJobTrigger --project=$PROJECT --quiet`.

## Rollback — removes ONLY what this rollout created (run each block only if its A0 preflight line showed it did not exist before)
```bash
# 0. what would be removed (read-only)
gcloud run jobs describe feedo-video-processor --region=$REGION --format="value(name)"
gcloud artifacts docker images list $REGION-docker.pkg.dev/$PROJECT/feedo --format="value(package,version)"

# 1. the job
gcloud run jobs delete feedo-video-processor --region=$REGION --quiet
# 2. the repository (contains only our image because it was created by this rollout)
gcloud artifacts repositories delete feedo --location=$REGION --quiet
# 3. IAM bindings, each removed with the same arguments it was added with (the /tmp/cond_*.json files from A3b), then verified gone
gcloud storage buckets remove-iam-policy-binding gs://$BUCKET --member=serviceAccount:$SA --role=projects/$PROJECT/roles/feedoOriginalReader --condition-from-file=/tmp/cond_read.json
gcloud storage buckets remove-iam-policy-binding gs://$BUCKET --member=serviceAccount:$SA --role=projects/$PROJECT/roles/feedoDerivedWriter --condition-from-file=/tmp/cond_write.json
gcloud projects remove-iam-policy-binding $PROJECT --member=serviceAccount:$SA --role=projects/$PROJECT/roles/feedoJobFirestore --condition=None
gcloud iam service-accounts remove-iam-policy-binding $SA --member=serviceAccount:$SA --role=projects/$PROJECT/roles/feedoSignBlobSelf
gcloud iam roles delete feedoSignBlobSelf --project=$PROJECT --quiet
gcloud storage buckets get-iam-policy gs://$BUCKET --flatten="bindings[].members" --filter="bindings.members:serviceAccount:$SA" --format="value(bindings.role)"      # expect empty
gcloud projects get-iam-policy $PROJECT --flatten="bindings[].members" --filter="bindings.members:serviceAccount:$SA" --format="value(bindings.role)"                   # expect empty
# 4. custom roles, then the service account (deleting the SA also drops any remaining binding that names it)
gcloud iam roles delete feedoOriginalReader --project=$PROJECT --quiet
gcloud iam roles delete feedoDerivedWriter  --project=$PROJECT --quiet
gcloud iam roles delete feedoJobFirestore   --project=$PROJECT --quiet
gcloud iam service-accounts delete $SA --quiet
# 5. any TEMPORARY roles that were granted to YOUR account for this rollout (section P table) — remove each with the same arguments it was added with, e.g.:
#    gcloud projects remove-iam-policy-binding $PROJECT --member=$ME --role=roles/artifactregistry.admin --condition=None
```
Data created by the test and left in place unless you ask for removal: `.../files/lYv8l1J9N63Q3xJAtIOj/derived/{thumb.jpg,proxy-720p.mp4}` and the `processing` field on that one QA file. A8's fixtures (`workspaces/qa-iam-probe/…`, `qa-iam-probe-outside/…`) are deleted by A8 itself. Deleted custom roles stay recoverable for a limited period and their names cannot be reused immediately (IAM behaviour).
