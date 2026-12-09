"""Finding an episode's video and its final in the show's Drive folder."""
from __future__ import annotations

import re

from .store import DriveItem, Store

VIDEO_EXT = (".mp4", ".mov", ".m4v", ".mkv", ".webm")
DEFAULT_FINAL_DIR = "Finals"
DEFAULT_NAME = "EP {ep}"


def episode_pattern(n: int) -> re.Pattern[str]:
    # 'EP 7', 'Ep_07', 'episode-7', '7.mp4' ... but not 'EP 17' or '70'
    return re.compile(rf"(?i)(?:^|[^0-9a-z])(?:ep(?:isode)?[\s_.\-]*)?0*{n}(?![0-9])")


def is_video(it: DriveItem) -> bool:
    return not it.is_folder and (it.mime.startswith("video/") or it.name.lower().endswith(VIDEO_EXT))


def walk(store: Store, folder_id: str, skip_ids: set[str], depth: int = 4) -> list[DriveItem]:
    """Every file under the folder (a few levels down), except inside the folders named in skip_ids."""
    out: list[DriveItem] = []
    for it in store.list_children(folder_id):
        if it.is_folder:
            if it.id not in skip_ids and depth > 0:
                out.extend(walk(store, it.id, skip_ids, depth - 1))
        else:
            out.append(it)
    return out


def find_final_dir(store: Store, root_id: str, name: str = DEFAULT_FINAL_DIR) -> DriveItem | None:
    for it in store.list_children(root_id):
        if it.is_folder and it.name.strip().lower() == name.lower():
            return it
    return None


def pick_video(files: list[DriveItem], episode: int) -> DriveItem | None:
    """The newest video whose NAME says this episode (so a re-exported file replaces an older one)."""
    pat = episode_pattern(episode)
    hits = [f for f in files if is_video(f) and pat.search(re.sub(r"\.[^.]+$", "", f.name))]
    return max(hits, key=lambda f: f.modified) if hits else None


def final_exists(finals: list[DriveItem], episode: int, name: str) -> bool:
    """A final is a video in the finals folder with this episode's name (e.g. 'EP 7.mp4')."""
    want = name.lower()
    pat = episode_pattern(episode)
    return any(is_video(f) and (re.sub(r"\.[^.]+$", "", f.name).strip().lower() == want or pat.search(re.sub(r"\.[^.]+$", "", f.name))) for f in finals)
