"""Entry point of the Cloud Run Job: python -m subtitle_worker.cloud   (env: JOB_ID, CLOUD_RUN_TASK_INDEX, FEEDO_BASE_URL, SUBTITLE_WORKER_AUDIENCE, SUBTITLE_SA_EMAIL)"""
import os
import sys

from . import episodes as ep
from .feedo import FeedoClient, metadata_token
from .google import GoogleStore, access_token
from .runner import run_task


def main() -> int:
    job_id = os.environ["JOB_ID"]
    task = int(os.environ.get("CLOUD_RUN_TASK_INDEX", "0"))
    base = os.environ["FEEDO_BASE_URL"]
    audience = os.environ["SUBTITLE_WORKER_AUDIENCE"]
    store = GoogleStore(access_token())
    feedo = FeedoClient(base, metadata_token(audience))
    done = run_task(store, feedo, job_id, task, f"task{task}-{os.getpid()}", os.environ.get("EPISODE_NAME", ep.DEFAULT_NAME), os.environ.get("FINAL_DIR_NAME", ep.DEFAULT_FINAL_DIR),
                    threads=int(os.environ.get("WORKER_THREADS", "4")))
    print(f"task {task}: {done} episode(s) handled")
    return 0


if __name__ == "__main__":
    sys.exit(main())
