"""The worker's calls back into Feedo (/api/internal/subtitle-jobs/*), authenticated with a Google-signed ID token for the worker's own service account."""
from __future__ import annotations

import time
from typing import Callable

import requests

METADATA_IDENTITY = "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity"


class FeedoError(RuntimeError):
    def __init__(self, status: int, message: str):
        super().__init__(f"Feedo answered {status}: {message}")
        self.status = status


def metadata_token(audience: str, session: requests.Session | None = None) -> Callable[[], str]:
    """ID tokens from the Cloud Run metadata server (no key involved), cached until shortly before they expire."""
    s = session or requests.Session()
    cache = {"tok": "", "until": 0.0}

    def get() -> str:
        if cache["tok"] and cache["until"] > time.time():
            return cache["tok"]
        r = s.get(METADATA_IDENTITY, params={"audience": audience, "format": "full"}, headers={"Metadata-Flavor": "Google"}, timeout=10)
        r.raise_for_status()
        cache["tok"], cache["until"] = r.text.strip(), time.time() + 45 * 60
        return cache["tok"]

    return get


class FeedoClient:
    def __init__(self, base_url: str, token: Callable[[], str], session: requests.Session | None = None):
        self.base = base_url.rstrip("/")
        self.token = token
        self.s = session or requests.Session()

    def _post(self, action: str, body: dict) -> dict:
        last: Exception | None = None
        for attempt in range(4):  # a brief outage of Feedo must not lose an episode's result
            try:
                r = self.s.post(f"{self.base}/api/internal/subtitle-jobs/{action}", json=body, headers={"Authorization": f"Bearer {self.token()}"}, timeout=60)
                if r.status_code >= 500:
                    raise FeedoError(r.status_code, "server error")
                data = r.json() if r.content else {}
                if r.status_code >= 400:
                    raise FeedoError(r.status_code, str(data.get("error", "")))
                return data
            except (requests.RequestException, FeedoError) as e:
                if isinstance(e, FeedoError) and e.status < 500:
                    raise
                last = e
                time.sleep(2 ** attempt)
        raise last or RuntimeError("Feedo is unreachable")

    def config(self, job_id: str) -> dict:
        return self._post("config", {"jobId": job_id})

    def register(self, job_id: str, episodes: list[dict]) -> dict:
        return self._post("register", {"jobId": job_id, "episodes": episodes})

    def claim(self, job_id: str, worker_id: str) -> dict:
        return self._post("claim", {"jobId": job_id, "workerId": worker_id})

    def heartbeat(self, job_id: str, episode_id: str, claim_id: str) -> dict:
        return self._post("heartbeat", {"jobId": job_id, "episodeId": episode_id, "claimId": claim_id})

    def complete(self, job_id: str, episode_id: str, claim_id: str, result: dict) -> dict:
        return self._post("complete", {"jobId": job_id, "episodeId": episode_id, "claimId": claim_id, "result": result})

    def fail(self, job_id: str, episode_id: str, claim_id: str, reason: str, permanent: bool = False) -> dict:
        """permanent: trying again cannot help (no access to the file or folder), so the episode fails at once."""
        return self._post("fail", {"jobId": job_id, "episodeId": episode_id, "claimId": claim_id, "reason": reason[:300], "permanent": permanent})

    def job_error(self, job_id: str, message: str) -> dict:
        """The job could not start (the sheet or folder could not be read): shown on the job in Feedo."""
        return self._post("job-error", {"jobId": job_id, "message": message[:400]})

    def user_token(self, ref: dict) -> dict:
        """{"accessToken", "expiresIn"} for the Drive of whoever started the job or preview; accessToken is None when they haven't connected it."""
        return self._post("user-token", ref)

    def preview_config(self, preview_id: str) -> dict:
        return self._post("preview-config", {"previewId": preview_id})

    def preview_done(self, preview_id: str, result: dict) -> dict:
        return self._post("preview-done", {"previewId": preview_id, "result": result})
