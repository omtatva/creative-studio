#!/usr/bin/env bash
# OFFLINE tests for docs/infra/check-custom-role-refs.sh. Uses a fake `gcloud` (fakebin/) and a local mock of the Google APIs
# (mock_storage_api.py, which REJECTS any getIamPolicy that does not request policy version 3); nothing reaches Google.
# Each scenario asserts the verdict and, where relevant, the exact finding.   Run from anywhere:
#   bash scripts/qa/infra/test_check_custom_role_refs.sh          (PY=python on Windows Git Bash if python3 is not available)
set -u
HERE=$(cd "$(dirname "$0")" && pwd); SCRIPT="$HERE/../../../docs/infra/check-custom-role-refs.sh"
PY=${PY:-python3}; PORT=${PORT:-18765}; PASS=0; FAIL=0; B="http://127.0.0.1:$PORT"
DESIGN_TRIGGER="run.jobs.run,run.jobs.runWithOverrides"

scenario() { # scenario NAME MOCK_MODE STUB_MODE EXPECT_VERDICT EXPECT_TEXT [VAR=value ...]
  local name=$1 mock=$2 stub=$3 want=$4 text=$5; shift 5
  $PY "$HERE/mock_storage_api.py" "$PORT" "$mock" & local mp=$!
  for _ in 1 2 3 4 5 6 7 8 9 10; do (echo > /dev/tcp/127.0.0.1/$PORT) 2>/dev/null && break; sleep 0.3; done
  local out; out=$(env "$@" STUB_MODE="$stub" PATH="$HERE/fakebin:$PATH" PY="$PY" CRM_API="$B/crm/v1" STORAGE_API="$B/storage/v1" IAM_API="$B/iam/v1" AR_API="$B/ar/v1" RUN_API="$B/run/v2" bash "$SCRIPT" 2>&1)
  kill $mp 2>/dev/null; wait $mp 2>/dev/null
  local got; got=$(printf '%s\n' "$out" | sed -n 's/^VERDICT: \([A-Z]*\).*/\1/p')
  if [ "$got" = "$want" ] && { [ -z "$text" ] || printf '%s\n' "$out" | grep -qF -- "$text"; }; then PASS=$((PASS + 1)); echo "PASS  $name -> $got"
  else FAIL=$((FAIL + 1)); echo "FAIL  $name -> got '$got' want '$want' (expected text: '$text')"; printf '%s\n' "$out" | sed 's/^/        /' | tail -30; fi
}

# --- baseline: every read requests version 3 (the mock rejects anything else), all resource types read, design matches
scenario "clean project, approved role design, all reads at policy version 3" clean clean COMPLETE "policies read and parsed: 9  (artifact-repo 1, bucket 2, managed-folder 2, project 1, run-job 1, run-service 1, service-account 1)"
# --- conditional Feedo bindings must be detected (only returned when version 3 is requested)
scenario "conditional feedoDerivedWriter binding in a BUCKET policy"     condbucket  clean COMPLETE "bucket real -> serviceAccount:feedo-video-processor@creative-studio-176c0.iam.gserviceaccount.com [CONDITIONAL: only-derived |"
scenario "conditional feedoJobFirestore binding in the PROJECT policy"   condproject clean COMPLETE "project creative-studio-176c0 -> serviceAccount:feedo-video-processor@creative-studio-176c0.iam.gserviceaccount.com [CONDITIONAL: default-db |"
# --- role existence / deletion
scenario "feedoOriginalReader missing (NOT_FOUND)"  clean clean INCOMPLETE "ROLE feedoOriginalReader NOT FOUND" PERMS_feedoOriginalReader=NOTFOUND
scenario "feedoDerivedWriter missing (NOT_FOUND)"   clean clean INCOMPLETE "ROLE feedoDerivedWriter NOT FOUND"  PERMS_feedoDerivedWriter=NOTFOUND
scenario "feedoJobFirestore missing (NOT_FOUND)"    clean clean INCOMPLETE "ROLE feedoJobFirestore NOT FOUND"   PERMS_feedoJobFirestore=NOTFOUND
scenario "feedoJobTrigger absent is allowed"        clean clean COMPLETE   "feedoJobTrigger      status: NOT DEFINED (allowed at this stage"
scenario "a role marked deleted (feedoDerivedWriter)" clean clean INCOMPLETE "ROLE feedoDerivedWriter is marked DELETED" DELETED_feedoDerivedWriter=1
scenario "feedoJobTrigger exists but is deleted"    clean clean INCOMPLETE "ROLE feedoJobTrigger is marked DELETED" PERMS_feedoJobTrigger=$DESIGN_TRIGGER DELETED_feedoJobTrigger=1
# --- listing / reading fail closed
scenario "custom role on a managed folder (paginated listing) + unreadable bucket" dirty dirty INCOMPLETE "managed-folder gs://real/team-a/ -> user:z@example.com"
scenario "listing returns non-JSON"                 clean badlist INCOMPLETE "LISTING service-accounts unparsable"
scenario "listing command fails"                    clean failcmd INCOMPLETE "LISTING artifact-repos failed"
# --- explicit per-role permission allowlist
scenario "unexpected storage.objects.* (storage.objects.list)"          clean clean INCOMPLETE "ROLE feedoOriginalReader contains storage.objects.list" PERMS_feedoOriginalReader=storage.objects.get,storage.objects.list
scenario "storage.objects.getIamPolicy present"                         clean clean INCOMPLETE "ROLE feedoDerivedWriter contains storage.objects.getIamPolicy" PERMS_feedoDerivedWriter=storage.objects.create,storage.objects.delete,storage.objects.getIamPolicy
scenario "storage.objects.setIamPolicy present"                         clean clean INCOMPLETE "ROLE feedoDerivedWriter contains storage.objects.setIamPolicy" PERMS_feedoDerivedWriter=storage.objects.create,storage.objects.delete,storage.objects.setIamPolicy
scenario "allowed permission in the WRONG role"                         clean clean INCOMPLETE "ROLE feedoOriginalReader contains storage.objects.create" PERMS_feedoOriginalReader=storage.objects.get,storage.objects.create
scenario "other storage permission (storage.buckets.setIamPolicy)"      clean clean INCOMPLETE "ROLE feedoDerivedWriter contains storage.buckets.setIamPolicy" PERMS_feedoDerivedWriter=storage.objects.create,storage.objects.delete,storage.buckets.setIamPolicy
scenario "extra datastore.* (datastore.entities.delete)"                clean clean INCOMPLETE "ROLE feedoJobFirestore contains datastore.entities.delete" PERMS_feedoJobFirestore=datastore.databases.get,datastore.entities.get,datastore.entities.update,datastore.entities.delete
scenario "extra datastore.* (datastore.entities.list)"                  clean clean INCOMPLETE "ROLE feedoJobFirestore contains datastore.entities.list" PERMS_feedoJobFirestore=datastore.databases.get,datastore.entities.get,datastore.entities.update,datastore.entities.list
scenario "extra run.jobs.* (run.jobs.delete)"                           clean clean INCOMPLETE "ROLE feedoJobTrigger contains run.jobs.delete" PERMS_feedoJobTrigger=$DESIGN_TRIGGER,run.jobs.delete
scenario "extra run.jobs.* (run.jobs.setIamPolicy)"                     clean clean INCOMPLETE "ROLE feedoJobTrigger contains run.jobs.setIamPolicy" PERMS_feedoJobTrigger=$DESIGN_TRIGGER,run.jobs.setIamPolicy
scenario "unrelated service (iam.serviceAccounts.actAs)"                clean clean INCOMPLETE "ROLE feedoJobFirestore contains iam.serviceAccounts.actAs" PERMS_feedoJobFirestore=datastore.databases.get,datastore.entities.get,datastore.entities.update,iam.serviceAccounts.actAs
scenario "feedoJobTrigger defined exactly as designed"                  clean clean COMPLETE   "OK   run.jobs.runWithOverrides" PERMS_feedoJobTrigger=$DESIGN_TRIGGER
scenario "a designed permission missing (subset) is noted, not a failure" clean clean COMPLETE "designed permission(s) not present: storage.objects.delete" PERMS_feedoDerivedWriter=storage.objects.create

echo; echo "$PASS passed, $FAIL failed"; [ "$FAIL" -eq 0 ]
