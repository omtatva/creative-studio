#!/usr/bin/env bash
# READ-ONLY: is any Feedo project custom role still referenced by an IAM allow policy?
# Lists resources (gcloud ... list / roles describe) and READS allow policies through each API's getIamPolicy method. It creates,
# grants, enables and deletes NOTHING. The only writes are temporary local files in a mktemp directory, removed at the end.
#
# FAIL-CLOSED: every listing, read and JSON parse that fails (or returns an unexpected shape) is recorded, and the verdict is then
# INCOMPLETE. COMPLETE is printed only when every listing and every policy was read AND parsed and every role check passed.
#
# ROLE CHECKS: feedoOriginalReader, feedoDerivedWriter and feedoJobFirestore (created in step A3) MUST exist: NOT_FOUND -> INCOMPLETE.
# Only feedoJobTrigger may be absent at this stage. A role marked deleted -> INCOMPLETE. Every permission of every role is checked
# against an EXPLICIT per-role allowlist (never by prefix); anything else -> INCOMPLETE.
#
# POLICY VERSION 3: every allow policy is read through the REST getIamPolicy method with requested policy version 3 set explicitly,
# so conditional bindings are always returned (Google API discovery documents, 2026-11-30):
#   project          POST cloudresourcemanager v1 projects/{p}:getIamPolicy              body {"options":{"requestedPolicyVersion":3}}
#   bucket           GET  storage v1 b/{bucket}/iam                                       ?optionsRequestedPolicyVersion=3
#   managed folder   GET  storage v1 b/{bucket}/managedFolders/{folder}/iam               ?optionsRequestedPolicyVersion=3
#   service account  POST iam v1 projects/{p}/serviceAccounts/{email}:getIamPolicy        ?options.requestedPolicyVersion=3
#   AR repository    GET  artifactregistry v1 .../repositories/{r}:getIamPolicy           ?options.requestedPolicyVersion=3
#   Cloud Run job    GET  run v2 .../jobs/{j}:getIamPolicy                                ?options.requestedPolicyVersion=3
#   Cloud Run service GET run v2 .../services/{s}:getIamPolicy                            ?options.requestedPolicyVersion=3
# A returned policy that contains a conditional binding but does not report version 3 is treated as a failure.
#
# COVERAGE (why these resources are sufficient):
#  * A PROJECT-level custom role can only be granted in allow policies of this project and of resources inside it (never on a folder,
#    the organization, or another project's resources).
#  * Grant locations of each allowed permission, verified with IAM permissions.queryTestablePermissions (2026-11-30), all scanned below:
#      storage.objects.get / .create / .delete           -> project, bucket, managed folder  (scanned: project, every bucket, every managed folder)
#      datastore.databases.get / .entities.get / .update -> project only                     (scanned: project)
#      run.jobs.run / .runWithOverrides                  -> project, Cloud Run job           (scanned: project, every job in every region)
#    Not policy locations: individual objects (queryTestablePermissions rejects object names; with uniform bucket-level access ON the
#    Storage API refuses object policies; with it OFF objects carry ACLs, which only express READER/OWNER and cannot hold a custom
#    role) and Firestore/Datastore databases (queryTestablePermissions rejects database names; the Firestore v1/v1beta1/v1beta2 and
#    Datastore v1/v1beta3 APIs have no getIamPolicy/setIamPolicy method; a per-database grant is a CONDITION on a project-level
#    binding, which the project read includes - conditions are printed).
#    Rejected on purpose: storage.objects.getIamPolicy / .setIamPolicy are grantable on project, bucket and managed folder (verified;
#    they govern object ACLs), but they are not part of any approved Feedo role -> INCOMPLETE if present.
#  * Also read, as a safety net: every service account, Artifact Registry repository and Cloud Run service policy.
#  * gcloud list commands return every page (no --limit is used); the managed-folder listing follows nextPageToken explicitly.
set -u
PROJECT=${PROJECT:-creative-studio-176c0}
REQUIRED_ROLES="feedoOriginalReader feedoDerivedWriter feedoJobFirestore"
OPTIONAL_ROLES="feedoJobTrigger"
ROLES="$REQUIRED_ROLES $OPTIONAL_ROLES"
PY=${PY:-python3}
CRM_API=${CRM_API:-https://cloudresourcemanager.googleapis.com/v1}
STORAGE_API=${STORAGE_API:-https://storage.googleapis.com/storage/v1}
IAM_API=${IAM_API:-https://iam.googleapis.com/v1}
AR_API=${AR_API:-https://artifactregistry.googleapis.com/v1}
RUN_API=${RUN_API:-https://run.googleapis.com/v2}
DIR=$(mktemp -d)
FAILS="$DIR/failures.txt"; NOTES="$DIR/notes.txt"; : > "$FAILS"; : > "$NOTES"
export DIR FAILS NOTES PROJECT ROLES REQUIRED_ROLES OPTIONAL_ROLES CRM_API STORAGE_API IAM_API AR_API RUN_API
fail() { echo "$*" >> "$FAILS"; }

# ---- shared Python helpers (HTTP GET/POST to getIamPolicy / list methods only)
cat > "$DIR/feedoscan.py" <<'PY'
import json, os, urllib.request, urllib.error, uuid
def fail(m): open(os.environ["FAILS"], "a").write(m + "\n")
def note(m): open(os.environ["NOTES"], "a").write(m + "\n")
def call(method, url, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method, headers={"Authorization": "Bearer " + os.environ.get("TOKEN", ""), "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=60) as r: return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        try: b = json.loads(e.read() or b"{}")
        except Exception: b = {}
        return e.code, b
    except Exception as e:
        return 0, {"error": {"message": str(e)}}
def errmsg(j): return str((j.get("error") or {}).get("message", ""))[:200] if isinstance(j, dict) else "unparsable"
def save_policy(kind, name, method, url, body=None):
    """getIamPolicy with requested policy version 3 (set by the caller in url/body); stores the policy for the final scan."""
    s, j = call(method, url, body)
    if s != 200 or not isinstance(j, dict):
        fail("READ %s %s (HTTP %s %s)" % (kind, name, s, errmsg(j))); return None
    stem = os.path.join(os.environ["DIR"], "pol_" + uuid.uuid4().hex)
    json.dump(j, open(stem + ".json", "w")); open(stem + ".meta", "w").write("%s\t%s" % (kind, name))
    return j
PY
getpol() { # getpol KIND NAME METHOD URL [BODY_JSON]
  PYTHONPATH="$DIR" $PY -c 'import json,sys,feedoscan as f; a=sys.argv[1:]; f.save_policy(a[0], a[1], a[2], a[3], json.loads(a[4]) if len(a) > 4 else None)' "$@"
}

list() { # list KIND gcloud-list-args... -> "name<TAB>location" lines. Command failure, unparsable output, a non-list, or a nameless item -> failure.
  local kind=$1; shift; local err out parsed
  err=$(mktemp -p "$DIR" err.XXXXXX)
  if ! out=$("$@" --format=json 2> "$err"); then fail "LISTING $kind failed: $(tr '\r\n' '  ' < "$err" | head -c 220)"; rm -f "$err"; return 0; fi
  if ! parsed=$(printf '%s' "$out" | $PY -c '
import json,sys
raw=sys.stdin.read().strip()
if not raw: raise SystemExit("empty output (expected a JSON list)")
try: items=json.loads(raw)
except Exception as e: raise SystemExit("not valid JSON (%s): %s" % (e, raw[:80]))
if not isinstance(items,list): raise SystemExit("not a JSON list")
for i in items:
  if isinstance(i,str):
    if not i: raise SystemExit("empty item")
    print(i); continue
  if not isinstance(i,dict): raise SystemExit("unexpected item type")
  md=i.get("metadata") or {}
  n=i.get("email") or md.get("name") or i.get("locationId") or i.get("name") or ""
  if not n: raise SystemExit("item without a name: " + json.dumps(i)[:120])
  loc=(md.get("labels") or {}).get("cloud.googleapis.com/location") or i.get("location") or ""
  print(n + "\t" + loc)' 2> "$err"); then
    fail "LISTING $kind unparsable: $(tr '\r\n' '  ' < "$err" | head -c 220)"; rm -f "$err"; return 0
  fi
  rm -f "$err"
  [ -n "$parsed" ] && printf '%s\n' "$parsed" | tr -d '\r'
  return 0
}

echo "ACTIVE IDENTITY: $(gcloud config get-value account 2>/dev/null)   project: $PROJECT"
echo
echo "=== 1. Custom roles: status and permissions (explicit allowlist per role)"
for r in $ROLES; do
  err=$(mktemp -p "$DIR" err.XXXXXX)
  if out=$(gcloud iam roles describe "$r" --project="$PROJECT" --format=json 2> "$err"); then
    printf '%s' "$out" | R="$r" $PY -c '
import json,os,sys
r=os.environ["R"]
def fail(m): open(os.environ["FAILS"],"a").write(m+"\n")
try: role=json.loads(sys.stdin.read())
except Exception as e:
  fail("ROLE %s: describe output unparsable (%s)" % (r,e)); raise SystemExit(0)
if not isinstance(role,dict):
  fail("ROLE %s: describe output is not an object" % r); raise SystemExit(0)
deleted=role.get("deleted") is True
print("  %-20s status: %s   stage=%s" % (r, "DELETED" if deleted else "ACTIVE", role.get("stage")))
if deleted: fail("ROLE %s is marked DELETED (deleted: true) - not the state this check expects" % r)
perms=role.get("includedPermissions") or []
if not isinstance(perms,list) or not all(isinstance(p,str) for p in perms):
  fail("ROLE %s: includedPermissions has an unexpected shape" % r); raise SystemExit(0)
ALLOWED = {
  "feedoOriginalReader": ["storage.objects.get"],
  "feedoDerivedWriter":  ["storage.objects.create", "storage.objects.delete"],
  "feedoJobFirestore":   ["datastore.databases.get", "datastore.entities.get", "datastore.entities.update"],
  "feedoJobTrigger":     ["run.jobs.run", "run.jobs.runWithOverrides"],
}
LOCATIONS = {
  "storage.objects.get": "project, bucket, managed folder", "storage.objects.create": "project, bucket, managed folder",
  "storage.objects.delete": "project, bucket, managed folder", "datastore.databases.get": "project",
  "datastore.entities.get": "project", "datastore.entities.update": "project",
  "run.jobs.run": "project, Cloud Run job", "run.jobs.runWithOverrides": "project, Cloud Run job",
}
KNOWN_REJECTED = {
  "storage.objects.getIamPolicy": "grantable on project/bucket/managed folder (verified) but not in the approved design (object-ACL permission)",
  "storage.objects.setIamPolicy": "grantable on project/bucket/managed folder (verified) but not in the approved design (object-ACL permission)",
}
allowed = ALLOWED.get(r)
print("      includedPermissions (%d): %s" % (len(perms), ", ".join(perms) or "(none)"))
if allowed is None:
  fail("ROLE %s: no allowlist defined for this role" % r); raise SystemExit(0)
for p in perms:
  if p in allowed:
    print("      OK   %-28s grant locations: %s (all scanned)" % (p, LOCATIONS[p]))
  else:
    why = KNOWN_REJECTED.get(p, "not on the allowlist of this role; its grant locations are not verified for this scan")
    print("      FAIL %-28s %s" % (p, why))
    fail("ROLE %s contains %s - %s" % (r, p, why))
missing = [p for p in allowed if p not in perms]
if missing: print("      note: designed permission(s) not present: %s (does not reduce coverage)" % ", ".join(missing))
elif len(perms) == len(allowed): print("      matches the approved design exactly")'
  elif grep -q "NOT_FOUND" "$err"; then
    case " $OPTIONAL_ROLES " in
      *" $r "*) echo "  $(printf '%-20s' "$r") status: NOT DEFINED (allowed at this stage; created in step 7) - references are still scanned";;
      *) echo "  $(printf '%-20s' "$r") status: NOT FOUND"; fail "ROLE $r NOT FOUND - it was created in step A3 and must exist for this check";;
    esac
  else
    fail "ROLE $r describe failed: $(tr '\r\n' '  ' < "$err" | head -c 220)"
  fi
  rm -f "$err"
done

echo
echo "=== 2. Reading allow policies (requested policy version 3) ..."
TOKEN=$(gcloud auth print-access-token 2>/dev/null) || TOKEN=""
export TOKEN
if [ -z "$TOKEN" ]; then
  fail "could not obtain an access token - no policy could be read"
else
  getpol project "$PROJECT" POST "$CRM_API/projects/$PROJECT:getIamPolicy" '{"options":{"requestedPolicyVersion":3}}'

  for b in $(list buckets gcloud storage buckets list --project="$PROJECT" | cut -f1 | sed 's#^gs://##; s#/$##'); do
    getpol bucket "$b" GET "$STORAGE_API/b/$b/iam?optionsRequestedPolicyVersion=3"
    B="$b" PYTHONPATH="$DIR" $PY - <<'PY'
import os, urllib.parse, feedoscan as f
b = os.environ["B"]; base = os.environ["STORAGE_API"] + "/b/" + urllib.parse.quote(b, safe="")
s, j = f.call("GET", base + "?fields=iamConfiguration")
if s != 200 or not isinstance(j, dict):
    f.fail("BUCKET %s: cannot read its access configuration (HTTP %s %s) - managed folders not scanned" % (b, s, f.errmsg(j))); raise SystemExit(0)
ubla = ((j.get("iamConfiguration") or {}).get("uniformBucketLevelAccess") or {}).get("enabled")
if ubla is False:
    f.note("bucket %s: uniform bucket-level access OFF -> managed folders cannot exist; objects carry ACLs, which cannot hold custom roles" % b); raise SystemExit(0)
if ubla is not True:
    f.fail("BUCKET %s: uniform bucket-level access state missing from the API response - managed folders not scanned" % b); raise SystemExit(0)
names = []; page = None
while True:
    s, j = f.call("GET", base + "/managedFolders?pageSize=1000" + ("&pageToken=" + urllib.parse.quote(page, safe="") if page else ""))
    if s != 200 or not isinstance(j, dict): f.fail("MANAGED FOLDERS of %s: listing failed (HTTP %s %s)" % (b, s, f.errmsg(j))); raise SystemExit(0)
    items = j.get("items") or []
    if not isinstance(items, list): f.fail("MANAGED FOLDERS of %s: unexpected listing shape" % b); raise SystemExit(0)
    for it in items:
        n = it.get("name") if isinstance(it, dict) else None
        if not n: f.fail("MANAGED FOLDERS of %s: an item without a name" % b); continue
        names.append(n)
    page = j.get("nextPageToken")
    if not page: break
f.note("bucket %s: uniform bucket-level access ON; %d managed folder(s) found" % (b, len(names)))
for n in names:
    f.save_policy("managed-folder", "gs://%s/%s" % (b, n), "GET", base + "/managedFolders/" + urllib.parse.quote(n, safe="") + "/iam?optionsRequestedPolicyVersion=3")
PY
  done

  while IFS=$'\t' read -r sa _; do
    [ -n "$sa" ] && getpol service-account "$sa" POST "$IAM_API/projects/$PROJECT/serviceAccounts/$sa:getIamPolicy?options.requestedPolicyVersion=3"
  done < <(list service-accounts gcloud iam service-accounts list --project="$PROJECT")
  while IFS=$'\t' read -r r loc; do
    [ -z "$r" ] && continue
    if [[ "$r" == projects/*/locations/*/repositories/* ]]; then loc=$(echo "$r" | cut -d/ -f4); fi
    if [ -z "$loc" ]; then fail "LISTING artifact-repos: no location for $r"; continue; fi
    getpol artifact-repo "$loc/${r##*/}" GET "$AR_API/projects/$PROJECT/locations/$loc/repositories/${r##*/}:getIamPolicy?options.requestedPolicyVersion=3"
  done < <(list artifact-repos gcloud artifacts repositories list --project="$PROJECT")
  while IFS=$'\t' read -r s loc; do
    [ -z "$s" ] && continue
    if [ -z "$loc" ]; then fail "LISTING run-services: no region for $s"; continue; fi
    getpol run-service "$loc/$s" GET "$RUN_API/projects/$PROJECT/locations/$loc/services/$s:getIamPolicy?options.requestedPolicyVersion=3"
  done < <(list run-services gcloud run services list --project="$PROJECT")
  REGIONS=$(list run-regions gcloud run regions list --project="$PROJECT" | cut -f1 | tr '\n' ' ')
  if [ -z "${REGIONS// /}" ]; then fail "LISTING run-regions returned no regions - Cloud Run jobs not fully scanned"; REGIONS="asia-south1 asia-southeast1"; fi
  for loc in $REGIONS; do
    while IFS=$'\t' read -r j _; do
      [ -n "$j" ] && getpol run-job "$loc/$j" GET "$RUN_API/projects/$PROJECT/locations/$loc/jobs/$j:getIamPolicy?options.requestedPolicyVersion=3"
    done < <(list "run-jobs:$loc" gcloud run jobs list --region="$loc" --project="$PROJECT")
  done
  echo "Cloud Run regions searched for jobs: $(echo $REGIONS | wc -w)"
fi

echo
echo "=== 3. Results"
$PY - <<'PY'
import glob, json, os
d=os.environ["DIR"]; proj=os.environ["PROJECT"]; roles=os.environ["ROLES"].split()
read_ok=[]; problems=[]; hits={r: [] for r in roles}
for f in sorted(glob.glob(os.path.join(d, "pol_*.json"))):
    meta=f[:-5] + ".meta"
    if not os.path.exists(meta): problems.append("internal: %s has no label" % os.path.basename(f)); continue
    kind, name = open(meta).read().split("\t", 1)
    try:
        pol = json.load(open(f))
        if not isinstance(pol, dict): raise ValueError("not a policy object")
        binds = pol.get("bindings") or []
        if not isinstance(binds, list): raise ValueError("bindings is not a list")
    except Exception as e:
        problems.append("UNPARSABLE %s %s (%s)" % (kind, name, e)); continue
    version = pol.get("version", 1)
    conditional = sum(1 for b in binds if isinstance(b, dict) and b.get("condition"))
    if conditional and version != 3:
        problems.append("POLICY VERSION %s %s: %d conditional binding(s) but version %s (expected 3)" % (kind, name, conditional, version))
    read_ok.append((kind, name, len(binds), version, conditional))
    for b in binds:
        for r in roles:
            if isinstance(b, dict) and b.get("role") == "projects/%s/roles/%s" % (proj, r):
                c = b.get("condition") or {}
                cond = " [CONDITIONAL: %s | %s]" % (c.get("title", ""), c.get("expression", "")) if c else ""
                hits[r].append("%s %s -> %s%s" % (kind, name, ", ".join(b.get("members") or []), cond))
counts = {}
for k, *_ in read_ok: counts[k] = counts.get(k, 0) + 1
print("policies read and parsed: %d  (%s)" % (len(read_ok), ", ".join("%s %d" % kv for kv in sorted(counts.items()))))
for k, n, nb, v, c in read_ok: print("   OK  %-16s %s  (%d bindings, %d conditional, policy version %s)" % (k, n, nb, c, v))
notes = [l for l in open(os.environ["NOTES"]).read().splitlines() if l.strip()]
if notes: print("notes:\n   " + "\n   ".join(notes))
problems += [l for l in open(os.environ["FAILS"]).read().splitlines() if l.strip()]
print("FAILED / UNPARSABLE / OUT OF COVERAGE:", "none" if not problems else "\n   " + "\n   ".join(problems))
print()
for r in roles:
    print("--- %s [%s]" % (r, "KEEP - not to be deleted" if r == "feedoJobTrigger" else "unused - delete only if NONE and VERDICT COMPLETE"))
    print("    " + ("\n    ".join(hits[r]) if hits[r] else "NONE"))
print()
print("VERDICT:", "COMPLETE - every role check passed and every listing and policy was read and parsed" if not problems else "INCOMPLETE - resolve every item above before deleting anything")
PY
if gcloud services list --enabled --project="$PROJECT" --format="value(config.name)" 2>/dev/null | grep -qx cloudasset.googleapis.com; then
  echo "Cloud Asset Inventory cross-check:"
  for r in $ROLES; do echo "  $r: $(gcloud asset search-all-iam-policies --scope=projects/$PROJECT --query="policy:projects/$PROJECT/roles/$r" --format='value(resource)' 2>&1 | tr '\n' ' ')"; done
else
  echo "(Cloud Asset API not enabled - NOT enabling it; the explicit scan above is the check)"
fi
rm -rf "$DIR"
