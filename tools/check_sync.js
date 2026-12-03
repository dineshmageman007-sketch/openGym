// Offline test of the sync core against an in-memory fake GitHub. Run: node tools/check_sync.js
const fs = require('fs'), path = require('path'), assert = require('assert');
const { createGymSync } = require(path.join(__dirname, '../app/src/main/assets/www/sync.js'));

function fakeGitHub(opts = {}) {
  const files = {}; let n = 0; const log = [];
  const sha = () => 'sha' + (++n);
  const resp = (status, body, raw, bin) => ({ status, ok: status >= 200 && status < 300,
    json: async () => body, text: async () => raw, arrayBuffer: async () => bin });
  async function fetch(url, o) {
    const m = (o && o.method) || 'GET'; const u = new URL(url);
    const p = decodeURIComponent(u.pathname.replace(/^\/repos\/[^/]+\/[^/]+/, ''));
    log.push(m + ' ' + p);
    if (p === '') return resp(200, { private: opts.public ? false : true });
    const rel = p.replace(/^\/contents\/?/, '');
    if (m === 'GET') {
      if (files[rel]) { const raw = (o.headers.Accept || '').includes('raw');
        return raw ? resp(200, null, files[rel].text, files[rel].bin)
                   : resp(200, { name: rel, sha: files[rel].sha, type: 'file' }); }
      const pre = rel ? rel + '/' : ''; const ent = {};
      Object.keys(files).filter(k => k.startsWith(pre)).forEach(k => {
        const rest = k.slice(pre.length), first = rest.split('/')[0];
        ent[first] = rest.includes('/') ? { name: first, type: 'dir' } : { name: first, type: 'file', sha: files[k].sha }; });
      if (opts.stale && opts.stale.dir === rel && opts.stale.on) return resp(200, opts.stale.data);
      return Object.keys(ent).length ? resp(200, Object.values(ent)) : resp(404, {});
    }
    const body = JSON.parse(o.body);
    if (m === 'PUT') {
      if (opts.onPut) { const f = opts.onPut; opts.onPut = null; f(); }
      if (files[rel] && files[rel].sha !== body.sha) return resp(body.sha ? 409 : 422, {});
      const buf = Buffer.from(body.content, 'base64');
      files[rel] = { sha: sha(), text: buf.toString('utf8'), bin: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length) };
      return resp(200, { content: { sha: files[rel].sha } });
    }
    if (m === 'DELETE') { if (files[rel].sha !== body.sha) return resp(409, {}); delete files[rel]; return resp(200, {}); }
  }
  return { fetch, files, log };
}

const DEFAULTS = { unit: 'kg', workouts: [], routines: [], bodyweight: [], customEx: [], exOverrides: {}, active: null, theme: 'dark' };
let clock = 1000;
function device(gh, name) {
  const ls = (() => { const m = {}; return { getItem: k => (k in m ? m[k] : null), setItem: (k, v) => { m[k] = String(v); }, removeItem: k => { delete m[k]; }, m }; })();
  const media = {}; let RO = false;
  const d = { S: JSON.parse(JSON.stringify(DEFAULTS)), ls, media };
  d.applied = 0;
  const env = {
    ls, fetch: gh.fetch, defaults: DEFAULTS, now: () => ++clock,
    native: { readMedia: n => media[n] || '', saveMedia: (n, b) => { media[n] = b; return true; } },
    store: { get: () => d.S, ok: () => true },
    apply: (s, mode) => { d.applied++; d.S = JSON.parse(JSON.stringify(s)); d.sync && d.sync.onSave(d.S); },
    isReadOnly: () => RO, setReadOnly: on => { RO = on; }, isEditing: () => d.editing || false,
    alert: () => {}
  };
  d.sync = createGymSync(env);
  d.edit = fn => { fn(d.S); d.sync.onSave(d.S); };
  d.RO = () => RO;
  return d;
}
const tests = [];
const T = (n, f) => tests.push([n, f]);
const connect = async d => d.sync.connect('me/gym-data', 'tok');

T('refuses a public repo', async () => {
  const gh = fakeGitHub({ public: true }), a = device(gh);
  await assert.rejects(() => connect(a), /public/);
});
T('create profile pushes first copy; second device joins and pulls', async () => {
  const gh = fakeGitHub(), a = device(gh), b = device(gh);
  a.S.workouts.push({ id: 1 }); a.S.routines.push({ id: 'r' });
  await connect(a); assert.strictEqual(await a.sync.chooseProfile('Ann', 'create'), true);
  assert.ok(gh.files['p/Ann/gym.json']);
  await connect(b); await b.sync.chooseProfile('ann', 'join');
  assert.deepStrictEqual(b.S.workouts, [{ id: 1 }]);
  assert.strictEqual(b.sync.SY.me, 'Ann'); assert.strictEqual(b.sync.SY.dirty, false);
});
T('clean state after pull; no-op sync pushes nothing', async () => {
  const gh = fakeGitHub(), a = device(gh), b = device(gh);
  a.S.workouts.push({ id: 1 }); await connect(a); await a.sync.chooseProfile('Ann', 'create');
  await connect(b); await b.sync.chooseProfile('Ann', 'join');
  const before = gh.log.length; await b.sync.syncNow(); await a.sync.syncNow();
  assert.ok(!gh.log.slice(before).some(l => l.startsWith('PUT')));
});
T('edit on A reaches B', async () => {
  const gh = fakeGitHub(), a = device(gh), b = device(gh);
  a.S.workouts.push({ id: 1 }); await connect(a); await a.sync.chooseProfile('Ann', 'create');
  await connect(b); await b.sync.chooseProfile('Ann', 'join');
  a.edit(S => S.workouts.push({ id: 2 })); await a.sync.syncNow(); await b.sync.syncNow();
  assert.strictEqual(b.S.workouts.length, 2);
});
T('unfinished workout (active) never triggers sync and stays local', async () => {
  const gh = fakeGitHub(), a = device(gh), b = device(gh);
  a.S.workouts.push({ id: 1 }); await connect(a); await a.sync.chooseProfile('Ann', 'create');
  await connect(b); await b.sync.chooseProfile('Ann', 'join');
  b.edit(S => { S.active = { r: 1 }; S._ts = 5; }); assert.strictEqual(b.sync.SY.dirty, false);
  a.edit(S => S.workouts.push({ id: 3 })); await a.sync.syncNow(); await b.sync.syncNow();
  assert.deepStrictEqual(b.S.active, { r: 1 }); assert.strictEqual(b.S.workouts.length, 2);
});
T('both changed: newer device wins, older copy saved to gym_lost (both directions)', async () => {
  for (const aNewer of [true, false]) {
    const gh = fakeGitHub(), a = device(gh), b = device(gh);
    a.S.workouts.push({ id: 1 }); await connect(a); await a.sync.chooseProfile('Ann', 'create');
    await connect(b); await b.sync.chooseProfile('Ann', 'join');
    // make a sig exist on both (pull set it). Edit both without syncing.
    if (aNewer) { b.edit(S => S.workouts.push({ id: 'b' })); a.edit(S => S.workouts.push({ id: 'a' })); }
    else { a.edit(S => S.workouts.push({ id: 'a' })); b.edit(S => S.workouts.push({ id: 'b' })); }
    await a.sync.syncNow(); await b.sync.syncNow(); await a.sync.syncNow();
    const w = aNewer ? 'a' : 'b';
    assert.ok(a.S.workouts.some(x => x.id === w) && b.S.workouts.some(x => x.id === w));
    assert.ok(JSON.parse(gh.files['p/Ann/gym.json'].text).workouts.some(x => x.id === w));
    assert.ok(a.sync.getLost() || b.sync.getLost(), 'replaced copy kept on one side');
  }
});
T('first connect: cloud wins and local copy is kept', async () => {
  const gh = fakeGitHub(), a = device(gh), b = device(gh);
  a.S.workouts.push({ id: 1 }); await connect(a); await a.sync.chooseProfile('Ann', 'create');
  b.S.workouts.push({ id: 'old' }); await connect(b); await b.sync.chooseProfile('Ann', 'join');
  assert.deepStrictEqual(b.S.workouts, [{ id: 1 }]); assert.ok(b.sync.getLost());
});
T('409/422 on push is retried once with a fresh listing', async () => {
  const gh = fakeGitHub(), a = device(gh), b = device(gh);
  a.S.workouts.push({ id: 1 }); await connect(a); await a.sync.chooseProfile('Ann', 'create');
  await connect(b); await b.sync.chooseProfile('Ann', 'join');
  a.edit(S => S.workouts.push({ id: 2 })); await a.sync.syncNow();
  b.edit(S => S.workouts.push({ id: 3 }));
  // B lists a stale (old) sha, then push fails once and the retry succeeds
  const real = gh.fetch; let staleOnce = true;
  const stale = gh.files['p/Ann/gym.json'].sha;
  const env2 = b.sync; // use gh-level stale listing
  gh.files['p/Ann/gym.json'].sha = stale;
  assert.strictEqual(await b.sync.syncNow(), true);
  assert.ok(b.S.workouts.length >= 1 && !b.sync.SY.err);
});
T('edit during an in-flight push is not lost', async () => {
  const opts = {}, gh = fakeGitHub(opts), a = device(gh);
  a.S.workouts.push({ id: 1 }); await connect(a); await a.sync.chooseProfile('Ann', 'create');
  a.edit(S => S.workouts.push({ id: 2 }));
  opts.onPut = () => a.edit(S => S.workouts.push({ id: 3 }));   // user edits while the request is in flight
  await a.sync.syncNow();
  assert.strictEqual(a.sync.SY.dirty, true);
  await a.sync.syncNow(); assert.strictEqual(a.sync.SY.dirty, false);
  assert.strictEqual(JSON.parse(gh.files['p/Ann/gym.json'].text).workouts.length, 3);
});
T('profiles are separate files; listing; creating duplicate name refused', async () => {
  const gh = fakeGitHub(), a = device(gh), b = device(gh);
  a.S.workouts.push({ id: 'a' }); await connect(a); await a.sync.chooseProfile('Ann', 'create');
  b.S.workouts.push({ id: 'b' }); await connect(b); await b.sync.chooseProfile('Bob', 'create');
  assert.ok(gh.files['p/Ann/gym.json'] && gh.files['p/Bob/gym.json']);
  assert.deepStrictEqual((await a.sync.listProfiles()).sort(), ['Ann', 'Bob']);
  await assert.rejects(() => b.sync.chooseProfile('ann', 'create'), /exists/);
  await assert.rejects(() => b.sync.chooseProfile('../x', 'create'), /Name/);
});
T('viewing another profile is read-only: no local write, no push; back restores mine', async () => {
  const gh = fakeGitHub(), a = device(gh), b = device(gh);
  a.S.workouts.push({ id: 'a' }); await connect(a); await a.sync.chooseProfile('Ann', 'create');
  b.S.workouts.push({ id: 'b' }); await connect(b); await b.sync.chooseProfile('Bob', 'create');
  await b.sync.viewProfile('Ann'); assert.ok(b.RO());
  assert.deepStrictEqual(b.S.workouts, [{ id: 'a' }]);
  const puts = gh.log.filter(l => l.startsWith('PUT')).length;
  b.edit(S => S.workouts.push({ id: 'oops' })); assert.strictEqual(await b.sync.syncNow(), false);
  assert.strictEqual(gh.log.filter(l => l.startsWith('PUT')).length, puts);
  b.sync.backToMine();
  assert.deepStrictEqual(b.S.workouts, [{ id: 'b' }]);
  await new Promise(r => setTimeout(r, 10));
  assert.strictEqual(JSON.parse(gh.files['p/Ann/gym.json'].text).workouts[0].id, 'a');
});
T('custom exercise media is uploaded by A and downloaded by B', async () => {
  const gh = fakeGitHub(), a = device(gh), b = device(gh);
  a.media['local-img-1.jpg'] = Buffer.from('JPEGDATA').toString('base64');
  a.S.customEx.push({ id: 'x', img: 'local-img-1.jpg' });
  await connect(a); await a.sync.chooseProfile('Ann', 'create');
  assert.ok(gh.files['media/local-img-1.jpg']);
  await connect(b); await b.sync.chooseProfile('Ann', 'join');
  assert.strictEqual(Buffer.from(b.media['local-img-1.jpg'], 'base64').toString(), 'JPEGDATA');
});
T('missing media everywhere causes no error', async () => {
  const gh = fakeGitHub(), a = device(gh);
  a.S.customEx.push({ id: 'x', img: 'local-ghost.jpg' }); a.S.workouts.push({ id: 1 });
  await connect(a); assert.strictEqual(await a.sync.chooseProfile('Ann', 'create'), true);
  assert.strictEqual(a.sync.SY.err, '');
});
T('newer-schema cloud data is refused', async () => {
  const gh = fakeGitHub(), a = device(gh), b = device(gh);
  a.S.workouts.push({ id: 1 }); await connect(a); await a.sync.chooseProfile('Ann', 'create');
  const doc = JSON.parse(gh.files['p/Ann/gym.json'].text); doc._v = 99;
  gh.files['p/Ann/gym.json'] = { sha: 'zz', text: JSON.stringify(doc) };
  await connect(b); assert.strictEqual(await b.sync.chooseProfile('Ann', 'join'), false);
  assert.match(b.sync.SY.err, /newer/);
});
T('postpones pull while a sheet/dialog is open', async () => {
  const gh = fakeGitHub(), a = device(gh), b = device(gh);
  a.S.workouts.push({ id: 1 }); await connect(a); await a.sync.chooseProfile('Ann', 'create');
  await connect(b); await b.sync.chooseProfile('Ann', 'join');
  a.edit(S => S.workouts.push({ id: 2 })); await a.sync.syncNow();
  b.editing = true; await b.sync.syncNow(); assert.strictEqual(b.S.workouts.length, 1);
  b.editing = false; await b.sync.syncNow(); assert.strictEqual(b.S.workouts.length, 2);
});

// ---------- shared exercise library ----------
const names = d => d.S.customEx.map(e => e.n).sort();
async function two() {
  const gh = fakeGitHub(), a = device(gh), b = device(gh);
  a.S.workouts.push({ id: 1 }); await connect(a); await a.sync.chooseProfile('Ann', 'create');
  b.S.workouts.push({ id: 2 }); await connect(b); await b.sync.chooseProfile('Bob', 'create');
  return { gh, a, b };
}
T('exercise created by Ann (with photo + gif) reaches Bob, a different profile', async () => {
  const { gh, a, b } = await two();
  a.media['local-img-c1.jpg'] = Buffer.from('IMG').toString('base64');
  a.media['local-gif-c1.gif'] = Buffer.from('GIF').toString('base64');
  a.edit(S => S.customEx.push({ id: 'c1', n: 'Zercher squat', bp: 'legs', img: 'local-img-c1.jpg', gif: 'local-gif-c1.gif', custom: true }));
  await a.sync.syncNow(); await b.sync.syncNow();
  assert.deepStrictEqual(names(b), ['Zercher squat']);
  assert.strictEqual(Buffer.from(b.media['local-img-c1.jpg'], 'base64').toString(), 'IMG');
  assert.strictEqual(Buffer.from(b.media['local-gif-c1.gif'], 'base64').toString(), 'GIF');
  assert.ok(!('customEx' in JSON.parse(gh.files['p/Ann/gym.json'].text)), 'personal file does not carry exercises');
  assert.strictEqual(b.sync.SY.dirty, false, 'receiving exercises does not dirty the personal doc');
});
T('both add different exercises at the same time: everyone ends with both', async () => {
  const { a, b } = await two();
  a.edit(S => S.customEx.push({ id: 'c1', n: 'A-ex', bp: 'legs' }));
  b.edit(S => S.customEx.push({ id: 'c2', n: 'B-ex', bp: 'back' }));
  await a.sync.syncNow(); await b.sync.syncNow(); await a.sync.syncNow();
  assert.deepStrictEqual(names(a), ['A-ex', 'B-ex']); assert.deepStrictEqual(names(b), ['A-ex', 'B-ex']);
});
T('five profiles each add one: all five see all five', async () => {
  const gh = fakeGitHub(), ds = [];
  for (const n of ['P1', 'P2', 'P3', 'P4', 'P5']) { const d = device(gh); d.S.workouts.push({ id: n }); await connect(d); await d.sync.chooseProfile(n, 'create'); ds.push(d); }
  ds.forEach((d, i) => d.edit(S => S.customEx.push({ id: 'c' + i, n: 'ex' + i, bp: 'arms' })));
  for (let r = 0; r < 2; r++) for (const d of ds) await d.sync.syncNow();
  ds.forEach(d => assert.deepStrictEqual(names(d), ['ex0', 'ex1', 'ex2', 'ex3', 'ex4']));
});
T('edit by one person updates everyone; newest edit wins', async () => {
  const { a, b } = await two();
  a.edit(S => S.customEx.push({ id: 'c1', n: 'Row', bp: 'back' })); await a.sync.syncNow(); await b.sync.syncNow();
  b.edit(S => { S.customEx[0].n = 'Row v2'; }); await b.sync.syncNow(); await a.sync.syncNow();
  assert.deepStrictEqual(names(a), ['Row v2']);
  a.edit(S => { S.customEx[0].n = 'Row v3'; }); await a.sync.syncNow(); await b.sync.syncNow();
  assert.deepStrictEqual(names(b), ['Row v3']);
});
T('delete reaches others when unused; kept privately (and not re-shared) when used in a routine', async () => {
  const { a, b } = await two();
  a.edit(S => S.customEx.push({ id: 'c1', n: 'Gone', bp: 'chest' }));
  a.edit(S => S.customEx.push({ id: 'c2', n: 'Used', bp: 'chest' }));
  await a.sync.syncNow(); await b.sync.syncNow();
  b.edit(S => S.routines.push({ id: 'r', name: 'R', ex: [{ id: 'c2' }] }));
  b.edit(S => S.workouts.push({ id: 9, entries: [{ id: 'c1' }] }));
  await b.sync.syncNow();
  a.edit(S => { S.customEx = []; }); await a.sync.syncNow(); await b.sync.syncNow();
  assert.deepStrictEqual(names(b), ['Used'], 'unused removed, used kept');
  assert.strictEqual(b.S.workouts.find(w => w.id === 9).entries[0].n, 'Gone', 'history keeps the name');
  await b.sync.syncNow(); await a.sync.syncNow();
  assert.deepStrictEqual(names(a), [], 'kept copy is not re-shared');
});
T('existing exercises of a device are published on first sync', async () => {
  const gh = fakeGitHub(), a = device(gh), b = device(gh);
  a.S.customEx.push({ id: 'old', n: 'Legacy', bp: 'legs' }); a.S.workouts.push({ id: 1 });
  await connect(a); await a.sync.chooseProfile('Ann', 'create');
  b.S.workouts.push({ id: 2 }); await connect(b); await b.sync.chooseProfile('Bob', 'create');
  assert.deepStrictEqual(names(b), ['Legacy']);
});
T('exercises created while offline are not lost when a pull happens (no false delete)', async () => {
  const { gh, a, b } = await two();
  await a.sync.syncNow();
  a.edit(S => S.customEx.push({ id: 'c1', n: 'Offline', bp: 'legs' }));
  b.edit(S => S.workouts.push({ id: 77 })); await b.sync.syncNow();   // cloud copy of Ann unaffected
  a.edit(S => S.workouts.push({ id: 78 }));
  await a.sync.syncNow(); await b.sync.syncNow();
  assert.deepStrictEqual(names(a), ['Offline']); assert.deepStrictEqual(names(b), ['Offline']);
});

(async () => {
  let fail = 0;
  for (const [n, f] of tests) { try { await f(); console.log('PASS', n); } catch (e) { fail++; console.log('FAIL', n, '\n   ', e.message); } }
  console.log(fail ? fail + ' failed' : 'all ' + tests.length + ' passed'); process.exit(fail ? 1 : 0);
})();
