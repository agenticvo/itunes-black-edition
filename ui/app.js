/* iTunes Black Edition UI. Library data comes from /api/library (the iTunes Library XML); live state is
   pushed by Python via window.mini.push(); commands go out through window.pywebview.api.cmd(),
   where they run against iTunes' COM interface. */
(() => {
  'use strict';
  const BASE = location.pathname.replace(/\/ui\/[^/]*$/, '');
  const $ = (id) => document.getElementById(id);
  const ROW = 20, GROUP_MIN = 97, OVERSCAN = 600;

  // ---------------------------------------------------------------- persisted prefs
  // Kept by Python in settings.json (GET /api/prefs, api.save_prefs): the page's own localStorage
  // is lost every run because the UI's origin (a random port) changes.
  // views[<view>] = { sort: {key, dir}, group: bool, browser: bool }, one entry per playlist.
  // Songs (the library) starts every run sorted by Date Added, newest first, grouped with covers
  // and with the column browser; changes made during a run stay until the next start.
  const LIB_DEFAULT = () => ({ sort: { key: 'added', dir: -1 }, group: true, browser: true });
  const prefs = { view: 'library', open: {}, views: {}, secs: {} };   // secs[<section>] = true: folded
  let saveTimer = 0;
  const savePrefs = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => { try { window.pywebview.api.save_prefs(prefs); } catch (e) { /* bridge not ready: next change saves */ } }, 400);
  };
  let viewRules = {};          // config.json "view_defaults": start defaults for chosen playlists / folders
  // At start: playlists listed in "no_covers" (or inside a listed folder) open without covers; those in
  // "no_covers_no_browser" also without the column browser. Their sort stays as saved; changes last until restart.
  function applyViewRules() {
    const noBoth = new Set(viewRules.no_covers_no_browser || []), noCovers = new Set(viewRules.no_covers || []);
    for (const p of PL) {
      if (p.kind !== 0) continue;
      let q = p, both = false, covers = false;
      while (q) { if (noBoth.has(q.pid)) both = true; if (noCovers.has(q.pid)) covers = true; q = PLBY[q.parent]; }
      if (!both && !covers) continue;
      const v = vp(p.pid);
      v.group = false;
      v.browser = !both;
    }
  }
  async function loadPrefs() {
    let saved = {};
    try { const r = await fetch(BASE + '/api/prefs', { cache: 'no-store' }); if (r.ok) saved = await r.json(); } catch (e) { /* defaults */ }
    if (saved && typeof saved === 'object') {
      if (typeof saved.view === 'string') prefs.view = saved.view;
      if (saved.open && typeof saved.open === 'object') prefs.open = saved.open;
      if (saved.views && typeof saved.views === 'object') prefs.views = saved.views;
      if (saved.secs && typeof saved.secs === 'object') prefs.secs = saved.secs;
      if (typeof saved.sideW === 'number') prefs.sideW = saved.sideW;
      if (saved._rules && typeof saved._rules === 'object') viewRules = saved._rules;
      if (Array.isArray(saved._quick)) { QUICK = saved._quick; renderQuickTabs(); }
    }
    prefs.views.library = LIB_DEFAULT();
    setSideW(prefs.sideW);
  }

  // sidebar width: drag the handle on its right edge; double-click resets it. Saved with the prefs.
  const SIDE_W = { def: 240, min: 160, max: 480 };
  function setSideW(w) {
    w = Math.round(Math.min(SIDE_W.max, Math.max(SIDE_W.min, Number(w) || SIDE_W.def)));
    document.documentElement.style.setProperty('--side-w', w + 'px');
    return w;
  }
  {
    const h = document.getElementById('sideResize');
    let startX = 0, startW = 0;
    const move = (e) => { prefs.sideW = setSideW(startW + e.clientX - startX); };
    const up = () => {
      h.classList.remove('drag'); document.body.classList.remove('side-dragging');
      window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up);
      savePrefs();
    };
    h.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      startX = e.clientX; startW = document.getElementById('sidebar').getBoundingClientRect().width;
      h.classList.add('drag'); document.body.classList.add('side-dragging');
      window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
    });
    h.addEventListener('dblclick', () => { prefs.sideW = setSideW(SIDE_W.def); savePrefs(); });
  }
  // this view's settings (new playlists: playlist order, grouped, column browser on)
  function vp(view) {
    const v = view || S.view;
    if (!prefs.views[v]) prefs.views[v] = v === 'library' ? LIB_DEFAULT() : { group: true, browser: true };
    return prefs.views[v];
  }

  // ---------------------------------------------------------------- data
  let C = {};               // column name -> index into a track row
  let T = [];               // track rows
  let PL = [];              // playlists
  let PLBY = {};            // pid -> user playlist / folder
  let LIB = [];             // library (Music playlist) track indices
  let PIDX = new Map();     // track pid -> index
  let MUSIC = null;         // persistent ID of iTunes' Music playlist
  let PINNED = [];          // pinned playlist pids
  let QUICK = [];           // top-bar shuffle tabs: [{ label, playlist (name), pid }]
  let APPLE = [];           // playlists shown under Apple Music Playlists (iTunes doesn't expose which they are)
  let version = 0;

  const S = {
    view: 'library',         // 'library' | 'downloaded' | 'favorites' | <playlist pid> (set from prefs at start)
    q: '', genre: null, artist: null, album: null,
    sel: -1,                 // cursor (last clicked) track index
    multi: new Set(),        // selected track indices
    hist: [], fut: [],
    player: {},              // last pushed iTunes state
    pos: 0, posAt: 0,        // position clock: seconds at performance.now() = posAt
    nowIdx: -1,
  };

  // ---------------------------------------------------------------- helpers
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtTime = (ms) => { const s = Math.round(ms / 1000), m = Math.floor(s / 60), r = s % 60; return m + ':' + (r < 10 ? '0' : '') + r; };
  const fmtSec = (s) => { s = Math.max(0, Math.floor(s)); const m = Math.floor(s / 60), r = s % 60; return m + ':' + (r < 10 ? '0' : '') + r; };
  const pad = (n) => (n < 10 ? '0' : '') + n;
  const fmtDate = (u) => { if (!u) return ''; const d = new Date(u * 1000); return pad(d.getDate()) + '.' + pad(d.getMonth() + 1) + '.' + d.getFullYear() + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()); };
  const fmtDur = (ms) => { const h = ms / 3600000; if (h >= 24) return (h / 24).toFixed(1) + ' days'; if (h >= 1) return h.toFixed(1) + ' hours'; return Math.round(ms / 60000) + ' minutes'; };
  const fmtSize = (b) => { const mb = b / 1048576; return mb >= 1024 ? (mb / 1024).toFixed(2) + ' GB' : Math.round(mb) + ' MB'; };
  const initials = (s) => (s || '').replace(/[^\p{L}\p{N}$ ]/gu, '').split(' ').filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase();
  const lower = (s) => (s || '').toLocaleLowerCase();
  const coll = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
  const artUrl = (name) => BASE + '/art/' + encodeURIComponent(name);
  const api = () => (window.pywebview && window.pywebview.api) || null;
  const send = (name, arg) => { try { window.pywebview.api.cmd(name, arg === undefined ? null : arg); } catch (e) { /* bridge not ready */ } };

  const ICON = {
    songs: 'M9 18V5l11-2v13M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0zM20 16a3 3 0 1 1-6 0 3 3 0 0 1 6 0z',
    dl: 'M12 4v11M7 10l5 5 5-5M5 20h14',
    heart: 'M12 20s-7-4.5-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.5-7 10-7 10z',
    gear: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM12 2v3M12 19v3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M2 12h3M19 12h3M4.9 19.1L7 17M17 7l2.1-2.1',
    list: 'M4 6h11M4 11h11M4 16h7M18 5v10M18 15a2.5 2.5 0 1 1-2.5-2.5H18',
    folder: 'M3 6a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z',
    cloud: 'M7 18h10a4 4 0 0 0 .5-8 6 6 0 0 0-11.5 1.5A3.3 3.3 0 0 0 7 18z',
    speaker: 'M4 9h4l5-4v14l-5-4H4zM16 9a4 4 0 0 1 0 6M19 6a8 8 0 0 1 0 12',
    bolt: 'M13 2L4 14h7l-1 8 9-12h-7z',
    pin: 'M9 4h6l-1 6 3 3H7l3-3zM12 13v7',
    clock: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7v5l3 2',
  };
  const svgPath = (d, size, extra) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${(extra && extra.sw) || 1.8}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"${extra && extra.fill ? ` style="fill:${extra.fill}"` : ''}><path d="${d}"/></svg>`;
  // iTunes' own star and heart (cut from iTunesResources.dll: stars 18001, heart 16261), drawn as
  // CSS masks in currentColor; class "on" = filled, otherwise the outline. See .gl in app.css.
  const glyph = (kind, size, on, color) => `<i class="gl gl-${kind}${on ? ' on' : ''}" style="width:${size}px;height:${size}px${color ? ';color:' + color : ''}" aria-hidden="true"></i>`;

  // leading ⭐ in a playlist name become star icons
  const splitStars = (name) => {
    const m = /^((?:⭐️?)+)\s*/u.exec(name);
    if (!m) return { stars: 0, label: name };
    return { stars: (m[1].match(/⭐/g) || []).length, label: name.slice(m[0].length) || name };
  };

  // ---------------------------------------------------------------- columns
  const COLS = [
    { key: 'no', label: '', cls: 'no', sort: 'no' },
    { key: 'now', label: '', nosort: true },          // playing indicator, its own column like iTunes
    { key: 'name', label: 'Name', sort: 'name' },
    { key: 'cloud', label: svgPath(ICON.cloud, 15), hcls: 'c', title: 'Cloud (not a file on this PC)', sort: 'local' },
    { key: 'artist', label: 'Artist', sort: 'artist' },
    { key: 'album', label: 'Album', sort: 'album' },
    { key: 'year', label: 'Year', sort: 'year', cls: 'n' },
    { key: 'genre', label: 'Genre', sort: 'genre' },
    { key: 'time', label: 'Time', sort: 'time', cls: 'r', hcls: 'r' },
    { key: 'loved', label: glyph('heart', 9, false), hcls: 'c', title: 'Loved', sort: 'loved' },
    { key: 'rating', label: 'Rating', sort: 'rating' },
    { key: 'plays', label: 'Plays', sort: 'plays', cls: 'r', hcls: 'r' },
    { key: 'skips', label: 'Skips', sort: 'skips', cls: 'r', hcls: 'r' },
    { key: 'played', label: 'Last Played', sort: 'played', cls: 'n' },
    { key: 'added', label: 'Date Added', sort: 'added', cls: 'n' },
    { key: 'kbps', label: 'Bit Rate', sort: 'kbps', cls: 'r m', hcls: 'r' },
  ];
  const NUMERIC = new Set(['no', 'year', 'time', 'rating', 'plays', 'skips', 'played', 'added', 'kbps', 'loved', 'local', 'order']);
  const DESC_FIRST = new Set(['rating', 'plays', 'skips', 'played', 'added', 'kbps', 'loved']);

  // ---------------------------------------------------------------- views
  const isPlaylistView = (v) => !!PLBY[v];
  const special = (v) => PL.find((x) => x.kind === (v === 'downloaded' ? 65 : v === 'favorites' ? 61 : -1));
  function baseList() {
    if (S.view === 'library') return LIB;
    const p = PLBY[S.view] || special(S.view);
    return p ? p.items : [];
  }
  function viewTitle() {
    if (S.view === 'library') return 'Library';
    if (S.view === 'downloaded') return 'Downloaded';
    if (S.view === 'favorites') return 'Loved';
    const p = PLBY[S.view]; return p ? p.name : '';
  }
  // the iTunes playlist a song from this view plays in (null = the Music playlist)
  function contextPid() {
    if (PLBY[S.view]) return S.view;
    if (S.view === 'downloaded') { const p = special('downloaded'); return p ? p.pid : null; }
    return null;
  }
  const editable = (p) => p && p.kind === 0 && !p.smart && !p.folder;
  function sortState() {
    const def = isPlaylistView(S.view) || S.view === 'favorites' ? { key: 'order', dir: 1 } : { key: 'artist', dir: 1 };
    return vp().sort || def;
  }

  // filtered by browser + search, in base order
  let cache = { key: null, list: [] };
  function visible() {
    const k = [version, S.view, S.q, S.genre, S.artist, S.album].join('\u0002');
    if (cache.key === k) return cache.list;
    const q = lower(S.q).trim();
    const words = q ? q.split(/\s+/) : [];
    const g = C.genre, ar = C.artist, al = C.album, aa = C.albumArtist, nm = C.name, cp = C.composer;
    const out = [];
    for (const i of baseList()) {
      const t = T[i];
      if (S.genre !== null && t[g] !== S.genre) continue;
      if (S.artist !== null && (t[aa] || t[ar]) !== S.artist) continue;
      if (S.album !== null && t[al] !== S.album) continue;
      if (words.length) {
        const hay = lower(t[nm] + ' ' + t[ar] + ' ' + t[al] + ' ' + t[aa] + ' ' + t[cp]);
        if (!words.every((w) => hay.includes(w))) continue;
      }
      out.push(i);
    }
    cache = { key: k, list: out };
    return out;
  }

  function sortValue(i, key, order) {
    const t = T[i];
    switch (key) {
      case 'order': return order;
      case 'artist': return lower(t[C.artist]);
      case 'local': return t[C.local] ? 0 : 1;
      case 'no': return (t[C.disc] || 1) * 1000 + t[C.no];
      default: { const v = t[C[key]]; return NUMERIC.has(key) ? (v || 0) : lower(v); }
    }
  }

  // layout: either album groups or flat rows, with pixel offsets for virtualization
  let L = { grouped: true, items: [], total: 0 };
  function buildLayout() {
    const list = visible();
    const { key, dir } = sortState();
    const grouped = vp().group;
    const pos = new Map(); list.forEach((i, n) => pos.set(i, n));
    const byTrack = (a, b) => {
      const da = (T[a][C.disc] || 1) * 1000 + T[a][C.no], db = (T[b][C.disc] || 1) * 1000 + T[b][C.no];
      return da - db || coll.compare(T[a][C.name], T[b][C.name]);
    };
    if (!grouped) {
      const arr = list.slice();
      if (key !== 'order' || dir !== 1) {
        const vals = new Map(arr.map((i) => [i, sortValue(i, key, pos.get(i))]));
        arr.sort((a, b) => {
          const va = vals.get(a), vb = vals.get(b);
          const r = typeof va === 'string' ? coll.compare(va, vb) : va - vb;
          return (r * dir) || coll.compare(T[a][C.albumArtist] || T[a][C.artist], T[b][C.albumArtist] || T[b][C.artist]) ||
            coll.compare(T[a][C.album], T[b][C.album]) || byTrack(a, b);
        });
      }
      L = { grouped: false, items: arr.map((i, n) => ({ i, top: n * ROW })), total: arr.length * ROW };
      return;
    }
    // group by album: album artist (or artist) + album. A compilation (iTunes' Compilation flag) is
    // one album whatever its tracks' artists or album artists, so it's keyed by the album alone.
    const groups = new Map();
    for (const i of list) {
      const t = T[i];
      const gk = t[C.comp] && t[C.album] ? '\u0002' + lower(t[C.album])
        : lower(t[C.albumArtist] || t[C.artist]) + '\u0001' + lower(t[C.album]);
      let g = groups.get(gk);
      if (!g) { g = { tracks: [], first: pos.get(i) }; groups.set(gk, g); }
      g.tracks.push(i);
    }
    const arr = [...groups.values()];
    for (const g of arr) {
      if (key === 'order') g.tracks.sort((a, b) => pos.get(a) - pos.get(b));
      else g.tracks.sort(byTrack);
      const t0 = T[g.tracks[0]];
      g.album = t0[C.album]; g.aa = t0[C.albumArtist] || t0[C.artist];
      if (t0[C.comp] && g.tracks.some((i) => (T[i][C.albumArtist] || T[i][C.artist]) !== g.aa)) g.aa = 'Various Artists';
      g.art = (g.tracks.map((i) => T[i][C.art]).find(Boolean)) || '';
      if (key === 'artist' || key === 'album' || key === 'name') {
        g.sv = key === 'album' ? lower(g.album) : lower(g.aa);
        g.sv2 = key === 'album' ? lower(g.aa) : lower(g.album);
      } else if (key === 'order') {
        g.sv = g.first;
      } else {
        let best = null;
        for (const i of g.tracks) { const v = sortValue(i, key, pos.get(i)); if (best === null || (typeof v === 'string' ? coll.compare(v, best) * dir < 0 : (v - best) * dir > 0)) best = v; }
        g.sv = best;
      }
    }
    arr.sort((a, b) => {
      const r = typeof a.sv === 'string' ? coll.compare(a.sv, b.sv) : a.sv - b.sv;
      return (r * dir) || (a.sv2 !== undefined ? coll.compare(a.sv2, b.sv2) : 0) || a.first - b.first;
    });
    let top = 0;
    for (const g of arr) { g.top = top; g.h = Math.max(g.tracks.length * ROW, GROUP_MIN) + 1; top += g.h; }
    L = { grouped: true, items: arr, total: top };
  }

  // ---------------------------------------------------------------- rendering: header
  function renderHead() {
    const { key, dir } = sortState();
    const arrow = `<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${dir > 0 ? 'M6 15l6-6 6 6' : 'M6 9l6 6 6-6'}"/></svg>`;
    let h = vp().group ? `<button class="albcol hcell${key === 'artist' ? ' sorted' : ''}" data-sort="artist">Albums by Artist${key === 'artist' ? arrow : ''}</button>` : '';
    h += '<div class="grid">';
    for (const c of COLS) {
      if (c.nosort) { h += '<span class="hcell"></span>'; continue; }
      const sorted = c.sort === key && !(vp().group && key === 'artist');
      h += `<button class="hcell ${c.hcls || ''}${sorted ? ' sorted' : ''}" data-sort="${c.sort}"${c.title ? ` title="${c.title}" aria-label="${c.title}"` : ''}>${c.label}${sorted && c.hcls !== 'c' ? arrow : ''}</button>`;
    }
    if (isPlaylistView(S.view) || S.view === 'favorites') h = h.replace('data-sort="no">', `data-sort="order"${key === 'order' ? ' class="hcell sorted"' : ''} title="Playlist order">`);
    $('lhead').innerHTML = h + '</div>';
  }

  // ---------------------------------------------------------------- rendering: rows
  // Playlists show each song's position in the playlist (1, 2, 3 ... in the playlist's own order,
  // whatever the list is sorted by), like iTunes; Songs shows the track number.
  let posCache = { list: null, map: null };
  // # column: a playlist shows each song's position in it; Songs, Downloaded and Loved are library
  // views (like in iTunes) and show the track number. Downloaded's own order is iTunes' download
  // list and Loved's is built here, so their positions mean nothing.
  function playlistPos() {
    if (!PLBY[S.view]) return null;
    const list = baseList();                    // a new array whenever the playlist changes
    if (posCache.list !== list) {
      const map = new Map();
      list.forEach((i, n) => { if (!map.has(i)) map.set(i, n + 1); });
      posCache = { list, map };
    }
    return posCache.map;
  }
  let stripeBase = new Map();
  function rowHtml(i, odd) {
    const t = T[i];
    const pos = playlistPos();
    const now = i === S.nowIdx, sel = S.multi.has(i);
    // only the song's own rating; one iTunes derives from the album rating isn't shown
    const rating = t[C.computed] ? 0 : Math.round((t[C.rating] || 0) / 20);
    let stars = '';
    for (let n = 1; n <= 5; n++) stars += `<span data-n="${n}" class="${n <= rating ? 'f' : ''}">${glyph('star', 12, n <= rating)}</span>`;
    const loved = t[C.loved] === 1;
    return `<div class="row grid${odd ? ' odd' : ''}${sel ? ' sel' : ''}${now ? ' now' : ''}" data-i="${i}">` +
      `<span class="c no">${pos ? (pos.get(i) || '') : (t[C.no] || '')}</span>` +
      `<span class="ic nowc">${now ? svgPath(ICON.bolt, 12, { sw: 1.6, fill: 'currentColor' }) : ''}</span>` +
      `<span class="c">${esc(t[C.name])}</span>` +
      `<span class="ic">${t[C.local] ? '' : svgPath(ICON.cloud, 12)}</span>` +
      `<span class="c">${esc(t[C.artist])}</span>` +
      `<span class="c">${esc(t[C.album])}</span>` +
      `<span class="c n">${t[C.year] || ''}</span>` +
      `<span class="c">${esc(t[C.genre])}</span>` +
      `<span class="c r">${t[C.time] ? fmtTime(t[C.time]) : ''}</span>` +
      `<span class="ic"><span class="heart${loved ? ' on' : ''}" title="${loved ? 'Loved' : ''}">${glyph('heart', 10, loved)}</span></span>` +
      `<span class="rating${rating ? ' rated' : ''}" data-rate="${i}" title="${rating ? rating + ' star' + (rating > 1 ? 's' : '') : 'Not rated'}">${stars}</span>` +
      `<span class="c r">${t[C.plays] || ''}</span>` +
      `<span class="c r">${t[C.skips] || ''}</span>` +
      `<span class="c n">${fmtDate(t[C.played])}</span>` +
      `<span class="c n">${fmtDate(t[C.added])}</span>` +
      `<span class="c r m">${t[C.kbps] ? t[C.kbps] + ' kbps' : ''}</span>` +
      '</div>';
  }

  function groupHtml(g) {
    const artStyle = g.art ? ` style="background-image:url('${artUrl(g.art)}')"` : '';
    const base = stripeBase.get(g) || 0;
    let rows = '';
    g.tracks.forEach((i, n) => { rows += rowHtml(i, (base + n) % 2 === 1); });
    return `<div class="grp" style="top:${g.top}px;height:${g.h}px">` +
      `<div class="grp-alb"><div class="grp-in"><div class="grp-art"${artStyle}>${g.art ? '' : esc(initials(g.album || g.aa))}</div>` +
      `<div class="grp-meta"><div class="a">${esc(g.album || 'Unknown Album')}</div><div class="b">${esc(g.aa || 'Unknown Artist')}</div></div></div></div>` +
      `<div class="grp-rows">${rows}</div></div>`;
  }

  let drawn = { a: -1, b: -1, stamp: 0 };
  let stamp = 0;
  function renderRows(force) {
    const sc = $('scroller');
    const top = sc.scrollTop - OVERSCAN, bot = sc.scrollTop + sc.clientHeight + OVERSCAN;
    const items = L.items;
    let lo = 0, hi = items.length;
    while (lo < hi) { const m = (lo + hi) >> 1; const it = items[m]; const end = it.top + (L.grouped ? it.h : ROW); if (end < top) lo = m + 1; else hi = m; }
    let b = lo;
    while (b < items.length && items[b].top < bot) b++;
    if (!force && drawn.a === lo && drawn.b === b && drawn.stamp === stamp) return;
    drawn = { a: lo, b, stamp };
    let h = '';
    if (L.grouped) for (let n = lo; n < b; n++) h += groupHtml(items[n]);
    else for (let n = lo; n < b; n++) h += rowHtml(items[n].i, n % 2 === 1).replace('class="row grid', `style="top:${items[n].top}px" class="row grid`);
    const cv = $('canvas');
    cv.className = 'canvas' + (L.grouped ? '' : ' flat');
    cv.style.height = L.total + 'px';
    cv.innerHTML = h || (items.length ? '' : `<div class="empty">${S.q || S.genre || S.artist || S.album ? 'No songs match.' : 'This playlist is empty.'}</div>`);
  }
  const redraw = () => { stamp++; renderRows(true); };

  function relayout(keepScroll) {
    buildLayout();
    stripeBase = new Map();
    if (L.grouped) { let n = 0; for (const g of L.items) { stripeBase.set(g, n); n += g.tracks.length; } }
    renderHead();
    if (!keepScroll) $('scroller').scrollTop = 0;
    redraw();
    renderStatus();
  }

  function renderStatus() {
    const list = visible();
    let ms = 0, bytes = 0;
    for (const i of list) { ms += T[i][C.time] || 0; bytes += T[i][C.size] || 0; }
    let s = list.length.toLocaleString() + (list.length === 1 ? ' song, ' : ' songs, ') + fmtDur(ms) + (bytes ? ', ' + fmtSize(bytes) : '');
    if (S.multi.size > 1) {
      let sm = 0; for (const i of S.multi) sm += T[i][C.time] || 0;
      s += ' — ' + S.multi.size.toLocaleString() + ' selected, ' + fmtDur(sm);
    }
    if (SY.msg) s += ' — ' + SY.msg;
    $('status').textContent = s;
  }

  // ---------------------------------------------------------------- sync with iTunes
  // iTunes writes its Library XML only every so often, so edits (here or in iTunes) can take a
  // while to show up. Edits made here are applied locally right away; the Sync button reads the
  // playlist list and the open playlist's songs straight from iTunes (COM, ~4 ms per song).
  const SY = { busy: false, msg: '' };
  function syncNow() {
    if (!api()) return;
    const p = PLBY[S.view];
    const pid = p && !p.folder ? p.pid : S.view === 'downloaded' && special('downloaded') ? special('downloaded').pid : null;
    SY.busy = true; SY.msg = 'Syncing with iTunes…';
    $('optSync').classList.add('busy'); renderStatus();
    api().sync(pid);
  }
  function rebuildPLBY() { PLBY = {}; for (const p of PL) if (p.kind === 0) PLBY[p.pid] = p; }
  function applyPlaylists(list) {
    const seen = new Set();
    for (const c of list) {
      seen.add(c.pid);
      const p = PL.find((x) => x.pid === c.pid);
      if (p) Object.assign(p, { name: c.name, parent: c.parent, smart: c.smart, folder: c.folder });
      else if (!c.smart) PL.push({ pid: c.pid, name: c.name, parent: c.parent, kind: 0, smart: false, folder: c.folder, items: [] });
    }
    PL = PL.filter((p) => p.kind !== 0 || seen.has(p.pid));   // deleted in iTunes
    rebuildPLBY();
    cache.key = null;
    if (S.view !== 'library' && !PLBY[S.view] && !special(S.view)) go('library');
    else { renderSidebar(); renderPlHead(); }
  }
  function setMembers(pid, pids) {
    const p = PLBY[pid] || PL.find((x) => x.pid === pid);
    if (!p) return;
    const items = [];
    let unknown = 0;
    for (const t of pids) { if (PIDX.has(t)) items.push(PIDX.get(t)); else unknown++; }
    p.items = items;
    cache.key = null;
    if (unknown) toast(unknown + (unknown === 1 ? ' song is' : ' songs are') + ' new to your library and will show once iTunes saves its library.');
    if (S.view === pid || (S.view === 'downloaded' && special('downloaded') === p)) { renderPlHead(); renderBrowser(); relayout(true); }
  }
  // applies an edit from the context menu / picker locally, without waiting for the XML
  function onEdited(m) {
    const idx = (pids) => (pids || []).filter((t) => PIDX.has(t)).map((t) => PIDX.get(t));
    const skippedNote = m.skipped && m.skipped.length
      ? ' ' + m.skipped.length + ' iCloud ' + (m.skipped.length === 1 ? 'song isn’t' : 'songs aren’t') + ' downloaded and ' + (m.skipped.length === 1 ? 'was' : 'were') + ' skipped. Download in iTunes first, then add again.' : '';
    if (m.cmd === 'add_to') {
      const p = PLBY[m.playlist];
      if (p) p.items = p.items.concat(idx(m.added));
      toast((m.added.length ? 'Added ' + m.added.length + (m.added.length === 1 ? ' song' : ' songs') + ' to “' + m.name + '”.' : 'Nothing added to “' + m.name + '”.') + skippedNote);
    } else if (m.cmd === 'remove_from') {
      const p = PLBY[m.playlist];
      if (p) { const gone = new Set(idx(m.removed)); p.items = p.items.filter((i) => !gone.has(i)); }
      toast('Removed ' + m.removed.length + (m.removed.length === 1 ? ' song' : ' songs') + ' from “' + m.name + '”.');
    } else if (m.cmd === 'new_playlist') {
      if (!PLBY[m.playlist]) PL.push({ pid: m.playlist, name: m.name, parent: '', kind: 0, smart: false, folder: false, items: idx(m.added) });
      rebuildPLBY();
      toast('Created “' + m.name + '” with ' + m.added.length + (m.added.length === 1 ? ' song.' : ' songs.') + skippedNote);
      renderSidebar();
    }
    cache.key = null;
    const v = PLBY[S.view];
    if (v && v.pid === m.playlist) { renderPlHead(); renderBrowser(); relayout(true); }
    else renderPlHead();
  }

  // ---------------------------------------------------------------- column browser
  function renderBrowser() {
    const el = $('browser');
    const on = vp().browser;
    el.hidden = !on;
    $('optBrowser').setAttribute('aria-pressed', String(on));
    $('optGroup').setAttribute('aria-pressed', String(vp().group));
    if (!on) return;
    const base = baseList();
    const genres = new Set(), artists = new Set(), albums = new Set();
    for (const i of base) {
      const t = T[i]; const a = t[C.albumArtist] || t[C.artist];
      if (t[C.genre]) genres.add(t[C.genre]);
      if (S.genre !== null && t[C.genre] !== S.genre) continue;
      if (a) artists.add(a);
      if (S.artist !== null && a !== S.artist) continue;
      if (t[C.album]) albums.add(t[C.album]);
    }
    const col = (title, set, key) => {
      const vals = [...set].sort(coll.compare);
      let h = `<div class="col"><div class="colhead">${title}</div><div class="colitems" data-col="${key}">`;
      h += `<button class="citem" data-v="" aria-pressed="${S[key] === null}">All (${vals.length.toLocaleString()} ${title})</button>`;
      for (const v of vals) h += `<button class="citem" data-v="${esc(v)}" aria-pressed="${S[key] === v}">${esc(v)}</button>`;
      return h + '</div></div>';
    };
    el.innerHTML = col('Genres', genres, 'genre') + col('Artists', artists, 'artist') + col('Albums', albums, 'album');
    el.querySelectorAll('.citem[aria-pressed="true"]').forEach((b) => b.scrollIntoView({ block: 'nearest' }));
  }

  // ---------------------------------------------------------------- sidebar
  function sideItem(p, depth, pinned) {
    const open = !!prefs.open[p.pid];
    const { stars, label } = splitStars(p.name);
    const d = p.folder ? ICON.folder : (p.smart ? ICON.gear : ICON.list);
    let st = '';
    for (let n = 0; n < stars; n++) st += glyph('star', 11, true, '#f5c242');
    return `<button class="sitem${p.folder ? ' folder' : ''}${open && !pinned ? ' open' : ''}" data-view="${p.pid}" style="padding-left:${6 + depth * 18}px"` +
      `${S.view === p.pid ? ' aria-current="page"' : ''}${p.folder && !pinned ? ` aria-expanded="${open}"` : ''} title="${esc(p.name)}">` +
      `<svg class="chev" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" data-toggle="${p.folder && !pinned ? p.pid : ''}"><polygon points="8,4 18,12 8,20"/></svg>` +
      `<span class="ico">${svgPath(d, 14)}</span>${st ? `<span class="stars">${st}</span>` : ''}<span class="label">${esc(label)}</span>` +
      '</button>';
  }
  function renderSidebar() {
    const lib = [['library', 'Songs', ICON.songs], ['downloaded', 'Downloaded', ICON.dl], ['favorites', 'Loved', ICON.heart]];
    let h = '<div class="sec">Library</div><div class="side-list">';
    for (const [v, label, d] of lib) {
      if (v !== 'library' && !special(v)) continue;
      h += `<button class="sitem lib" data-view="${v}"${S.view === v ? ' aria-current="page"' : ''}><span class="ico">${v === 'favorites' ? glyph('heart', 12, true) : svgPath(d, 14)}</span><span class="label">${label}</span>` +
        '</button>';
    }
    h += '</div>';
    // Pinned and Music Playlists fold away (click the heading); Library always stays open
    const secHead = (id, label) => {
      const open = !prefs.secs[id];
      return `<button class="sec sec-toggle" data-sec="${id}" aria-expanded="${open}">` +
        `<svg class="chev" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><polygon points="8,4 18,12 8,20"/></svg>${label}</button>`;
    };
    const pins = PINNED.map((pid) => PLBY[pid]).filter(Boolean);
    if (pins.length) {
      h += secHead('pinned', 'Pinned');
      if (!prefs.secs.pinned) {
        h += '<div class="side-list">';
        for (const p of pins) h += sideItem(p, 0, true);
        h += '</div>';
      }
    }
    // Apple Music playlists: chosen by hand (right-click > Move to Apple Music Playlists), sorted by name like iTunes
    const apple = APPLE.map((pid) => PLBY[pid]).filter((p) => p && !p.folder)
      .sort((a, b) => a.name.trim().localeCompare(b.name.trim(), undefined, { sensitivity: 'base' }));
    if (apple.length) {
      h += secHead('apple', 'Apple Music Playlists');
      if (!prefs.secs.apple) {
        h += '<div class="side-list">';
        for (const p of apple) h += sideItem(p, 0, true);
        h += '</div>';
      }
    }
    h += secHead('playlists', 'Music Playlists');
    if (prefs.secs.playlists) { $('sidebar').innerHTML = h; return; }
    h += '<div class="side-list">';
    const kids = new Map();
    const appleSet = new Set(APPLE);
    const user = PL.filter((p) => p.kind === 0 && !appleSet.has(p.pid));
    for (const p of user) { const k = p.parent && PLBY[p.parent] ? p.parent : ''; if (!kids.has(k)) kids.set(k, []); kids.get(k).push(p); }
    const walk = (parent, depth) => {
      for (const p of kids.get(parent) || []) {
        h += sideItem(p, depth, false);
        if (p.folder && prefs.open[p.pid]) walk(p.pid, depth + 1);
      }
    };
    walk('', 0);
    $('sidebar').innerHTML = h + '</div>';
  }

  // ---------------------------------------------------------------- playlist header
  function renderPlHead() {
    const p = PLBY[S.view];
    const sp = S.view === 'downloaded' || S.view === 'favorites';
    $('plhead').hidden = !(p || sp);
    if (!(p || sp)) return;
    const { stars, label } = splitStars(viewTitle());
    $('pltitle').textContent = label;
    let st = '';
    for (let n = 0; n < stars; n++) st += glyph('star', 24, true, '#f5c242');
    $('plstars').innerHTML = st;
    const items = baseList();
    const ms = items.reduce((a, i) => a + (T[i][C.time] || 0), 0);
    $('plmeta').textContent = items.length.toLocaleString() + (items.length === 1 ? ' song' : ' songs') + ' • ' + fmtDur(ms) + (p && p.smart ? ' • Smart Playlist' : p && p.folder ? ' • Folder' : '');
    const art = items.map((i) => T[i][C.art]).find(Boolean);
    const pa = $('plart');
    pa.style.backgroundImage = art ? `url('${artUrl(art)}')` : '';
    pa.firstElementChild.style.display = art ? 'none' : '';
    const canPlay = !!(p || S.view === 'downloaded');
    $('plPlay').hidden = !canPlay; $('plShuffle').hidden = !canPlay;
    $('plPin').hidden = !p;
    if (p) {
      const on = PINNED.includes(p.pid);
      $('plPin').setAttribute('aria-pressed', String(on));
      $('plPin').title = on ? 'Unpin from the sidebar' : 'Pin to the top of the sidebar';
    }
  }

  // ---------------------------------------------------------------- navigation
  function go(view, fromHistory) {
    if (view === S.view && !fromHistory) return;
    if (!fromHistory) { S.hist.push(S.view); S.fut = []; }
    S.view = view; S.genre = S.artist = S.album = null; S.sel = -1; S.multi.clear();
    prefs.view = view; savePrefs();
    // make sure the folder chain is open so the selection is visible
    let p = PLBY[view];
    while (p && p.parent && PLBY[p.parent]) { prefs.open[p.parent] = true; p = PLBY[p.parent]; }
    $('back').disabled = !S.hist.length; $('fwd').disabled = !S.fut.length;
    renderSidebar(); renderPlHead(); renderBrowser(); relayout(false);
    const cur = $('sidebar').querySelector('.side-list:last-child [aria-current="page"]') || $('sidebar').querySelector('[aria-current="page"]');
    if (cur) cur.scrollIntoView({ block: 'nearest' });
  }

  // ---------------------------------------------------------------- now playing
  function matchNow() {
    const idx = S.player.pid && PIDX.has(S.player.pid) ? PIDX.get(S.player.pid) : -1;
    if (idx !== S.nowIdx) { S.nowIdx = idx; redraw(); }
  }

  // Ctrl+L / click on the LCD: scroll the list to the playing song and select it (like iTunes).
  function goToNow() {
    if (!S.player.connected) { reconnect(); return; }
    const i = S.nowIdx;
    if (i < 0) { toast(S.player.title ? 'The playing song isn’t in your music library.' : 'Nothing is playing.'); return; }
    if (!visible().includes(i)) {
      if (S.q || S.genre !== null || S.artist !== null || S.album !== null) {
        S.q = ''; $('q').value = ''; S.genre = S.artist = S.album = null;
        renderBrowser(); relayout(true);
      }
      if (!visible().includes(i)) {
        const pl = S.player.playlist;
        go(PLBY[pl] && PLBY[pl].items.includes(i) ? pl : 'library');
      }
    }
    const top = rowTop(i);
    if (top < 0) return;
    const sc = $('scroller');
    sc.scrollTop = Math.max(0, top - sc.clientHeight / 2 + ROW);
    selectOnly(i);
  }

  // pixel offset of a song's row in the current layout, or -1 if it isn't listed
  function rowTop(i) {
    if (L.grouped) {
      for (const g of L.items) { const n = g.tracks.indexOf(i); if (n >= 0) return g.top + n * ROW; }
      return -1;
    }
    const it = L.items.find((x) => x.i === i);
    return it ? it.top : -1;
  }

  // When the song changes, scroll the list to it if it's off-screen, but only while you're looking
  // at the playlist it plays from (Songs = iTunes' Music playlist). Selection stays as it is.
  function followNow() {
    const pl = S.player.playlist, i = S.nowIdx;
    if (!pl || i < 0) return;
    const dl = special('downloaded');
    const here = S.view === pl || (S.view === 'library' && pl === MUSIC) || (S.view === 'downloaded' && dl && dl.pid === pl);
    if (!here) return;
    const top = rowTop(i);
    if (top < 0) return;
    const sc = $('scroller'), head = $('lhead').offsetHeight, y = $('canvas').offsetTop + top;
    if (y >= sc.scrollTop + head && y + ROW <= sc.scrollTop + sc.clientHeight) return;   // already visible
    sc.scrollTop = Math.max(0, top - sc.clientHeight / 2 + ROW);
  }

  const curPos = () => {
    const st = S.player;
    const p = S.pos + (st.playing ? (performance.now() - S.posAt) / 1000 : 0);
    return st.dur ? Math.min(p, st.dur) : p;
  };
  // The local clock drives the bar; a sync only snaps it on real drift (seek, song change, pause).
  // 'pos' messages come on iTunes' 1-second tick edge and are accurate; positions inside 'state'
  // messages are random samples of that tick, up to ~1 s off.
  function syncPos(p, playing, tolerance) {
    const was = !!S.player.playing;
    S.player.playing = playing;
    if (!playing || !was || Math.abs(p - curPos()) > tolerance) { S.pos = p; S.posAt = performance.now(); }
  }

  let lastThumb = null, lastKey = null;
  function renderPlayer() {
    const st = S.player;
    $('app').classList.toggle('disconnected', !st.connected);
    const playing = !!st.playing;
    // SVG elements have no .hidden property: set the attribute itself
    $('icoPlay').toggleAttribute('hidden', playing); $('icoPause').toggleAttribute('hidden', !playing);
    $('play').setAttribute('aria-label', playing ? 'Pause' : 'Play');
    $('shuffle').classList.toggle('on', !!st.shuffle); $('shuffle').setAttribute('aria-pressed', String(!!st.shuffle));
    const rep = st.repeat || 'off';
    $('repeat').classList.toggle('on', rep !== 'off'); $('repeat').setAttribute('aria-pressed', String(rep !== 'off'));
    $('repeatOne').hidden = rep !== 'one';
    $('repeat').classList.toggle('one', rep === 'one');
    $('repeat').title = rep === 'one' ? 'Repeat one' : rep === 'all' ? 'Repeat all' : 'Repeat off';
    const title = st.title || '';
    if (!st.connected) {
      $('lcdTitle').textContent = st.restarting ? 'Restarting iTunes…' : st.connecting ? 'Starting iTunes…' : 'iTunes isn’t running';
      $('lcdSub').textContent = st.connecting ? 'This can take a few seconds' : (st.error || 'Click here to start iTunes');
    } else if (!title) {
      $('lcdTitle').textContent = 'iTunes Black Edition'; $('lcdSub').textContent = 'iTunes ' + (st.version || '');
    } else {
      $('lcdTitle').textContent = title;
      $('lcdSub').textContent = (st.artist || '') + (st.album ? ' — ' + st.album : '');
    }
    $('lcdGo').title = st.connected ? 'Show in list (Ctrl+L)' : 'Start iTunes';
    $('setRestart').disabled = !!st.restarting;
    const art = $('lcdArt');
    if (st.thumb && st.thumb !== lastThumb) {
      lastThumb = st.thumb; art.style.backgroundImage = `url('${BASE}/now?k=${st.thumb}')`; art.textContent = '';
    } else if (!st.thumb && title && lastThumb !== 'lib:' + S.nowIdx) {
      const a = S.nowIdx >= 0 ? T[S.nowIdx][C.art] : '';
      lastThumb = 'lib:' + S.nowIdx;
      art.style.backgroundImage = a ? `url('${artUrl(a)}')` : '';
      art.textContent = a ? '' : initials(st.album || title);
    } else if (!title) { lastThumb = null; art.style.backgroundImage = ''; art.textContent = ''; }
    const vol = $('vol');
    if (st.volume === null || st.volume === undefined) { vol.disabled = true; }
    else if (!volDragging) { vol.disabled = false; vol.value = st.volume; vol.style.setProperty('--v', st.volume + '%'); }
    const key = st.pid || '';
    if (key !== lastKey) { lastKey = key; document.title = title ? title + ' – ' + (st.artist || '') : 'iTunes Black Edition'; }
  }

  // position display, every frame (cheap: only touches the DOM when the text changes)
  let shownPos = null;
  function frame() {
    const st = S.player, dur = st.dur || 0;
    const p = seekDrag ? seekDrag.frac * dur : curPos();
    const txt = fmtSec(p) + '|' + fmtSec(dur - p);
    $('progFill').style.width = dur ? (p / dur * 100).toFixed(3) + '%' : '0';
    if (txt !== shownPos) { shownPos = txt; $('tPos').textContent = fmtSec(p); $('tRem').textContent = '-' + fmtSec(dur - p); }
    requestAnimationFrame(frame);
  }

  // ---------------------------------------------------------------- toast
  let toastTimer = 0;
  function toast(msg) {
    const t = $('toast'); t.textContent = msg; t.classList.add('show');
    clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 3200);
  }

  // ---------------------------------------------------------------- loading
  async function loadLibrary() {
    for (let attempt = 0; ; attempt++) {
      const r = await fetch(BASE + '/api/library', { cache: 'no-store' }).catch(() => null);
      if (r && r.ok) {
        const data = await r.json();
        C = {}; data.cols.forEach((c, n) => { C[c] = n; });
        T = data.tracks; PL = data.playlists; LIB = data.library; version = data.version; MUSIC = data.music;
        PLBY = {}; for (const p of PL) if (p.kind === 0) PLBY[p.pid] = p;
        PIDX = new Map(); T.forEach((t, i) => PIDX.set(t[C.pid], i));
        cache.key = null;
        if (S.view !== 'library' && !PLBY[S.view] && !special(S.view)) S.view = 'library';
        // keep the selection across reloads (by pid: indices may shift)
        $('loading').hidden = true;
        return;
      }
      $('loading').textContent = attempt > 20 ? 'Still waiting for the iTunes Library XML… (iTunes > Preferences > Advanced > “Share iTunes Library XML”)' : 'Reading your iTunes library…';
      await new Promise((res) => setTimeout(res, 400));
    }
  }

  async function reloadLibrary() {
    const sc = $('scroller').scrollTop;
    const selPids = [...S.multi].map((i) => T[i][C.pid]);
    const curPid = S.sel >= 0 ? T[S.sel][C.pid] : null;
    await loadLibrary();
    S.multi = new Set(selPids.filter((p) => PIDX.has(p)).map((p) => PIDX.get(p)));
    S.sel = curPid && PIDX.has(curPid) ? PIDX.get(curPid) : -1;
    S.nowIdx = -2;
    renderSidebar(); renderPlHead(); renderBrowser(); relayout(true);
    $('scroller').scrollTop = sc;
    matchNow(); renderPlayer();
    if (UN.open) unRender();
  }

  // ---------------------------------------------------------------- messages from Python
  window.mini = {
    push(msg) {
      switch (msg.type) {
        case 'state': {
          const prevPl = S.player.playlist, prevPid = S.player.pid;
          const st = msg.state || {};
          const p = st.pos || 0;
          S.player = Object.assign({}, st, { playing: S.player.playing });
          syncPos(p, !!st.playing, prevPid !== st.pid ? 0 : 1.5);
          if (!st.connected) S.player.playing = false;
          matchNow(); renderPlayer();
          if (prevPl !== st.playlist) renderSidebar();
          if (prevPid !== st.pid) { unOnSong(prevPid); lyOnSong(); if (st.pid) followNow(); }
          break;
        }
        case 'pos': syncPos(msg.pos, msg.playing, 0.25); renderPlayer(); break;
        case 'library': if (msg.version !== version) reloadLibrary(); break;
        case 'lyrics': lyOnLyrics(msg); break;
        case 'eq': eqRender(msg); break;
        case 'done': onEdited(msg); break;
        case 'error': toast('iTunes: ' + msg.msg); break;
        case 'sync_playlists': applyPlaylists(msg.playlists); break;
        case 'sync_progress': SY.msg = 'Syncing “' + splitStars(msg.name).label + '” from iTunes… ' + msg.done.toLocaleString() + ' of ' + msg.total.toLocaleString(); renderStatus(); break;
        case 'sync_playlist': setMembers(msg.playlist, msg.tracks); break;
        case 'sync_done':
          SY.busy = false; SY.msg = ''; $('optSync').classList.remove('busy'); renderStatus();
          toast(msg.ok ? 'Synced with iTunes.' : 'Sync failed: ' + msg.msg);
          break;
      }
    },
  };

  function reconnect() {
    S.player = { connected: false, connecting: true }; renderPlayer();
    if (api()) api().connect();
  }

  // ---------------------------------------------------------------- transport
  $('play').onclick = () => { if (!S.player.connected) { reconnect(); return; } send('playpause'); };
  $('next').onclick = () => send('next');
  $('prev').onclick = () => send('prev');
  $('shuffle').onclick = () => send('shuffle');
  $('repeat').onclick = () => send('repeat');
  $('upnext').onclick = () => { lyToggle(false); unToggle(); };
  $('lyricsBtn').onclick = () => { unToggle(false); lyToggle(); };
  $('lcdGo').onclick = () => goToNow();
  let volDragging = false, volTimer = 0;
  const vol = $('vol');
  vol.addEventListener('input', () => {
    volDragging = true; vol.style.setProperty('--v', vol.value + '%');
    clearTimeout(volTimer); volTimer = setTimeout(() => send('volume', Number(vol.value)), 40);
  });
  vol.addEventListener('change', () => { send('volume', Number(vol.value)); setTimeout(() => { volDragging = false; }, 600); });
  vol.addEventListener('wheel', (e) => {
    e.preventDefault();
    const v = Math.max(0, Math.min(100, Number(vol.value) + (e.deltaY < 0 ? 5 : -5)));
    vol.value = v; vol.style.setProperty('--v', v + '%'); send('volume', v);
  }, { passive: false });

  // seeking: click or drag the progress bar (iTunes can, Apple Music couldn't)
  let seekDrag = null;
  const prog = $('prog');
  const fracAt = (e) => { const r = prog.getBoundingClientRect(); return Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)); };
  prog.addEventListener('pointerdown', (e) => {
    if (!S.player.dur || e.button !== 0) return;
    seekDrag = { frac: fracAt(e) }; prog.setPointerCapture(e.pointerId); prog.classList.add('drag');
  });
  prog.addEventListener('pointermove', (e) => { if (seekDrag) seekDrag.frac = fracAt(e); });
  const endSeek = () => {
    if (!seekDrag) return;
    seekTo(seekDrag.frac * S.player.dur);
    seekDrag = null; prog.classList.remove('drag');
  };
  prog.addEventListener('pointerup', endSeek);
  prog.addEventListener('pointercancel', () => { seekDrag = null; prog.classList.remove('drag'); });
  function seekTo(sec) {
    const dur = S.player.dur || 0;
    if (!dur) return;
    sec = Math.max(0, Math.min(dur - 0.5, sec));
    S.pos = sec; S.posAt = performance.now();
    send('seek', sec);
  }

  $('plPlay').onclick = () => { send('play_playlist', { pid: contextPid(), shuffle: false }); };
  $('plShuffle').onclick = () => { send('play_playlist', { pid: contextPid(), shuffle: true }); };
  $('plPin').onclick = () => togglePin(S.view);

  function toggleApple(pid) {
    if (!PLBY[pid]) return;
    APPLE = APPLE.includes(pid) ? APPLE.filter((p) => p !== pid) : APPLE.concat(pid);
    if (api()) api().set_setting('apple', APPLE);
    renderSidebar();
  }
  function togglePin(pid) {
    if (!PLBY[pid]) return;
    PINNED = PINNED.includes(pid) ? PINNED.filter((p) => p !== pid) : PINNED.concat(pid);
    if (api()) api().set_setting('pinned', PINNED);
    renderSidebar(); renderPlHead();
  }

  // Top-bar tabs that shuffle a playlist, before Random Radio. Added from a playlist's right-click menu
  // in the sidebar; renamed, moved and removed from the tab's own right-click menu. Saved in settings
  // (config.json "quick_tabs" only fills them in on the first start).
  function renderQuickTabs() {
    const bar = $('tabs');
    bar.querySelectorAll('.tab.quick.cfg').forEach((b) => b.remove());
    const radio = bar.querySelector('[data-quick="all"]');
    QUICK.forEach((t, i) => {
      if (!t || !t.label || !t.playlist) return;
      const b = document.createElement('button');
      b.className = 'tab quick cfg'; b.dataset.quick = 'tab'; b.dataset.qi = String(i);
      b.title = 'Shuffle ' + t.playlist + ' (right-click to rename, move or remove)'; b.textContent = String(t.label);
      bar.insertBefore(b, radio);
    });
  }
  function saveQuick() {
    if (api()) api().set_setting('quickTabs', QUICK);
    renderQuickTabs();
  }
  // the tab's playlist: by persistent ID, else by name (ignoring a ⭐ prefix), so renamed playlists and
  // tabs from config.json both work
  function quickPlaylist(t) {
    if (t.pid && PLBY[t.pid] && !PLBY[t.pid].folder) return PLBY[t.pid];
    const name = lower(splitStars(t.playlist).label);
    return PL.find((x) => !x.folder && lower(splitStars(x.name).label) === name) || null;
  }
  const quickIndex = (pid) => QUICK.findIndex((t) => { const p = quickPlaylist(t); return !!p && p.pid === pid; });
  function toggleQuick(pid) {
    const p = PLBY[pid]; if (!p || p.folder) return;
    const i = quickIndex(pid);
    if (i >= 0) { const [t] = QUICK.splice(i, 1); toast('Removed “' + t.label + '” from the top bar.'); }
    else {
      if (QUICK.length >= 12) { toast('The top bar is full (12 tabs).'); return; }
      const label = splitStars(p.name).label.trim().slice(0, 40) || p.name;
      QUICK.push({ label, playlist: p.name, pid });
      toast('Added “' + label + '” to the top bar. Right-click it to rename or move it.');
    }
    saveQuick();
  }
  function shuffleQuick(t) {
    const p = quickPlaylist(t);
    if (!p) { toast('No playlist called “' + t.playlist + '” in your library.'); return; }
    send('play_playlist', { pid: p.pid, shuffle: true });
    toast('Shuffling “' + splitStars(p.name).label + '”.');
  }

  $('tabs').addEventListener('click', (e) => {
    const b = e.target.closest('.tab'); if (!b) return;
    const q = b.dataset.quick;
    if (!q) { go('library'); return; }
    if (q === 'all') { send('shuffle_all'); toast('Random Radio: shuffling your whole library.'); return; }
    const t = QUICK[Number(b.dataset.qi)];
    if (t) shuffleQuick(t);
  });
  $('tabs').addEventListener('contextmenu', (e) => {
    e.preventDefault();
    const b = e.target.closest('.tab.quick.cfg');
    const i = b ? Number(b.dataset.qi) : -1, t = QUICK[i];
    if (!t) {
      openMenu(e.clientX, e.clientY, [{ label: 'Right-click a playlist in the sidebar to add a tab here', disabled: true }]);
      return;
    }
    const p = quickPlaylist(t);
    const move = (d) => { QUICK.splice(i + d, 0, QUICK.splice(i, 1)[0]); saveQuick(); };
    openMenu(e.clientX, e.clientY, [
      { label: 'Shuffle', act: () => shuffleQuick(t), disabled: !p },
      { label: 'Show Playlist', act: () => go(p.pid), disabled: !p },
      '-',
      { html: '<span class="m-label">Name</span><input type="text" class="m-input" maxlength="40" spellcheck="false">',
        wire: (d) => {
          const inp = d.querySelector('input');
          inp.value = t.label;
          const commit = () => {
            const v = inp.value.trim();
            if (v && v !== t.label) { t.label = v; saveQuick(); }
          };
          inp.addEventListener('keydown', (ev) => {
            if (ev.key === 'Enter') { ev.preventDefault(); commit(); closeMenu(); }
            else if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); closeMenu(); }
          });
          inp.addEventListener('change', commit);
          setTimeout(() => { inp.focus(); inp.select(); }, 0);
        } },
      '-',
      { label: 'Move Left', act: () => move(-1), disabled: i === 0 },
      { label: 'Move Right', act: () => move(1), disabled: i === QUICK.length - 1 },
      { label: 'Remove from Top Bar', act: () => { QUICK.splice(i, 1); saveQuick(); } },
    ]);
  });
  $('back').onclick = () => { if (!S.hist.length) return; S.fut.push(S.view); go(S.hist.pop(), true); };
  $('fwd').onclick = () => { if (!S.fut.length) return; S.hist.push(S.view); go(S.fut.pop(), true); };
  // mouse side buttons (3 = back, 4 = forward), like in iTunes; keep WebView2 from handling them itself
  for (const ev of ['mousedown', 'auxclick']) document.addEventListener(ev, (e) => { if (e.button === 3 || e.button === 4) e.preventDefault(); });
  document.addEventListener('mouseup', (e) => {
    if (e.button !== 3 && e.button !== 4) return;
    e.preventDefault();
    $(e.button === 3 ? 'back' : 'fwd').click();
  });
  $('optBrowser').onclick = () => { vp().browser = !vp().browser; savePrefs(); renderBrowser(); };
  $('optGroup').onclick = () => { vp().group = !vp().group; savePrefs(); $('optGroup').setAttribute('aria-pressed', String(vp().group)); relayout(false); };
  $('optSync').onclick = () => syncNow();

  $('sidebar').addEventListener('click', (e) => {
    const sec = e.target.closest('.sec-toggle');
    if (sec) { prefs.secs[sec.dataset.sec] = !prefs.secs[sec.dataset.sec]; savePrefs(); renderSidebar(); return; }
    const b = e.target.closest('.sitem'); if (!b) return;
    const pid = b.dataset.view;
    const p = PLBY[pid];
    if (p && p.folder && (e.target.closest('[data-toggle]:not([data-toggle=""])') || S.view === pid) && b.hasAttribute('aria-expanded')) {
      prefs.open[pid] = !prefs.open[pid]; savePrefs(); renderSidebar(); return;
    }
    go(pid);
  });
  $('sidebar').addEventListener('dblclick', (e) => {
    const b = e.target.closest('.sitem'); if (!b) return;
    const v = b.dataset.view, p = PLBY[v];
    if (p && p.folder) return;
    if (p || v === 'downloaded' || v === 'library') send('play_playlist', { pid: p ? v : v === 'downloaded' ? special('downloaded').pid : null });
  });
  $('sidebar').addEventListener('contextmenu', (e) => {
    const b = e.target.closest('.sitem'); if (!b) return;
    e.preventDefault();
    const v = b.dataset.view, p = PLBY[v];
    const pid = p ? v : v === 'downloaded' ? special('downloaded').pid : v === 'library' ? null : undefined;
    const items = [];
    if (pid !== undefined) {
      items.push({ label: 'Play', act: () => send('play_playlist', { pid, shuffle: false }) });
      items.push({ label: 'Shuffle', act: () => send('play_playlist', { pid, shuffle: true }) });
    }
    if (p) {
      items.push('-');
      items.push({ label: PINNED.includes(v) ? 'Unpin' : 'Pin to Top', act: () => togglePin(v) });
      if (!p.folder) items.push({ label: quickIndex(v) >= 0 ? 'Remove from Top Bar' : 'Add to Top Bar', act: () => toggleQuick(v) });
      if (!p.folder) items.push({ label: APPLE.includes(v) ? 'Move to Music Playlists' : 'Move to Apple Music Playlists', act: () => toggleApple(v) });
    }
    if (items.length) openMenu(e.clientX, e.clientY, items);
  });

  $('browser').addEventListener('click', (e) => {
    const b = e.target.closest('.citem'); if (!b) return;
    const key = b.parentElement.dataset.col;
    const v = b.dataset.v === '' ? null : b.dataset.v;
    S[key] = v;
    if (key === 'genre') { S.artist = null; S.album = null; }
    if (key === 'artist') S.album = null;
    renderBrowser(); relayout(false);
  });

  $('lhead').addEventListener('click', (e) => {
    const b = e.target.closest('[data-sort]'); if (!b) return;
    const key = b.dataset.sort;
    const cur = sortState();
    const dir = cur.key === key ? -cur.dir : (DESC_FIRST.has(key) ? -1 : 1);
    vp().sort = { key, dir }; savePrefs();
    relayout(false);
  });

  let rafPending = false;
  $('scroller').addEventListener('scroll', () => {
    if (rafPending) return; rafPending = true;
    requestAnimationFrame(() => { rafPending = false; renderRows(false); });
  }, { passive: true });
  window.addEventListener('resize', () => renderRows(true));

  // ---------------------------------------------------------------- selection
  // ↑/↓ (and Home/End, Page Up/Down) move the song selection, like in iTunes
  function listOrder() {
    const order = [];
    if (L.grouped) {
      for (const g of L.items) g.tracks.forEach((i, n) => order.push([i, g.top + n * ROW]));
    } else {
      for (const it of L.items) order.push([it.i, it.top]);
    }
    return order;
  }
  function selectOnly(i) { S.sel = i; S.anchor = i; S.multi = new Set(i >= 0 ? [i] : []); redraw(); renderStatus(); }
  function selectClick(i, e) {
    if (e.shiftKey && S.anchor !== undefined && S.anchor >= 0) {
      const order = listOrder().map(([x]) => x);
      const a = order.indexOf(S.anchor), b = order.indexOf(i);
      if (a >= 0 && b >= 0) {
        if (!e.ctrlKey) S.multi.clear();
        for (let n = Math.min(a, b); n <= Math.max(a, b); n++) S.multi.add(order[n]);
      }
      S.sel = i;
    } else if (e.ctrlKey) {
      if (S.multi.has(i)) S.multi.delete(i); else S.multi.add(i);
      S.sel = i; S.anchor = i;
    } else { selectOnly(i); return; }
    redraw(); renderStatus();
  }
  const selection = () => (S.multi.size ? [...S.multi] : (S.sel >= 0 ? [S.sel] : []));

  const canvas = $('canvas');
  canvas.addEventListener('click', (e) => {
    const r = e.target.closest('.row'); if (!r) return;
    const i = Number(r.dataset.i), t = performance.now();
    const star = e.target.closest('.rating [data-n]');
    if (star) {
      const n = Number(star.dataset.n), cur = Math.round((T[i][C.rating] || 0) / 20);
      const targets = S.multi.has(i) && S.multi.size > 1 ? [...S.multi] : [i];
      rate(targets, n === cur && !T[i][C.computed] ? 0 : n);
      return;
    }
    // Double-click is detected here: selecting re-renders the rows, and the browser fires no
    // dblclick when the clicked element was replaced between the two clicks.
    if (!e.shiftKey && !e.ctrlKey && i === lastClick.i && t - lastClick.t < 500) { lastClick.t = -Infinity; playTrack(i); return; }
    lastClick = { i, t };
    selectClick(i, e);
  });
  let lastClick = { i: -1, t: -Infinity };
  canvas.addEventListener('mouseover', (e) => {
    const star = e.target.closest('.rating [data-n]');
    canvas.querySelectorAll('.rating.hov').forEach((el) => { if (!star || el !== star.parentNode) { el.classList.remove('hov'); el.querySelectorAll('.h').forEach((s) => s.classList.remove('h')); } });
    if (!star) return;
    const n = Number(star.dataset.n);
    star.parentNode.classList.add('hov');
    [...star.parentNode.children].forEach((c, j) => c.classList.toggle('h', j < n));
  });

  function playTrack(i) {
    send('play_track', { track: T[i][C.pid], playlist: contextPid() });
  }

  function rate(indices, stars) {
    const val = stars * 20;
    for (const i of indices) { T[i][C.rating] = val; T[i][C.computed] = 0; }   // optimistic; the XML reload confirms
    send('rate', { tracks: indices.map((i) => T[i][C.pid]), rating: val });
    cache.key = null; redraw();
    if (indices.length > 1) toast('Rated ' + indices.length + ' songs ' + (stars ? stars + ' ★' : 'none') + '.');
  }

  // ---------------------------------------------------------------- context menu
  function openMenu(x, y, items) {
    const m = $('menu');
    m.innerHTML = '';
    for (const it of items) {
      if (it === '-') { m.insertAdjacentHTML('beforeend', '<hr>'); continue; }
      if (it.html) { const d = document.createElement('div'); d.className = 'm-custom'; d.innerHTML = it.html; if (it.wire) it.wire(d); m.appendChild(d); continue; }
      const b = document.createElement('button');
      b.className = 'm-item'; b.textContent = it.label; b.disabled = !!it.disabled;
      if (it.hint) b.insertAdjacentHTML('beforeend', `<span class="m-hint">${esc(it.hint)}</span>`);
      b.onclick = () => { closeMenu(); it.act(); };
      m.appendChild(b);
    }
    m.hidden = false;
    const r = m.getBoundingClientRect();
    m.style.left = Math.max(4, Math.min(x, innerWidth - r.width - 4)) + 'px';
    m.style.top = Math.max(4, Math.min(y, innerHeight - r.height - 4)) + 'px';
  }
  const closeMenu = () => { $('menu').hidden = true; };
  document.addEventListener('mousedown', (e) => { if (!e.target.closest('#menu')) closeMenu(); });
  window.addEventListener('blur', closeMenu);

  canvas.addEventListener('contextmenu', (e) => {
    const r = e.target.closest('.row'); if (!r) return;
    e.preventDefault();
    const i = Number(r.dataset.i);
    if (!S.multi.has(i)) selectOnly(i);
    const sel = selection();
    const n = sel.length, one = n === 1 ? T[sel[0]] : null;
    const cur = PLBY[S.view];
    const cr = one && !one[C.computed] ? Math.round((one[C.rating] || 0) / 20) : one ? 0 : -1;
    let starHtml = '<span class="m-label">Rating</span><span class="m-stars">';
    for (let k = 1; k <= 5; k++) starHtml += `<button data-k="${k}" class="${k <= cr ? 'f' : ''}" aria-label="${k} stars">${glyph('star', 14, k <= cr)}</button>`;
    starHtml += '</span><button class="m-clear" data-k="0">None</button>';
    const items = [
      { label: n > 1 ? 'Play First Selected' : 'Play', hint: 'Enter', act: () => playTrack(sel[0]) },
      '-',
      { html: starHtml, wire: (d) => d.querySelectorAll('[data-k]').forEach((b) => { b.onclick = () => { closeMenu(); rate(sel, Number(b.dataset.k)); }; }) },
      '-',
      { label: 'Add to Playlist…', act: () => openPicker(sel) },
    ];
    if (editable(cur)) items.push({ label: 'Remove from “' + splitStars(cur.name).label + '”', act: () => removeFromPlaylist(sel) });
    items.push('-');
    if (one) {
      items.push({ label: 'Show in iTunes', disabled: !one[C.local], hint: one[C.local] ? '' : 'iCloud song', act: () => send('reveal', { track: one[C.pid] }) });
      items.push({ label: 'Show in Windows Explorer', disabled: !one[C.local], act: () => api() && api().show_in_explorer(one[C.pid]).then((res) => { if (!res.ok) toast(res.error); }) });
      items.push({ label: 'Lyrics', act: () => { unToggle(false); lyShow(one[C.pid]); } });
      items.push({ label: 'Copy “Artist – Title”', act: () => copyText(one[C.artist] + ' – ' + one[C.name]) });
    } else {
      items.push({ label: 'Copy ' + n + ' as text', act: () => copyText(sel.map((k) => T[k][C.artist] + ' – ' + T[k][C.name]).join('\n')) });
    }
    openMenu(e.clientX, e.clientY, items);
  });
  function copyText(s) {
    navigator.clipboard.writeText(s).then(() => toast('Copied.')).catch(() => toast('Couldn’t copy.'));
  }

  function removeFromPlaylist(sel) {
    const p = PLBY[S.view]; if (!editable(p)) return;
    const gone = new Set(sel);
    send('remove_from', { playlist: p.pid, tracks: sel.map((i) => T[i][C.pid]) });
    p.items = p.items.filter((i) => !gone.has(i));          // optimistic; the XML reload confirms
    S.multi.clear(); S.sel = -1; cache.key = null;
    renderPlHead(); renderBrowser(); relayout(true);
  }

  // ---------------------------------------------------------------- add to playlist picker
  let pickSel = [];
  function playlistPath(p) {
    const parts = []; let q = PLBY[p.parent];
    while (q) { parts.unshift(splitStars(q.name).label); q = PLBY[q.parent]; }
    return parts.join(' › ');
  }
  function openPicker(sel) {
    pickSel = sel;
    $('pickTitle').textContent = 'Add ' + (sel.length === 1 ? '“' + T[sel[0]][C.name] + '”' : sel.length + ' songs') + ' to';
    const cloud = sel.filter((i) => !T[i][C.local]).length;
    $('pickNote').hidden = !cloud;
    $('pickNote').textContent = (cloud === sel.length
      ? (sel.length === 1 ? 'This iCloud song isn’t downloaded' : 'These iCloud songs aren’t downloaded')
      : cloud + ' of these ' + (cloud === 1 ? 'isn’t downloaded' : 'aren’t downloaded') + ' and will be skipped')
      + ': iTunes only lets other apps add songs that are on this PC. Download ' + (cloud === 1 ? 'it' : 'them')
      + ' in iTunes first (cloud icon), then add ' + (cloud === 1 ? 'it' : 'them') + ' here.';
    $('pickFilter').value = '';
    renderPicker();
    $('picker').hidden = false;
    $('pickFilter').focus();
  }
  function renderPicker() {
    const q = lower($('pickFilter').value.trim());
    const pins = new Set(PINNED);
    const list = PL.filter((p) => editable(p) && (!q || lower(p.name).includes(q)))
      .sort((a, b) => (pins.has(b.pid) - pins.has(a.pid)) || 0);
    let h = '';
    for (const p of list) {
      const path = playlistPath(p);
      h += `<button class="pk-item" data-pid="${p.pid}">${pins.has(p.pid) ? `<span class="ico">${svgPath(ICON.pin, 12)}</span>` : `<span class="ico">${svgPath(ICON.list, 13)}</span>`}` +
        `<span class="pk-name">${esc(p.name)}</span>${path ? `<span class="pk-path">${esc(path)}</span>` : ''}<span class="pk-n">${p.items.length}</span></button>`;
    }
    $('pickList').innerHTML = h || '<div class="un-note">No plain playlist matches. Smart playlists fill themselves.</div>';
  }
  $('pickFilter').addEventListener('input', renderPicker);
  $('pickFilter').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { const b = $('pickList').querySelector('.pk-item'); if (b) b.click(); }
  });
  $('pickList').addEventListener('click', (e) => {
    const b = e.target.closest('.pk-item'); if (!b) return;
    const p = PLBY[b.dataset.pid];
    send('add_to', { playlist: p.pid, tracks: pickSel.map((i) => T[i][C.pid]) });
    $('picker').hidden = true;
  });
  $('pickNew').onclick = () => {
    const name = $('pickFilter').value.trim() || 'New Playlist';
    send('new_playlist', { name, tracks: pickSel.map((i) => T[i][C.pid]) });
    $('picker').hidden = true;
  };
  $('pickCancel').onclick = () => { $('picker').hidden = true; };
  $('picker').addEventListener('mousedown', (e) => { if (e.target === $('picker')) $('picker').hidden = true; });

  // ---------------------------------------------------------------- search + keys
  let qTimer = 0;
  $('q').addEventListener('input', (e) => {
    clearTimeout(qTimer);
    qTimer = setTimeout(() => { S.q = e.target.value; renderBrowser(); relayout(false); }, 120);
  });
  // a focused button would still "click" on Space key-up: swallow that, Space is play/pause
  document.addEventListener('keyup', (e) => {
    if (e.key === ' ' && !e.target.matches('input[type="search"], input[type="text"]')) e.preventDefault();
  });
  document.addEventListener('keydown', (e) => {
    const inField = e.target.matches('input[type="search"], input[type="text"], select');
    if (!$('picker').hidden) { if (e.key === 'Escape') $('picker').hidden = true; return; }
    if (e.key === 'Escape' && !$('menu').hidden) { closeMenu(); return; }
    if (e.key === '/' && !inField) { e.preventDefault(); $('q').focus(); $('q').select(); return; }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') { e.preventDefault(); $('q').focus(); $('q').select(); return; }
    if (e.key === 'Escape' && UN.open && !inField) { unToggle(false); return; }
    if (e.key === 'Escape' && LY.open && !inField) { lyToggle(false); return; }
    if (e.key === 'Escape' && !$('settingsPanel').hidden) { setToggle(false); return; }
    if (e.key === 'Escape' && !$('keysPanel').hidden) { keysToggle(false); return; }
    if (e.key === 'Escape' && inField) { e.target.value = ''; S.q = ''; e.target.blur(); renderBrowser(); relayout(false); return; }
    if (inField) return;
    // Space = play/pause everywhere outside the search box, also when a button has focus
    // (otherwise Space would "click" the last clicked button). Held down: toggle only once.
    if (e.key === ' ') { e.preventDefault(); if (!e.repeat) $('play').click(); }
    else if (e.key === 'Enter' && S.sel >= 0 && !e.target.matches('button')) { e.preventDefault(); playTrack(S.sel); }
    else if (e.ctrlKey && e.key === 'ArrowRight') { e.preventDefault(); send('next'); }
    else if (e.ctrlKey && e.key === 'ArrowLeft') { e.preventDefault(); send('prev'); }
    else if (e.altKey && e.key === 'ArrowLeft') { e.preventDefault(); $('back').click(); }
    else if (e.altKey && e.key === 'ArrowRight') { e.preventDefault(); $('fwd').click(); }
    else if (!e.ctrlKey && !e.altKey && e.key === 'ArrowRight') { e.preventDefault(); seekTo(curPos() + 10); }
    else if (!e.ctrlKey && !e.altKey && e.key === 'ArrowLeft') { e.preventDefault(); seekTo(curPos() - 10); }
    else if (e.ctrlKey && e.key === 'ArrowUp') { e.preventDefault(); send('volume', Math.min(100, (S.player.volume || 0) + 5)); }
    else if (e.ctrlKey && e.key === 'ArrowDown') { e.preventDefault(); send('volume', Math.max(0, (S.player.volume || 0) - 5)); }
    else if (e.key === 'F5') { e.preventDefault(); syncNow(); }
    else if (e.ctrlKey && e.key.toLowerCase() === 'b') { e.preventDefault(); $('optBrowser').click(); }
    else if (e.ctrlKey && e.key.toLowerCase() === 'l') { e.preventDefault(); goToNow(); }
    else if (e.ctrlKey && e.key.toLowerCase() === 'a') { e.preventDefault(); S.multi = new Set(visible()); redraw(); renderStatus(); }
    else if (!e.ctrlKey && !e.altKey && /^[0-5]$/.test(e.key)) {
      const sel = selection();
      if (sel.length) rate(sel, Number(e.key));
      else if (S.player.pid) { send('rate', { tracks: null, rating: Number(e.key) * 20 }); toast('Rated the playing song ' + (e.key === '0' ? 'none' : e.key + ' ★') + '.'); }
    }
    else if (!e.ctrlKey && !e.altKey && ['ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(e.key)) {
      e.preventDefault(); moveSel(e.key, e.shiftKey);
    }
  });

  function moveSel(key, extend) {
    const order = listOrder();
    if (!order.length) return;
    const sc = $('scroller');
    const page = Math.max(1, Math.floor((sc.clientHeight - canvas.offsetTop) / ROW) - 1);
    let n = order.findIndex(([i]) => i === S.sel);
    if (n < 0) n = key === 'ArrowUp' || key === 'End' || key === 'PageUp' ? order.length : -1;
    n = key === 'ArrowDown' ? n + 1 : key === 'ArrowUp' ? n - 1 : key === 'PageDown' ? n + page : key === 'PageUp' ? n - page
      : key === 'Home' ? 0 : order.length - 1;
    n = Math.max(0, Math.min(order.length - 1, n));
    const [i, top] = order[n];
    if (extend) selectClick(i, { shiftKey: true, ctrlKey: false }); else selectOnly(i);
    // keep the row in view (below the sticky column header)
    const y = top + canvas.offsetTop, head = canvas.offsetTop;
    if (y - head < sc.scrollTop) sc.scrollTop = y - head;
    else if (y + ROW > sc.scrollTop + sc.clientHeight) sc.scrollTop = y + ROW - sc.clientHeight;
  }

  // ---------------------------------------------------------------- Up Next panel
  // iTunes doesn't share its Up Next queue over COM. Shown instead, iOS-style: History (from the
  // library's play dates, newest first, scroll up), Now Playing, and what comes next in the
  // playing playlist's order (when shuffle is off).
  const UN = { open: false, scrollToNow: false, session: [] };

  function unRow(i, cls, attrs) {
    const t = T[i];
    const art = t[C.art];
    return `<div class="un-row ${cls}" ${attrs}><div class="un-art"${art ? ` style="background-image:url('${artUrl(art)}')"` : ''}>${art ? '' : esc(initials(t[C.album] || t[C.name]))}</div>` +
      `<div class="un-text"><div class="un-t">${esc(t[C.name])}</div><div class="un-s">${esc(t[C.artist] + (t[C.album] ? ' — ' + t[C.album] : ''))}</div></div>` +
      `<div class="un-time">${t[C.time] ? fmtTime(t[C.time]) : ''}</div></div>`;
  }
  function historyList() {
    // songs played this session first (the XML may lag), then the library's play dates
    const seen = new Set(), out = [];
    for (const i of UN.session) if (i !== S.nowIdx && !seen.has(i)) { seen.add(i); out.push(i); }
    const byDate = LIB.filter((i) => T[i][C.played]).sort((a, b) => T[b][C.played] - T[a][C.played]);
    for (const i of byDate) { if (out.length >= 30) break; if (i !== S.nowIdx && !seen.has(i)) { seen.add(i); out.push(i); } }
    return out.slice(0, 30);
  }
  function nextList() {
    const st = S.player, pl = st.playlist;
    if (!pl || S.nowIdx < 0) return { note: 'Nothing playing.' };
    if (st.shuffle) return { note: 'Shuffle is on: iTunes picks the next song itself.' };
    let items = null;
    if (PLBY[pl]) items = PLBY[pl].items;
    else { const d = special('downloaded'); if (d && d.pid === pl) items = d.items; }
    if (!items) return { note: 'Playing from “' + (st.playlistName || 'Library') + '” in iTunes’ own sort order.' };
    const at = items.indexOf(S.nowIdx);
    if (at < 0) return { note: '' };
    let next = items.slice(at + 1, at + 31);
    if (st.repeat === 'all' && next.length < 30) next = next.concat(items.slice(0, Math.min(at, 30 - next.length)));
    return { items: next, note: next.length ? '' : 'End of the playlist.' };
  }
  function unRender() {
    const list = $('unList');
    let h = '';
    const hist = historyList();
    if (hist.length) {
      h += '<div class="un-sec"><span>History</span></div>';
      for (let n = hist.length - 1; n >= 0; n--) h += unRow(hist[n], 'past', `data-i="${hist[n]}"`);
    }
    if (S.nowIdx >= 0) h += `<div class="un-sec" id="unNowSec"><span>Now Playing</span><span class="un-from">${esc(S.player.playlistName || '')}</span></div>` + unRow(S.nowIdx, 'now', '');
    const nx = nextList();
    h += `<div class="un-sec" id="unNextSec"><span>Playing Next</span><span>${nx.items && nx.items.length ? nx.items.length : ''}</span></div>`;
    if (nx.note) h += `<div class="un-note">${esc(nx.note)}</div>`;
    for (const i of nx.items || []) h += unRow(i, '', `data-i="${i}" data-ctx="1"`);
    const keep = list.scrollTop;
    list.innerHTML = h;
    const anchor = $('unNowSec') || $('unNextSec');
    if (UN.scrollToNow && anchor) { list.scrollTop = anchor.offsetTop; UN.scrollToNow = false; } else list.scrollTop = keep;
  }
  function unToggle(force) {
    UN.open = force !== undefined ? force : !UN.open;
    $('upnextPanel').hidden = !UN.open;
    $('upnext').setAttribute('aria-expanded', String(UN.open));
    if (!UN.open) return;
    UN.scrollToNow = true;
    unRender();
    unPlace();
  }
  // centered under the Up Next button, kept inside the window
  function unPlace() {
    const panel = $('upnextPanel'), r = $('upnext').getBoundingClientRect();
    const w = panel.offsetWidth;
    const left = Math.max(8, Math.min(innerWidth - w - 8, r.left + r.width / 2 - w / 2));
    panel.style.left = Math.round(left) + 'px';
    panel.style.right = 'auto';
    panel.style.top = Math.round(r.bottom + 14) + 'px';
  }
  window.addEventListener('resize', () => { if (UN.open) unPlace(); });
  function unOnSong(prevPid) {
    if (prevPid && PIDX.has(prevPid)) { UN.session = [PIDX.get(prevPid)].concat(UN.session.filter((i) => i !== PIDX.get(prevPid))).slice(0, 30); }
    if (UN.open) unRender();
  }
  $('unList').addEventListener('dblclick', (e) => {
    const r = e.target.closest('.un-row[data-i]'); if (!r) return;
    const i = Number(r.dataset.i);
    send('play_track', { track: T[i][C.pid], playlist: r.dataset.ctx ? S.player.playlist : null });
  });
  $('unShow').onclick = () => send('show_itunes', true);
  document.addEventListener('mousedown', (e) => {
    if (UN.open && !e.target.closest('#upnextPanel') && !e.target.closest('#upnext') && !e.target.closest('#menu')) unToggle(false);
  });

  // ---------------------------------------------------------------- Lyrics panel
  // Lyrics stored with the song in iTunes (Get Info > Lyrics); follows the playing song unless a
  // song was picked from the context menu.
  const LY = { open: false, pid: null, follow: true };
  function lyToggle(force) {
    LY.open = force !== undefined ? force : !LY.open;
    $('lyricsPanel').hidden = !LY.open;
    $('lyricsBtn').setAttribute('aria-expanded', String(LY.open));
    if (LY.open) { LY.follow = true; lyLoad(null); }
  }
  function lyShow(pid) {
    LY.open = true; LY.follow = false;
    $('lyricsPanel').hidden = false; $('lyricsBtn').setAttribute('aria-expanded', 'true');
    lyLoad(pid);
  }
  function lyLoad(pid) {
    const i = pid ? PIDX.get(pid) : S.nowIdx;
    const t = i >= 0 && i !== undefined ? T[i] : null;
    $('lyTitle').textContent = t ? t[C.name] : (S.player.title || 'Nothing playing');
    $('lySub').textContent = t ? t[C.artist] : (S.player.artist || '');
    $('lyText').innerHTML = '<div class="un-note">Loading…</div>';
    LY.pid = pid || S.player.pid || null;
    if (!LY.pid) { $('lyText').innerHTML = '<div class="un-note">Nothing playing.</div>'; return; }
    send('lyrics', { track: pid || null });
  }
  function lyOnLyrics(msg) {
    if (!LY.open || (msg.track && LY.pid && msg.track !== LY.pid)) return;
    const txt = (msg.text || '').replace(/\r\n?/g, '\n').trim();
    $('lyText').innerHTML = txt ? `<div class="ly-body">${esc(txt)}</div>`
      : '<div class="un-note">No lyrics stored with this song. Add them in iTunes: right-click the song › Song Info › Lyrics.</div>';
  }
  function lyOnSong() { if (LY.open && LY.follow) lyLoad(null); }
  document.addEventListener('mousedown', (e) => {
    if (LY.open && !e.target.closest('#lyricsPanel') && !e.target.closest('#lyricsBtn') && !e.target.closest('#menu')) lyToggle(false);
  });

  // ---------------------------------------------------------------- settings popover
  function setToggle(force) {
    const panel = $('settingsPanel');
    const open = force !== undefined ? force : panel.hidden;
    panel.hidden = !open;
    $('optSettings').setAttribute('aria-expanded', String(open));
    if (open && api()) {
      api().settings().then((r) => { $('setAutostart').checked = !!(r && r.autostart); $('setHide').checked = !!(r && r.hideItunes); }).catch(() => {});
      send('eq_get');
    }
  }
  $('optSettings').onclick = () => { keysToggle(false); setToggle(); };
  function eqRender(m) {
    $('eqOn').checked = !!m.enabled;
    const sel = $('eqPreset');
    sel.innerHTML = m.presets.map((p) => `<option${p === m.current ? ' selected' : ''}>${esc(p)}</option>`).join('');
  }
  $('eqOn').addEventListener('change', (e) => send('eq', { enabled: e.target.checked }));
  $('eqPreset').addEventListener('change', (e) => send('eq', { preset: e.target.value }));
  $('setHide').addEventListener('change', (e) => { if (api()) api().set_setting('hideItunes', e.target.checked); });
  $('setRestart').onclick = () => {
    if (!api() || S.player.restarting) return;
    api().restart_itunes().then((r) => { if (r && r.ok) toast('Restarting iTunes…'); });
  };
  $('setArt').onclick = () => { if (api()) api().clear_art_cache().then(() => { toast('Cover cache cleared. Covers are read from iTunes again.'); relayout(true); }); };

  // appearance: dark (default) or light, like iTunes 12
  function applyTheme(theme, save) {
    const light = theme === 'light';
    if (light) document.documentElement.dataset.theme = 'light'; else delete document.documentElement.dataset.theme;
    document.querySelectorAll('[data-theme-set]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.themeSet === (light ? 'light' : 'dark'))));
    if (save) {
      try { localStorage.setItem('mini.theme', light ? 'light' : 'dark'); } catch (e) { /* no storage */ }
      if (api()) api().set_theme(light ? 'light' : 'dark').catch(() => {});
    }
  }
  document.querySelectorAll('[data-theme-set]').forEach((b) => { b.onclick = () => applyTheme(b.dataset.themeSet, true); });
  applyTheme(document.documentElement.dataset.theme === 'light' ? 'light' : 'dark', false);

  // keyboard shortcuts popover
  function keysToggle(force) {
    const panel = $('keysPanel');
    const open = force !== undefined ? force : panel.hidden;
    panel.hidden = !open;
    $('optKeys').setAttribute('aria-expanded', String(open));
  }
  $('optKeys').onclick = () => { setToggle(false); keysToggle(); };
  document.addEventListener('mousedown', (e) => {
    if (!$('keysPanel').hidden && !e.target.closest('#keysPanel') && !e.target.closest('#optKeys')) keysToggle(false);
  });
  $('setAutostart').addEventListener('change', (e) => {
    if (!api()) return;
    api().set_autostart(e.target.checked).then((r) => {
      $('setAutostart').checked = !!r.autostart;
      toast(r.ok ? (r.autostart ? 'iTunes Black Edition will start with Windows.' : 'It won’t start with Windows any more.') : 'Couldn’t change that: ' + r.error);
    });
  });
  document.addEventListener('mousedown', (e) => {
    if (!$('settingsPanel').hidden && !e.target.closest('#settingsPanel') && !e.target.closest('#optSettings')) setToggle(false);
  });

  // ---------------------------------------------------------------- drag the window by the top bars
  // Press on an empty spot of the top bar or the tab row and drag: the window moves (Python moves
  // it with the real cursor, exact at any display scaling). Double-click there: maximize / restore.
  (() => {
    const AREA = '.nav, .tabs';
    const BUSY = 'button, input, select, textarea, label, a, [role="slider"], .progress, .search, .lcd-text';
    let active = false, raf = 0;
    const free = (e) => e.button === 0 && e.target.closest(AREA) && !e.target.closest(BUSY);
    document.addEventListener('pointerdown', (e) => {
      if (!free(e) || !api() || e.detail > 1) return;
      active = true;
      try { e.target.setPointerCapture(e.pointerId); } catch (err) { /* fine */ }
      api().drag(true);
    });
    document.addEventListener('pointermove', () => {
      if (!active || raf) return;
      raf = requestAnimationFrame(() => { raf = 0; if (active && api()) api().drag(false); });
    });
    const stop = () => { active = false; };
    document.addEventListener('pointerup', stop);
    document.addEventListener('pointercancel', stop);
    document.addEventListener('dblclick', (e) => { if (free(e) && api()) api().toggle_maximize(); });
  })();

  // ---------------------------------------------------------------- start
  async function start() {
    S.player = { connected: false, connecting: true };
    requestAnimationFrame(frame);
    await loadPrefs();
    S.view = prefs.view;
    await loadLibrary();
    prefs.view = S.view;                         // loadLibrary falls back to Songs if that playlist is gone
    applyViewRules();
    renderSidebar(); renderPlHead(); renderBrowser(); relayout(false);
    renderPlayer();
    const hello = () => {
      try { window.pywebview.api.ready(); } catch (e) { /* retry below */ }
      try {
        window.pywebview.api.settings().then((r) => {
          PINNED = (r && r.pinned) || [];
          APPLE = (r && r.apple) || [];
          renderSidebar(); renderPlHead();
          // the saved theme is the source of truth (localStorage only avoids a flash at startup)
          const th = r && r.theme === 'light' ? 'light' : 'dark';
          if (th !== (document.documentElement.dataset.theme === 'light' ? 'light' : 'dark')) {
            applyTheme(th, false);
            try { localStorage.setItem('mini.theme', th); } catch (e) { /* no storage */ }
          }
        });
      } catch (e) { /* bridge not ready */ }
    };
    if (window.pywebview && window.pywebview.api) hello();
    else window.addEventListener('pywebviewready', hello, { once: true });
  }
  start();
})();
