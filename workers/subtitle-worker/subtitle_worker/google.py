"""The real Drive / Sheets access, over plain REST. Reads and uploads only what it is asked to; never deletes or moves anything."""
from __future__ import annotations

import os
import time
from typing import Callable
from urllib.parse import quote

import requests

from .script_text import docx_to_text
from .store import DriveItem

DRIVE = "https://www.googleapis.com/drive/v3"
UPLOAD = "https://www.googleapis.com/upload/drive/v3"
SHEETS = "https://sheets.googleapis.com/v4/spreadsheets"
SCOPES = ["https://www.googleapis.com/auth/drive", "https://www.googleapis.com/auth/spreadsheets.readonly"]
CHUNK = 8 * 1024 * 1024  # a multiple of 256 KiB, as Drive's resumable upload requires
FIELDS = "id,name,mimeType,size,modifiedTime,parents"


def access_token() -> Callable[[], str]:
    """A Drive/Sheets access token for the worker's own service account. On Cloud Run the account impersonates ITSELF with the Drive scopes
    (needs the Token Creator role on itself only); GOOGLE_ACCESS_TOKEN overrides it for local testing."""
    fixed = os.environ.get("GOOGLE_ACCESS_TOKEN")
    if fixed:
        return lambda: fixed
    import google.auth
    from google.auth.impersonated_credentials import Credentials as Impersonated
    from google.auth.transport.requests import Request

    base, _ = google.auth.default()
    creds = Impersonated(source_credentials=base, target_principal=os.environ["SUBTITLE_SA_EMAIL"], target_scopes=SCOPES, lifetime=3600)

    def get() -> str:
        if not creds.valid:
            creds.refresh(Request())
        return creds.token

    return get


def _item(d: dict) -> DriveItem:
    return DriveItem(d["id"], d.get("name", ""), d.get("mimeType", ""), int(d.get("size", 0) or 0), d.get("modifiedTime", ""), (d.get("parents") or [None])[0])


class GoogleError(RuntimeError):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status


class GoogleStore:
    def __init__(self, token: Callable[[], str], session: requests.Session | None = None, sleep: Callable[[float], None] = time.sleep):
        self.token = token
        self.s = session or requests.Session()
        self.sleep = sleep

    def _req(self, method: str, url: str, ok: tuple[int, ...] = (200, 201, 204, 308), **kw) -> requests.Response:
        headers = {"Authorization": f"Bearer {self.token()}", **kw.pop("headers", {})}
        for attempt in range(6):
            r = self.s.request(method, url, headers=headers, timeout=120, **kw)
            if r.status_code in ok:
                return r
            if r.status_code in (429, 500, 502, 503, 504) and attempt < 5:
                self.sleep(min(2 ** attempt, 30))
                continue
            raise GoogleError(r.status_code, f"Google {method} {url.split('?')[0].rsplit('/', 2)[-2:]} answered {r.status_code}: {r.text[:200]}")
        raise RuntimeError("unreachable")

    # ---- Drive
    def list_children(self, folder_id: str) -> list[DriveItem]:
        out, page = [], None
        while True:
            params = {"q": f"'{folder_id}' in parents and trashed=false", "fields": f"nextPageToken,files({FIELDS})", "pageSize": 1000, "supportsAllDrives": "true", "includeItemsFromAllDrives": "true"}
            if page:
                params["pageToken"] = page
            body = self._req("GET", f"{DRIVE}/files", params=params).json()
            out.extend(_item(f) for f in body.get("files", []))
            page = body.get("nextPageToken")
            if not page:
                return out

    def download(self, file_id: str, dest: str) -> None:
        r = self._req("GET", f"{DRIVE}/files/{file_id}", params={"alt": "media", "supportsAllDrives": "true"}, stream=True)
        with open(dest, "wb") as f:
            for chunk in r.iter_content(CHUNK):
                f.write(chunk)

    def export_text(self, file_id: str) -> str:
        mime = self._req("GET", f"{DRIVE}/files/{file_id}", params={"fields": "mimeType", "supportsAllDrives": "true"}).json().get("mimeType", "")
        if mime == "application/vnd.google-apps.document":
            return self._req("GET", f"{DRIVE}/files/{file_id}/export", params={"mimeType": "text/plain"}).content.decode("utf-8", errors="replace")
        import tempfile
        with tempfile.NamedTemporaryFile(suffix=".bin", delete=False) as t:
            path = t.name
        try:
            self.download(file_id, path)
            if mime.endswith("wordprocessingml.document"):
                return docx_to_text(path)
            with open(path, "rb") as f:
                return f.read().decode("utf-8", errors="replace")
        finally:
            os.unlink(path)

    def ensure_folder(self, parent_id: str, name: str) -> str:
        """A folder path under parent ('Final Video/SRT' makes or reuses each level)."""
        for part in [p.strip() for p in name.split("/") if p.strip()]:
            found = next((it.id for it in self.list_children(parent_id) if it.is_folder and it.name.strip().lower() == part.lower()), None)
            if found is None:
                found = self._req("POST", f"{DRIVE}/files", params={"supportsAllDrives": "true", "fields": "id"}, json={"name": part, "mimeType": "application/vnd.google-apps.folder", "parents": [parent_id]}).json()["id"]
            parent_id = found
        return parent_id

    def upload(self, parent_id: str, path: str, name: str, mime: str, replace_id: str | None = None) -> DriveItem:
        size = os.path.getsize(path)
        meta = {"name": name} if replace_id else {"name": name, "parents": [parent_id]}
        url = f"{UPLOAD}/files/{replace_id}" if replace_id else f"{UPLOAD}/files"
        start = self._req("PATCH" if replace_id else "POST", url, params={"uploadType": "resumable", "supportsAllDrives": "true", "fields": FIELDS}, json=meta,
                          headers={"X-Upload-Content-Type": mime, "X-Upload-Content-Length": str(size)})
        session_url = start.headers["Location"]
        with open(path, "rb") as f:
            sent = 0
            while True:
                chunk = f.read(CHUNK)
                end = sent + len(chunk) - 1
                rng = f"bytes {sent}-{end}/{size}" if size else "bytes */0"
                r = self._req("PUT", session_url, data=chunk, headers={"Content-Range": rng, "Content-Length": str(len(chunk))}, ok=(200, 201, 308))
                sent += len(chunk)
                if r.status_code in (200, 201):
                    return _item(r.json())
                if sent >= size:
                    raise RuntimeError("Drive did not confirm the upload.")

    # ---- Sheets (read only)
    def sheet_tabs(self, sheet_id: str) -> list[str]:
        body = self._req("GET", f"{SHEETS}/{sheet_id}", params={"fields": "sheets.properties.title"}).json()
        return [s["properties"]["title"] for s in body.get("sheets", [])]

    def sheet_values(self, sheet_id: str, tab: str) -> list[list[object]]:
        rng = quote(f"'{tab}'!A1:Z3000", safe="")
        return self._req("GET", f"{SHEETS}/{sheet_id}/values/{rng}", params={"valueRenderOption": "FORMATTED_VALUE"}).json().get("values", [])
