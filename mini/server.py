"""Loopback HTTP server for the UI files, the library JSON and cover art.

Everything lives under a random per-run path token, so other local pages can't guess URLs.
It only serves reads; commands go through the pywebview bridge.
"""
import gzip
import json
import mimetypes
import os
import secrets
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote, urlsplit

from . import shell


UI_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "ui")


class Server:
    def __init__(self, library, player, artwork):
        self.token = secrets.token_urlsafe(18)
        self.library = library
        self.player = player
        self.artwork = artwork
        self._gz = (None, None)
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                try:
                    outer._route(self)
                except (BrokenPipeError, ConnectionResetError):
                    pass

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.httpd.daemon_threads = True
        self.port = self.httpd.server_address[1]

    @property
    def base(self):
        return f"http://127.0.0.1:{self.port}/{self.token}"

    def start(self):
        threading.Thread(target=self.httpd.serve_forever, daemon=True, name="http").start()

    def stop(self):
        self.httpd.shutdown()

    # ------------------------------------------------------------------
    def _send(self, h, code, body=b"", ctype="text/plain", cache=None, gz=False):
        h.send_response(code)
        h.send_header("Content-Type", ctype)
        h.send_header("Content-Length", str(len(body)))
        h.send_header("Cache-Control", cache or "no-store")
        if gz:
            h.send_header("Content-Encoding", "gzip")
        h.end_headers()
        h.wfile.write(body)

    @staticmethod
    def _view_rules():
        return shell.load_config().get("view_defaults") or {}

    @staticmethod
    def _quick_tabs():
        tabs = shell.load_config().get("quick_tabs") or []
        return [t for t in tabs if isinstance(t, dict) and t.get("label") and t.get("playlist")]

    def _route(self, h):
        path = unquote(urlsplit(h.path).path)
        prefix = "/" + self.token + "/"
        if not path.startswith(prefix):
            return self._send(h, 404)
        rest = path[len(prefix):]
        if rest.startswith("ui/"):
            name = rest[3:] or "index.html"
            full = os.path.normpath(os.path.join(UI_DIR, name))
            if not full.startswith(UI_DIR + os.sep) or not os.path.isfile(full):
                return self._send(h, 404)
            with open(full, "rb") as f:
                body = f.read()
            ctype = mimetypes.guess_type(full)[0] or "application/octet-stream"
            if ctype.startswith("text/") or ctype.endswith("javascript"):
                ctype += "; charset=utf-8"
            return self._send(h, 200, body, ctype)
        if rest == "api/prefs":                  # the UI's view settings (sort, grouping, ...)
            ui = dict(shell.load_settings().get("ui") or {})
            ui["_rules"] = self._view_rules()          # per-playlist start defaults from config.json
            ui["_quick"] = self._quick_tabs()          # top-bar shuffle tabs from config.json
            body = json.dumps(ui, ensure_ascii=False).encode("utf-8")
            return self._send(h, 200, body, "application/json")
        if rest == "api/library":
            payload = self.library.payload
            if payload is None:
                return self._send(h, 503, b"loading")
            if self._gz[0] is not payload:
                self._gz = (payload, gzip.compress(payload, 5))
            return self._send(h, 200, self._gz[1], "application/json", gz=True)
        if rest.startswith("art/"):
            full = self.artwork.get(rest[4:])
            if not full:
                return self._send(h, 404)
            with open(full, "rb") as f:
                body = f.read()
            ctype = {"png": "image/png", "bmp": "image/bmp"}.get(full.rsplit(".", 1)[-1], "image/jpeg")
            return self._send(h, 200, body, ctype, cache="max-age=86400")
        if rest == "now":
            thumb = self.player()
            if not thumb:
                return self._send(h, 404)
            data, ctype = thumb
            return self._send(h, 200, data, ctype, cache="max-age=3600")
        return self._send(h, 404)
