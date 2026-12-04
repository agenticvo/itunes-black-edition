"""Windows integration: settings file, window placement, icon, shortcuts, start with Windows."""
import ctypes
import ctypes.wintypes as W
import json
import os
import sys

APP_NAME = "iTunes Black Edition"
OLD_NAME = "iTunes Mini"            # earlier name: settings + shortcuts are moved over once (migrate)
# Packaged (PyInstaller, see build.ps1): the code and the shipped ui/ and assets/ sit in the bundle
# (RES), while the folder with the .exe (ROOT) holds what the user may add: config.json, logs,
# assets/app.local.ico. From source both are the project folder.
FROZEN = bool(getattr(sys, "frozen", False))
ROOT = os.path.dirname(sys.executable) if FROZEN else os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RES = getattr(sys, "_MEIPASS", ROOT) if FROZEN else ROOT
# assets/app.local.ico (not in git) replaces the shipped icon, for a personal icon of your own
ICON = next((p for p in (os.path.join(ROOT, "assets", "app.local.ico"), os.path.join(RES, "assets", "app.ico"))
             if os.path.isfile(p)), os.path.join(RES, "assets", "app.ico"))
CONFIG = os.path.join(ROOT, "config.json")     # personal setup, not in git (see config.example.json)
MAIN = os.path.join(ROOT, "main.py")
DATA_DIR = os.path.join(os.environ.get("LOCALAPPDATA", os.path.expanduser("~")), "iTunesBlackEdition")
OLD_DATA_DIR = os.path.join(os.environ.get("LOCALAPPDATA", os.path.expanduser("~")), "iTunesMini")
SETTINGS = os.path.join(DATA_DIR, "settings.json")
STARTUP_DIR = os.path.join(os.environ.get("APPDATA", ""), "Microsoft", "Windows", "Start Menu", "Programs", "Startup")

u32 = ctypes.windll.user32


# ---------------------------------------------------------------- settings
def load_config():
    """config.json in the app folder: pinned playlists, view defaults, quick tabs, app ID.
    Optional; a missing or broken file means defaults."""
    try:
        with open(CONFIG, encoding="utf-8") as f:
            c = json.load(f)
        return c if isinstance(c, dict) else {}
    except (OSError, ValueError):
        return {}


def load_settings():
    try:
        with open(SETTINGS, encoding="utf-8") as f:
            s = json.load(f)
        return s if isinstance(s, dict) else {}
    except (OSError, ValueError):
        return {}


def save_settings(s):
    os.makedirs(DATA_DIR, exist_ok=True)
    tmp = SETTINGS + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(s, f, indent=2)
    os.replace(tmp, SETTINGS)


# ---------------------------------------------------------------- window
class WP(ctypes.Structure):
    _fields_ = [("length", W.UINT), ("flags", W.UINT), ("showCmd", W.UINT),
                ("ptMin", W.POINT), ("ptMax", W.POINT), ("rc", W.RECT)]


u32.GetWindowPlacement.argtypes = u32.SetWindowPlacement.argtypes = [W.HWND, ctypes.c_void_p]
u32.MonitorFromRect.argtypes = [ctypes.POINTER(W.RECT), W.DWORD]
u32.MonitorFromRect.restype = W.HMONITOR
u32.SendMessageW.argtypes = [W.HWND, W.UINT, W.WPARAM, W.LPARAM]
u32.LoadImageW.restype = W.HANDLE
u32.LoadImageW.argtypes = [W.HINSTANCE, W.LPCWSTR, W.UINT, ctypes.c_int, ctypes.c_int, W.UINT]


def get_placement(hwnd):
    """{x, y, w, h (physical px, normal/restored rect), maximized} or None."""
    wp = WP()
    wp.length = ctypes.sizeof(WP)
    if not u32.GetWindowPlacement(hwnd, ctypes.byref(wp)):
        return None
    r = wp.rc
    return {"x": r.left, "y": r.top, "w": r.right - r.left, "h": r.bottom - r.top,
            "maximized": wp.showCmd == 3}


def set_placement(hwnd, p):
    """Restore a saved placement, but only if that spot is still on a monitor."""
    try:
        r = W.RECT(int(p["x"]), int(p["y"]), int(p["x"]) + int(p["w"]), int(p["y"]) + int(p["h"]))
    except (KeyError, TypeError, ValueError):
        return
    if r.right - r.left < 400 or r.bottom - r.top < 300 or not u32.MonitorFromRect(ctypes.byref(r), 0):
        return                                     # monitor gone or nonsense: keep the default
    wp = WP()
    wp.length = ctypes.sizeof(WP)
    u32.GetWindowPlacement(hwnd, ctypes.byref(wp))
    wp.rc = r
    wp.showCmd = 3 if p.get("maximized") else 1    # SW_MAXIMIZE / SW_SHOWNORMAL
    u32.SetWindowPlacement(hwnd, ctypes.byref(wp))


def set_icon(hwnd):
    if not os.path.isfile(ICON):
        return
    for kind, size in ((1, 32), (0, 16)):          # ICON_BIG, ICON_SMALL (scaled by Windows for DPI)
        dpi = u32.GetDpiForWindow(hwnd) or 96
        px = int(size * dpi / 96)
        h = u32.LoadImageW(None, ICON, 1, px, px, 0x10)   # IMAGE_ICON, LR_LOADFROMFILE
        if h:
            u32.SendMessageW(hwnd, 0x80, kind, h)          # WM_SETICON


def dark_titlebar(hwnd, on=True):
    val = ctypes.c_int(1 if on else 0)
    ctypes.windll.dwmapi.DwmSetWindowAttribute(W.HWND(hwnd), 20, ctypes.byref(val), ctypes.sizeof(val))
    # redraw the frame so a change shows right away
    ctypes.windll.user32.SetWindowPos(W.HWND(hwnd), None, 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0004 | 0x0010 | 0x0020)


# ---------------------------------------------------------------- shortcuts
def _pythonw():
    exe = sys.executable
    cand = os.path.join(os.path.dirname(exe), "pythonw.exe")
    return cand if os.path.isfile(cand) else exe


def create_shortcut(path):
    import win32com.client
    sh = win32com.client.Dispatch("WScript.Shell")
    lnk = sh.CreateShortcut(path)
    if FROZEN:                                    # the packaged app: just the .exe
        lnk.TargetPath = sys.executable
    else:
        lnk.TargetPath = _pythonw()
        lnk.Arguments = f'"{MAIN}"'
    lnk.WorkingDirectory = ROOT
    lnk.IconLocation = ICON
    lnk.Description = "iTunes 12 style remote for classic iTunes"
    lnk.Save()
    return path


def desktop_shortcut():
    import win32com.client
    desktop = win32com.client.Dispatch("WScript.Shell").SpecialFolders("Desktop")
    return create_shortcut(os.path.join(desktop, APP_NAME + ".lnk"))


def autostart_path():
    return os.path.join(STARTUP_DIR, APP_NAME + ".lnk")


def autostart_enabled():
    return os.path.isfile(autostart_path())


def set_autostart(on):
    path = autostart_path()
    if on:
        create_shortcut(path)
    elif os.path.isfile(path):
        os.remove(path)
    return autostart_enabled()


# ---------------------------------------------------------------- rename "iTunes Mini" -> "iTunes Black Edition"
def migrate():
    """Once: move the settings folder of the old name and re-create a start-with-Windows link
    under the new name. Safe to call every start."""
    import shutil
    try:
        if os.path.isdir(OLD_DATA_DIR) and not os.path.exists(DATA_DIR):
            try:
                os.replace(OLD_DATA_DIR, DATA_DIR)
            except OSError:                              # something still holds a file: copy instead
                shutil.copytree(OLD_DATA_DIR, DATA_DIR)
    except Exception:
        pass
    try:
        old_link = os.path.join(STARTUP_DIR, OLD_NAME + ".lnk")
        if os.path.isfile(old_link):
            create_shortcut(autostart_path())
            os.remove(old_link)
    except Exception:
        pass
