"""YouTube links in pasted text: watch, youtu.be, shorts, live, embed, music.youtube and playlists."""
from __future__ import annotations

import re
from dataclasses import dataclass
from urllib.parse import parse_qs, urlparse

VIDEO_ID = re.compile(r"^[A-Za-z0-9_-]{11}$")
PLAYLIST_ID = re.compile(r"^[A-Za-z0-9_-]{10,64}$")
HOSTS = {"youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com", "youtube-nocookie.com",
         "www.youtube-nocookie.com"}


@dataclass(frozen=True)
class Link:
    kind: str  # "video" | "playlist"
    id: str

    @property
    def url(self) -> str:
        if self.kind == "video":
            return f"https://www.youtube.com/watch?v={self.id}"
        return f"https://www.youtube.com/playlist?list={self.id}"


def parse_one(token: str) -> Link | None:
    """One token as a link, or None. A watch link inside a playlist (watch?v=...&list=...) is the video."""
    token = token.strip().strip("<>()[]{}\"',;")
    if not token:
        return None
    if "://" not in token:
        token = "https://" + token
    try:
        url = urlparse(token)
    except ValueError:
        return None
    host = (url.hostname or "").lower()
    query = parse_qs(url.query)
    parts = [p for p in url.path.split("/") if p]
    if host in ("youtu.be", "www.youtu.be"):
        if parts and VIDEO_ID.match(parts[0]):
            return Link("video", parts[0])
        return None
    if host not in HOSTS:
        return None
    if parts[:1] == ["watch"]:
        video = (query.get("v") or [""])[0]
        if VIDEO_ID.match(video):
            return Link("video", video)
        return None
    if len(parts) >= 2 and parts[0] in ("shorts", "live", "embed", "v") and VIDEO_ID.match(parts[1]):
        return Link("video", parts[1])
    if parts[:1] == ["playlist"]:
        playlist = (query.get("list") or [""])[0]
        if PLAYLIST_ID.match(playlist):
            return Link("playlist", playlist)
    return None


def parse(text: str) -> list[Link]:
    """Every link in the text (split on spaces, newlines and commas), in order, without repeats."""
    seen: set[tuple[str, str]] = set()
    out: list[Link] = []
    for token in re.split(r"[\s,]+", text or ""):
        link = parse_one(token)
        if link and (link.kind, link.id) not in seen:
            seen.add((link.kind, link.id))
            out.append(link)
    return out


def dedupe_videos(urls: list[tuple[str, str | None]]) -> list[tuple[str, str | None]]:
    """(url, title) pairs without repeated videos, in order."""
    seen: set[str] = set()
    out = []
    for url, title in urls:
        link = parse_one(url)
        key = link.id if link else url
        if key not in seen:
            seen.add(key)
            out.append((link.url if link else url, title))
    return out
