"""Drives classic iTunes for Windows through its COM interface (iTunes.Application).

Everything live goes through COM: transport, seeking, volume, shuffle/repeat, now playing, ratings,
playlist edits, lyrics and artwork. COM objects are bound to the thread that created them, so:
  * ITunes (one worker thread) owns the main connection with the event sink; the UI queues
    commands to it with .cmd().
  * Artwork (its own thread, own connection) extracts cover art for the list on demand and
    caches it on disk, so scrolling never blocks transport commands.
"""
import logging
import os
import queue
import random
import threading
import time

import pythoncom
import pywintypes
import win32com.client

log = logging.getLogger("mini.itunes")

POS_INTERVAL = 0.1               # seconds between position polls (pushed only when they change)
PLAYER_PLAYING = 1
PLAYLIST_KIND_USER = 2
RATING_KIND_COMPUTED = 1
ART_FORMATS = {1: ("jpg", "image/jpeg"), 2: ("png", "image/png"), 3: ("bmp", "image/bmp")}
RPC_GONE = {-2147023174, -2147023170, -2147417848}   # RPC unavailable / call failed / disconnected
REPEAT = {0: "off", 1: "one", 2: "all"}


# ---- persistent IDs --------------------------------------------------------
# The XML writes them as 16 hex chars; COM wants two signed 32-bit halves.
def _s32(x):
    return x - (1 << 32) if x >= 1 << 31 else x


def pid_split(pid):
    return _s32(int(pid[:8], 16)), _s32(int(pid[8:], 16))


def pid_of(it, obj):
    return "%08X%08X" % (it.ITObjectPersistentIDHigh(obj) & 0xFFFFFFFF,
                         it.ITObjectPersistentIDLow(obj) & 0xFFFFFFFF)


# ---- COM event sink ----------------------------------------------------------
class ITunesEvents:
    """Runs on the worker thread while it pumps messages."""
    worker = None

    def OnPlayerPlayEvent(self, track):
        ITunesEvents._mark()

    def OnPlayerStopEvent(self, track):
        ITunesEvents._mark()

    def OnPlayerPlayingTrackChangedEvent(self, track):
        ITunesEvents._mark()

    def OnSoundVolumeChangedEvent(self, volume):
        ITunesEvents._mark()

    def OnDatabaseChangedEvent(self, deleted, changed):
        ITunesEvents._mark()           # e.g. a rating changed inside iTunes itself

    def OnAboutToPromptUserToQuitEvent(self):
        # drop our reference so iTunes can quit without the "scripting interface" warning
        if ITunesEvents.worker:
            ITunesEvents.worker.running = False

    def OnQuittingEvent(self):
        if ITunesEvents.worker:
            ITunesEvents.worker.running = False

    @staticmethod
    def _mark():
        if ITunesEvents.worker:
            ITunesEvents.worker.dirty = True


# ---- main worker -----------------------------------------------------------------
class ITunes(threading.Thread):
    def __init__(self, on_state, on_event, library, settings):
        super().__init__(daemon=True, name="itunes")
        self.on_state = on_state      # full state dict
        self.on_event = on_event      # other messages ({"type": ...})
        self.library = library
        self.settings = settings      # callable -> settings dict
        self.cmds = queue.Queue()
        self.running = True
        self.dirty = True
        self.it = None
        self.state = {}
        self.thumb = None             # (bytes, content type) of the playing track's cover
        self._art_key = None
        self._last_pos = None
        self._primed = None

    def cmd(self, name, arg=None):
        self.cmds.put((name, arg))

    # ---------------------------------------------------------------- thread
    def run(self):
        pythoncom.CoInitialize()
        try:
            ITunesEvents.worker = self
            try:
                self.it = win32com.client.DispatchWithEvents("iTunes.Application", ITunesEvents)
            except pywintypes.com_error as e:
                self.on_state({"connected": False, "error": f"Could not connect to iTunes ({e.args[1]})"})
                return
            if self.settings().get("hideItunes", True):
                self._safe(lambda: setattr(self.it.BrowserWindow, "Minimized", True))
            self._version = self._safe(lambda: self.it.Version) or "?"
            log.info("connected to iTunes %s", self._version)
            next_pos = 0.0
            while self.running:
                pythoncom.PumpWaitingMessages()
                self._drain()
                now = time.monotonic()
                if self.dirty:
                    self.dirty = False
                    self._safe(self._push_state)
                    next_pos = now + POS_INTERVAL
                elif now >= next_pos:
                    self._safe(self._push_pos)
                    next_pos = now + POS_INTERVAL
                time.sleep(0.03)
        finally:
            self.it = None
            if ITunesEvents.worker is self:
                ITunesEvents.worker = None
            pythoncom.CoUninitialize()
            self.state = {"connected": False}
            self.on_state(dict(self.state))
            log.info("disconnected")

    def _safe(self, fn):
        """COM calls fail while iTunes shows a modal dialog; just retry next tick."""
        try:
            return fn()
        except pywintypes.com_error as e:
            if e.hresult in RPC_GONE:
                self.running = False
            return None

    def _drain(self):
        while True:
            try:
                name, arg = self.cmds.get_nowait()
            except queue.Empty:
                return
            try:
                self._exec(name, arg)
            except pywintypes.com_error as e:
                log.info("command %s failed: %s", name, e)
                if e.hresult in RPC_GONE:
                    self.running = False
                self.on_event({"type": "error", "cmd": name, "msg": str(e.args[1] if len(e.args) > 1 else e)})
            except Exception as e:                       # never let the worker die
                log.exception("command %s", name)
                self.on_event({"type": "error", "cmd": name, "msg": str(e)})
            self.dirty = True

    # ---------------------------------------------------------------- lookups
    def _playlist(self, pid):
        return self.it.LibrarySource.Playlists.ItemByPersistentID(*pid_split(pid))

    def _track(self, pid):
        return self.it.LibraryPlaylist.Tracks.ItemByPersistentID(*pid_split(pid))

    def _user_playlist(self, pid):
        """Only plain user playlists may be edited; never the library itself or smart lists."""
        pl = self._playlist(pid)
        if pl is None or pl.Kind != PLAYLIST_KIND_USER:
            return None
        up = win32com.client.CastTo(pl, "IITUserPlaylist")
        return None if up.Smart else up

    def _context(self, pid):
        """The playlist a song plays in: the given one, else the Music playlist."""
        pid = pid or self.library.music_pid
        pl = self._playlist(pid) if pid else None
        return (pl, pid) if pl is not None else (self.it.LibraryPlaylist, None)

    def _prime(self, pl, pid):
        """Make iTunes build its Up Next from this playlist.

        iTunes 12 quirk: track.Play() via COM sets CurrentPlaylist but not the queue, so Next falls
        back to the whole library. PlayFirstTrack() builds the queue properly; after that,
        track.Play() stays inside the playlist. Muted so the first track doesn't blip.
        """
        cur = self.it.CurrentPlaylist
        if pid and self._primed == pid and cur is not None and pid_of(self.it, cur) == pid:
            return
        vol = self.it.SoundVolume
        self.it.SoundVolume = 0
        try:
            pl.PlayFirstTrack()
        finally:
            self.it.SoundVolume = vol
        self._primed = pid

    # ---------------------------------------------------------------- commands
    def _exec(self, name, arg):
        it = self.it
        a = arg if isinstance(arg, dict) else {}
        if name == "playpause":
            it.PlayPause()
        elif name == "stop":
            it.Stop()
        elif name == "next":
            it.NextTrack()
        elif name == "prev":
            it.BackTrack()
        elif name == "seek":
            ms = max(0, int(float(arg) * 1000))
            try:
                it.PlayerPositionMS = ms
            except pywintypes.com_error:
                try:
                    it.PlayerPosition = ms // 1000           # older setter, whole seconds
                except pywintypes.com_error:
                    self.on_event({"type": "error", "cmd": name, "msg": "iTunes can't jump in this song right now "
                                   "(iCloud songs only once they're loaded)."})
            self._last_pos = None
        elif name == "volume":
            it.SoundVolume = max(0, min(100, int(arg)))
        elif name == "shuffle":
            pl = it.CurrentPlaylist
            if pl is not None:
                pl.Shuffle = not pl.Shuffle
        elif name == "repeat":                           # off -> all -> one -> off
            pl = it.CurrentPlaylist
            if pl is not None:
                pl.SongRepeat = {0: 2, 2: 1, 1: 0}.get(pl.SongRepeat, 0)
        elif name == "rate":                             # {"tracks": [pid] or None (=playing), "rating": 0-100}
            val = max(0, min(100, int(a.get("rating", 0))))
            pids = a.get("tracks")
            tracks = [self._track(p) for p in pids] if pids else [it.CurrentTrack]
            for t in tracks:
                if t is not None:
                    t.Rating = val
        elif name == "play_track":                       # {"track": pid, "playlist": pid or None}
            pl, pid = self._context(a.get("playlist"))
            t = pl.Tracks.ItemByPersistentID(*pid_split(a["track"]))
            if t is None and pid:                        # not in that playlist (any more): library
                pl, pid = self._context(None)
                t = pl.Tracks.ItemByPersistentID(*pid_split(a["track"]))
            if t is None:
                self.on_event({"type": "error", "cmd": name, "msg": "iTunes can't find that song"})
                return
            self._prime(pl, pid)
            t.Play()
        elif name == "play_playlist":                    # {"pid": pid or None (=Music), "shuffle": bool}
            pl, pid = self._context(a.get("pid"))
            if "shuffle" in a:
                pl.Shuffle = bool(a["shuffle"])
            pl.PlayFirstTrack()
            self._primed = pid
        elif name == "shuffle_all":                      # Random Radio: the whole Music playlist, shuffled
            pl, pid = self._context(None)
            pl.Shuffle = True
            n = pl.Tracks.Count
            if n:
                self._prime(pl, pid)
                for _ in range(5):                       # skip disabled / unavailable picks
                    t = pl.Tracks.Item(random.randint(1, n))
                    if t is not None and t.Enabled:
                        t.Play()
                        break
        elif name == "add_to":                           # {"playlist": pid, "tracks": [pid]}
            up = self._user_playlist(a["playlist"])
            if up is None:
                raise ValueError("Only plain playlists can be edited")
            added, skipped = self._add_tracks(up, a["tracks"])
            self.on_event({"type": "done", "cmd": name, "playlist": a["playlist"], "name": up.Name,
                           "added": added, "skipped": skipped})
        elif name == "remove_from":                      # {"playlist": pid, "tracks": [pid]}
            up = self._user_playlist(a["playlist"])
            if up is None:
                raise ValueError("Only plain playlists can be edited")
            removed = []
            for tp in a["tracks"]:
                t = up.Tracks.ItemByPersistentID(*pid_split(tp))
                if t is not None:
                    t.Delete()                           # removes the entry from this playlist only
                    removed.append(tp)
            self.on_event({"type": "done", "cmd": name, "playlist": a["playlist"], "name": up.Name, "removed": removed})
        elif name == "new_playlist":                     # {"name": str, "tracks": [pid]}
            pl = win32com.client.CastTo(it.CreatePlaylist(str(a.get("name") or "New Playlist")), "IITUserPlaylist")
            added, skipped = self._add_tracks(pl, a.get("tracks") or [])
            self.on_event({"type": "done", "cmd": name, "playlist": pid_of(it, pl), "name": pl.Name,
                           "added": added, "skipped": skipped})
        elif name == "reveal":                           # show the song in the iTunes window
            t = self._track(a["track"])
            try:
                f = win32com.client.CastTo(t, "IITFileOrCDTrack") if t is not None else None
            except Exception:
                f = None                                 # iCloud / Apple Music song: no Reveal
            if f is None:
                self.on_event({"type": "error", "cmd": name,
                               "msg": "iTunes can only show songs that are files on this PC, not iCloud songs."})
                return
            it.BrowserWindow.Minimized = False
            f.Reveal()
            self._foreground()
        elif name == "lyrics":                           # {"track": pid or None (=playing)}
            t = self._track(a["track"]) if a.get("track") else it.CurrentTrack
            text = ""
            if t is not None:
                try:
                    text = win32com.client.CastTo(t, "IITFileOrCDTrack").Lyrics or ""
                except Exception:
                    text = ""
            self.on_event({"type": "lyrics", "track": pid_of(it, t) if t is not None else None, "text": text})
        elif name == "show_itunes":                      # arg: True / False / None (= toggle)
            bw = it.BrowserWindow
            show = bw.Minimized if arg is None else bool(arg)
            bw.Minimized = not show
            if show:
                self._foreground()
        elif name == "eq":                               # {"enabled": bool} / {"preset": name}
            if "enabled" in a:
                it.EQEnabled = bool(a["enabled"])
            if a.get("preset"):
                for p in it.EQPresets:
                    if p.Name == a["preset"]:
                        it.CurrentEQPreset = p
                        it.EQEnabled = True
                        break
            self.on_event(self._eq())
        elif name == "eq_get":
            self.on_event(self._eq())
        elif name == "quit":                             # Restart iTunes: drop out, then quit iTunes
            self.running = False
            try:
                it.Quit()
            except pywintypes.com_error:
                pass                                     # iTunes went away mid-call: that's the goal

    def _add_tracks(self, up, pids):
        """Add songs to a user playlist; returns (added pids, skipped pids).

        iTunes' COM interface refuses iCloud / Apple Music songs (track kind 5) with "invalid
        argument"; only songs that are files on this PC can be added from outside iTunes.
        """
        added, skipped = [], []
        for tp in pids:
            t = self._track(tp)
            if t is None:
                skipped.append(tp)
                continue
            try:
                up.AddTrack(t)
                added.append(tp)
            except pywintypes.com_error as e:
                if e.hresult in RPC_GONE:
                    raise
                skipped.append(tp)
        return added, skipped

    def _eq(self):
        it = self.it
        cur = it.CurrentEQPreset
        return {"type": "eq", "enabled": bool(it.EQEnabled), "current": cur.Name if cur is not None else "",
                "presets": [p.Name for p in it.EQPresets]}

    @staticmethod
    def _foreground():
        try:
            import ctypes
            h = ctypes.windll.user32.FindWindowW("iTunes", None)
            if h:
                ctypes.windll.user32.ShowWindow(h, 9)          # SW_RESTORE
                ctypes.windll.user32.SetForegroundWindow(h)
        except Exception:
            pass

    # ---------------------------------------------------------------- state
    def _push_state(self):
        it = self.it
        t = it.CurrentTrack
        pl = it.CurrentPlaylist
        st = {
            "connected": True, "version": self._version,
            "playing": it.PlayerState == PLAYER_PLAYING,
            "volume": it.SoundVolume,
            "pos": it.PlayerPositionMS / 1000,
            "playlist": pid_of(it, pl) if pl is not None else None,
            "playlistName": pl.Name if pl is not None else "",
            "shuffle": bool(pl.Shuffle) if pl is not None else False,
            "repeat": REPEAT.get(pl.SongRepeat, "off") if pl is not None else "off",
            "pid": None, "title": "", "artist": "", "album": "", "dur": 0, "thumb": 0,
        }
        if t is not None:
            pid = pid_of(it, t)
            st.update({
                "pid": pid, "title": t.Name, "artist": t.Artist, "album": t.Album, "year": t.Year,
                "dur": t.Duration, "kbps": t.BitRate, "khz": t.SampleRate,
                "rating": t.Rating, "computed": self._rating_computed(t),
                "loved": self.library.is_loved(pid),
            })
            key = f"{pid}|{t.Artist}|{t.Album}|{t.Name}"
            if key != self._art_key:
                self._art_key = key
                self.thumb = self._artwork(t)
            st["thumb"] = abs(hash(key)) % 10 ** 10 if self.thumb else 0
        else:
            self._art_key, self.thumb = None, None
        self.state = st
        self._last_pos = (it.PlayerPositionMS, st["playing"])
        self.on_state(dict(st))

    def _push_pos(self):
        # PlayerPositionMS only ticks once per second, so a random sample is up to ~1 s off.
        # Poll fast and push only on the tick edge, where it's accurate.
        ms = self.it.PlayerPositionMS
        playing = self.it.PlayerState == PLAYER_PLAYING
        if (ms, playing) == self._last_pos:
            return
        if self._last_pos and playing != self._last_pos[1]:
            self.dirty = True
        self._last_pos = (ms, playing)
        self.on_event({"type": "pos", "pos": ms / 1000, "playing": playing})

    @staticmethod
    def _rating_computed(t):
        """True if iTunes derived the rating from the album rating (no own track rating)."""
        try:
            return win32com.client.CastTo(t, "IITFileOrCDTrack").ratingKind == RATING_KIND_COMPUTED
        except Exception:
            return False

    @staticmethod
    def _artwork(t):
        return save_artwork(t, os.path.join(DATA_TMP, "now"))


def itunes_running():
    import ctypes
    return bool(ctypes.windll.user32.FindWindowW("iTunes", None))


def itunes_process_running():
    """iTunes.exe is still alive (its window closes a while before the process ends).
    Walks the process list with the Toolhelp API: no console tool, so it works under pythonw."""
    import ctypes
    import ctypes.wintypes as W

    class PROCESSENTRY32W(ctypes.Structure):
        _fields_ = [("dwSize", W.DWORD), ("cntUsage", W.DWORD), ("th32ProcessID", W.DWORD),
                    ("th32DefaultHeapID", ctypes.c_size_t), ("th32ModuleID", W.DWORD),
                    ("cntThreads", W.DWORD), ("th32ParentProcessID", W.DWORD),
                    ("pcPriClassBase", ctypes.c_long), ("dwFlags", W.DWORD), ("szExeFile", W.WCHAR * 260)]

    k32 = ctypes.windll.kernel32
    k32.CreateToolhelp32Snapshot.restype = W.HANDLE
    snap = k32.CreateToolhelp32Snapshot(0x2, 0)              # TH32CS_SNAPPROCESS
    if not snap or snap == W.HANDLE(-1).value:
        return itunes_running()
    try:
        e = PROCESSENTRY32W()
        e.dwSize = ctypes.sizeof(e)
        ok = k32.Process32FirstW(W.HANDLE(snap), ctypes.byref(e))
        while ok:
            if e.szExeFile.lower() == "itunes.exe":
                return True
            ok = k32.Process32NextW(W.HANDLE(snap), ctypes.byref(e))
        return False
    finally:
        k32.CloseHandle(W.HANDLE(snap))


def kill_itunes():
    """Last resort when iTunes hangs and ignores Quit."""
    import subprocess
    subprocess.run(["taskkill", "/IM", "iTunes.exe", "/F"], capture_output=True, timeout=10,
                   creationflags=subprocess.CREATE_NO_WINDOW)


DATA_TMP = os.path.join(os.environ.get("TEMP", os.path.expanduser("~")), "iTunesBlackEdition")


def save_artwork(t, base):
    """(bytes, content type) of a track's first artwork, also written to base.<ext>; or None.

    iTunes itself writes the file, and a packaged (Microsoft Store) iTunes can't write into
    %LOCALAPPDATA% (it's virtualized) but can write to %TEMP%. So iTunes saves to TEMP and we
    copy the bytes to where they belong.
    """
    try:
        if not t.Artwork.Count:
            return None
        art = t.Artwork.Item(1)
        ext, mime = ART_FORMATS.get(art.Format, ("jpg", "image/jpeg"))
        os.makedirs(DATA_TMP, exist_ok=True)
        tmp = os.path.join(DATA_TMP, f"art_{threading.get_ident()}.{ext}")
        art.SaveArtworkToFile(tmp)
        with open(tmp, "rb") as f:
            data = f.read()
        if os.path.dirname(base) != DATA_TMP:
            os.makedirs(os.path.dirname(base), exist_ok=True)
            with open(f"{base}.{ext}", "wb") as f:
                f.write(data)
        return data, mime
    except (pywintypes.com_error, OSError, AttributeError):
        return None


# ---- artwork for the list --------------------------------------------------------
class Artwork(threading.Thread):
    """Cover art per track, extracted through COM on its own thread and cached on disk.

    The cache lives in DATA_DIR/art/<pid>.<ext>; misses are remembered for the session.
    """

    def __init__(self, cache_dir):
        super().__init__(daemon=True, name="artwork")
        self.dir = cache_dir
        self.jobs = queue.Queue()
        self.missing = set()
        self.running = True
        self.drop = False             # set by Restart iTunes: release the COM connection
        os.makedirs(self.dir, exist_ok=True)

    def cached(self, pid):
        for ext in ("jpg", "png", "bmp"):
            p = os.path.join(self.dir, f"{pid}.{ext}")
            if os.path.isfile(p):
                return p
        return None

    def get(self, pid, timeout=8.0):
        """Path of the cover file, extracting it if needed (blocks the calling HTTP thread)."""
        if not pid or len(pid) != 16 or pid in self.missing:
            return None
        p = self.cached(pid)
        if p:
            return p
        done = threading.Event()
        box = []
        self.jobs.put((pid, done, box))
        done.wait(timeout)
        return box[0] if box else None

    def run(self):
        pythoncom.CoInitialize()
        it = None
        try:
            while self.running:
                if self.drop:
                    it, self.drop = None, False
                try:
                    pid, done, box = self.jobs.get(timeout=1.0)
                except queue.Empty:
                    continue
                try:
                    p = self.cached(pid)
                    if not p:
                        if it is None:
                            if not itunes_running():
                                continue                   # never start iTunes just for a cover
                            it = win32com.client.Dispatch("iTunes.Application")
                        t = it.LibraryPlaylist.Tracks.ItemByPersistentID(*pid_split(pid))
                        res = save_artwork(t, os.path.join(self.dir, pid)) if t is not None else None
                        p = self.cached(pid) if res else None
                        if not p:
                            self.missing.add(pid)
                    box.append(p)
                except pywintypes.com_error as e:
                    if e.hresult in RPC_GONE:
                        it = None                          # iTunes restarted: reconnect next time
                    box.append(None)
                except Exception:
                    box.append(None)
                finally:
                    done.set()
        finally:
            it = None
            pythoncom.CoUninitialize()


# ---- sync: read playlists straight from iTunes ------------------------------------------
class Syncer(threading.Thread):
    """Reads the playlist list and one playlist's songs from iTunes through COM, on its own thread
    and connection, for changes iTunes hasn't written to its XML yet.

    COM costs ~4 ms per song, so a 5,000-song playlist takes ~20 s; progress is pushed while it
    runs and a newer request cancels the one in progress.
    """
    FOLDER = 4                                           # ITUserPlaylistSpecialKindFolder

    def __init__(self, on_event):
        super().__init__(daemon=True, name="sync")
        self.on_event = on_event
        self.jobs = queue.Queue()
        self.running = True
        self.drop = False             # set by Restart iTunes: release the COM connection

    def request(self, playlist_pid):
        self.jobs.put(playlist_pid)

    def run(self):
        pythoncom.CoInitialize()
        it = None
        try:
            while self.running:
                if self.drop:
                    it, self.drop = None, False
                try:
                    pid = self.jobs.get(timeout=1.0)
                except queue.Empty:
                    continue
                if not itunes_running():
                    self.on_event({"type": "sync_done", "ok": False, "msg": "iTunes isn't running."})
                    continue
                try:
                    if it is None:
                        it = win32com.client.Dispatch("iTunes.Application")
                    t0 = time.monotonic()
                    self.on_event({"type": "sync_playlists", "playlists": self._playlists(it)})
                    if pid and self.jobs.empty():
                        self._members(it, pid)
                    log.info("sync %s in %.1fs", pid, time.monotonic() - t0)
                    self.on_event({"type": "sync_done", "ok": True})
                except pywintypes.com_error as e:
                    if e.hresult in RPC_GONE:
                        it = None
                    log.info("sync failed: %s", e)
                    self.on_event({"type": "sync_done", "ok": False, "msg": "iTunes was busy. Try again."})
                except Exception as e:
                    log.exception("sync")
                    self.on_event({"type": "sync_done", "ok": False, "msg": str(e)})
        finally:
            it = None
            pythoncom.CoUninitialize()

    def _playlists(self, it):
        out = []
        pls = it.LibrarySource.Playlists
        for i in range(1, pls.Count + 1):
            p = pls.Item(i)
            if p.Kind != PLAYLIST_KIND_USER:
                continue
            up = win32com.client.CastTo(p, "IITUserPlaylist")
            if up.SpecialKind not in (0, self.FOLDER):   # Music, Podcasts, Purchased, ...
                continue
            parent = None
            try:
                parent = up.Parent
            except Exception:
                pass
            out.append({"pid": pid_of(it, p), "name": p.Name, "parent": pid_of(it, parent) if parent is not None else "",
                        "smart": bool(up.Smart) and up.SpecialKind != self.FOLDER, "folder": up.SpecialKind == self.FOLDER})
        return out

    def _members(self, it, pid):
        pl = it.LibrarySource.Playlists.ItemByPersistentID(*pid_split(pid))
        if pl is None:
            return
        tr = pl.Tracks
        n = tr.Count
        name = pl.Name
        pids = []
        for i in range(1, n + 1):
            if not self.jobs.empty() or not self.running:          # a newer sync was requested
                return
            pids.append(pid_of(it, tr.Item(i)))
            if i % 200 == 0:
                self.on_event({"type": "sync_progress", "playlist": pid, "name": name, "done": i, "total": n})
        self.on_event({"type": "sync_playlist", "playlist": pid, "name": name, "tracks": pids})
