# iTunes Black Edition

An iTunes 12 (dark) style front end that **remote-controls classic iTunes for Windows**.
iTunes keeps running minimized in the background and does all playback, so play counts, ratings,
smart playlists and the library stay exactly where they were.

> Not affiliated with or endorsed by Apple. iTunes is a trademark of Apple Inc.

![Windows](https://img.shields.io/badge/platform-Windows-blue) ![Python 3.10+](https://img.shields.io/badge/python-3.10%2B-blue) ![MIT](https://img.shields.io/badge/license-MIT-green)

![iTunes Black Edition v1: songs grouped by album, with the column browser and the sidebar](docs/screenshot.png)

## Requirements

- Windows 10 or 11 with **iTunes for Windows** (the classic desktop app, Apple's download or the
  Microsoft Store version).
- iTunes › Preferences › Advanced › **"Share iTunes Library XML with other applications"** turned on.

## Install

1. Download `iTunes-Black-Edition-…-windows.zip` from
   [Releases](https://github.com/agenticvo/itunes-black-edition/releases/latest).
2. Unzip it anywhere (for example your Documents folder) and double-click **iTunes Black Edition.exe**.

Python is built in, nothing gets installed. The app isn't code-signed, so Windows SmartScreen may say
"Windows protected your PC" the first time: **More info › Run anyway**.

The ⚙ panel can create a desktop shortcut and turn on "Start with Windows". iTunes is started
automatically if it isn't running, and minimized (switch that off in ⚙).

To remove it, delete the folder (settings are in `%LOCALAPPDATA%\iTunesBlackEdition`).

### From source

Needs Python 3.10 or newer.

```powershell
pip install -r requirements.txt
pythonw main.py
```

`build.ps1` builds the ready-to-run folder and zip (into `dist\`) with PyInstaller.

## Configuration (optional)

Copy `config.example.json` to `config.json` (it stays out of git) to set:

| Key | What it does |
|---|---|
| `quick_tabs` | Starting set of top-bar playlist tabs, e.g. `{ "label": "Chill", "playlist": "My Chill Mix" }` (matched by name). Read on the first start only; after that, manage them in the app. |
| `playlists` | Playlists pinned at the top of the sidebar on first start (iTunes persistent IDs). Pin more any time from the app. |
| `apple` | Playlists shown in the "Apple Music Playlists" section on first start (iTunes doesn't expose which ones those are). |
| `view_defaults` | Playlists (or folders) that always open without covers (`no_covers`) or without covers and column browser (`no_covers_no_browser`). |
| `app_id` | Windows taskbar ID (default `iTunesBlackEdition`). |

A personal window icon can go in `assets/app.local.ico` (also kept out of git).

## Beyond iTunes

Two things classic iTunes never had:

- **Playlist shortcuts in the top bar**: right-click any playlist › **Add to Top Bar**, and it gets
  its own tab next to Library. One click shuffles that playlist, wherever you are in the app.
  Right-click a tab to rename, move or remove it. The first start takes over the tabs listed in
  `config.json`.
- **Random Radio**: a permanent tab that shuffles your whole library in one click, from any view.

## What it can do

- **Play any song instantly** (double-click / Enter), inside the playlist you're looking at, so Next
  continues in that playlist. Double-click a playlist in the sidebar to play it.
- **Seek**: click or drag the progress bar, ← / → jump 10 s.
- **Rate any song**: click the stars in the list, keys 0–5, or the right-click menu (works on a
  multi-selection too). Ratings iTunes derives from the album rating show dimmed.
- **Edit playlists**: right-click › Add to Playlist… (with search, or create a new playlist from
  the selection), Remove from this playlist.
- **Pinned playlists** at the top of the sidebar (📌 in the playlist header, or right-click).
- **Lyrics** stored in iTunes, for the playing song or any song (right-click › Lyrics).
- **Up Next panel**: History (from play dates), Now Playing, and the rest of the playing playlist.
- **Sync with iTunes** (⟳ toolbar button or F5): reads the playlist list and the open playlist's
  songs straight from iTunes, for changes iTunes hasn't written to its XML yet. Edits made here
  (add/remove/new playlist) show up right away without a sync.
- **Equalizer** on/off and presets, **volume** (also mouse wheel, Ctrl+↑/↓), shuffle, repeat.
- **Restart iTunes** (⚙ panel): quits iTunes, waits until it's gone (force-closes it only if it hangs
  for 20 s), then starts it again and reconnects. Playback stops.
- **Show in iTunes**, **Show in Windows Explorer**.
- **Albums and compilations** grouped with their cover, in track order; a compilation is one block
  whatever its artists. The list follows the playing song when the next one starts (in the playlist
  it plays from), like iTunes.
- **Resizable sidebar** (drag its edge; double-click resets).
- Column browser, album grouping, sorting, search, dark/light theme, back/forward, Ctrl+L to the
  playing song.

## How it works

| What | Where it comes from |
|---|---|
| Library, playlists, folders, ratings, Loved, plays, skips, dates | `~/Music/iTunes/iTunes Music Library.xml`, re-read whenever iTunes rewrites it (`mini/library.py`). Needs iTunes › Preferences › Advanced › "Share iTunes Library XML with other applications". |
| Everything live: transport, seek, volume, shuffle/repeat, now playing, rating, playlist edits, lyrics, EQ | iTunes COM (`iTunes.Application`), one worker thread with an event sink (`mini/itunes.py`) |
| Cover art | Extracted per song through COM on its own thread, cached in `%LOCALAPPDATA%\iTunesBlackEdition\art` |

The UI (`ui/`) is plain HTML/CSS/JS in a pywebview (WebView2) window, served from a loopback server
with a random per-run path token (`mini/server.py`). Settings and the log (`mini.log`) live in
`%LOCALAPPDATA%\iTunesBlackEdition` (moved there from `iTunesMini`, the app's earlier name, on its first start).

## Known limits

- **iCloud songs that aren't downloaded** can't be added to playlists or shown in iTunes from here:
  iTunes' COM interface rejects them, and it has no command to start a download. Download them in
  iTunes first (cloud icon); after that they add fine, even before the list here shows them as
  downloaded. Songs that aren't downloaded are skipped with a note.
- **Sync** reads ~4 ms per song through COM, so a 5,000-song playlist takes about 20 s (progress
  shows in the status bar; transport keeps working meanwhile).
- **Loved** is read-only: iTunes' COM interface has no Loved property. Love songs in iTunes itself.
- **Up Next** is iTunes' own queue and isn't exposed over COM; the panel predicts the next songs
  from the playlist order (not when shuffle is on, nor for the whole library, which follows iTunes'
  own sort).
- Changes made here (ratings, playlist edits) show up in the list right away; play counts and dates
  follow when iTunes rewrites its XML, usually a few seconds later.

## License

MIT, see [LICENSE](LICENSE). The iTunes artwork in `ui/img/` (transport buttons, rating stars, heart)
comes from Apple's iTunes for Windows and is not covered by the MIT license; neither is the app icon
(`assets/app.ico`, the Winamp icon), which belongs to Winamp's owners.
