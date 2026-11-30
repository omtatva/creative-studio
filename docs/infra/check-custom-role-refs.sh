#!/usr/bin/env bash
# READ-ONLY: is any Feedo project custom role still referenced by an IAM allow policy?
# Only lists resources and READS IAM policies (gcloud list/describe/get-iam-policy, Storage JSON API GETs). It creates, grants, enables and
# deletes NOTHING. The only writes are temporary local files in a mktemp directory, removed at the end.
#
# FAIL-CLOSED: every listing, read and JSON parse that fails (or returns something that is not the expected shape) is recorded in
# failures.txt, and the verdict is then INCOMPLETE. COMPLETE is printed only when every listing and every policy was read AND parsed.
#
# COVERAGE (why these resources are sufficient):
#  * A PROJECT-level custom role can only be granted in allow policies of this project and of resources inside it (never on a folder,
#    the organization, or another project's resources).
#  * Step 1 checks every permission of every role against an EXPLICIT per-role allowlist (the approved design). Any permission that is
#    not on that role's list - even one from the same service, e.g. storage.objects.list or storage.objects.setIamPolicy - is reported
#    and makes the verdict INCOMPLETE; permissions are never accepted by prefix.
#  * Each allowed permission's grant locations were verified with IAM permissions.queryTestablePermissions (2026-11-30) - the IAM
#    API that lists which permissions apply to a resource - and all of them are scanned below:
#      storage.objects.get / .create / .delete         -> project, bucket, managed folder    (scanned: project, every bucket, every managed folder)
#      datastore.databases.get / .entities.get / .update -> project only                       (scanned: project)
#      run.jobs.run / .runWithOverrides                 -> project, Cloud Run job             (scanned: project, every job in every region)
#    Not policy locations: individual objects (queryTestablePermissions rejects object names; with uniform bucket-level access ON the
#    Storage API refuses object policies; with it OFF objects carry ACLs, which only express READER/OWNER and cannot hold a custom
#    role) and Firestore/Datastore databases (queryTestablePermissions rejects database names; the Firestore v1/v1beta1/v1beta2 and
#    Datastore v1/v1beta3 APIs have no getIamPolicy/setIamPolicy method; a per-database grant is a CONDITION on a project-level
#    binding, which the project read includes - conditions are printed).
#    Rejected on purpose: storage.objects.getIamPolicy / .setIamPolicy are grantable on project, bucket and managed folder (verified;
#    they govern object ACLs), but they are not part of any approved Feedo role, so their presence means the role is not the one
#    reviewed and the scan reports INCOMPLETE instead of accepting it.
#  * Also read, as a safety net: every service account, Artifact Registry repository and Cloud Run service policy.
#  * gcloud list commands return every page (no --limit is used); the managed-folder listing follows nextPageToken explicitly.
set -u
PROJECT=${PROJECT:-creative-studio-176c0}
ROLES="feedoOriginalReader feedoDerivedWriter feedoJobFirestore feedoJobTrigger"
PY=${PY:-python3}
STORAGE_API=${STORAGE_API:-https://storage.googleapis.com/storage/v1}
DIR=$(mktemp -d); N=0
FAILS="$DIR/failures.txt"; NOTES="$DIR/notes.txt"; : > "$FAILS"; : > "$NOTES"
export DIR FAILS NOTES PROJECT ROLES STORAGE_API
fail() { echo "$*" >> "$FAILS"; }

save() { # save KIND NAME gcloud-args...  -> $DIR/p<N>.json + .meta, or a failure line
  local kind=$1 name=$2; shift 2; N=$((N + 1))
  if "$@" --format=json > "$DIR/p$N.json" 2> "$DIR/p$N.err"; then printf '%s\t%s' "$kind" "$name" > "$DIR/p$N.meta"
  else fail "READ $kind $name: $(tr '\r\n' '  ' < "$DIR/p$N.err" | head -c 220)"; rm -f "$DIR/p$N.json"; fi
  rm -f "$DIR/p$N.err"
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
echo "=== 1. Custom role definitions (every permission must be on the explicit allowlist of its role)"
for r in $ROLES; do
  err=$(mktemp -p "$DIR" err.XXXXXX)
  if out=$(gcloud iam roles describe "$r" --project="$PROJECT" --format=json 2> "$err"); then
    printf '%s' "$out" | R="$r" $PY -c '
import json,os,sys
r=os.environ["R"]
try: role=json.loads(sys.stdin.read())
except Exception as e:
  open(os.environ["FAILS"],"a").write("ROLE %s: describe output unparsable (%s)\n" % (r,e)); raise SystemExit(0)
perms=role.get("includedPermissions") or []
if not isinstance(perms,list) or not all(isinstance(p,str) for p in perms):
  open(os.environ["FAILS"],"a").write("ROLE %s: includedPermissions has an unexpected shape\n" % r); raise SystemExit(0)
# EXPLICIT allowlist per role (approved design) and the verified grant locations of each allowed permission (see header)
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
print("  %-20s stage=%s deleted=%s" % (r, role.get("stage"), bool(role.get("deleted"))))
print("      includedPermissions (%d): %s" % (len(perms), ", ".join(perms) or "(none)"))
if allowed is None:
  open(os.environ["FAILS"],"a").write("ROLE %s: no allowlist defined for this role\n" % r); raise SystemExit(0)
for p in perms:
  if p in allowed:
    print("      OK   %-28s grant locations: %s (all scanned)" % (p, LOCATIONS[p]))
  else:
    why = KNOWN_REJECTED.get(p, "not on the allowlist of this role; its grant locations are not verified for this scan")
    print("      FAIL %-28s %s" % (p, why))
    open(os.environ["FAILS"],"a").write("ROLE %s contains %s - %s\n" % (r, p, why))
missing = [p for p in allowed if p not in perms]
if missing: print("      note: designed permission(s) not present: %s (does not reduce coverage)" % ", ".join(missing))
else: print("      matches the approved design exactly" if len(perms) == len(allowed) else "")'
  elif grep -q "NOT_FOUND" "$err"; then
    echo "  $(printf '%-20s' "$r") not defined in the project (expected for feedoJobTrigger before step 7); references are still scanned"
  else
    fail "ROLE $r describe failed: $(tr '\r\n' '  ' < "$err" | head -c 220)"
  fi
  rm -f "$err"
done
echo
echo "=== 2. Reading allow policies ..."
save project "$PROJECT" gcloud projects get-iam-policy "$PROJECT"

BUCKETS=$(list buckets gcloud storage buckets list --project="$PROJECT" | cut -f1 | sed 's#^gs://##; s#/$##')
TOKEN=$(gcloud auth print-access-token 2>/dev/null) || TOKEN=""
[ -z "$TOKEN" ] && fail "could not obtain an access token for the Storage JSON API (managed folders not scanned)"
export TOKEN
for b in $BUCKETS; do
  save bucket "$b" gcloud storage buckets get-iam-policy "gs://$b"
  [ -z "$TOKEN" ] && continue
  B="$b" $PY - <<'PY'
import json, os, urllib.request, urllib.parse, urllib.error, uuid
b=os.environ["B"]; d=os.environ["DIR"]; api=os.environ["STORAGE_API"]; tok=os.environ["TOKEN"]
def fail(m): open(os.environ["FAILS"],"a").write(m+"\n")
def note(m): open(os.environ["NOTES"],"a").write(m+"\n")
def get(url):
    req=urllib.request.Request(url, headers={"Authorization":"Bearer "+tok})
    try:
        with urllib.request.urlopen(req, timeout=60) as r: return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        try: body=json.loads(e.read() or b"{}")
        except Exception: body={}
        return e.code, body
    except Exception as e:
        return 0, {"error": {"message": str(e)}}
msg=lambda j: str((j.get("error") or {}).get("message",""))[:200] if isinstance(j,dict) else "unparsable"
base=api+"/b/"+urllib.parse.quote(b, safe="")
s,j=get(base+"?fields=iamConfiguration")
if s!=200 or not isinstance(j,dict): fail("BUCKET %s: cannot read its access configuration (HTTP %s %s) - managed folders not scanned" % (b,s,msg(j))); raise SystemExit(0)
ubla=((j.get("iamConfiguration") or {}).get("uniformBucketLevelAccess") or {}).get("enabled")
if ubla is False:
    note("bucket %s: uniform bucket-level access OFF -> managed folders cannot exist; objects carry ACLs, which cannot hold custom roles" % b); raise SystemExit(0)
if ubla is not True:
    fail("BUCKET %s: uniform bucket-level access state missing from the API response - managed folders not scanned" % b); raise SystemExit(0)
names=[]; page=None
while True:
    s,j=get(base+"/managedFolders?pageSize=1000"+("&pageToken="+urllib.parse.quote(page, safe="") if page else ""))
    if s!=200 or not isinstance(j,dict): fail("MANAGED FOLDERS of %s: listing failed (HTTP %s %s)" % (b,s,msg(j))); raise SystemExit(0)
    items=j.get("items") or []
    if not isinstance(items,list): fail("MANAGED FOLDERS of %s: unexpected listing shape" % b); raise SystemExit(0)
    for it in items:
        n=it.get("name") if isinstance(it,dict) else None
        if not n: fail("MANAGED FOLDERS of %s: an item without a name" % b); continue
        names.append(n)
    page=j.get("nextPageToken")
    if not page: break
note("bucket %s: uniform bucket-level access ON; %d managed folder(s) found" % (b,len(names)))
for n in names:
    s,j=get(base+"/managedFolders/"+urllib.parse.quote(n, safe="")+"/iam?optionsRequestedPolicyVersion=3")
    if s!=200 or not isinstance(j,dict): fail("READ managed-folder gs://%s/%s (HTTP %s %s)" % (b,n,s,msg(j))); continue
    stem=os.path.join(d,"mf_"+uuid.uuid4().hex)
    json.dump(j, open(stem+".json","w")); open(stem+".meta","w").write("managed-folder\tgs://%s/%s" % (b,n))
PY
done

while IFS=$'\t' read -r sa _; do [ -n "$sa" ] && save service-account "$sa" gcloud iam service-accounts get-iam-policy "$sa" --project="$PROJECT"; done < <(list service-accounts gcloud iam service-accounts list --project="$PROJECT")
while IFS=$'\t' read -r r loc; do
  [ -z "$r" ] && continue
  if [[ "$r" == projects/*/locations/*/repositories/* ]]; then loc=$(echo "$r" | cut -d/ -f4); fi
  if [ -z "$loc" ]; then fail "LISTING artifact-repos: no location for $r"; continue; fi
  save artifact-repo "$loc/${r##*/}" gcloud artifacts repositories get-iam-policy "${r##*/}" --location="$loc" --project="$PROJECT"
done < <(list artifact-repos gcloud artifacts repositories list --project="$PROJECT")
while IFS=$'\t' read -r s loc; do
  [ -z "$s" ] && continue
  if [ -z "$loc" ]; then fail "LISTING run-services: no region for $s"; continue; fi
  save run-service "$loc/$s" gcloud run services get-iam-policy "$s" --region="$loc" --project="$PROJECT"
done < <(list run-services gcloud run services list --project="$PROJECT")
REGIONS=$(list run-regions gcloud run regions list --project="$PROJECT" | cut -f1 | tr '\n' ' ')
if [ -z "${REGIONS// /}" ]; then fail "LISTING run-regions returned no regions - Cloud Run jobs not fully scanned"; REGIONS="asia-south1 asia-southeast1"; fi
for loc in $REGIONS; do
  while IFS=$'\t' read -r j _; do [ -n "$j" ] && save run-job "$loc/$j" gcloud run jobs get-iam-policy "$j" --region="$loc" --project="$PROJECT"; done < <(list "run-jobs:$loc" gcloud run jobs list --region="$loc" --project="$PROJECT")
done
echo "Cloud Run regions searched for jobs: $(echo $REGIONS | wc -w)"

echo
echo "=== 3. Results"
$PY - <<'PY'
import glob, json, os
d=os.environ["DIR"]; proj=os.environ["PROJECT"]; roles=os.environ["ROLES"].split()
read_ok=[]; problems=[]; hits={r: [] for r in roles}
for f in sorted(glob.glob(os.path.join(d, "*.json"))):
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
    read_ok.append((kind, name, len(binds)))
    for b in binds:
        for r in roles:
            if isinstance(b, dict) and b.get("role") == "projects/%s/roles/%s" % (proj, r):
                c = b.get("condition") or {}
                cond = " [condition: %s | %s]" % (c.get("title", ""), c.get("expression", "")) if c else ""
                hits[r].append("%s %s -> %s%s" % (kind, name, ", ".join(b.get("members") or []), cond))
counts = {}
for k, _, _ in read_ok: counts[k] = counts.get(k, 0) + 1
print("policies read and parsed: %d  (%s)" % (len(read_ok), ", ".join("%s %d" % kv for kv in sorted(counts.items()))))
for k, n, nb in read_ok: print("   OK  %-16s %s  (%d bindings)" % (k, n, nb))
notes = [l for l in open(os.environ["NOTES"]).read().splitlines() if l.strip()]
if notes: print("notes:\n   " + "\n   ".join(notes))
problems += [l for l in open(os.environ["FAILS"]).read().splitlines() if l.strip()]
print("FAILED / UNPARSABLE / OUT OF COVERAGE:", "none" if not problems else "\n   " + "\n   ".join(problems))
print()
for r in roles:
    print("--- %s [%s]" % (r, "KEEP - not to be deleted" if r == "feedoJobTrigger" else "unused - delete only if NONE and VERDICT COMPLETE"))
    print("    " + ("\n    ".join(hits[r]) if hits[r] else "NONE"))
print()
print("VERDICT:", "COMPLETE - every listing and every policy was read and parsed" if not problems else "INCOMPLETE - resolve every item above before deleting anything")
PY
if gcloud services list --enabled --project="$PROJECT" --format="value(config.name)" 2>/dev/null | grep -qx cloudasset.googleapis.com; then
  echo "Cloud Asset Inventory cross-check:"
  for r in $ROLES; do echo "  $r: $(gcloud asset search-all-iam-policies --scope=projects/$PROJECT --query="policy:projects/$PROJECT/roles/$r" --format='value(resource)' 2>&1 | tr '\n' ' ')"; done
else
  echo "(Cloud Asset API not enabled - NOT enabling it; the explicit scan above is the check)"
fi
rm -rf "$DIR"
