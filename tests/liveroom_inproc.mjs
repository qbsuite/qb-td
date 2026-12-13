// liveroom_inproc.mjs — the live room's side of shared games (buzzer/worker.js
// LiveRoom) in this process, on a stand-in for Cloudflare's Durable Object
// context: sockets with tags and attachments, heartbeat times, storage in a
// Map. What it checks are the room's defenses against a page whose copy of
// a game fell out of step (12/12: a laptop behind by a question and a
// bonus flipped the public score 350-350 <-> 320-310):
// - a score from a page behind the room's copy is turned down (g.stale)
//   and never reaches the viewers; one in step goes out as before, and a
//   page from before (no s) is taken as before
// - a game's rows reach a page whose heartbeat went quiet (a slowed or
//   frozen tab still has the game open)
// - a put made on a row another page changed since comes back to merge
//   (g.ok behind); one on the page's own newer row goes in
// - g.sync answers with the rows a page is missing, the ones the room
//   lost, and who is here
// The real room over the network: tests/e2e_live.js; pages: e2e_share.mjs.
import assert from 'node:assert/strict';

globalThis.WebSocketRequestResponsePair = class { constructor(a, b) { this.a = a; this.b = b; } };
const { LiveRoom } = await import('../buzzer/worker.js');

let passed = 0;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

function makeRoom() {
  const socks = [];
  const store = new Map();
  const ctx = {
    setWebSocketAutoResponse() {},
    getWebSockets: (tag) => socks.filter((w) => !tag || w.tags.includes(tag)),
    getWebSocketAutoResponseTimestamp: (w) => w.hb,
    storage: {
      async get(k) { if (Array.isArray(k)) return new Map(k.filter((x) => store.has(x)).map((x) => [x, structuredClone(store.get(x))])); return structuredClone(store.get(k)); },
      async put(obj) { for (const [k, v] of Object.entries(obj)) store.set(k, structuredClone(v)); },
      async getAlarm() { return null; }, async setAlarm() {}, async deleteAll() { store.clear(); },
    },
  };
  const room = new LiveRoom(ctx, {});
  const sock = (tag, att = {}) => {
    const w = {
      tags: [tag], readyState: 1, got: [], hb: new Date(), att: { role: tag, at: Date.now(), ...att },
      send(m) { w.got.push(JSON.parse(m)); },
      serializeAttachment(a) { w.att = structuredClone(a); }, deserializeAttachment() { return structuredClone(w.att); },
      last(t) { return [...w.got].reverse().find((m) => m.t === t); },
      all(t) { return w.got.filter((m) => m.t === t); },
    };
    socks.push(w);
    return w;
  };
  const say = (w, obj) => room.webSocketMessage(w, JSON.stringify(obj));
  return { room, sock, say, store };
}
const score = (s) => ({ t: 'score', round: 11, a: 'Hull', b: 'McCullar', sa: 350, sb: 350, tu: 19, of: 20, ...s });

async function twoPages() {
  const r = makeRoom();
  const viewer = r.sock('v');
  const p1 = r.sock('s', { room: 867 }), p2 = r.sock('s', { room: 867 });
  await r.say(p1, { t: 'g.join', g: 'gamea1', p: 'pageone1', since: 0, q: 1, w: -1 });
  await r.say(p1, { t: 'g.put', n: 0, rows: [{ k: 'm', v: 'META', b: 0 }], keep: true });
  await r.say(p1, { t: 'g.put', n: 1, rows: [{ k: 'c0', v: 'x0', b: 0 }, { k: 'c1', v: 'x1', b: 0 }], keep: true });
  await r.say(p2, { t: 'g.join', g: 'gamea1', p: 'pagetwo2', since: 0, q: 1, w: -1 });
  // (p1 hears p2 came, and keeps what it holds, as a page does: here nothing)
  await r.say(p1, { t: 'g.keep', rows: [] });
  return { ...r, viewer, p1, p2 };
}

test('a score from a page behind the room\'s copy is turned down; in step, it goes out', async () => {
  const { say, viewer, p1, p2 } = await twoPages();
  const s1 = p1.last('g.ok').rows.find((x) => x.k === 'c1').s;
  await say(p1, { t: 'g.put', n: 2, rows: [{ k: 'c1', v: 'x1b', b: s1 }] }); // the reader's next mark
  const top = p1.last('g.ok').rows[0].s;
  const before = viewer.all('score').length;
  await say(p2, score({ sa: 320, sb: 310, s: s1 })); // the scorekeeper's copy, one row behind
  assert.equal(viewer.all('score').length, before, 'the viewers never see it');
  assert.deepEqual(p2.last('g.stale'), { t: 'g.stale', s: top });
  await say(p1, score({ s: top }));
  assert.equal(viewer.last('score').sa, 350, 'in step: out');
  await say(p2, score({ s: top }));
  assert.equal(viewer.all('score').length, before + 2, 'caught up: out too');
});

test('a page that missed the others\' rows and then marks: its own newer row doesn\'t make it look in step', async () => {
  const { say, viewer, p1, p2 } = await twoPages();
  const s1 = p1.last('g.ok').rows.find((x) => x.k === 'c1').s;
  await say(p1, { t: 'g.put', n: 2, rows: [{ k: 'c1', v: 'reader', b: s1 }] });
  const readerTop = p1.last('g.ok').rows[0].s;
  // p2 (frozen meanwhile) wakes with s1 and marks c0: its own row is the newest in the game
  const c0 = p1.all('g.ok')[1].rows.find((x) => x.k === 'c0').s;
  await say(p2, { t: 'g.put', n: 1, rows: [{ k: 'c0', v: 'keeper', b: c0 }] });
  assert.ok(p2.last('g.ok').rows[0].s > readerTop, 'its own row is newer');
  const before = viewer.all('score').length;
  await say(p2, score({ sa: 15, sb: 0, s: s1 }));
  assert.equal(viewer.all('score').length, before, 'turned down all the same');
  assert.equal(p2.last('g.stale').s, readerTop, 'caught up means the reader\'s row');
});

test('a page from before (no s) and a page on no shared game: scores go out as before', async () => {
  const { say, sock, viewer, p2 } = await twoPages();
  await say(p2, score({ sa: 1, sb: 2 }));
  assert.equal(viewer.last('score').sa, 1);
  const solo = sock('s', { room: 5 });
  await say(solo, score({ sa: 7, sb: 8, s: 1 }));
  assert.equal(viewer.last('score').sa, 7);
});

test('a game\'s rows reach a page whose heartbeat went quiet; it isn\'t counted as here', async () => {
  const { say, p1, p2 } = await twoPages();
  p2.hb = new Date(Date.now() - 60000); // a tab the browser slowed: no heartbeat for a minute
  const n = p2.all('g.rows').length;
  await say(p1, { t: 'g.put', n: 2, rows: [{ k: 'c0', v: 'x0b', b: p1.last('g.ok').rows[0].s }] });
  assert.equal(p2.all('g.rows').length, n + 1, 'the row reached it');
  assert.deepEqual(p2.last('g.rows').rows.map((x) => Object.keys(x).sort()), [['k', 's', 'v']], 'who wrote it stays with the room');
  await say(p1, { t: 'g.sync', have: {} });
  assert.deepEqual(p1.last('g.synced').peers, [], 'quiet: not here');
});

test('a put made on a row another page changed since comes back to merge; on its own newer row it goes in', async () => {
  const { say, p1, p2 } = await twoPages();
  const s0 = p1.last('g.ok').rows.find((x) => x.k === 'c0').s;
  await say(p1, { t: 'g.put', n: 2, rows: [{ k: 'c0', v: 'reader', b: s0 }] });
  const s1 = p1.last('g.ok').rows[0].s;
  // p2 marked c0 on the copy it had (s0), and c1, in one put
  const c1 = p1.all('g.ok')[1].rows.find((x) => x.k === 'c1').s;
  await say(p2, { t: 'g.put', n: 1, rows: [{ k: 'c0', v: 'keeper', b: s0 }, { k: 'c1', v: 'keeper1', b: c1 }] });
  const ok = p2.last('g.ok');
  assert.deepEqual(ok.behind, [{ k: 'c0', s: s1, v: 'reader' }], 'c0 back, with the room\'s row');
  assert.deepEqual(ok.rows.map((x) => x.k), ['c1'], 'c1 (nobody else changed it) in');
  assert.equal(p1.last('g.rows').rows.some((x) => x.v === 'keeper'), false, 'the stale c0 never reached the reader');
  // p1's second put before its first's stamp came back (b still s0): its own row, in
  await say(p1, { t: 'g.put', n: 3, rows: [{ k: 'c0', v: 'reader2', b: s0 }] });
  assert.equal(p1.last('g.ok').behind, undefined);
  // a page from before (no b): in, as before
  await say(p2, { t: 'g.put', n: 2, rows: [{ k: 'c0', v: 'old page' }] });
  assert.equal(p2.last('g.ok').rows[0].k, 'c0');
});

test('g.sync: the rows a page is missing, the ones the room lost, who is here; the others hear of it', async () => {
  const { say, p1, p2, room } = await twoPages();
  const ok = p1.all('g.ok')[1].rows;
  const s0 = ok.find((x) => x.k === 'c0').s, s1 = ok.find((x) => x.k === 'c1').s;
  const peersBefore = p1.all('g.peer').length;
  await say(p2, { t: 'g.sync', have: { m: p1.all('g.ok')[0].rows[0].s, c0: s0, c5: 99, c1: s1 - 1, zz: 4 } });
  const got = p2.last('g.synced');
  assert.equal(got.g, 'gamea1');
  assert.deepEqual(got.rows.map((x) => x.k), ['c1'], 'c1 newer in the room');
  assert.deepEqual(got.want, ['c5'], 'c5 the room lost (zz is no row)');
  assert.deepEqual(got.peers.map((x) => x.id), ['pageone1']);
  assert.equal(p1.all('g.peer').length, peersBefore + 1, 'p1 hears p2 is here');
  // a room that slept: its memory gone, the saved copy read back
  room.docs.clear();
  await say(p2, { t: 'g.sync', have: { m: p1.all('g.ok')[0].rows[0].s, c0: s0, c1: s1 } });
  assert.deepEqual(p2.last('g.synced').rows, []);
  assert.deepEqual(p2.last('g.synced').want, []);
});

test('the room slept with a put not kept, and a page rejoined: the others send it back, and the rejoined page\'s older score never shows', async () => {
  const { say, sock, viewer, p1, p2, room, store } = await twoPages();
  const saved = store.get('g:gamea1');
  assert.ok(Object.values(saved.rows).every((r) => r.w === 'pageone1'), 'who wrote each row is saved');
  const c1 = p1.all('g.ok')[1].rows.find((x) => x.k === 'c1').s;
  // the reader marks question 2 (c1) and stays on it: put, not kept
  await say(p1, { t: 'g.put', n: 2, rows: [{ k: 'c1', v: 'Q2-READER', b: c1 }] });
  const q2 = p1.last('g.ok').rows[0].s;
  await say(p1, score({ sa: 350, sb: 350, s: 0 }));
  assert.equal(viewer.last('score').sa, 350);
  // the room sleeps: its memory goes (its stamp too)
  room.docs.clear(); room.last = 0;
  // the scorekeeper's laptop comes back on a new socket
  p2.readyState = 3;
  const p2b = sock('s', { room: 867 });
  await say(p2b, { t: 'g.join', g: 'gamea1', p: 'pagetwo2', since: c1, q: 1, w: -1 });
  assert.ok(p1.last('g.lost'), 'the reader is asked for everything');
  assert.ok(!p2b.last('g.doc').rows.some((r) => r.k === 'c1' && r.v === 'Q2-READER'), 'the room no longer has question 2');
  const n = viewer.all('score').length;
  await say(p2b, score({ sa: 320, sb: 310, s: c1 })); // its older copy's score, at once
  assert.equal(viewer.all('score').length, n, 'held: nobody hears it');
  assert.equal(p2b.last('g.stale'), undefined, 'and not answered yet');
  // the reader sends everything back (its own rows marked o)
  await say(p1, { t: 'g.keep', rows: [{ k: 'c0', s: p1.all('g.ok')[1].rows.find((x) => x.k === 'c0').s, v: 'x0', o: 1 }, { k: 'c1', s: q2, v: 'Q2-READER', o: 1 }] });
  assert.ok(p2b.all('g.rows').some((m) => m.rows.some((r) => r.k === 'c1' && r.s === q2 && r.v === 'Q2-READER')), 'the room has question 2 again, and the rejoined page gets it');
  assert.equal(store.get('g:gamea1').rows.c1.v, 'Q2-READER', 'written');
  assert.equal(viewer.all('score').length, n, 'the older score still never shown');
  assert.deepEqual(p2b.last('g.stale'), { t: 'g.stale', s: q2 }, 'turned down, with what to catch up to');
  await say(p2b, score({ sa: 350, sb: 350, s: q2 }));
  assert.equal(viewer.all('score').length, n + 1, 'caught up: it goes');
});

test('a woken room whose pages answer at once cancels its wait (a pending timer keeps the room awake, billed)', async () => {
  const { say, p1, p2, room } = await twoPages();
  room.docs.clear();
  const realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout;
  const live = new Set();
  globalThis.setTimeout = (fn, ms) => { const t = realSet(fn, ms); live.add(t); return t; };
  globalThis.clearTimeout = (t) => { live.delete(t); realClear(t); };
  try {
    await say(p1, { t: 'g.sync', have: {} }); // reads the game back: both asked
    assert.equal(live.size, 1, 'one wait');
    await say(p1, { t: 'g.keep', rows: [] });
    await say(p2, { t: 'g.keep', rows: [] });
    assert.equal(live.size, 0, 'cancelled once both answered');
    assert.equal(room.docs.get('gamea1').cold, null);
  } finally { globalThis.setTimeout = realSet; globalThis.clearTimeout = realClear; }
});

test('a woken room whose other page never answers lets the scores go after COLD_MS', async () => {
  const { say, viewer, p1, p2, room } = await twoPages();
  room.docs.clear();
  const c0 = p1.all('g.ok')[1].rows.find((x) => x.k === 'c0').s;
  await say(p1, { t: 'g.put', n: 2, rows: [{ k: 'c0', v: 'again', b: c0 }] }); // reads the game back: p2 asked
  assert.ok(p2.last('g.lost'));
  const top = p1.last('g.ok').rows[0].s;
  const n = viewer.all('score').length;
  await say(p1, score({ sa: 1, sb: 1, s: 0 }));
  assert.equal(viewer.all('score').length, n, 'held while p2 may have rows the room lost');
  await new Promise((r) => setTimeout(r, 3100));
  assert.equal(viewer.all('score').length, n + 1, 'then sent');
  assert.ok(top > 0);
});

test('a keep sent back after the room slept is taken though the woken room\'s own stamp starts again; one from the future is not', async () => {
  const { say, p1, p2, room, store } = await twoPages();
  const c0 = p1.all('g.ok')[1].rows.find((x) => x.k === 'c0').s;
  await say(p1, { t: 'g.put', n: 2, rows: [{ k: 'c0', v: 'unkept', b: c0 }] });
  const s = p1.last('g.ok').rows[0].s;
  room.docs.clear(); room.last = 0;
  await say(p1, { t: 'g.keep', rows: [{ k: 'c0', s, v: 'unkept', o: 1 }, { k: 'c5', s: Date.now() * 100 + 100000, v: 'forged' }] });
  assert.equal(store.get('g:gamea1').rows.c0.v, 'unkept');
  assert.equal(store.get('g:gamea1').rows.c5, undefined, 'the forged future stamp refused');
});

test('a page joining while another is on the game: its score waits until that one has sent what it held', async () => {
  const r = makeRoom();
  const viewer = r.sock('v');
  const p1 = r.sock('s', { room: 867 }), p2 = r.sock('s', { room: 867 });
  await r.say(p1, { t: 'g.join', g: 'gamea1', p: 'pageone1', since: 0, q: 1, w: -1 });
  await r.say(p1, { t: 'g.put', n: 1, rows: [{ k: 'c0', v: 'x0', b: 0 }], keep: true });
  await r.say(p2, { t: 'g.join', g: 'gamea1', p: 'pagetwo2', since: 0, q: 1, w: -1 });
  const top = p1.last('g.ok').rows[0].s;
  await r.say(p2, score({ sa: 10, sb: 0, s: top }));
  assert.equal(viewer.all('score').length, 0, 'held');
  // p1 held a mark alone (not sent live): it goes now, then its keep
  await r.say(p1, { t: 'g.put', n: 2, rows: [{ k: 'c1', v: 'held', b: 0 }], keep: true });
  await r.say(p1, { t: 'g.keep', rows: [] });
  assert.ok(p2.last('g.stale'), 'p2\'s score, short of p1\'s mark, turned down');
  assert.equal(viewer.all('score').length, 0);
});

test('the TD looking in (read-only) isn\'t counted as in the game, nor waited on after a wake', async () => {
  const { say, sock, p1, p2, room } = await twoPages();
  const td = sock('s', { room: 867 });
  await say(td, { t: 'g.join', g: 'gamea1', p: 'tdwatch1', since: 0, q: 1, w: -1, ro: 1 });
  const lister = sock('s', { room: 867 });
  await say(lister, { t: 'g.list' });
  assert.equal(lister.last('g.games').games.find((x) => x.g === 'gamea1').eds, 2, 'the two editors, not the TD');
  assert.ok(p1.all('g.peer').some((x) => x.id === 'tdwatch1' && x.ro === 1), 'pages know it is read-only');
  room.docs.clear();
  await say(p1, { t: 'g.sync', have: {} }); // reads the game back
  assert.ok(!td.last('g.lost'), 'the TD isn\'t asked');
  assert.ok(p2.last('g.lost') && p2.last('g.lost').have, 'the editors are, with the room\'s stamps');
  // Editing: counted
  await say(td, { t: 'g.here', q: 1, w: -1 });
  assert.equal(lister.last('g.games').games.find((x) => x.g === 'gamea1').eds, 3);
});

test('a page heard from not within 75 s isn\'t counted; one never heard from counts from its joining', async () => {
  const { say, sock, p1, p2 } = await twoPages();
  const lister = sock('s', { room: 867 });
  p2.hb = new Date(Date.now() - 60000);
  await say(lister, { t: 'g.list' });
  assert.equal(lister.last('g.games').games[0].eds, 2, 'a minute quiet (a hidden tab): still in it');
  p2.hb = new Date(Date.now() - 80000);
  p1.hb = null; p1.att.at = Date.now() - 80000;
  await say(lister, { t: 'g.list' });
  assert.equal(lister.last('g.games').games[0].eds, 0, 'quiet 80 s, and never heard from for 80 s: gone');
});

test('a game uploaded: a held or late score of it doesn\'t bring it back as live; another game of the room does show; other rounds keep their sheets', async () => {
  const { say, sock, viewer, p1, p2, room } = await twoPages();
  const hi = () => Date.now() * 100 + 1e6;
  await say(p1, score({ round: 6, sa: 300, s: hi() }));
  room.sheets.set(867, { 5: { sh: [[1, 10, null, '111', null, 40, 0]] }, 6: { sh: [[1, 10, null, '111', null, 40, 0]] } });
  room.held.set('gamea1', new Map([[p2, score({ round: 6, sa: 300 })]]));
  room.endScore(867, 6); // the upload's notice
  assert.equal(room.held.get('gamea1').size, 0, 'the held score dropped');
  assert.ok(room.sheets.get(867)[5] && !room.sheets.get(867)[6], 'round 5\'s sheet stays');
  const n = viewer.all('score').length;
  await say(p2, score({ round: 6, sa: 310, s: hi() }));
  assert.equal(viewer.all('score').length, n, 'the other laptop\'s late score of the ended game: not sent');
  // a new game of the same room and round (another game id): shown
  const p3 = sock('s', { room: 867 });
  await say(p3, { t: 'g.join', g: 'gameb2', p: 'pagethr3', since: 0, q: 1, w: -1 });
  await say(p3, score({ round: 6, sa: 5, sb: 0, s: hi() }));
  assert.equal(viewer.all('score').length, n + 1, 'another game: sent');
});

test('rows the room won\'t take are named; a put too big to read is answered', async () => {
  const { say, p1 } = await twoPages();
  await say(p1, { t: 'g.put', n: 9, rows: [{ k: 'zz', v: 'x', b: 0 }, { k: 'c5', v: 'x'.repeat(17 * 1024), b: 0 }, { k: 'c6', v: 'ok', b: 0 }] });
  const ok = p1.last('g.ok');
  assert.deepEqual(ok.refused.sort(), ['c5', 'zz']);
  assert.deepEqual(ok.rows.map((x) => x.k), ['c6']);
  await say(p1, { t: 'g.put', n: 10, rows: [{ k: 'pk', v: 'x'.repeat(1300000) }] });
  assert.deepEqual(p1.last('g.full'), { t: 'g.full', n: 10 });
});

test('the close alarm: a token from before the start can\'t pull it earlier; the Worker\'s notice sets it', async () => {
  const r = makeRoom();
  let alarm = null;
  r.room.ctx.storage.getAlarm = async () => alarm;
  r.room.ctx.storage.setAlarm = async (t) => { alarm = t; };
  const later = Date.now() + 72 * 3600e3, sooner = Date.now() + 5 * 3600e3;
  await r.room.closeAt(later);
  await r.room.closeAt(sooner);
  assert.equal(alarm, later, 'a stale page\'s earlier close: ignored');
  await r.room.fetch({ url: 'https://live/notify', json: async () => ({ k: 'close', closes: sooner }), headers: new Map() });
  assert.equal(alarm, sooner, 'the Worker\'s own close: taken');
});

test('a page taking over a game is told how far it has got (tu)', async () => {
  const { say, sock, p1 } = await twoPages();
  await say(p1, score({ tu: 14, s: 0 }));
  const p3 = sock('s', { room: 867 });
  await say(p3, { t: 'g.join', g: 'gamea1', p: 'pagethr3', since: 0, q: 0, w: -1 });
  assert.equal(p3.last('g.doc').tu, 14);
});

for (const [name, fn] of tests) {
  try { await fn(); passed++; console.log('  ok ' + name); } catch (e) { console.log('  FAIL ' + name + '\n    ' + (e && e.stack || e)); process.exitCode = 1; }
}
console.log(`live room in process: ${passed} passed, ${tests.length - passed} failed`);
