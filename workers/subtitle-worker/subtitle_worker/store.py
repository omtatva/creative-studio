"""What the worker needs from Google Drive and Sheets, as a small interface (the real one is in google.py; tests use an in-memory one)."""
from __future__ import annotations

from dataclasses import dataclass
from typing import Protocol


@dataclass
class DriveItem:
    id: str
    name: str
    mime: str
    size: int
    modified: str  # RFC 3339, sortable as text
    parent_id: str | None = None

    @property
    def is_folder(self) -> bool:
        return self.mime == "application/vnd.google-apps.folder"


class Store(Protocol):
    def list_children(self, folder_id: str) -> list[DriveItem]: ...
    def download(self, file_id: str, dest: str) -> None: ...
    def export_text(self, file_id: str) -> str: ...
    def ensure_folder(self, parent_id: str, name: str) -> str: ...
    def upload(self, parent_id: str, path: str, name: str, mime: str, replace_id: str | None = None) -> DriveItem: ...
    def sheet_tabs(self, sheet_id: str) -> list[str]: ...
    def sheet_values(self, sheet_id: str, tab: str) -> list[list[object]]: ...
