/*
 * Shared saved work for both editors (studio.html and editor.html).
 *
 * Both pages are served from the same site, so they share this browser's
 * localStorage and IndexedDB. The transcript lives in one place, in one format:
 *   { title, segments: [{ id, start, end, text, original, reviewed, flagged, speakerId }],
 *     speakers: { id: { id, name, colorIdx } }, offset, importNotices, rev, savedAt, savedBy }
 * Each editor keeps the fields it doesn't use, so nothing is lost going back and forth.
 *
 * Every save gets a revision id. A page that finds another page saved since it
 * last looked merges line by line (each side keeps the lines it changed)
 * instead of overwriting. Open pages hear about each other's saves through the
 * browser's `storage` event and refresh themselves.
 */
(function () {
  'use strict';

  const PROJECT_KEY = 'transcript_shared_project_v1';
  const REV_KEY = 'transcript_shared_rev_v1';
  const AUDIO_KEY = 'transcript_shared_audio_v1';
  const PREFS_KEY = 'transcript_studio_prefs_v1';
  // Where each editor saved before they were joined; moved over once.
  const LEGACY_STUDIO_KEY = 'eleven_studio_transcript_session_v2';
  const LEGACY_EDITOR_KEY = 'transcript-studio-v1';
  const IDB_NAME = 'transcript_studio';
  const IDB_STORE = 'kv';

  let lastRev = null;   // the revision this page last saved or loaded
  let baseJson = null;  // that revision's content, the base for a merge

  const newId = (prefix = 'seg_') =>
    prefix + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);

  function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); return true; } catch (e) { return false; } }
  function lsDel(k) { try { localStorage.removeItem(k); } catch (e) {} }
  function parse(s) { try { return s ? JSON.parse(s) : null; } catch (e) { return null; } }

  // --- IndexedDB (audio file, waveform, backup copy) ---
  let idbPromise = null;
  function idbOpen() {
    if (!idbPromise) {
      idbPromise = new Promise((resolve, reject) => {
        if (!window.indexedDB) return reject(new Error('IndexedDB unavailable'));
        const req = indexedDB.open(IDB_NAME, 1);
        req.onupgradeneeded = () => req.result.createObjectStore(IDB_STORE);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      }).catch(err => { idbPromise = null; throw err; });
    }
    return idbPromise;
  }
  async function idbRun(mode, fn) {
    const db = await idbOpen();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, mode);
      const req = fn(tx.objectStore(IDB_STORE));
      tx.oncomplete = () => resolve(req ? req.result : undefined);
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  }
  const idbGet = key => idbRun('readonly', s => s.get(key));
  const idbSet = (key, value) => idbRun('readwrite', s => s.put(value, key));
  const idbDel = key => idbRun('readwrite', s => s.delete(key));

  // --- Project format ---
  function normalize(p) {
    if (!p || typeof p !== 'object' || !Array.isArray(p.segments)) return null;
    const seen = new Set();
    const segments = p.segments.filter(s => s && typeof s === 'object').map(s => {
      let id = typeof s.id === 'string' && s.id ? s.id : newId();
      if (seen.has(id)) id = newId();
      seen.add(id);
      const text = typeof s.text === 'string' ? s.text : String(s.text ?? '');
      const start = Number(s.start);
      const end = s.end == null ? null : Number(s.end);
      return {
        id,
        start: Number.isFinite(start) && start >= 0 ? start : 0,
        end: Number.isFinite(end) ? end : null,
        text,
        original: typeof s.original === 'string' ? s.original : text,
        reviewed: !!s.reviewed,
        flagged: !!s.flagged,
        speakerId: typeof s.speakerId === 'string' && s.speakerId ? s.speakerId : null
      };
    });
    const speakers = {};
    if (p.speakers && typeof p.speakers === 'object') {
      for (const [id, sp] of Object.entries(p.speakers)) {
        if (sp && typeof sp === 'object') {
          speakers[id] = { id, name: String(sp.name || 'Speaker'), colorIdx: Number(sp.colorIdx) || 0 };
        }
      }
    }
    return {
      format: 'transcript-shared',
      version: 1,
      rev: typeof p.rev === 'string' ? p.rev : null,
      savedAt: typeof p.savedAt === 'string' ? p.savedAt : null,
      savedBy: typeof p.savedBy === 'string' ? p.savedBy : null,
      title: typeof p.title === 'string' && p.title ? p.title : 'Untitled Session',
      segments,
      speakers,
      offset: Number(p.offset) || 0,
      importNotices: Array.isArray(p.importNotices) ? p.importNotices.filter(x => typeof x === 'string') : []
    };
  }
  const isEmpty = p => !p || (!p.segments.length && !Object.keys(p.speakers).length);
  const content = p => JSON.stringify([p.title, p.segments, p.speakers, p.offset, p.importNotices]);

  function fromLegacyStudio(s) {
    if (!s || !Array.isArray(s.segments)) return null;
    return normalize({
      title: s.projectName, savedAt: s.savedAt, speakers: s.speakers,
      segments: s.segments.map(g => ({ id: g.id, start: g.timeSec, text: g.text, speakerId: g.speakerId }))
    });
  }
  function fromLegacyEditor(p) {
    if (!p || !Array.isArray(p.cues)) return null;
    return normalize({
      title: p.title, savedAt: p.savedAt, offset: p.offset, importNotices: p.importNotices,
      speakers: p.speakers, segments: p.cues
    });
  }

  function remember(p, json) {
    lastRev = p ? p.rev : lsGet(REV_KEY);
    baseJson = p ? (json || JSON.stringify(p)) : null;
  }

  function readShared() { return normalize(parse(lsGet(PROJECT_KEY))); }

  // Fast, synchronous load of the shared copy.
  function loadProject() {
    const p = readShared();
    if (p && !isEmpty(p)) { remember(p); return p; }
    remember(null);
    return null;
  }

  // Full load: the shared copy, else its IndexedDB backup, else (first run
  // only) what either editor saved before they shared storage.
  async function loadProjectFull() {
    const fast = loadProject();
    if (fast) return fast;
    let p = null;
    try { p = normalize(parse(await idbGet('shared_project'))); } catch (e) {}
    if (isEmpty(p) && lsGet(REV_KEY) == null) {
      const found = [
        fromLegacyStudio(parse(lsGet(LEGACY_STUDIO_KEY))),
        fromLegacyEditor(parse(lsGet(LEGACY_EDITOR_KEY)))
      ];
      try { found.push(fromLegacyStudio(await idbGet('session'))); } catch (e) {}
      p = found.filter(c => !isEmpty(c))
        .sort((a, b) => (Date.parse(b.savedAt) || 0) - (Date.parse(a.savedAt) || 0))[0] || null;
      const oldEditor = parse(lsGet(LEGACY_EDITOR_KEY));
      if (p && oldEditor && p.savedAt === oldEditor.savedAt) {
        const prefs = readPrefs();
        if (prefs.time == null && Number(oldEditor.position) > 0) savePrefs({ time: Number(oldEditor.position) });
      }
    }
    if (isEmpty(p)) return null;
    const now = loadProject(); // another page may have saved meanwhile
    if (now) return now;
    writeProject(p, 'restore');
    return p;
  }

  function writeProject(p, by) {
    p.rev = newId('r');
    p.savedAt = new Date().toISOString();
    p.savedBy = by || null;
    const json = JSON.stringify(p);
    const ok = lsSet(PROJECT_KEY, json) && lsSet(REV_KEY, p.rev);
    idbSet('shared_project', json).catch(() => {});
    remember(p, json);
    return ok;
  }

  const isStale = () => lsGet(REV_KEY) !== lastRev;

  // Three-way merge: for every line and speaker, a side that changed it wins;
  // if both changed it, `mine` (the page saving now) wins.
  function merge(base, mine, theirs) {
    if (!base) return mine;
    const J = x => JSON.stringify(x === undefined ? null : x);
    const pick = (b, m, t) => (J(m) !== J(b) ? m : t);
    const out = { ...theirs };
    out.title = pick(base.title, mine.title, theirs.title);
    out.offset = pick(base.offset, mine.offset, theirs.offset);
    out.importNotices = pick(base.importNotices, mine.importNotices, theirs.importNotices);

    const speakers = {};
    const spIds = new Set([...Object.keys(base.speakers), ...Object.keys(mine.speakers), ...Object.keys(theirs.speakers)]);
    for (const id of spIds) {
      const v = pick(base.speakers[id], mine.speakers[id], theirs.speakers[id]);
      if (v) speakers[id] = v;
    }
    out.speakers = speakers;

    const byId = p => new Map(p.segments.map(s => [s.id, s]));
    const b = byId(base), m = byId(mine), t = byId(theirs);
    const kept = new Map();
    for (const id of new Set([...b.keys(), ...m.keys(), ...t.keys()])) {
      const v = pick(b.get(id), m.get(id), t.get(id));
      if (v) kept.set(id, v);
    }
    const order = p => p.segments.map(s => s.id).join('\n');
    const lead = order(mine) !== order(base) ? mine : theirs;
    const list = lead.segments.map(s => s.id).filter(id => kept.has(id)).map(id => kept.get(id));
    const placed = new Set(list.map(s => s.id));
    for (const [id, s] of kept) {
      if (placed.has(id)) continue; // a line only the other side added: place it by time
      const at = list.findIndex(x => x.start > s.start);
      list.splice(at < 0 ? list.length : at, 0, s);
    }
    out.segments = list;
    return out;
  }

  // Save this page's version. Returns { ok, merged }: `merged` is set when
  // another page's changes were folded in, so the caller should show it.
  function saveProject(project, by) {
    const mine = normalize(project);
    if (!mine) return { ok: false, merged: null };
    let out = mine;
    let merged = null;
    if (isStale()) {
      const theirs = readShared();
      if (theirs) {
        out = merge(normalize(parse(baseJson)), mine, theirs);
        if (content(out) !== content(mine)) merged = out;
      }
    } else if (baseJson && content(mine) === content(normalize(parse(baseJson)))) {
      return { ok: true, merged: null }; // nothing changed
    }
    if (isEmpty(out)) { clearProject(); return { ok: true, merged }; }
    return { ok: writeProject(out, by), merged };
  }

  function clearProject() {
    if (lsGet(PROJECT_KEY) == null && !baseJson) return;
    lsDel(PROJECT_KEY);
    const rev = newId('r');
    lsSet(REV_KEY, rev);
    idbDel('shared_project').catch(() => {});
    lastRev = rev;
    baseJson = null;
  }

  // Take the latest saved copy as this page's base (before replacing everything).
  function adoptLatest() { remember(readShared()); }
  function adopt(p) { remember(p); }

  // handlers: { project(p|null), audio() }
  function onRemoteChange(handlers) {
    const check = () => {
      if (!isStale()) return;
      const p = readShared();
      handlers.project && handlers.project(isEmpty(p) ? null : p);
    };
    window.addEventListener('storage', e => {
      if (e.key === REV_KEY || e.key === PROJECT_KEY || e.key === null) check();
      if ((e.key === AUDIO_KEY || e.key === null) && handlers.audio) handlers.audio();
    });
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') check();
    });
  }

  // --- Audio file (kept so a reload doesn't need it picked again) ---
  async function saveAudio(file, name) {
    await idbSet('audio', { blob: file, name, size: file.size, savedAt: new Date().toISOString() });
    lsSet(AUDIO_KEY, JSON.stringify({ name, size: file.size, at: Date.now() }));
  }
  async function loadAudio() {
    const rec = await idbGet('audio');
    if (!rec || !rec.blob) return null;
    return { blob: rec.blob, name: rec.name || rec.blob.name || 'Audio', size: rec.blob.size };
  }
  async function clearAudio() {
    try { await idbDel('audio'); await idbDel('peaks'); } catch (e) {}
    lsDel(AUDIO_KEY);
  }
  function savePeaks(name, size, peaks) {
    return idbSet('peaks', { name, size, peaks }).catch(() => {});
  }
  async function loadPeaks(name, size) {
    try {
      const p = await idbGet('peaks');
      return p && p.name === name && p.size === size && Array.isArray(p.peaks) ? p.peaks : null;
    } catch (e) { return null; }
  }

  // --- Player settings shared by both editors: { time, speed, volume, muted, autoScroll } ---
  function readPrefs() { return parse(lsGet(PREFS_KEY)) || {}; }
  function savePrefs(patch) { lsSet(PREFS_KEY, JSON.stringify({ ...readPrefs(), ...patch })); }

  // --- Downloads: inside a Claude page, plain downloads are blocked, so use
  // the page's downloads capability (from this frame or the parent switcher). ---
  let dlPromise = null;
  let dlApi;
  function hostClaude() {
    if (window.claude && typeof window.claude.use === 'function') return window.claude;
    try {
      const p = window.parent;
      if (p && p !== window && p.claude && typeof p.claude.use === 'function') return p.claude;
    } catch (e) {}
    return null;
  }
  function downloadsApi() {
    if (!dlPromise) {
      const c = hostClaude();
      if (c) {
        dlPromise = Promise.resolve()
          .then(() => c.use('downloads'))
          .then(d => (dlApi = d || null))
          .catch(() => (dlApi = null));
      }
    }
    return dlPromise;
  }
  const CLAUDE_SAVE_EXT = ['txt', 'json', 'md', 'csv', 'html'];

  async function download(text, filename, mime, doneMsg, notify) {
    const say = notify || (() => {});
    if (downloadsApi()) {
      const api = dlApi !== undefined ? dlApi : await dlPromise;
      if (api) {
        let name = filename;
        const ext = (name.split('.').pop() || '').toLowerCase();
        const renamed = !CLAUDE_SAVE_EXT.includes(ext);
        if (renamed) name += '.txt';
        try {
          await api.save({ filename: name, data: new Blob([text], { type: mime }) });
          say(renamed ? `Saved as ${name} — remove the ending “.txt” to use it` : doneMsg);
        } catch (err) {
          if (err && err.code === 'declined') say('Download cancelled');
          else if (err && err.code === 'rate_limited') say('A download is already waiting for you to confirm');
          else say('Downloads are not available here — copy the text instead');
        }
        return;
      }
    }
    const url = URL.createObjectURL(new Blob([text], { type: mime }));
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    if (doneMsg) say(doneMsg);
  }

  window.SharedStore = {
    newId, normalize, merge,
    loadProject, loadProjectFull, saveProject, clearProject, adopt, adoptLatest, isStale, onRemoteChange,
    saveAudio, loadAudio, clearAudio, savePeaks, loadPeaks,
    readPrefs, savePrefs, download, downloadsApi
  };
})();
