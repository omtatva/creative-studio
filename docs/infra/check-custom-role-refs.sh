#!/usr/bin/env bash
# READ-ONLY: is any Feedo custom role still referenced by an IAM policy in the project?
# Lists resources and reads their IAM policies (gcloud ... list / get-iam-policy). It creates, grants, enables and deletes NOTHING.
# Each policy is saved to its own JSON file and parsed WHOLE (gcloud pretty-prints JSON over many lines).
# Scope: a PROJECT-level custom role can only be bound inside this project; these roles' permissions apply only to the project, Cloud Storage
# buckets, service accounts, Artifact Registry repositories and Cloud Run jobs/services - every one of them is listed and read below, in every location.
set -u
PROJECT=${PROJECT:-creative-studio-176c0}
ROLES="feedoOriginalReader feedoDerivedWriter feedoJobFirestore feedoJobTrigger"
PY=${PY:-python3}
DIR=$(mktemp -d); N=0
FAILS="$DIR/failures.txt"; : > "$FAILS"

save() { # save KIND NAME gcloud-args...  -> $DIR/p<N>.json + p<N>.meta, or a line in failures.txt
  local kind=$1 name=$2; shift 2; N=$((N + 1))
  if "$@" --format=json > "$DIR/p$N.json" 2> "$DIR/p$N.err"; then printf '%s\t%s' "$kind" "$name" > "$DIR/p$N.meta"
  else echo "$kind $name: $(tr '\n' ' ' < "$DIR/p$N.err" | head -c 220)" >> "$FAILS"; rm -f "$DIR/p$N.json"; fi
  rm -f "$DIR/p$N.err"
}
list() { # list KIND gcloud-list-args... -> "name<TAB>location" lines; a FAILED listing is recorded (empty listings are fine)
  local kind=$1; shift; local out
  if ! out=$("$@" --format=json 2> "$DIR/list.err"); then echo "LISTING $kind: $(tr '\n' ' ' < "$DIR/list.err" | head -c 220)" >> "$FAILS"; return; fi
  printf '%s' "$out" | $PY -c '
import json,sys
raw=sys.stdin.read().strip()
items=json.loads(raw) if raw else []
for i in items:
  if isinstance(i,str): print(i); continue
  md=i.get("metadata") or {}
  n=i.get("email") or md.get("name") or i.get("locationId") or i.get("name") or ""
  loc=(md.get("labels") or {}).get("cloud.googleapis.com/location") or i.get("location") or ""
  print(n + "\t" + loc)' | tr -d '\r'
}

echo "ACTIVE IDENTITY: $(gcloud config get-value account 2>/dev/null)   project: $PROJECT"
echo "custom roles defined in the project (incl. deleted):"
gcloud iam roles list --project=$PROJECT --show-deleted --format="table(name.basename(),stage,deleted)" 2>&1 | sed 's/^/  /'
echo "reading policies ..."

save project "$PROJECT" gcloud projects get-iam-policy "$PROJECT"
while IFS=$'\t' read -r b _; do [ -n "$b" ] && save bucket "${b##*/}" gcloud storage buckets get-iam-policy "gs://${b##*/}"; done < <(list buckets gcloud storage buckets list --project="$PROJECT")
while IFS=$'\t' read -r sa _; do [ -n "$sa" ] && save service-account "$sa" gcloud iam service-accounts get-iam-policy "$sa" --project="$PROJECT"; done < <(list service-accounts gcloud iam service-accounts list --project="$PROJECT")
while IFS=$'\t' read -r r loc; do
  [ -z "$r" ] && continue
  if [[ "$r" == projects/*/locations/*/repositories/* ]]; then loc=$(echo "$r" | cut -d/ -f4); fi
  save artifact-repo "${loc:-?}/${r##*/}" gcloud artifacts repositories get-iam-policy "${r##*/}" --location="${loc:-asia-south1}" --project="$PROJECT"
done < <(list artifact-repos gcloud artifacts repositories list --project="$PROJECT")
while IFS=$'\t' read -r s loc; do [ -n "$s" ] && save run-service "$loc/$s" gcloud run services get-iam-policy "$s" --region="$loc" --project="$PROJECT"; done < <(list run-services gcloud run services list --project="$PROJECT")
REGIONS=$(list run-regions gcloud run regions list --project="$PROJECT" | cut -f1 | tr '\n' ' ')
[ -z "${REGIONS// /}" ] && REGIONS="asia-south1 asia-southeast1"
for loc in $REGIONS; do
  while IFS=$'\t' read -r j _; do [ -n "$j" ] && save run-job "$loc/$j" gcloud run jobs get-iam-policy "$j" --region="$loc" --project="$PROJECT"; done < <(list "run-jobs:$loc" gcloud run jobs list --region="$loc" --project="$PROJECT")
done
echo "Cloud Run regions searched for jobs: $(echo $REGIONS | wc -w)"

DIR="$DIR" PROJECT="$PROJECT" ROLES="$ROLES" $PY - <<'PY'
import glob, json, os
d=os.environ["DIR"]; proj=os.environ["PROJECT"]; roles=os.environ["ROLES"].split()
read_ok=[]; unparsable=[]; hits={r: [] for r in roles}
for f in sorted(glob.glob(os.path.join(d, "p*.json"))):
    kind, name = open(f[:-5] + ".meta").read().split("\t", 1)
    try:
        pol = json.load(open(f))
        if not isinstance(pol, dict): raise ValueError("not a policy object")
    except Exception as e:
        unparsable.append("%s %s (%s)" % (kind, name, e)); continue
    read_ok.append((kind, name, len(pol.get("bindings") or [])))
    for b in pol.get("bindings") or []:
        for r in roles:
            if b.get("role") == "projects/%s/roles/%s" % (proj, r):
                cond = " [condition: %s]" % (b.get("condition") or {}).get("title", "") if b.get("condition") else ""
                hits[r].append("%s %s -> %s%s" % (kind, name, ", ".join(b.get("members") or []), cond))
counts = {}
for k, _, _ in read_ok: counts[k] = counts.get(k, 0) + 1
print("policies read and parsed: %d  (%s)" % (len(read_ok), ", ".join("%s %d" % kv for kv in sorted(counts.items()))))
for k, n, nb in read_ok: print("   OK  %-16s %s  (%d bindings)" % (k, n, nb))
fails = [l for l in open(os.path.join(d, "failures.txt")).read().splitlines() if l.strip()]
problems = unparsable + fails
print("FAILED / UNPARSABLE:", "none" if not problems else "\n   " + "\n   ".join(problems))
print()
for r in roles:
    print("--- %s [%s]" % (r, "KEEP - not to be deleted" if r == "feedoJobTrigger" else "unused - delete only if NONE"))
    print("    " + ("\n    ".join(hits[r]) if hits[r] else "NONE"))
print()
print("VERDICT:", "COMPLETE - every listed policy was read and parsed" if not problems else "INCOMPLETE - resolve the failures above before deleting anything")
PY
if gcloud services list --enabled --project="$PROJECT" --format="value(config.name)" 2>/dev/null | grep -qx cloudasset.googleapis.com; then
  echo "Cloud Asset Inventory cross-check:"
  for r in $ROLES; do echo "  $r: $(gcloud asset search-all-iam-policies --scope=projects/$PROJECT --query="policy:projects/$PROJECT/roles/$r" --format='value(resource)' 2>&1 | tr '\n' ' ')"; done
else
  echo "(Cloud Asset API not enabled - NOT enabling it)"
fi
rm -rf "$DIR"
