"""The library as the UI sees it, read from the iTunes Library XML and re-read whenever iTunes
rewrites it (after edits and after every played song).

COM is far too slow to list 20,000 tracks (~5 ms per property) and has no Loved flag, so the
XML is the source for browsing. Needs iTunes > Preferences > Advanced > "Share iTunes Library
XML with other applications" (on by default in this library).
"""
import calendar
import json
import os
import plistlib
import threading
import time
from urllib.parse import unquote, urlsplit

DEFAULT_XML = os.path.join(os.path.expanduser("~"), "Music", "iTunes", "iTunes Music Library.xml")

COLS = ["pid", "name", "artist", "album", "albumArtist", "genre", "year", "no", "disc", "time",
        "rating", "computed", "loved", "plays", "played", "added", "kbps", "size", "local", "art",
        "skips", "composer", "comp"]

KIND_MUSIC = 4          # "Distinguished Kind" of the Music playlist
KIND_DOWNLOADED = 65    # "Downloaded" (Geladen) music
KIND_LOVED = 61         # synthesized here: tracks marked Loved


def _unix(d):
    return calendar.timegm(d.timetuple()) if d else 0


def _path(location):
    """file://localhost/C:/... -> C:\\..."""
    if not location or not location.startswith("file:"):
        return ""
    p = unquote(urlsplit(location).path)
    if len(p) > 2 and p[0] == "/" and p[2] == ":":
        p = p[1:]
    return p.replace("/", "\\")


class Library(threading.Thread):
    POLL = 2.0

    def __init__(self, on_change, path=None):
        super().__init__(daemon=True, name="library")
        self.path = path or DEFAULT_XML
        self.on_change = on_change
        self.running = True
        self.version = 0
        self.payload = None          # JSON bytes for /api/library
        self.error = None
        self.loved = set()           # persistent IDs of loved tracks
        self.files = {}              # pid -> local file path
        self.has_art = set()         # pids with artwork
        self.music_pid = None        # persistent ID of the Music playlist
        self._lock = threading.Lock()

    def is_loved(self, pid):
        return (pid in self.loved) if self.payload is not None and pid else None

    def run(self):
        seen = None
        while self.running:
            try:
                st = os.stat(self.path)
                sig = (st.st_mtime_ns, st.st_size)
                if sig != seen:
                    time.sleep(0.8 if seen else 0)           # let iTunes finish writing
                    st2 = os.stat(self.path)
                    if (st2.st_mtime_ns, st2.st_size) == sig:
                        self._load()
                        seen = sig
                        self.on_change(self.version)
            except Exception as ex:                           # half-written file: next tick
                self.error = str(ex)
            time.sleep(self.POLL)

    def _load(self):
        with open(self.path, "rb") as f:
            d = plistlib.load(f)
        rows, index, by_tid = [], {}, {}
        loved, files, has_art = set(), {}, set()
        for tid, t in d.get("Tracks", {}).items():
            if t.get("Podcast") or t.get("Movie") or t.get("Music Video") or t.get("TV Show") \
                    or t.get("Track Type") == "URL" or t.get("Has Video"):
                continue
            pid = t.get("Persistent ID")
            if not pid:
                continue
            is_loved = bool(t.get("Loved") or t.get("Favorited"))
            if is_loved:
                loved.add(pid)
            art = pid if t.get("Artwork Count") else ""
            if art:
                has_art.add(pid)
            fp = _path(t.get("Location"))
            if fp:
                files[pid] = fp
            index[pid] = len(rows)
            by_tid[int(tid)] = len(rows)
            rows.append([
                pid, t.get("Name", ""), t.get("Artist", ""), t.get("Album", ""), t.get("Album Artist", ""),
                t.get("Genre", ""), t.get("Year") or 0, t.get("Track Number") or 0, t.get("Disc Number") or 0,
                t.get("Total Time") or 0, t.get("Rating") or 0, 1 if t.get("Rating Computed") else 0,
                1 if is_loved else 0, t.get("Play Count") or 0, _unix(t.get("Play Date UTC")),
                _unix(t.get("Date Added")), t.get("Bit Rate") or 0, t.get("Size") or 0,
                1 if t.get("Track Type") == "File" else 0, art, t.get("Skip Count") or 0, t.get("Composer", ""),
                1 if t.get("Compilation") else 0,
            ])

        playlists, library, music_pid = [], None, None
        for p in d.get("Playlists", []):
            items = [by_tid[i["Track ID"]] for i in p.get("Playlist Items", []) if i.get("Track ID") in by_tid]
            dk = p.get("Distinguished Kind")
            if p.get("Master") or p.get("Visible") is False:
                continue
            if dk == KIND_MUSIC:
                library, music_pid = items, p.get("Playlist Persistent ID")
                continue
            if dk and dk != KIND_DOWNLOADED:
                continue
            playlists.append({
                "pid": p.get("Playlist Persistent ID"), "name": p.get("Name", ""),
                "parent": p.get("Parent Persistent ID", ""), "kind": dk or 0,
                "smart": "Smart Info" in p and not p.get("Folder"), "folder": bool(p.get("Folder")),
                "items": items,
            })
        if library is None:
            library = list(range(len(rows)))
        loved_items = [index[p] for p in loved if p in index]
        loved_items.sort(key=lambda i: -rows[i][15])          # newest first
        playlists.append({"pid": "loved", "name": "Loved", "parent": "", "kind": KIND_LOVED,
                          "smart": False, "folder": False, "items": loved_items})

        data = {"version": self.version + 1, "cols": COLS, "tracks": rows, "playlists": playlists,
                "library": library, "music": music_pid}
        payload = json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        with self._lock:
            self.loved, self.files, self.has_art, self.music_pid = loved, files, has_art, music_pid
            self.payload = payload
            self.version += 1
            self.error = None
