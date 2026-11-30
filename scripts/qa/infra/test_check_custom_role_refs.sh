#!/usr/bin/env bash
# OFFLINE tests for docs/infra/check-custom-role-refs.sh. Uses a fake `gcloud` (fakebin/) and a local mock of the Storage JSON API; nothing
# reaches Google. Each scenario asserts the verdict (and, where relevant, the exact finding).   Run from anywhere:
#   bash scripts/qa/infra/test_check_custom_role_refs.sh          (PY=python on Windows Git Bash if python3 is not available)
set -u
HERE=$(cd "$(dirname "$0")" && pwd); SCRIPT="$HERE/../../../docs/infra/check-custom-role-refs.sh"
PY=${PY:-python3}; PORT=${PORT:-18765}; PASS=0; FAIL=0
DESIGN_TRIGGER="run.jobs.run,run.jobs.runWithOverrides"

scenario() { # scenario NAME MOCK_MODE STUB_MODE EXPECT_VERDICT EXPECT_GREP [VAR=value ...]
  local name=$1 mock=$2 stub=$3 want=$4 grep_for=$5; shift 5
  $PY "$HERE/mock_storage_api.py" "$PORT" "$mock" & local mp=$!
  for _ in 1 2 3 4 5 6 7 8 9 10; do (echo > /dev/tcp/127.0.0.1/$PORT) 2>/dev/null && break; sleep 0.3; done
  local out; out=$(env "$@" STUB_MODE="$stub" PATH="$HERE/fakebin:$PATH" PY="$PY" STORAGE_API="http://127.0.0.1:$PORT/storage/v1" bash "$SCRIPT" 2>&1)
  kill $mp 2>/dev/null; wait $mp 2>/dev/null
  local got; got=$(printf '%s\n' "$out" | sed -n 's/^VERDICT: \([A-Z]*\).*/\1/p')
  if [ "$got" = "$want" ] && { [ -z "$grep_for" ] || printf '%s\n' "$out" | grep -qF -- "$grep_for"; }; then PASS=$((PASS + 1)); echo "PASS  $name -> $got"
  else FAIL=$((FAIL + 1)); echo "FAIL  $name -> got '$got' want '$want' (expected text: '$grep_for')"; printf '%s\n' "$out" | sed 's/^/        /' | tail -25; fi
}

# --- listing / reading fail closed
scenario "clean project, approved role design"                          clean clean    COMPLETE   "matches the approved design exactly"
scenario "custom role bound on a managed folder (paginated listing) + unreadable bucket" dirty dirty INCOMPLETE "managed-folder gs://real/team-a/ -> user:z@example.com"
scenario "listing returns non-JSON"                                     clean badlist  INCOMPLETE "LISTING service-accounts unparsable"
scenario "listing command fails"                                        clean failcmd  INCOMPLETE "LISTING artifact-repos failed"
# --- explicit per-role permission allowlist
scenario "unexpected storage.objects.* (storage.objects.list)"          clean clean    INCOMPLETE "ROLE feedoOriginalReader contains storage.objects.list" PERMS_feedoOriginalReader=storage.objects.get,storage.objects.list
scenario "storage.objects.getIamPolicy present"                         clean clean    INCOMPLETE "ROLE feedoDerivedWriter contains storage.objects.getIamPolicy" PERMS_feedoDerivedWriter=storage.objects.create,storage.objects.delete,storage.objects.getIamPolicy
scenario "storage.objects.setIamPolicy present"                         clean clean    INCOMPLETE "ROLE feedoDerivedWriter contains storage.objects.setIamPolicy" PERMS_feedoDerivedWriter=storage.objects.create,storage.objects.delete,storage.objects.setIamPolicy
scenario "allowed permission in the WRONG role"                         clean clean    INCOMPLETE "ROLE feedoOriginalReader contains storage.objects.create" PERMS_feedoOriginalReader=storage.objects.get,storage.objects.create
scenario "other storage service permission (storage.buckets.setIamPolicy)" clean clean INCOMPLETE "ROLE feedoDerivedWriter contains storage.buckets.setIamPolicy" PERMS_feedoDerivedWriter=storage.objects.create,storage.objects.delete,storage.buckets.setIamPolicy
scenario "extra datastore.* (datastore.entities.delete)"                clean clean    INCOMPLETE "ROLE feedoJobFirestore contains datastore.entities.delete" PERMS_feedoJobFirestore=datastore.databases.get,datastore.entities.get,datastore.entities.update,datastore.entities.delete
scenario "extra datastore.* (datastore.entities.list)"                  clean clean    INCOMPLETE "ROLE feedoJobFirestore contains datastore.entities.list" PERMS_feedoJobFirestore=datastore.databases.get,datastore.entities.get,datastore.entities.update,datastore.entities.list
scenario "extra run.jobs.* (run.jobs.delete)"                           clean clean    INCOMPLETE "ROLE feedoJobTrigger contains run.jobs.delete" PERMS_feedoJobTrigger=$DESIGN_TRIGGER,run.jobs.delete
scenario "extra run.jobs.* (run.jobs.setIamPolicy)"                     clean clean    INCOMPLETE "ROLE feedoJobTrigger contains run.jobs.setIamPolicy" PERMS_feedoJobTrigger=$DESIGN_TRIGGER,run.jobs.setIamPolicy
scenario "unrelated service (iam.serviceAccounts.actAs)"                clean clean    INCOMPLETE "ROLE feedoJobFirestore contains iam.serviceAccounts.actAs" PERMS_feedoJobFirestore=datastore.databases.get,datastore.entities.get,datastore.entities.update,iam.serviceAccounts.actAs
scenario "feedoJobTrigger defined exactly as designed"                  clean clean    COMPLETE   "OK   run.jobs.runWithOverrides" PERMS_feedoJobTrigger=$DESIGN_TRIGGER
scenario "a designed permission missing (subset) is noted, not a failure" clean clean  COMPLETE   "designed permission(s) not present: storage.objects.delete" PERMS_feedoDerivedWriter=storage.objects.create

echo; echo "$PASS passed, $FAIL failed"; [ "$FAIL" -eq 0 ]
