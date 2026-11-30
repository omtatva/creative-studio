#!/usr/bin/env bash
# READ-ONLY verification before the Option 1 production rollout. Run in Cloud Shell as the deploying account and paste the whole output back.
# It only DESCRIBES, LISTS and READS IAM policies (gcloud describe/list/get-iam-policy, REST GET). It creates, grants, enables, deletes NOTHING.
#   1. which identity the App Hosting backend really runs as, and whether pushing `main` rolls out automatically
#   2. that identity's EFFECTIVE Storage/Firestore permissions on the bucket (roles + conditions + deny policies) — esp. storage.objects.create
#   3. every place the three unused custom roles could still be bound (project, bucket, service accounts, AR repo, Cloud Run jobs/services)
set -u
PROJECT=${PROJECT:-creative-studio-176c0}; BUCKET=${BUCKET:-creative-studio-176c0.firebasestorage.app}
BE_REGION=${BE_REGION:-asia-southeast1}; BACKEND=${BACKEND:-creative-studio-backend}; JOB_REGION=${JOB_REGION:-asia-south1}
JOB_SA=feedo-video-processor@$PROJECT.iam.gserviceaccount.com
UNUSED_ROLES="feedoOriginalReader feedoDerivedWriter feedoJobFirestore"
KEEP_ROLES="feedoJobTrigger"
TOKEN=$(gcloud auth print-access-token)
api() { curl -s -H "Authorization: Bearer $TOKEN" "$1"; }
py() { python3 -c "$1"; }

echo "ACTIVE IDENTITY: $(gcloud config get-value account 2>/dev/null)   project: $PROJECT"
echo
echo "=== 1. App Hosting backend identity + rollout policy"
BEJSON=$(api "https://firebaseapphosting.googleapis.com/v1beta/projects/$PROJECT/locations/$BE_REGION/backends/$BACKEND")
TRJSON=$(api "https://firebaseapphosting.googleapis.com/v1beta/projects/$PROJECT/locations/$BE_REGION/backends/$BACKEND/traffic")
RT=$(BE="$BEJSON" py 'import json,os; b=json.loads(os.environ["BE"] or "{}"); print(b.get("serviceAccount") or "")')
BE="$BEJSON" TR="$TRJSON" py '
import json,os
b=json.loads(os.environ["BE"] or "{}"); t=json.loads(os.environ["TR"] or "{}")
if "error" in b: print("backend: ERROR", b["error"].get("message","")[:160])
else: print("backend serviceAccount:", b.get("serviceAccount") or "(empty -> default)", "| codebase:", json.dumps(b.get("codebase")), "| uri:", b.get("uri"))
if "error" in t: print("traffic: ERROR", t["error"].get("message","")[:160])
else:
  rp=t.get("rolloutPolicy") or {}
  print("rolloutPolicy:", json.dumps(rp))
  print("=> pushing main triggers an automatic rollout:", "YES" if rp.get("codebaseBranch") and not rp.get("disabled") else "NO / unclear (see rolloutPolicy above)")'
echo "Cloud Run service identity (App Hosting runs the backend as this service):"
gcloud run services describe $BACKEND --region=$BE_REGION --project=$PROJECT --format="value(spec.template.spec.serviceAccountName)" 2>&1 | head -2
echo "Last 3 rollouts:"
api "https://firebaseapphosting.googleapis.com/v1beta/projects/$PROJECT/locations/$BE_REGION/backends/$BACKEND/rollouts?pageSize=3&orderBy=createTime%20desc" | py 'import json,sys; j=json.load(sys.stdin); [print(" ", r.get("createTime"), r.get("state"), r.get("build","").split("/")[-1]) for r in j.get("rollouts",[])] or print(" ", j.get("error",{}).get("message","none")[:160])'
[ -z "$RT" ] && RT=firebase-app-hosting-compute@$PROJECT.iam.gserviceaccount.com && echo "(using the App Hosting default: $RT)"
echo "RUNTIME SA = $RT"
echo

echo "=== 2. Effective permissions of the runtime SA on the bucket (roles from project + bucket policy, conditions, deny policies)"
PROJ_POL=$(gcloud projects get-iam-policy $PROJECT --format=json 2>&1)
BKT_POL=$(gcloud storage buckets get-iam-policy gs://$BUCKET --format=json 2>&1)
ROLES=$(PP="$PROJ_POL" BP="$BKT_POL" M="serviceAccount:$RT" py '
import json,os
m=os.environ["M"]
for scope,key in (("project","PP"),("bucket","BP")):
  try: pol=json.loads(os.environ[key])
  except Exception: print("ERROR\t%s policy unreadable: %s" % (scope, os.environ[key][:160])); continue
  for b in pol.get("bindings",[]):
    if m in b.get("members",[]): print("%s\t%s\t%s" % (scope, b["role"], (b.get("condition") or {}).get("expression","-")))')
echo "$ROLES" | sed "s/^/  /"
NEED="storage.objects.create storage.objects.get storage.objects.delete storage.objects.list datastore.entities.get datastore.entities.list datastore.entities.create datastore.entities.update datastore.entities.delete"
declare -A HAVE
while IFS=$'\t' read -r scope role cond; do
  [ -z "${role:-}" ] || [ "$scope" = "ERROR" ] && continue
  PERMS=$(gcloud iam roles describe "$role" --format="value(includedPermissions)" 2>/dev/null | tr ';' ' ')
  for p in $NEED; do case " $PERMS " in *" $p "*) if [ "$cond" = "-" ]; then HAVE[$p]="${HAVE[$p]:-} $role@$scope"; else HAVE[$p]="${HAVE[$p]:-} $role@$scope(CONDITIONAL: $cond)"; fi;; esac; done
done <<< "$ROLES"
for p in $NEED; do if [ -n "${HAVE[$p]:-}" ]; then echo "  HAS      $p  <-${HAVE[$p]}"; else echo "  MISSING  $p"; fi; done
echo "  signBlob on itself (already verified in production by direct downloads):"
gcloud iam service-accounts get-iam-policy $RT --format=json 2>&1 | M="serviceAccount:$RT" py 'import json,os,sys; j=json.load(sys.stdin); print("   ", [b["role"] for b in j.get("bindings",[]) if os.environ["M"] in b.get("members",[])])' 2>/dev/null
echo "  deny policies on the project (any rule naming storage.objects.* would override the roles above):"
gcloud iam policies list --attachment-point="cloudresourcemanager.googleapis.com/projects/$PROJECT" --kind=denypolicies --format="value(name)" 2>&1 | sed "s/^/    /" | head -5
echo "  (empty list = no deny policies)"
echo

echo "=== 3. References to the custom roles (delete the UNUSED ones only if every line below says NONE)"
echo "custom roles in the project (incl. deleted):"
gcloud iam roles list --project=$PROJECT --show-deleted --format="table(name.basename(),stage,deleted)" 2>&1 | sed "s/^/  /"
POLICIES="project|$PROJ_POL
bucket|$BKT_POL"
for sa in $JOB_SA $RT; do POLICIES="$POLICIES
sa:$sa|$(gcloud iam service-accounts get-iam-policy $sa --format=json 2>&1 | tr -d '\n')"; done
POLICIES="$POLICIES
ar-repo:feedo|$(gcloud artifacts repositories get-iam-policy feedo --location=$JOB_REGION --project=$PROJECT --format=json 2>&1 | tr -d '\n')"
for j in $(gcloud run jobs list --region=$JOB_REGION --project=$PROJECT --format="value(metadata.name)" 2>/dev/null); do POLICIES="$POLICIES
run-job:$j|$(gcloud run jobs get-iam-policy $j --region=$JOB_REGION --project=$PROJECT --format=json 2>&1 | tr -d '\n')"; done
POLICIES="$POLICIES
run-service:$BACKEND|$(gcloud run services get-iam-policy $BACKEND --region=$BE_REGION --project=$PROJECT --format=json 2>&1 | tr -d '\n')"
echo "Cloud Run jobs in $JOB_REGION: $(gcloud run jobs list --region=$JOB_REGION --project=$PROJECT --format='value(metadata.name)' 2>&1 | tr '\n' ' ')"
for r in $UNUSED_ROLES $KEEP_ROLES; do
  REFS=$(POLS="$POLICIES" R="projects/$PROJECT/roles/$r" py '
import json,os
out=[]
for line in os.environ["POLS"].split("\n"):
  if "|" not in line: continue
  where,raw=line.split("|",1)
  try: pol=json.loads(raw)
  except Exception: out.append("%s: UNREADABLE (%s)" % (where, raw[:100])); continue
  for b in pol.get("bindings",[]):
    if b.get("role")==os.environ["R"]: out.append("%s -> %s" % (where, ",".join(b.get("members",[]))))
print("\n".join(out) if out else "NONE")')
  tag=$([ "$r" = "feedoJobTrigger" ] && echo "KEEP (not to be deleted)" || echo "unused")
  echo "--- $r [$tag]"; echo "$REFS" | sed "s/^/    /"
done
if gcloud services list --enabled --project=$PROJECT --format="value(config.name)" 2>/dev/null | grep -qx cloudasset.googleapis.com; then
  echo "Cloud Asset Inventory (all resources in the project):"
  for r in $UNUSED_ROLES; do echo "  $r: $(gcloud asset search-all-iam-policies --scope=projects/$PROJECT --query="policy:projects/$PROJECT/roles/$r" --format='value(resource)' 2>&1 | tr '\n' ' ')"; done
else
  echo "(Cloud Asset API not enabled — NOT enabling it; the explicit checks above cover every resource type this rollout created or uses)"
fi
