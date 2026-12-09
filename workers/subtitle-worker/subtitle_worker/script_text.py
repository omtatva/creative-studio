"""Reading an episode script (.docx or .txt) and reducing it to the words that are spoken."""
from __future__ import annotations

import html
import re
import zipfile

_DOUBLE_QUOTES = "\u201c\u201d\u00ab\u00bb\""
_HEADER = re.compile(r"^\s*(ep(isode)?\.?\s*\d+|chapter\s*\d+|word\s*count|music\s*count)\b", re.I)


def docx_to_text(path: str) -> str:
    """Plain text of a .docx (paragraph and line breaks kept)."""
    with zipfile.ZipFile(path) as z:
        xml = z.read("word/document.xml").decode("utf-8")
    xml = re.sub(r"<w:(br|cr)[^>]*/>", "\n", xml)
    xml = re.sub(r"<w:tab[^>]*/>", " ", xml)
    xml = re.sub(r"</w:p>", "\n", xml)
    return html.unescape(re.sub(r"<[^>]+>", "", xml))


def read_script(path: str) -> str:
    if path.lower().endswith(".docx"):
        return docx_to_text(path)
    with open(path, "rb") as f:
        raw = f.read()
    for enc in ("utf-8-sig", "utf-16", "cp1252"):
        try:
            return raw.decode(enc)
        except UnicodeError:
            continue
    return raw.decode("utf-8", errors="replace")


def clean_script(raw: str) -> str:
    """The spoken text: title/count lines at the top and [stage directions] / (asides) removed, whitespace tidied. Punctuation is kept."""
    text = raw.replace("\ufeff", "").replace("\u200b", "").replace("\r", "")
    lines = [ln.strip() for ln in text.split("\n")]
    kept: list[str] = []
    for i, ln in enumerate(lines):
        if not ln:
            continue
        if i < 4 and _HEADER.match(ln):
            continue
        kept.append(ln)
    body = " ".join(kept)
    body = re.sub(r"\[[^\]]*\]", " ", body)
    body = re.sub(r"\((?:[^()]{0,80})\)", " ", body)
    body = body.translate({ord(c): None for c in _DOUBLE_QUOTES})
    # an apostrophe INSIDE a word (she's, can't, Stella's) stays, written plainly; single quotes around words are dropped
    keep = "\x00"
    body = re.sub(r"(?<=\w)[’‘`'](?=\w)", keep, body)
    body = re.sub(r"(?<=s)[’‘`'](?=\s|$)", keep, body)  # a plural possessive: the Sterlings' nurse
    body = re.sub(r"[’‘`']", " ", body).replace(keep, "'")
    body = body.replace("\u2014", " \u2014 ").replace("\u2013", " \u2013 ")
    return re.sub(r"\s+", " ", body).strip()
