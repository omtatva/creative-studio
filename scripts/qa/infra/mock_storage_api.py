# Local mock of the Storage JSON API endpoints used by docs/infra/check-custom-role-refs.sh (OFFLINE tests only; listens on 127.0.0.1).
import json, sys, urllib.parse
from http.server import BaseHTTPRequestHandler, HTTPServer
MODE = sys.argv[2]
class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def send(self, code, obj):
        b = json.dumps(obj).encode(); self.send_response(code); self.send_header("Content-Type", "application/json"); self.end_headers(); self.wfile.write(b)
    def do_GET(self):
        u = urllib.parse.urlparse(self.path); q = urllib.parse.parse_qs(u.query); p = urllib.parse.unquote(u.path)
        if self.headers.get("Authorization") != "Bearer faketoken": return self.send(401, {"error": {"message": "bad token"}})
        if p == "/storage/v1/b/real": return self.send(200, {"iamConfiguration": {"uniformBucketLevelAccess": {"enabled": True}}})
        if p == "/storage/v1/b/legacy": return self.send(200, {"iamConfiguration": {"uniformBucketLevelAccess": {"enabled": False}}})
        if p == "/storage/v1/b/broken": return self.send(403, {"error": {"message": "caller does not have storage.buckets.get"}})
        if p == "/storage/v1/b/real/managedFolders":
            if "pageToken" not in q: return self.send(200, {"items": [{"name": "team-a/"}], "nextPageToken": "P2"})
            return self.send(200, {"items": [{"name": "team-b/sub/"}]})
        if p == "/storage/v1/b/real/managedFolders/team-a//iam":
            if MODE == "dirty": return self.send(200, {"bindings": [{"role": "projects/creative-studio-176c0/roles/feedoOriginalReader", "members": ["user:z@example.com"]}]})
            return self.send(200, {"bindings": []})
        if p == "/storage/v1/b/real/managedFolders/team-b/sub//iam": return self.send(200, {"bindings": [{"role": "roles/storage.objectViewer", "members": ["user:y@example.com"]}]})
        return self.send(404, {"error": {"message": "mock: no route " + p}})
HTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()
