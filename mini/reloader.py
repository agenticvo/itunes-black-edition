"""Picks up changes to the app's own files while it runs, so edits never need a manual restart.

  * ui/ changed      -> the window reloads (iTunes keeps playing; prefs live in Python).
  * a .py file changed -> after the files have been quiet for a moment and all of them compile,
                          the app starts a fresh copy of itself and closes this one.

The restart is done by the running app on purpose: it keeps the user's normal environment
(settings, log), which a copy started from elsewhere (e.g. a sandboxed tool) might not have.
"""
import glob
import logging
import os
import py_compile
import subprocess
import sys
import threading
import time

log = logging.getLogger("mini.reload")
QUIET = 1.5            # seconds without further changes before acting (edits come in bursts)


class Reloader(threading.Thread):
    def __init__(self, root, main_script, on_ui_change, before_restart, close_window):
        super().__init__(daemon=True, name="reloader")
        self.root = root
        self.main = main_script
        self.on_ui_change = on_ui_change
        self.before_restart = before_restart
        self.close_window = close_window
        self.running = True

    def _files(self):
        py = [self.main] + glob.glob(os.path.join(self.root, "mini", "*.py"))
        ui = glob.glob(os.path.join(self.root, "ui", "*"))
        return py, ui

    @staticmethod
    def _stamp(paths):
        out = {}
        for p in paths:
            try:
                st = os.stat(p)
                out[p] = (st.st_mtime_ns, st.st_size)
            except OSError:
                pass
        return out

    def run(self):
        py, ui = self._files()
        seen_py, seen_ui = self._stamp(py), self._stamp(ui)
        pending_py = pending_ui = False
        last_change = 0.0
        while self.running:
            time.sleep(0.5)
            py, ui = self._files()
            now_py, now_ui = self._stamp(py), self._stamp(ui)
            if now_py != seen_py:
                pending_py, seen_py, last_change = True, now_py, time.monotonic()
            if now_ui != seen_ui:
                pending_ui, seen_ui, last_change = True, now_ui, time.monotonic()
            if not (pending_py or pending_ui) or time.monotonic() - last_change < QUIET:
                continue
            if pending_py:
                bad = self._broken(py)
                if bad:
                    log.info("code changed but %s doesn't compile yet; waiting", bad)
                    pending_py = False             # the next save tries again
                    continue
                log.info("code changed: restarting")
                self._restart()
                return
            pending_ui = False
            log.info("ui changed: reloading the window")
            try:
                self.on_ui_change()
            except Exception:
                log.exception("ui reload")

    @staticmethod
    def _broken(paths):
        for p in paths:
            try:
                py_compile.compile(p, doraise=True, cfile=os.devnull if os.name != "nt" else None)
            except py_compile.PyCompileError:
                return os.path.basename(p)
            except OSError:
                pass
        return None

    def _restart(self):
        try:
            self.before_restart()                  # e.g. save the window position first
        except Exception:
            log.exception("before restart")
        exe = sys.executable
        flags = 0x00000008 | 0x00000200           # DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP
        try:
            subprocess.Popen([exe, self.main], cwd=self.root, creationflags=flags, close_fds=True)
        except Exception:
            log.exception("couldn't start the new copy; staying open")
            return
        time.sleep(0.5)
        self.close_window()
