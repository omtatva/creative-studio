#!/usr/bin/env bash
# READ-ONLY preflight: does the ACTIVE gcloud identity hold every permission the Cloud Run Job rollout needs?
# It only calls testIamPermissions (which reports what the caller holds, changes nothing) and `gcloud services list` (read-only). It creates, grants, enables and deletes NOTHING.
# Run in Cloud Shell:   bash preflight-identity.sh            Optional stages after resources exist:   bash preflight-identity.sh repo   |   bash preflight-identity.sh sa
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
