# Local mock of the Google APIs used by docs/infra/check-custom-role-refs.sh (OFFLINE tests only; listens on 127.0.0.1).
# Serves Cloud Resource Manager (/crm/v1), Storage JSON (/storage/v1), IAM (/iam/v1), Artifact Registry (/ar/v1) and Cloud Run (/run/v2).
# EVERY getIamPolicy request that does not ask for policy version 3 is answered with HTTP 400, so a passing run proves the script
# requests version 3 for every policy it reads.   usage: python mock_storage_api.py PORT MODE   (MODE: clean|dirty|condbucket|condproject)
import json, sys, urllib.parse
from http.server import BaseHTTPRequestHandler, HTTPServer
PORT, MODE = int(sys.argv[1]), sys.argv[2]
P = "creative-studio-176c0"
ROLE = lambda r: "projects/%s/roles/%s" % (P, r)
def pol(*bindings): return {"version": 3 if any("condition" in b for b in bindings) else 1, "etag": "BwX=", "bindings": list(bindings)}
COND = {"title": "only-derived", "expression": 'resource.name.startsWith("projects/_/buckets/real/objects/workspaces/")'}

class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def send(self, code, obj):
        b = json.dumps(obj).encode(); self.send_response(code); self.send_header("Content-Type", "application/json"); self.end_headers(); self.wfile.write(b)
    def v3(self, q, body):
        if q.get("optionsRequestedPolicyVersion") == ["3"] or q.get("options.requestedPolicyVersion") == ["3"]: return True
        return isinstance(body, dict) and (body.get("options") or {}).get("requestedPolicyVersion") == 3
    def route(self, method):
        u = urllib.parse.urlparse(self.path); q = urllib.parse.parse_qs(u.query); p = urllib.parse.unquote(u.path)
        n = int(self.headers.get("Content-Length") or 0); body = json.loads(self.rfile.read(n) or b"null") if n else None
        if self.headers.get("Authorization") != "Bearer faketoken": return self.send(401, {"error": {"message": "bad token"}})
        is_policy = p.endswith(":getIamPolicy") or p.endswith("/iam")
        if is_policy and not self.v3(q, body): return self.send(400, {"error": {"message": "mock: requestedPolicyVersion 3 was not requested"}})
        # Cloud Resource Manager
        if method == "POST" and p == "/crm/v1/projects/%s:getIamPolicy" % P:
            if MODE == "condproject": return self.send(200, pol({"role": "roles/editor", "members": ["serviceAccount:x@y"]}, {"role": ROLE("feedoJobFirestore"), "members": ["serviceAccount:feedo-video-processor@%s.iam.gserviceaccount.com" % P], "condition": {"title": "default-db", "expression": 'resource.name == "projects/%s/databases/(default)"' % P}}))
            return self.send(200, pol({"role": "roles/editor", "members": ["serviceAccount:x@y"]}))
        # Storage
        if method == "GET" and p.startswith("/storage/v1/b/"):
            rest = p[len("/storage/v1/b/"):]
            bucket, _, sub = rest.partition("/")
            if bucket == "broken": return self.send(403, {"error": {"message": "caller does not have storage.buckets.get"}})
            if sub == "iam":
                if bucket == "real" and MODE == "condbucket": return self.send(200, pol({"role": "roles/storage.legacyBucketOwner", "members": ["projectOwner:" + P]}, {"role": ROLE("feedoDerivedWriter"), "members": ["serviceAccount:feedo-video-processor@%s.iam.gserviceaccount.com" % P], "condition": COND}))
                return self.send(200, pol({"role": "roles/storage.legacyBucketOwner", "members": ["projectOwner:" + P]}))
            if sub == "":
                return self.send(200, {"iamConfiguration": {"uniformBucketLevelAccess": {"enabled": bucket != "legacy"}}})
            if bucket == "real" and sub == "managedFolders":
                if "pageToken" not in q: return self.send(200, {"items": [{"name": "team-a/"}], "nextPageToken": "P2"})
                return self.send(200, {"items": [{"name": "team-b/sub/"}]})
            if bucket == "real" and sub == "managedFolders/team-a//iam":
                if MODE == "dirty": return self.send(200, pol({"role": ROLE("feedoOriginalReader"), "members": ["user:z@example.com"]}))
                return self.send(200, pol())
            if bucket == "real" and sub == "managedFolders/team-b/sub//iam": return self.send(200, pol({"role": "roles/storage.objectViewer", "members": ["user:y@example.com"]}))
            if bucket == "legacy" and sub == "managedFolders": return self.send(400, {"error": {"message": "managed folders require uniform bucket-level access"}})
        # IAM service accounts, Artifact Registry, Cloud Run
        if method == "POST" and p.startswith("/iam/v1/projects/%s/serviceAccounts/" % P) and p.endswith(":getIamPolicy"): return self.send(200, {"etag": "ACAB"})
        if method == "GET" and p.startswith("/ar/v1/projects/%s/locations/" % P) and p.endswith(":getIamPolicy"): return self.send(200, {"etag": "ACAB"})
        if method == "GET" and p.startswith("/run/v2/projects/%s/locations/" % P) and p.endswith(":getIamPolicy"): return self.send(200, pol({"role": "roles/run.invoker", "members": ["allUsers"]}))
        return self.send(404, {"error": {"message": "mock: no route %s %s" % (method, p)}})
    def do_GET(self): self.route("GET")
    def do_POST(self): self.route("POST")

HTTPServer(("127.0.0.1", PORT), H).serve_forever()
