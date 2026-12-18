"""Entry point of the Cloud Run Job: python -m subtitle_worker.cloud   (env: JOB_ID or PREVIEW_ID, CLOUD_RUN_TASK_INDEX, FEEDO_BASE_URL, SUBTITLE_WORKER_AUDIENCE, SUBTITLE_SA_EMAIL,
MAX_EPISODES_PER_TASK = 0 for no limit; Feedo sets 1 for the GPU job)"""
import os
import signal
import sys

from . import episodes as ep
from .feedo import FeedoClient, metadata_token
from .google import GoogleStore, access_token, person_token
from .runner import Stopping, run_preview, run_task


def _stop(signum, frame):  # noqa: ARG001 - Cloud Run sends SIGTERM about 10 s before it stops the machine
    raise Stopping("SIGTERM")


def main() -> int:
    task = int(os.environ.get("CLOUD_RUN_TASK_INDEX", "0"))
    base = os.environ["FEEDO_BASE_URL"]
    audience = os.environ["SUBTITLE_WORKER_AUDIENCE"]
    feedo = FeedoClient(base, metadata_token(audience))
    preview_id = os.environ.get("PREVIEW_ID")
    store = GoogleStore(access_token(), user_token=person_token(feedo, {"previewId": preview_id} if preview_id else {"jobId": os.environ["JOB_ID"]}))
    if preview_id:
        if task == 0:  # a preview is one task's work
            r = run_preview(store, feedo, os.environ["PREVIEW_ID"])
            print("preview:", "ok" if r.get("ok") else r.get("error"))
        return 0
    job_id = os.environ["JOB_ID"]
    signal.signal(signal.SIGTERM, _stop)
    try:
        done = run_task(store, feedo, job_id, task, f"task{task}-{os.getpid()}", os.environ.get("EPISODE_NAME", ep.DEFAULT_NAME), os.environ.get("FINAL_DIR_NAME", ep.DEFAULT_FINAL_DIR),
                        threads=int(os.environ.get("WORKER_THREADS", "4")), max_episodes=int(os.environ.get("MAX_EPISODES_PER_TASK", "0") or 0))
    except Stopping:
        print(f"task {task}: stopped by the platform; the episode was given back")
        return 1  # a failed task is retried by Cloud Run (max-retries), which picks the episode up again
    print(f"task {task}: {done} episode(s) handled")
    return 0


if __name__ == "__main__":
    sys.exit(main())
