/* openGym cloud sync + profiles
   Backend: a private GitHub repo via the Contents API (fine-grained token, one repo).
   Offline-first, whole-document sync, newest change wins, no prompts.
   Design: see Sync_and_Profile_System_Technical_Handoff.md
   Layout in the repo:  p/<profile>/gym.json   (one document per person)
                        shared/exercises.json  (custom exercises of EVERYONE, merged per exercise)
                        media/<file>           (custom exercise photos / GIFs, shared)
   Local-only keys (never synced): gym_sync, gym_lost
*/

/*SYNC-CORE-START*/
function createGymSync(env) {
  var ls = env.ls, fetchFn = env.fetch, store = env.store, native = env.native || null;
  var nowFn = env.now || function () { return Date.now(); };
  var SCHEMA = 1;
  var PRN = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,23}$/;
  var KEY = 'gym_sync', LOST = 'gym_lost';
  var META = { _ts: 1, _v: 1, _mt: 1, _media: 1, active: 1, customEx: 1 }; // never part of the signature / cloud doc

  var applying = false;
  function applyState(state, mode) { applying = true; try { env.apply(state, mode); } finally { applying = false; } }

  var SY = (function () {
    var o = {};
    try { o = JSON.parse(ls.getItem(KEY)) || {}; } catch (e) { o = {}; }
    var s = {
      repo: o.repo || '', token: o.token || '', me: o.me || '',
      dev: o.dev || Math.random().toString(36).slice(2, 10),
      sha: o.sha || null, sig: o.sig || '', mt: o.mt || 0,
      dirty: !!o.dirty, last: o.last || 0, up: Array.isArray(o.up) ? o.up : [],
      xsha: o.xsha || null, xsig: o.xsig || '', xh: o.xh || {}, priv: Array.isArray(o.priv) ? o.priv : [], xdirty: !!o.xdirty,
      busy: false, msg: '', err: ''
    };
    return s;
  })();

  function saveMeta() {
    try {
      ls.setItem(KEY, JSON.stringify({
        repo: SY.repo, token: SY.token, me: SY.me, dev: SY.dev, sha: SY.sha, sig: SY.sig,
        mt: SY.mt, dirty: SY.dirty, last: SY.last, up: SY.up.slice(-2000),
        xsha: SY.xsha, xsig: SY.xsig, xh: SY.xh, priv: SY.priv, xdirty: SY.xdirty
      }));
    } catch (e) {}
    if (env.onChange) env.onChange(SY);
  }

  // ---------- helpers ----------
  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function stable(v) {
    if (Array.isArray(v)) return '[' + v.map(stable).join(',') + ']';
    if (v && typeof v === 'object') {
      return '{' + Object.keys(v).sort().filter(function (k) { return v[k] !== undefined; })
        .map(function (k) { return JSON.stringify(k) + ':' + stable(v[k]); }).join(',') + '}';
    }
    return JSON.stringify(v);
  }
  function sigOf(S) {
    var r = {}; Object.keys(S || {}).forEach(function (k) { if (!META[k]) r[k] = S[k]; });
    var t = stable(r), h = 5381;
    for (var i = 0; i < t.length; i++) h = ((h << 5) + h + t.charCodeAt(i)) | 0;
    return t.length + ':' + h;
  }
  function hasData(S) {
    return !!(S && ((S.workouts || []).length || (S.routines || []).length || (S.bodyweight || []).length ||
      (S.customEx || []).length));
  }
  function b64enc(str) {
    var b = new TextEncoder().encode(str), s = '';
    for (var i = 0; i < b.length; i += 8192) s += String.fromCharCode.apply(null, b.subarray(i, i + 8192));
    return btoa(s);
  }
  function bufToB64(buf) {
    var b = new Uint8Array(buf), s = '';
    for (var i = 0; i < b.length; i += 8192) s += String.fromCharCode.apply(null, b.subarray(i, i + 8192));
    return btoa(s);
  }
  function keepLost(data, why) {
    try { ls.setItem(LOST, JSON.stringify({ at: nowFn(), why: why, data: data })); } catch (e) {}
  }
  function getLost() { try { return JSON.parse(ls.getItem(LOST)); } catch (e) { return null; } }

  // Add-only compatibility: defaults first, then the cloud document.
  function norm(R) {
    var d = clone(env.defaults || {});
    var r = clone(R);
    Object.keys(META).forEach(function (k) { delete r[k]; });
    return Object.assign(d, r);
  }
  function mediaNames(S) {
    var out = {}, add = function (n) { if (n && /^local-[A-Za-z0-9._-]+$/.test(n)) out[n] = 1; };
    ((S && S.customEx) || []).forEach(function (e) { add(e.img); add(e.gif); });
    Object.keys((S && S.exOverrides) || {}).forEach(function (k) {
      var e = S.exOverrides[k]; if (e) { add(e.img); add(e.gif); }
    });
    return Object.keys(out);
  }

  // ---------- GitHub API ----------
  function GH(path, o) {
    o = o || {};
    var m = o.method || 'GET';
    var url = 'https://api.github.com/repos/' + SY.repo + path +
      (m === 'GET' ? (path.indexOf('?') >= 0 ? '&' : '?') + '_=' + nowFn() : '');
    var h = Object.assign({
      Authorization: 'Bearer ' + SY.token,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28'
    }, o.headers || {});
    if (o.body) h['Content-Type'] = 'application/json';
    return fetchFn(url, { method: m, body: o.body, cache: 'no-store', headers: h });
  }
  function httpErr(res, what) {
    var e = new Error(what + ' failed (HTTP ' + res.status + ')');
    if (res.status === 401) e = new Error('GitHub rejected the token (401). Check it and reconnect.');
    else if (res.status === 403) e = new Error('GitHub refused the request (403): token permissions or rate limit.');
    else if (res.status === 404) e = new Error('Repository not found (404). Check the name and token access.');
    e.status = res.status;
    return e;
  }
  async function list(dir) {
    var res = await GH('/contents/' + dir.split('/').map(encodeURIComponent).join('/'));
    if (res.status === 404) return [];
    if (!res.ok) throw httpErr(res, 'Listing ' + dir);
    var j = await res.json();
    return Array.isArray(j) ? j : [];
  }
  async function rawGet(path, binary) {
    var res = await GH('/contents/' + path.split('/').map(encodeURIComponent).join('/'),
      { headers: { Accept: 'application/vnd.github.raw+json' } });
    if (!res.ok) throw httpErr(res, 'Download ' + path);
    return binary ? res.arrayBuffer() : res.text();
  }
  async function put(path, b64, sha, msg) {
    var body = { message: msg || 'openGym sync', content: b64 };
    if (sha) body.sha = sha;
    var res = await GH('/contents/' + path.split('/').map(encodeURIComponent).join('/'),
      { method: 'PUT', body: JSON.stringify(body) });
    if (res.status === 409 || res.status === 422) { var e = new Error('conflict'); e.retry = true; e.status = res.status; throw e; }
    if (!res.ok) throw httpErr(res, 'Upload ' + path);
    return res.json();
  }
  async function del(path, sha) {
    var res = await GH('/contents/' + path.split('/').map(encodeURIComponent).join('/'),
      { method: 'DELETE', body: JSON.stringify({ message: 'openGym remove', sha: sha }) });
    if (!res.ok) throw httpErr(res, 'Delete ' + path);
  }
  async function checkRepo() {
    var res = await GH('');
    if (!res.ok) throw httpErr(res, 'Repository check');
    var j = await res.json();
    if (j.private === false) throw new Error('This repository is public. Use a private repository.');
  }

  // ---------- media (custom exercise photos / GIFs) ----------
  async function syncMedia(names) {
    if (!native || !native.readMedia || !native.saveMedia) return 0;
    var todo = names.filter(function (n) { return SY.up.indexOf(n) < 0; });
    if (!todo.length) return 0;
    var cloud = {}; (await list('media')).forEach(function (x) { cloud[x.name] = 1; });
    var got = 0, fail = 0;
    for (var i = 0; i < todo.length; i++) {
      var n = todo[i];
      try {
        var local = native.readMedia(n);
        if (local && !cloud[n]) {
          try { await put('media/' + n, local, null, 'openGym media'); }
          catch (e) { if (!(e.retry && e.status === 422)) throw e; }
          SY.up.push(n);
        } else if (local && cloud[n]) {
          SY.up.push(n);
        } else if (!local && cloud[n]) {
          var buf = await rawGet('media/' + n, true);
          if (native.saveMedia(n, bufToB64(buf))) { got++; SY.up.push(n); }
        } // missing everywhere: skip silently
      } catch (e) { fail++; }
    }
    if (fail) SY.msg = fail + ' image(s) will retry later';
    return got;
  }


  // ---------- shared exercise library (everyone's custom exercises) ----------
  // shared/exercises.json = { _v, ex: { <id>: exercise | {id,_del:1} } }, merged PER EXERCISE:
  // the newest edit (_u) of each exercise wins; a delete is a marker (_del) so it reaches everyone.
  var XPATH = 'shared/exercises.json';
  function hsh(t) { var h = 5381; for (var i = 0; i < t.length; i++) h = ((h << 5) + h + t.charCodeAt(i)) | 0; return t.length + ':' + h; }
  function exClean(e) { var o = {}; Object.keys(e).forEach(function (k) { if (k !== '_u' && k !== '_by') o[k] = e[k]; }); return o; }
  function exHash(e) { return hsh(stable(exClean(e))); }
  function xsigOf(list) {
    return hsh(stable((list || []).filter(function (e) { return e && e.id; }).map(exClean)
      .sort(function (a, b) { return a.id < b.id ? -1 : 1; })));
  }
  function unionEx(local, other) {
    var seen = {}, out = [];
    local.forEach(function (e) { if (e && e.id) { seen[e.id] = 1; out.push(e); } });
    (other || []).forEach(function (e) { if (e && e.id && !seen[e.id]) out.push(e); });
    return out;
  }
  function resetShared() { SY.xsha = null; SY.xsig = ''; SY.xh = {}; SY.priv = []; SY.xdirty = false; }
  function usedInRoutines(S, id) {
    return (S.routines || []).some(function (r) { return (r.ex || []).some(function (x) { return x.id === id; }); });
  }
  async function syncShared() {
    var S = store.get(), local = (S.customEx || []).filter(function (e) { return e && e.id; });
    var startSig = xsigOf(local), prev = SY.xh || {}, priv = SY.priv || [], now = nowFn();
    var dir = await list('shared');
    var ent = dir.filter(function (x) { return x.name === 'exercises.json' && x.type === 'file'; })[0];
    if (startSig === SY.xsig && !SY.xdirty && ((!ent && !local.length) || (ent && ent.sha === SY.xsha))) return;
    var R = {};
    if (ent) {
      var doc = JSON.parse(await rawGet(XPATH));
      if ((doc._v || 1) > SCHEMA) throw new Error('Shared exercises are newer than this app. Please update the app.');
      R = doc.ex || {};
    }
    // 1. what did THIS device change? (stamp edited/new exercises, mark deleted ones)
    var mine = {};
    local.forEach(function (e) {
      if (priv.indexOf(e.id) >= 0) return;
      var changed = e._u ? (prev[e.id] && prev[e.id] !== exHash(e)) : true;
      mine[e.id] = changed ? Object.assign({}, e, { _u: now, _by: SY.me }) : e;
    });
    Object.keys(prev).forEach(function (id) {
      if (!mine[id] && priv.indexOf(id) < 0 && !local.some(function (e) { return e.id === id; }))
        mine[id] = { id: id, _del: 1, _u: now, _by: SY.me };
    });
    // 2. merge per exercise: newest _u wins
    var M = Object.assign({}, R);
    Object.keys(mine).forEach(function (id) {
      var m = mine[id], r = R[id];
      if (!r || (r._u || 0) <= (m._u || 0)) M[id] = m;
    });
    // 3. photos / GIFs: upload mine, download everybody else's
    var live = Object.keys(M).filter(function (id) { return !M[id]._del; }).map(function (id) { return M[id]; });
    var got = 0;
    try { got = await syncMedia(mediaNames({ customEx: live })); } catch (e) {}
    // 4. publish
    if (stable(M) !== stable(R)) {
      var out = await put(XPATH, b64enc(JSON.stringify({ _v: SCHEMA, ex: M })), ent ? ent.sha : null, 'openGym shared exercises (' + SY.me + ')');
      SY.xsha = out && out.content && out.content.sha;
    } else SY.xsha = ent ? ent.sha : null;
    // 5. apply to this device
    var S2 = store.get();
    if (xsigOf(S2.customEx) !== startSig || (env.isEditing && env.isEditing())) { SY.xdirty = true; syncSoon(); return; }
    var out2 = [], seen = {}, gone = [], newPriv = priv.slice();
    local.forEach(function (e) {
      var m = M[e.id]; seen[e.id] = 1;
      if (m && m._del) {
        if (usedInRoutines(S2, e.id)) { out2.push(e); if (newPriv.indexOf(e.id) < 0) newPriv.push(e.id); } // keep, stop sharing
        else gone.push(e);
      } else if (priv.indexOf(e.id) >= 0) out2.push(e);
      else out2.push(m || e);
    });
    Object.keys(M).forEach(function (id) { if (!seen[id] && !M[id]._del) out2.push(M[id]); });
    var S3 = clone(S2); S3.customEx = out2;
    gone.forEach(function (e) {
      (S3.workouts || []).forEach(function (w) { (w.entries || []).forEach(function (x) { if (x.id === e.id) x.n = e.n; }); });
      if (S3.exWeights) delete S3.exWeights[e.id];
    });
    if (gone.length || got || stable(out2) !== stable(S2.customEx || [])) applyState(S3, 'pull');
    var fin = store.get().customEx || [];
    SY.xh = {}; fin.forEach(function (e) { if (e && e.id && newPriv.indexOf(e.id) < 0) SY.xh[e.id] = exHash(e); });
    SY.priv = newPriv; SY.xsig = xsigOf(fin); SY.xdirty = false;
  }

  // ---------- core: pull / push / syncNow ----------
  async function doPull(R, sha) {
    try { await syncMedia(mediaNames(R)); } catch (e) {}
    var S = store.get(), next = norm(R);
    next.customEx = unionEx((S && S.customEx) || [], R.customEx || []); // exercises live in the shared library
    if (S && S.active) next.active = S.active; // an unfinished workout stays on this device
    applyState(next, 'pull');
    SY.sig = sigOf(store.get()); SY.dirty = false; SY.sha = sha; SY.mt = R._mt || 0;
  }
  async function doPush(remoteSha) {
    var S0 = store.get();
    try { await syncMedia(mediaNames(S0)); } catch (e) {}
    var S = store.get();
    var sg = sigOf(S);
    if (!SY.mt) SY.mt = nowFn();
    var doc = {};
    Object.keys(S).forEach(function (k) { if (!META[k]) doc[k] = S[k]; });
    doc._v = SCHEMA; doc._mt = SY.mt;
    var out = await put('p/' + SY.me + '/gym.json', b64enc(JSON.stringify(doc)), remoteSha || null,
      'openGym sync (' + SY.me + ' / ' + SY.dev + ')');
    SY.sha = out && out.content && out.content.sha;
    SY.sig = sg;
    SY.dirty = sigOf(store.get()) !== sg; // an edit made while the request was in flight is not lost
  }
  function ready() {
    return SY.repo && SY.token && SY.me && !env.isReadOnly() && !SY.busy && store.ok();
  }
  async function syncOnce() {
    var dir = await list('p/' + SY.me);
    var ent = dir.filter(function (x) { return x.name === 'gym.json' && x.type === 'file'; })[0];
    var remote = ent ? { sha: ent.sha } : null;
    var S = store.get();
    if (remote && remote.sha !== SY.sha) {
      if (env.isEditing && env.isEditing()) { SY.msg = 'Waiting for you to finish editing'; return; }
      var R = JSON.parse(await rawGet('p/' + SY.me + '/gym.json'));
      if (!R || typeof R !== 'object' || Array.isArray(R)) throw new Error('Cloud file is not valid');
      if ((R._v || 1) > SCHEMA) throw new Error('Cloud data is newer than this app. Please update the app.');
      if (!SY.dirty || !hasData(S)) await doPull(R, remote.sha);
      else if (SY.sig && (SY.mt || 0) > (R._mt || 0)) { keepLost(R, 'cloud copy replaced by this device'); await doPush(remote.sha); }
      else { keepLost(S, 'this device replaced by cloud copy'); await doPull(R, remote.sha); }
    } else if (SY.dirty || (!remote && hasData(S))) {
      await doPush(remote ? remote.sha : null);
    } else {
      // nothing to exchange, but still make sure media is complete
      try { var g = await syncMedia(mediaNames(S)); if (g) applyState(clone(S), 'pull'); } catch (e) {}
    }
    await syncShared();
    SY.last = nowFn(); SY.err = ''; if (!SY.msg || SY.msg.indexOf('Waiting') < 0) SY.msg = '';
  }
  async function syncNow(manual) {
    if (!ready()) return false;
    SY.busy = true; SY.err = ''; saveMeta();
    try {
      try { await syncOnce(); }
      catch (e) {
        if (e.retry) { await syncOnce(); } else throw e; // one automatic retry with a fresh listing
      }
      return true;
    } catch (e) {
      SY.err = e.message || String(e); SY.msg = SY.err;
      if (manual && env.alert) env.alert(SY.err);
      return false;
    } finally { SY.busy = false; saveMeta(); }
  }

  // ---------- change detection (called after every local save) ----------
  var _st = null;
  function onSave(S) {
    if (applying || !SY.repo || !SY.token || !SY.me || env.isReadOnly()) return;
    if (xsigOf(S.customEx) !== SY.xsig) { SY.xdirty = true; saveMeta(); syncSoon(); }
    if (sigOf(S) !== SY.sig) { SY.mt = nowFn(); SY.dirty = true; saveMeta(); syncSoon(); }
  }
  function syncSoon() { clearTimeout(_st); _st = setTimeout(function () { syncNow(false); }, 2000); }

  // ---------- connect & profiles ----------
  async function connect(repo, token) {
    repo = (repo || '').trim().replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/$/, '');
    token = (token || '').trim();
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new Error('Repository must look like owner/name');
    if (!token) throw new Error('Paste your GitHub token');
    var oldRepo = SY.repo;
    SY.repo = repo; SY.token = token;
    try { await checkRepo(); } catch (e) { SY.repo = oldRepo; SY.token = ''; saveMeta(); throw e; }
    if (oldRepo !== repo) { SY.me = ''; SY.sha = null; SY.sig = ''; SY.mt = 0; SY.up = []; resetShared(); }
    saveMeta();
  }
  async function listProfiles() {
    return (await list('p')).filter(function (x) { return x.type === 'dir' && PRN.test(x.name); })
      .map(function (x) { return x.name; });
  }
  async function chooseProfile(name, mode) {
    name = (name || '').trim();
    if (!PRN.test(name)) throw new Error('Name: 1–24 letters, digits, space, - or _');
    var existing = await listProfiles();
    var clash = existing.filter(function (n) { return n.toLowerCase() === name.toLowerCase(); })[0];
    if (mode === 'create') {
      if (clash) throw new Error('That name already exists');
      SY.dirty = true; SY.mt = nowFn();
    } else {
      if (!clash) throw new Error('That profile does not exist');
      name = clash;
      var S = store.get();
      if (hasData(S)) keepLost(S, 'this device before joining ' + name);
      SY.dirty = false;
    }
    SY.me = name; SY.sha = null; SY.sig = ''; if (mode !== 'create') SY.mt = 0;
    saveMeta();
    return syncNow(true);
  }
  function leaveProfile() { SY.me = ''; SY.sha = null; SY.sig = ''; SY.mt = 0; SY.dirty = false; saveMeta(); }
  function disconnect() {
    SY.repo = ''; SY.token = ''; SY.me = ''; SY.sha = null; SY.sig = ''; SY.mt = 0; SY.dirty = false; SY.up = []; resetShared();
    saveMeta();
  }

  // ---------- read-only viewing of another profile ----------
  var MINE = null;
  async function viewProfile(name) {
    if (!PRN.test(name) || name === SY.me) return;
    if (SY.dirty) await syncNow(false);
    var raw = await rawGet('p/' + name + '/gym.json');
    var R = JSON.parse(raw);
    if ((R._v || 1) > SCHEMA) throw new Error('That journal is newer than this app. Please update.');
    try { await syncMedia(mediaNames(R)); } catch (e) {}
    MINE = clone(store.get());
    var theirs = norm(R); theirs.customEx = MINE.customEx || []; if (MINE.active) theirs.active = MINE.active;
    env.setReadOnly(true, name);
    applyState(theirs, 'view');
  }
  function backToMine() {
    if (!MINE) { env.setReadOnly(false); return; }
    env.setReadOnly(false);
    applyState(MINE, 'pull'); MINE = null;
    syncNow(false);
  }

  return {
    SY: SY, sigOf: sigOf, norm: norm, syncNow: syncNow, onSave: onSave, syncSoon: syncSoon,
    connect: connect, listProfiles: listProfiles, chooseProfile: chooseProfile,
    leaveProfile: leaveProfile, disconnect: disconnect, viewProfile: viewProfile, backToMine: backToMine,
    getLost: getLost, saveMeta: saveMeta, hasData: hasData, PRN: PRN
  };
}
/*SYNC-CORE-END*/

if (typeof module !== 'undefined') module.exports = { createGymSync: createGymSync };

/* ===================== browser wiring + UI ===================== */
(function () {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  var gs = null;
  var RO_NAME = '';
  var $ = function (t, a, kids) {
    var e = document.createElement(t);
    Object.keys(a || {}).forEach(function (k) {
      if (k === 'style') e.style.cssText = a[k];
      else if (k.slice(0, 2) === 'on') e.addEventListener(k.slice(2), a[k]);
      else if (k === 'text') e.textContent = a[k];
      else e.setAttribute(k, a[k]);
    });
    (kids || []).forEach(function (c) { if (c) e.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return e;
  };

  function env() {
    var st = window.__gymStore;
    return {
      ls: window.localStorage,
      fetch: function (u, o) { return window.fetch(u, o); },
      native: window.OpenGymNative || null,
      defaults: window.__gymDefaults || {},
      store: {
        get: function () { return st.getState().S; },
        ok: function () { return st.getState().ready; }
      },
      apply: function (state, mode) {
        window.__gymApply = true;
        if (mode === 'pull') window.__gymPull = true;
        try { st.getState().replaceState(state, false); }
        finally { window.__gymApply = false; window.__gymPull = false; }
      },
      isReadOnly: function () { return !!window.__RO; },
      setReadOnly: function (on, name) {
        window.__RO = !!on; RO_NAME = on ? name : '';
        document.documentElement.classList.toggle('og-ro', !!on);
        refresh();
      },
      isEditing: function () {
        try { return window.__gymUI && window.__gymUI.getState().sheets.length > 0; } catch (e) { return false; }
      },
      alert: function (m) { toast(m); },
      onChange: function () { refresh(); }
    };
  }

  // ---------- styles ----------
  var css = '#og-chip{position:fixed;z-index:99990;top:calc(env(safe-area-inset-top,0px) + 6px);right:8px;width:30px;height:30px;border-radius:15px;' +
    'background:rgba(20,24,30,.82);border:1px solid rgba(255,255,255,.14);color:#e8eaee;font:600 15px system-ui;display:flex;align-items:center;' +
    'justify-content:center;cursor:pointer;backdrop-filter:blur(6px)}' +
    '#og-chip i{position:absolute;right:-1px;bottom:-1px;width:9px;height:9px;border-radius:5px;background:#777;border:1.5px solid #0c0e12}' +
    '#og-chip.ok i{background:#7ddc4a}#og-chip.busy i{background:#f0b429}#og-chip.err i{background:#ef5350}' +
    '#og-banner{position:fixed;z-index:99989;left:0;right:0;top:0;padding:calc(env(safe-area-inset-top,0px) + 6px) 46px 6px 12px;background:#2a2410;' +
    'color:#f5d878;font:600 13px system-ui;display:flex;gap:10px;align-items:center}' +
    '#og-banner button{margin-left:auto;background:#f5d878;color:#1a1500;border:0;border-radius:8px;padding:5px 10px;font:700 12px system-ui}' +
    '#og-ov{position:fixed;z-index:99999;inset:0;background:rgba(12,14,18,.96);color:#e8eaee;font:600 16px system-ui;display:flex;align-items:center;justify-content:center}' +
    '#og-dlg{position:fixed;z-index:99995;inset:0;background:rgba(0,0,0,.6);display:flex;align-items:flex-end;justify-content:center}' +
    '#og-card{width:100%;max-width:480px;max-height:88vh;overflow:auto;background:#14181e;color:#e8eaee;border-radius:18px 18px 0 0;padding:18px 16px calc(env(safe-area-inset-bottom,0px) + 18px);font:14px/1.45 system-ui}' +
    '#og-card h3{margin:0 0 4px;font-size:18px}#og-card h4{margin:16px 0 6px;font-size:13px;color:#9aa3af;text-transform:uppercase;letter-spacing:.06em}' +
    '#og-card input{width:100%;box-sizing:border-box;margin:4px 0;padding:11px;border-radius:10px;border:1px solid #2b323b;background:#0c0e12;color:#e8eaee;font:15px system-ui}' +
    '#og-card button{margin:4px 6px 4px 0;padding:10px 14px;border-radius:10px;border:0;background:#c6f432;color:#10140a;font:700 14px system-ui}' +
    '#og-card button.g{background:#232a33;color:#e8eaee}#og-card button.d{background:#3a1c1c;color:#ff8a80}' +
    '#og-card .row{display:flex;align-items:center;justify-content:space-between;padding:6px 0;border-bottom:1px solid #222a33}' +
    '#og-card .mut{color:#9aa3af;font-size:12.5px}#og-card .er{color:#ff8a80;margin-top:8px}' +
    '#og-toast{position:fixed;z-index:99998;left:12px;right:12px;bottom:calc(env(safe-area-inset-bottom,0px) + 80px);background:#232a33;color:#e8eaee;padding:10px 12px;border-radius:12px;font:13px system-ui}';
  var styleEl = $('style', { text: css });

  var chip, banner, dlg, uiErr = '', uiBusy = false;

  function toast(m) {
    var t = $('div', { id: 'og-toast', text: m }); document.body.appendChild(t);
    setTimeout(function () { t.remove(); }, 4000);
  }

  function refresh() {
    if (!chip) return;
    var SY = gs && gs.SY;
    var cls = 'og-chip';
    if (SY && SY.busy) cls = 'busy'; else if (SY && SY.err) cls = 'err'; else if (SY && SY.repo && SY.me && !SY.dirty) cls = 'ok';
    chip.className = cls;
    chip.id = 'og-chip';
    chip.title = SY ? (SY.err || (SY.repo ? ('Sync: ' + (SY.me || 'choose profile')) : 'Set up sync')) : 'Sync';
    if (window.__RO) {
      if (!banner) {
        banner = $('div', { id: 'og-banner' }, [
          $('span', { text: 'Viewing ' + RO_NAME + "'s data (read-only)" }),
          $('button', { text: 'Back to mine', onclick: function () { gs.backToMine(); } })
        ]);
        document.body.appendChild(banner);
      } else banner.firstChild.textContent = 'Viewing ' + RO_NAME + "'s data (read-only)";
    } else if (banner) { banner.remove(); banner = null; }
    if (dlg) renderDialog();
  }

  function ago(t) {
    if (!t) return 'never';
    var s = Math.round((Date.now() - t) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return Math.round(s / 60) + ' min ago';
    if (s < 86400) return Math.round(s / 3600) + ' h ago';
    return new Date(t).toLocaleString();
  }

  var profilesCache = null;
  function closeDialog() { if (dlg) { dlg.remove(); dlg = null; } uiErr = ''; }
  function openDialog() {
    if (dlg) return;
    dlg = $('div', { id: 'og-dlg', onclick: function (e) { if (e.target === dlg) closeDialog(); } });
    document.body.appendChild(dlg);
    profilesCache = null;
    renderDialog();
    if (gs.SY.repo && gs.SY.token) loadProfiles();
  }
  async function loadProfiles() {
    try { profilesCache = await gs.listProfiles(); uiErr = ''; }
    catch (e) { profilesCache = []; uiErr = e.message; }
    renderDialog();
  }
  async function run(fn) {
    uiBusy = true; uiErr = ''; renderDialog();
    try { await fn(); } catch (e) { uiErr = e.message || String(e); }
    uiBusy = false; renderDialog();
  }

  function renderDialog() {
    if (!dlg) return;
    var SY = gs.SY, card = $('div', { id: 'og-card' });
    var kids = [];
    kids.push($('h3', { text: 'Cloud sync' }));
    if (!SY.repo || !SY.token) {
      kids.push($('div', { class: 'mut', text: 'Keeps this phone and your other devices in step through a private GitHub repository. Create a private repo, then a fine-grained token limited to that repo with Contents: read & write.' }));
      var repo = $('input', { placeholder: 'owner/repository', value: SY.repo, autocapitalize: 'none', autocorrect: 'off' });
      var tok = $('input', { placeholder: 'GitHub token', type: 'password', autocapitalize: 'none' });
      kids.push(repo, tok, $('button', {
        text: uiBusy ? 'Connecting…' : 'Connect', onclick: function () {
          run(async function () { await gs.connect(repo.value, tok.value); profilesCache = null; await loadProfiles(); });
        }
      }));
    } else if (!SY.me) {
      kids.push($('div', { class: 'mut', text: 'Connected to ' + SY.repo + '. Who is using this device?' }));
      kids.push($('h4', { text: 'Existing profiles' }));
      if (profilesCache === null) kids.push($('div', { class: 'mut', text: 'Loading…' }));
      else if (!profilesCache.length) kids.push($('div', { class: 'mut', text: 'None yet.' }));
      else (profilesCache).forEach(function (n) {
        kids.push($('div', { class: 'row' }, [$('span', { text: n }), $('button', {
          text: 'This is me', onclick: function () {
            if (gs.hasData(window.__gymStore.getState().S) && !confirm('The data on this device will be replaced by ' + n + "'s cloud data. A copy is kept. Continue?")) return;
            run(function () { return gs.chooseProfile(n, 'join'); });
          }
        })]));
      });
      kids.push($('h4', { text: 'New profile' }));
      var nn = $('input', { placeholder: 'Name (letters, digits, space, - _)', maxlength: '24' });
      kids.push(nn, $('div', { class: 'mut', text: "This device's current data becomes the first copy." }),
        $('button', { text: 'Create', onclick: function () { run(function () { return gs.chooseProfile(nn.value, 'create'); }); } }));
      kids.push($('div', {}, [$('button', { class: 'g', text: 'Disconnect', onclick: function () { gs.disconnect(); renderDialog(); } })]));
    } else {
      kids.push($('div', { class: 'row' }, [
        $('span', { text: 'Profile: ' + SY.me }),
        $('span', { class: 'mut', text: SY.busy ? 'Syncing…' : (SY.err ? 'Error' : (SY.dirty ? 'Pending' : 'Up to date')) })]));
      kids.push($('div', { class: 'mut', text: 'Repo ' + SY.repo + ' · last sync ' + ago(SY.last) }));
      kids.push($('div', {}, [
        $('button', { text: SY.busy ? 'Syncing…' : 'Sync now', onclick: function () { gs.syncNow(true).then(refresh); } }),
        $('button', { class: 'g', text: 'Switch profile', onclick: function () { gs.leaveProfile(); profilesCache = null; loadProfiles(); renderDialog(); } })
      ]));
      var others = (profilesCache || []).filter(function (n) { return n !== SY.me; });
      if (others.length) {
        kids.push($('h4', { text: 'View someone else (read-only)' }));
        others.forEach(function (n) {
          kids.push($('div', { class: 'row' }, [$('span', { text: n }), $('button', {
            class: 'g', text: 'View', onclick: function () {
              run(async function () { await gs.viewProfile(n); closeDialog(); });
            }
          })]));
        });
      }
      var lost = gs.getLost();
      if (lost) {
        kids.push($('h4', { text: 'Safety copy' }));
        kids.push($('div', { class: 'mut', text: 'Replaced ' + ago(lost.at) + ' (' + lost.why + ').' }));
        kids.push($('button', { class: 'g', text: 'Save replaced copy', onclick: function () { exportLost(lost); } }));
      }
      kids.push($('h4', { text: 'Connection' }));
      kids.push($('button', {
        class: 'd', text: 'Disconnect this device', onclick: function () {
          if (confirm('Disconnect? Data stays on this device and in the cloud.')) { gs.disconnect(); renderDialog(); }
        }
      }));
    }
    if (uiErr || (SY.err && SY.repo)) kids.push($('div', { class: 'er', text: uiErr || SY.err }));
    kids.push($('div', {}, [$('button', { class: 'g', text: 'Close', onclick: closeDialog })]));
    kids.forEach(function (k) { card.appendChild(k); });
    dlg.innerHTML = ''; dlg.appendChild(card);
  }

  function exportLost(lost) {
    var json = JSON.stringify(lost.data, null, 2), name = 'opengym-replaced-copy.json';
    if (window.OpenGymNative && window.OpenGymNative.saveFile) { window.OpenGymNative.saveFile(name, json); return; }
    var a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([json], { type: 'application/json' })); a.download = name; a.click();
  }

  // ---------- boot ----------
  function start() {
    if (!window.__gymStore || !window.__gymStore.getState().ready) { setTimeout(start, 100); return; }
    document.head.appendChild(styleEl);
    gs = createGymSync(env());
    window.GymSync = gs;
    window.__gymSaved = function (S) { gs.onSave(S); };
    window.openGymSync = openDialog;
    chip = $('div', { id: 'og-chip', onclick: openDialog }, ['☁', $('i')]);
    document.body.appendChild(chip);
    refresh();

    var SY = gs.SY;
    if (SY.repo && SY.token && SY.me) {
      // cloud first on open: block editing until the first sync finished (max 10 s when offline)
      var ov = $('div', { id: 'og-ov', text: 'Getting your latest data…' });
      document.body.appendChild(ov);
      var done = false, fin = function () { if (!done) { done = true; ov.remove(); } };
      setTimeout(fin, 10000);
      gs.syncNow(false).then(fin, fin);
    }
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden') { if (gs.SY.dirty) gs.syncNow(false); }
      else gs.syncNow(false);
    });
    window.addEventListener('online', function () { gs.syncNow(false); });
    setInterval(function () { if (document.visibilityState === 'visible') gs.syncNow(false); }, 60000);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
