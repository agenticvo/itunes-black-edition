"""iTunes Black Edition: an iTunes 12 style front end that remote-controls classic iTunes for Windows.

iTunes keeps running (minimized) and does all playback, so play counts, ratings and the library
stay in iTunes. Browsing comes from the iTunes Library XML (mini/library.py); everything live goes
through iTunes' COM interface (mini/itunes.py).

Requires: pip install -r requirements.txt
Run:      pythonw main.py
"""
import ctypes
import ctypes.wintypes
import json
import logging
import os
import shutil
import threading
import time

import webview

from mini import shell
from mini.itunes import Artwork, ITunes, Syncer, itunes_process_running, kill_itunes
from mini.library import Library
from mini.reloader import Reloader
from mini.server import Server

APP_ID = shell.load_config().get("app_id") or "iTunesBlackEdition"   # Windows taskbar grouping
ROOT = shell.ROOT
ART_DIR = os.path.join(shell.DATA_DIR, "art")


def _settings():
    """settings.json, seeded once from config.json in the app folder (optional):
    "playlists" -> Pinned playlists,
    "apple"     -> the Apple Music Playlists section (iTunes doesn't expose which those are),
    "quick_tabs"-> the top-bar shuffle tabs (after that they're edited in the app)."""
    st = shell.load_settings()
    seeds = {"pinned": "playlists", "apple": "apple", "quickTabs": "quick_tabs"}
    if any(k not in st for k in seeds):
        cfg = shell.load_config()
        for key, src in seeds.items():
            if key not in st:
                st[key] = _clean_tabs(cfg.get(src)) if key == "quickTabs" else                     [p for p in cfg.get(src, []) if isinstance(p, str)]
        shell.save_settings(st)
    return st


def _clean_tabs(tabs):
    """Top-bar tabs: [{"label", "playlist" (name), "pid" (optional)}], anything else dropped."""
    out = []
    for t in tabs if isinstance(tabs, list) else []:
        if not isinstance(t, dict):
            continue
        label, name, pid = t.get("label"), t.get("playlist"), t.get("pid")
        if not (isinstance(label, str) and label.strip() and isinstance(name, str) and name):
            continue
        tab = {"label": label.strip()[:40], "playlist": name}
        if isinstance(pid, str) and pid:
            tab["pid"] = pid
        out.append(tab)
    return out[:12]


class Api:
    """window.pywebview.api in the page. Underscore members stay private."""

    def __init__(self):
        self._window = None
        self._hwnd = None
        self._closing = False
        self._ready = False
        self._lock = threading.Lock()
        self._conn_lock = threading.Lock()
        self._library = Library(self._on_library)
        self._artwork = Artwork(ART_DIR)
        self._syncer = Syncer(self._on_event)
        self._player = None
        self._state = {}
        self._restarting = False
        self.connect()

    # ---- called from JavaScript ----
    def ready(self):
        self._ready = True
        if self._state:
            self._push({"type": "state", "state": self._state})
        return {"version": self._library.version}

    def connect(self):
        """Start (or restart) the iTunes connection; launches iTunes if it isn't running."""
        with self._conn_lock:
            if self._restarting or (self._player and self._player.is_alive()):
                return
            self._start_player()

    def _start_player(self):
        self._player = ITunes(self._on_player, self._on_event, self._library, shell.load_settings)
        self._player.start()

    def restart_itunes(self):
        """Quit iTunes and start it again (for when it misbehaves). Runs in the background."""
        with self._conn_lock:
            if self._restarting:
                return {"ok": False}
            self._restarting = True
        threading.Thread(target=self._restart, daemon=True, name="restart").start()
        return {"ok": True}

    def _restart(self):
        log = logging.getLogger("mini")
        restarting = {"connected": False, "connecting": True, "restarting": True}
        try:
            self._on_player(restarting)
            # the cover and sync threads let go of their own connections first, so iTunes doesn't
            # ask "applications are using the scripting interface" (they check about once a second)
            self._artwork.drop = self._syncer.drop = True
            time.sleep(1.2)
            p = self._player
            if p and p.is_alive():
                p.cmd("quit")
                p.join(timeout=10)
            deadline = time.monotonic() + 20
            while itunes_process_running() and time.monotonic() < deadline:
                time.sleep(0.5)
            if itunes_process_running():
                log.info("restart: iTunes didn't quit, ending it")
                kill_itunes()
                time.sleep(1.5)
            if p and p.is_alive():
                p.join(timeout=5)                         # a hung Quit() returns once iTunes is gone
            self._on_player(restarting)
            log.info("restart: starting iTunes")
            with self._conn_lock:
                self._restarting = False
                if not (self._player and self._player.is_alive()):
                    self._start_player()
                else:                                     # old connection still stuck: let the user retry
                    self._on_player({"connected": False, "error": "iTunes didn't close. Click here to try again."})
        except Exception as ex:
            log.exception("restart")
            self._on_event({"type": "error", "msg": f"Restart failed: {ex}"})
        finally:
            with self._conn_lock:
                self._restarting = False

    def cmd(self, name, arg=None):
        p = self._player
        if p and p.is_alive():
            p.cmd(str(name), arg)

    def settings(self):
        st = _settings()
        return {"autostart": shell.autostart_enabled(), "theme": st.get("theme", "dark"),
                "hideItunes": st.get("hideItunes", True), "pinned": st.get("pinned", []),
                "apple": st.get("apple", []),
                "quickTabs": st.get("quickTabs", [])}

    def save_prefs(self, prefs):
        """The UI's view settings (sort, grouping, column browser per playlist, open folders).
        Kept here, not in the page's localStorage: the UI's origin (a random port) changes every run."""
        if not isinstance(prefs, dict):
            return {"ok": False}
        st = shell.load_settings()
        st["ui"] = prefs
        shell.save_settings(st)
        return {"ok": True}

    def set_setting(self, key, value):
        if key not in ("hideItunes", "pinned", "apple", "quickTabs"):
            return {"ok": False}
        if key == "quickTabs":
            value = _clean_tabs(value)
        st = _settings()
        st[key] = value
        shell.save_settings(st)
        return {"ok": True, key: value}

    def set_theme(self, theme):
        theme = "light" if theme == "light" else "dark"
        st = shell.load_settings()
        st["theme"] = theme
        shell.save_settings(st)
        if self._hwnd:
            try:
                shell.dark_titlebar(self._hwnd, theme != "light")
            except Exception:
                pass
        return {"ok": True, "theme": theme}

    def set_autostart(self, on):
        try:
            return {"ok": True, "autostart": shell.set_autostart(bool(on))}
        except Exception as ex:
            return {"ok": False, "error": str(ex), "autostart": shell.autostart_enabled()}

    def desktop_shortcut(self):
        try:
            return {"ok": True, "path": shell.desktop_shortcut()}
        except Exception as ex:
            return {"ok": False, "error": str(ex)}

    def sync(self, playlist_pid=None):
        """Read the playlists (and the open playlist's songs) from iTunes now; see Syncer."""
        self._syncer.request(playlist_pid if isinstance(playlist_pid, str) else None)
        return {"ok": True}

    # ---- window drag from the empty parts of the top bars ----
    def drag(self, begin):
        """Move the window with the real cursor (physical px). Positions from the page are CSS px,
        which drift away from the cursor at display scaling above 100%."""
        try:
            u32 = ctypes.windll.user32
            u32.SetWindowPos.argtypes = [ctypes.c_void_p, ctypes.c_void_p] + [ctypes.c_int] * 5
            hwnd = self._hwnd or self._window.native.Handle.ToInt64()
            if u32.IsZoomed(ctypes.c_void_p(hwnd)):
                self._drag_from = None                   # maximized: stays put (double-click restores)
                return
            pt = ctypes.wintypes.POINT()
            u32.GetCursorPos(ctypes.byref(pt))
            if begin or getattr(self, "_drag_from", None) is None:
                rc = ctypes.wintypes.RECT()
                u32.GetWindowRect(ctypes.c_void_p(hwnd), ctypes.byref(rc))
                self._drag_from = (pt.x, pt.y, rc.left, rc.top)
                return
            cx, cy, wx, wy = self._drag_from
            # SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE
            u32.SetWindowPos(hwnd, None, wx + pt.x - cx, wy + pt.y - cy, 0, 0, 0x0001 | 0x0004 | 0x0010)
        except Exception:
            pass

    def toggle_maximize(self):
        try:
            hwnd = self._hwnd or self._window.native.Handle.ToInt64()
            u32 = ctypes.windll.user32
            u32.ShowWindow(ctypes.c_void_p(hwnd), 9 if u32.IsZoomed(ctypes.c_void_p(hwnd)) else 3)   # SW_RESTORE / SW_MAXIMIZE
        except Exception:
            pass

    def clear_art_cache(self):
        shutil.rmtree(ART_DIR, ignore_errors=True)
        os.makedirs(ART_DIR, exist_ok=True)
        self._artwork.missing.clear()
        return {"ok": True}

    def show_in_explorer(self, pid):
        path = self._library.files.get(pid)
        if not path or not os.path.exists(path):
            return {"ok": False, "error": "This song isn't a file on this PC (Apple Music / iCloud)."}
        import subprocess
        subprocess.Popen(["explorer", "/select,", path])
        return {"ok": True}

    # ---- pushes to JavaScript ----
    def _on_player(self, st):
        self._state = st
        self._push({"type": "state", "state": st})

    def _on_event(self, ev):
        self._push(dict(ev))

    def _on_library(self, version):
        self._push({"type": "library", "version": version})
        p = self._player
        if p:
            p.dirty = True                     # refresh Loved for the playing song

    def _push(self, payload):
        if self._closing or not self._ready or not self._window:
            return
        with self._lock:
            try:
                self._window.evaluate_js(f"window.mini && window.mini.push({json.dumps(payload, ensure_ascii=False)})")
            except Exception:
                pass

    def _shutdown(self):
        try:                                    # remember size/position for next start
            p = shell.get_placement(self._window.native.Handle.ToInt64())
            if p:
                st = shell.load_settings()
                st["window"] = p
                shell.save_settings(st)
        except Exception:
            pass
        self._closing = True
        self._library.running = False
        self._artwork.running = False
        self._syncer.running = False
        p = self._player
        if p and p.is_alive():
            p.running = False
            p.join(timeout=2)


def on_shown(window, api=None):
    """Icon, dark title bar and the saved size/position (all cosmetic: never block startup)."""
    try:
        hwnd = window.native.Handle.ToInt64()
    except Exception:
        return
    if api is not None:
        api._hwnd = hwnd
    light = shell.load_settings().get("theme") == "light"
    for step in (shell.set_icon, lambda h: shell.dark_titlebar(h, not light)):
        try:
            step(hwnd)
        except Exception:
            pass
    saved = shell.load_settings().get("window")
    if saved:
        try:
            shell.set_placement(hwnd, saved)
        except Exception:
            pass


def save_placement(api):
    try:
        p = shell.get_placement(api._window.native.Handle.ToInt64())
        if p:
            st = shell.load_settings()
            st["window"] = p
            shell.save_settings(st)
    except Exception:
        pass


def setup_logging():
    # in the app folder, not %LOCALAPPDATA%: tools in sandboxes (e.g. a packaged app's shell)
    # see a redirected copy of %LOCALAPPDATA%, and this log is how a restart gets checked.
    # If the app folder is read-only (e.g. under Program Files), the log goes to the settings folder.
    for log_dir in (os.path.join(ROOT, "logs"), os.path.join(shell.DATA_DIR, "logs")):
        path = os.path.join(log_dir, "mini.log")
        try:
            os.makedirs(log_dir, exist_ok=True)
            with open(path, "a", encoding="utf-8"):
                pass
            break
        except OSError:
            continue
    else:
        return
    if os.path.getsize(path) > 2_000_000:
        os.replace(path, path + ".old")
    logging.basicConfig(filename=path, level=logging.INFO, encoding="utf-8",
                        format="%(asctime)s %(name)s %(message)s")


def main():
    shell.migrate()                             # settings of the app's earlier name "iTunes Mini"
    setup_logging()
    try:
        ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID(APP_ID)
    except Exception:
        pass
    _settings()
    api = Api()
    server = Server(api._library, lambda: api._player.thumb if api._player else None, api._artwork)
    server.start()
    logging.getLogger("mini").info("started, UI at %s/ui/", server.base)
    api._library.start()
    api._artwork.start()
    api._syncer.start()
    window = webview.create_window(
        "iTunes Black Edition", server.base + "/ui/index.html", js_api=api,
        width=1500, height=900, min_size=(900, 560),
        background_color="#ffffff" if shell.load_settings().get("theme") == "light" else "#1c1c1e",
    )
    api._window = window
    window.events.closing += api._shutdown
    window.events.shown += lambda: on_shown(window, api)
    if not shell.FROZEN:                         # picks up code edits; only useful when running from source
        Reloader(ROOT, os.path.join(ROOT, "main.py"),
                 on_ui_change=lambda: window.evaluate_js("location.reload()"),
                 before_restart=lambda: save_placement(api),
                 close_window=window.destroy).start()
    webview.start(private_mode=False, storage_path=None)


if __name__ == "__main__":
    main()
