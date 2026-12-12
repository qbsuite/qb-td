// share_engine.mjs — shared games without a browser or a Worker:
// share_modaq.js (a MODAQ game as rows and back, on MODAQ's own classes)
// and share.js (the sync between pages) against a small stand-in for the
// live room that follows LiveRoom's rules (stamps, puts in memory, keeps
// written, rows newer than `since` on joining). The real room is checked
// by tests/e2e_live.js, and the pages in Chrome by tests/e2e_share.mjs.
import assert from 'node:assert/strict';
import { runInAction, configure } from 'mobx';

globalThis.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };
const { shareGame, shareKey, seal, unseal } = await import('../app/js/share.js');
const { gameRows, applyRows, storeFromRows } = await import('../app/js/share_modaq.js');
const { GameState } = await import('modaq/src/state/GameState.js');
const { PacketState, Tossup, Bonus } = await import('modaq/src/state/PacketState.js');
const { Player } = await import('modaq/src/state/TeamState.js');
const GameFormats = await import('modaq/src/state/GameFormats.js');
configure({ enforceActions: 'never' });

let passed = 0;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, what, ms = 8000) => { const end = Date.now() + ms; while (!fn()) { if (Date.now() > end) throw new Error('timed out: ' + what); await sleep(5); } };

/* ---------- a MODAQ game ---------- */

function newGame() {
  const app = { game: new GameState(), uiState: { cycleIndex: 0, selectedWordIndex: -1 } };
  const p = new PacketState();
  p.setTossups(Array.from({ length: 4 }, (_, i) => new Tossup(`Tossup ${i + 1} alpha beta gamma (*) delta epsilon.`, `answer ${i + 1}`)));
  p.setBonuses(Array.from({ length: 4 }, (_, i) => new Bonus(`Bonus ${i + 1} leadin.`, [1, 2, 3].map((j) => ({ question: `Part ${j}.`, answer: `b${j}`, value: 10 })))));
  p.setName('Round 1.json');
  runInAction(() => {
    app.game.setGameFormat({ ...GameFormats.ACFGameFormat, regulationTossupCount: 4 });
    app.game.addNewPlayers(['A1', 'A2', 'B1', 'B2'].map((n) => new Player(n, n[0] === 'A' ? 'Alpha' : 'Beta', true)));
    app.game.loadPacket(p);
  });
  const meta = { a: 'Alpha', b: 'Beta', round: 1, packet: 'Round 1.json', t: 'T', room: 'Room 1', started: 1, tb: { t: 4, b: 4, tu: [], bo: [] }, reached: 1, rt: { slug: 's' } };
  return { app, meta };
}
const player = (app, name) => app.game.players.find((p) => p.name === name);
function correct(app, ci, name, pos = 2) {
  const g = app.game;
  runInAction(() => g.cycles[ci].addCorrectBuzz({ player: player(app, name), position: pos, points: 15, isLastWord: false }, g.getTossupIndex(ci), g.gameFormat, g.getBonusIndex(ci), 3));
}
function neg(app, ci, name, pos = 1) {
  const g = app.game;
  runInAction(() => g.cycles[ci].addWrongBuzz({ player: player(app, name), position: pos, points: -5, isLastWord: false }, g.getTossupIndex(ci), g.gameFormat));
}
const part = (app, ci, i, team, pts) => runInAction(() => app.game.cycles[ci].setBonusPartAnswer(i, team, pts));
const same = (x, y) => assert.deepEqual(Object.fromEntries(gameRows(x.app, x.meta)), Object.fromEntries(gameRows(y.app, y.meta)));

test('a game read back from its rows is the same game, scores and all', () => {
  const x = newGame(), y = newGame();
  correct(x.app, 0, 'A1'); part(x.app, 0, 0, 'Alpha', 10); neg(x.app, 1, 'B2');
  const rows = [...gameRows(x.app, x.meta)].map(([k, text]) => ({ k, text }));
  applyRows(y.app, y.meta, rows);
  same(x, y);
  assert.deepEqual(y.app.game.finalScore, x.app.game.finalScore);
  assert.deepEqual(y.app.game.finalScore, [20, -5]); // ACF: no powers
});

test('only rows that changed differ; a row put in place keeps its Cycle', () => {
  const x = newGame(), y = newGame();
  const before = gameRows(x.app, x.meta);
  neg(x.app, 2, 'A2');
  const after = gameRows(x.app, x.meta);
  assert.deepEqual([...after.keys()].filter((k) => after.get(k) !== before.get(k)), ['c2']);
  const held = y.app.game.cycles[2];
  applyRows(y.app, y.meta, [{ k: 'c2', text: after.get('c2') }]);
  assert.equal(y.app.game.cycles[2], held, 'the same Cycle object');
  neg(y.app, 2, 'B1', 3); // a mark made through it afterwards counts
  assert.equal(y.app.game.cycles[2].wrongBuzzes.length, 2);
});

test('the meta row carries what all pages share and nothing of the page\'s own', () => {
  const x = newGame();
  x.meta.fin = true; x.meta.upId = 9; x.meta.sc = [10, 0]; x.meta.clean = true;
  const m = JSON.parse(gameRows(x.app, x.meta).get('m'));
  assert.equal(m.fin, true); assert.equal(m.upId, 9);
  assert.equal(m.clean, true, 'whether the stats have it, alike on all its laptops');
  for (const own of ['rt', 'reached', 'sc', 'tb']) assert.ok(!(own in m), own);
  const y = newGame();
  y.meta.fin = undefined;
  applyRows(y.app, y.meta, [{ k: 'm', text: JSON.stringify({ ...m, fin: undefined }) }]);
  assert.ok(!('fin' in y.meta));
  assert.equal(y.meta.reached, 1); // its own
});

test('a packet with a question put in goes across, the tiebreaker record with it', () => {
  const x = newGame(), y = newGame();
  const p = new PacketState();
  p.setTossups([new Tossup('An added tossup.', 'added'), ...x.app.game.packet.tossups]);
  p.setBonuses(x.app.game.packet.bonuses);
  p.setName(x.app.game.packet.name);
  runInAction(() => x.app.game.loadPacket(p));
  x.meta.tb = { t: 4, b: 4, tu: ['TU1'], bo: [], tuAt: { 0: 'TU1' } };
  const rows = gameRows(x.app, x.meta);
  applyRows(y.app, y.meta, [{ k: 'pk', text: rows.get('pk') }, { k: 'gm', text: rows.get('gm') }]);
  assert.equal(y.app.game.packet.tossups[0].question, 'An added tossup.');
  assert.equal(y.app.game.cycles.length, 5);
  assert.deepEqual(y.meta.tb, x.meta.tb);
  same(x, y);
});

test('storeFromRows: a device new to the game opens it on the question given', () => {
  const x = newGame();
  correct(x.app, 1, 'B1');
  const rows = [...gameRows(x.app, x.meta)].map(([k, text]) => ({ k, text }));
  const got = storeFromRows(rows, 3);
  const store = JSON.parse(got.store);
  assert.equal(store.uiState.cycleIndex, 2);
  assert.equal(store.game.cycles.length, 4);
  assert.equal(store.game.cycles[1].correctBuzz.marker.player.name, 'B1');
  assert.equal(got.meta.a, 'Alpha');
  assert.deepEqual(got.meta.tb, x.meta.tb);
  assert.equal(storeFromRows(rows.filter((r) => r.k !== 'pk')), null);
});

/* ---------- the sync ---------- */

test('deviceName: an animal a browser, the same each time, browsers apart', async () => {
  const { deviceName, ANIMALS } = await import('../app/js/share.js');
  const a = deviceName('lq3x9k2abc1234');
  assert.match(a, /^Anonymous [A-Z][a-z]+$/);
  assert.equal(deviceName('lq3x9k2abc1234'), a, 'the same browser, the same name');
  const names = new Set(Array.from({ length: 200 }, (_, i) => deviceName('device' + i)));
  assert.ok(names.size > ANIMALS.length * 0.8, 'browsers spread over the animals: ' + names.size);
  assert.ok(ANIMALS.every((x) => /^[A-Z][a-z]+$/.test(x)) && new Set(ANIMALS).size === ANIMALS.length);
});

test('colorsFor: the people on a game apart, the same whoever counts them', async () => {
  const { colorsFor, peerColor, ANIMALS } = await import('../app/js/share.js');
  // two names whose own colours clash
  const names = ANIMALS.map((a) => 'Anonymous ' + a);
  const [x, y] = names.filter((n) => peerColor(n) === peerColor(names[0])).slice(0, 2);
  const c = colorsFor([y, x]);
  assert.notEqual(c.get(x), c.get(y));
  assert.deepEqual([...colorsFor([x, y])], [...c], 'any order, the same colours');
  const six = colorsFor(names.slice(0, 6));
  assert.equal(new Set(six.values()).size, 6, 'six people, six colours');
  assert.equal(colorsFor([names[7]]).get(names[7]), peerColor(names[7]), 'alone, its own colour');
});

test('seal/unseal: a row opens only with its own key and name', async () => {
  const k1 = await shareKey('secret-one', 'g1');
  const v = await seal(k1, 'c3', '{"x":1}');
  assert.equal(await unseal(k1, 'c3', v), '{"x":1}');
  assert.equal(await unseal(k1, 'c4', v), null, 'another row name');
  assert.equal(await unseal(await shareKey('secret-one', 'g2'), 'c3', v), null, 'another game');
  assert.equal(await unseal(await shareKey('secret-two', 'g1'), 'c3', v), null, 'another room');
  assert.ok(!v.includes('"x"'));
  const big = JSON.stringify({ q: 'word '.repeat(5000) });
  const pv = await seal(k1, 'pk', big);
  assert.ok(pv.length < big.length / 4, 'the packet row is gzipped');
  assert.equal(await unseal(k1, 'pk', pv), big);
});

// LiveRoom's rules, in memory: stamps, rows to the others, keeps written
function room() {
  const r = { rows: new Map(), saved: new Map(), last: 0, socks: new Set(), writes: 0, frames: 0, lost() { r.rows = new Map(r.saved); } };
  r.save = () => { if ([...r.rows].some(([k, x]) => (r.saved.get(k) || {}).s !== x.s)) { r.writes++; r.saved = new Map(r.rows); } };
  const stamp = () => (r.last = Math.max(Date.now() * 100, r.last + 1));
  // each socket's frames arrive in order, as a WebSocket's do, a few ms apart
  const to = (sock, m) => {
    const copy = JSON.parse(JSON.stringify(m));
    sock.at = Math.max(Date.now(), sock.at || 0) + 1 + Math.random() * 3;
    setTimeout(() => { if (sock.open) sock.on(copy); }, sock.at - Date.now());
  };
  r.connect = (on) => {
    const sock = { on, open: true, g: null, id: null };
    r.socks.add(sock);
    sock.send = (m) => {
      if (!sock.open) return false;
      m = JSON.parse(JSON.stringify(m));
      sock.up = Math.max(Date.now(), sock.up || 0) + 1 + Math.random() * 3;
      setTimeout(() => {
        const others = [...r.socks].filter((x) => x !== sock && x.g && x.open);
        if (m.t === 'g.join') {
          sock.g = m.g; sock.id = m.p;
          to(sock, { t: 'g.doc', g: m.g, rows: [...r.rows].filter(([, x]) => x.s > m.since).map(([k, x]) => ({ k, ...x })), peers: others.map((x) => ({ id: x.id, q: 1, w: -1 })) });
          for (const x of others) to(x, { t: 'g.peer', id: sock.id, q: 1, w: -1 });
        } else if (m.t === 'g.put') {
          const rows = m.rows.map((x) => { const row = { s: stamp(), v: x.v }; r.rows.set(x.k, row); return { k: x.k, ...row }; });
          to(sock, { t: 'g.ok', n: m.n, rows: rows.map(({ k, s }) => ({ k, s })) });
          for (const x of others) to(x, { t: 'g.rows', rows });
          if (m.keep) r.save();
          r.frames++;
        } else if (m.t === 'g.keep') {
          const back = [];
          for (const x of m.rows) { const had = r.rows.get(x.k); if (had && had.s >= x.s) continue; r.rows.set(x.k, { s: x.s, v: x.v }); back.push(x); }
          if (back.length) for (const x of others) to(x, { t: 'g.rows', rows: back });
          r.save();
          r.frames++;
        } else if (m.t === 'g.here') {
          for (const x of others) to(x, { t: 'g.peer', id: sock.id, q: m.q, w: m.w });
          r.frames++;
        } else r.frames++;
      }, sock.up - Date.now());
      return true;
    };
    // a close arrives after what the socket sent before it, as a WebSocket's does
    sock.close = () => {
      sock.open = false;
      setTimeout(() => { r.socks.delete(sock); for (const x of r.socks) if (x.g) to(x, { t: 'g.gone', id: sock.id }); },
        Math.max(0, (sock.up || 0) - Date.now()) + 1);
    };
    return sock;
  };
  return r;
}

// a page: a plain map of rows standing in for its MODAQ game
let pageN = 0;
async function page(rm, key, rows, { seen = {}, saved = null } = {}) {
  const p = { rows: new Map(rows), peers: [], q: 1 };
  const connect = () => {
    p.sock = rm.connect((m) => p.share.frame(m));
    p.share.live();
  };
  p.share = shareGame({
    gid: 'game1', key, page: 'page' + (++pageN), send: (m) => (p.sock ? p.sock.send(m) : false), read: () => new Map(p.rows),
    apply: (list) => { for (const x of list) p.rows.set(x.k, x.text); }, here: () => ({ q: p.q, w: -1 }),
    seen, save: (s) => { if (saved) saved.s = s; }, onPeers: (l) => { p.peers = l; },
  });
  p.set = (k, text) => { p.rows.set(k, text); p.share.check(); };
  p.drop = () => { p.sock.close(); p.share.down(); };
  p.back = connect;
  p.leave = () => { p.share.leave(); p.sock.close(); p.share.stop(); };
  connect();
  return p;
}
const start = new Map([['m', '{"a":"Alpha"}'], ['c0', '{}'], ['c1', '{}'], ['c2', '{}']]);

test('two pages: each one\'s change reaches the other, and the room keeps the game', async () => {
  const rm = room();
  const key = await shareKey('s', 'game1');
  const a = await page(rm, key, start);
  await until(() => rm.saved.size === 4, 'the new game saved at once');
  const b = await page(rm, key, new Map());
  await until(() => b.rows.size === 4, 'b gets the game');
  await until(() => a.peers.length === 1 && b.peers.length === 1, 'each sees the other');
  a.set('c0', '{"a":1}');
  b.set('c1', '{"b":1}');
  await until(() => a.rows.get('c1') === '{"b":1}' && b.rows.get('c0') === '{"a":1}', 'both changes everywhere');
  a.share.moved(); b.share.moved();
  await until(() => (rm.saved.get('c1') || {}).s && (rm.saved.get('c0') || {}).s === rm.rows.get('c0').s, 'kept');
  a.leave(); b.leave();
});

test('the same row changed on both at once: the room\'s later one is what both end with', async () => {
  const rm = room();
  const key = await shareKey('s', 'game1');
  const a = await page(rm, key, start);
  await until(() => rm.saved.size >= 4, 'the first page saved');
  const b = await page(rm, key, new Map(start));
  await until(() => a.peers.length && b.peers.length, 'joined');
  for (let i = 0; i < 20; i++) {
    a.set('c2', `{"a":${i}}`);
    b.set('c2', `{"b":${i}}`);
    await sleep(Math.random() * 4);
  }
  await until(() => a.rows.get('c2') === b.rows.get('c2'), 'the two agree', 3000);
  await sleep(50);
  assert.equal(a.rows.get('c2'), b.rows.get('c2'));
  assert.ok(['{"a":19}', '{"b":19}'].includes(a.rows.get('c2')), a.rows.get('c2'));
  a.leave(); b.leave();
});

test('a page that dropped: its changes meanwhile go up on rejoining, and it gets the other\'s', async () => {
  const rm = room();
  const key = await shareKey('s', 'game1');
  const a = await page(rm, key, start);
  await until(() => rm.saved.size >= 4, 'the first page saved');
  const b = await page(rm, key, new Map(start));
  await until(() => a.peers.length && b.peers.length, 'joined');
  b.drop();
  await until(() => a.peers.length === 0, 'a sees b go');
  assert.deepEqual(b.peers, [], 'b forgets who is here while down');
  b.set('c0', '{"offline":1}');
  a.set('c1', '{"online":1}');
  await sleep(30);
  b.back();
  await until(() => a.rows.get('c0') === '{"offline":1}' && b.rows.get('c1') === '{"online":1}', 'both have both');
  a.leave(); b.leave();
});

test('a reload: what changed on this device since it last matched the room goes up; what changed elsewhere comes down', async () => {
  const rm = room();
  const key = await shareKey('s', 'game1');
  const saved = {};
  const a = await page(rm, key, start, { saved });
  await until(() => rm.saved.size >= 4, 'the first page saved');
  const b = await page(rm, key, new Map(start));
  await until(() => a.peers.length && b.peers.length, 'joined');
  a.set('c0', '{"a":1}');
  await until(() => b.rows.get('c0') === '{"a":1}', 'b has it');
  await sleep(1100); // the stamps are saved a second later
  a.leave();
  const kept = new Map(a.rows);
  // while a's page is closed: b changes c1, and a's own copy changes c2 (an edit the room never got)
  b.set('c1', '{"b":1}');
  b.share.moved();
  kept.set('c2', '{"a-offline":1}');
  await sleep(30);
  const a2 = await page(rm, key, kept, { seen: saved.s });
  await until(() => a2.rows.get('c1') === '{"b":1}', 'a2 gets b\'s change');
  await until(() => b.rows.get('c2') === '{"a-offline":1}', 'b gets a\'s offline change');
  assert.equal(a2.rows.get('c0'), '{"a":1}');
  a2.leave(); b.leave();
});

test('a page alone sends nothing live; one joining gets its changes and where it is', async () => {
  const rm = room();
  const key = await shareKey('s', 'game1');
  const a = await page(rm, key, start);
  await until(() => rm.saved.size === 4, 'saved');
  await sleep(20);
  const f0 = rm.frames;
  a.set('c0', '{"a":1}');
  a.q = 3; a.share.here();
  await sleep(200);
  assert.equal(rm.frames, f0, 'no frame for a change or a move alone');
  const c = await page(rm, key, new Map());
  await until(() => c.rows.get('c0') === '{"a":1}', 'c gets a\'s change from a, through the room');
  await until(() => c.peers.length === 1 && c.peers[0].q === 3, 'and sees a on question 3');
  a.leave(); c.leave();
});

test('a page alone, left right after a change: the change reaches the room, and a reload keeps it', async () => {
  const rm = room();
  const key = await shareKey('s', 'game1');
  const saved = {};
  const a = await page(rm, key, start, { saved });
  await until(() => rm.saved.size === 4, 'saved');
  await sleep(1100);
  a.set('c1', '{"last":1}');
  await sleep(5); // the encryption, a few ms
  a.leave();
  await until(() => rm.saved.get('c1') && rm.saved.get('c1').s !== undefined && rm.writes >= 2, 'written', 1000);
  const v = rm.saved.get('c1').v;
  assert.equal(await unseal(key, 'c1', v), '{"last":1}');
  // the same device opens it again
  const a2 = await page(rm, key, new Map(a.rows), { seen: saved.s });
  await sleep(200);
  assert.equal(a2.rows.get('c1'), '{"last":1}');
  // and another device gets it
  const b = await page(rm, key, new Map());
  await until(() => b.rows.get('c1') === '{"last":1}', 'b has the last change');
  a2.leave(); b.leave();
});

test('a read-only page (the TD watching) sends no rows, through joins, moves and leaving', async () => {
  const rm = room();
  const key = await shareKey('s', 'game1');
  const a = await page(rm, key, start);
  await until(() => rm.saved.size >= 4, 'the first page saved');
  const sent = [];
  const td = { rows: new Map(), peers: [], q: 1 };
  td.sock = rm.connect((m) => td.share.frame(m));
  const send = td.sock.send;
  td.sock.send = (m) => { sent.push(m.t); return send(m); };
  td.share = shareGame({ gid: 'game1', key, page: 'tdpage1', readOnly: () => true, send: (m) => td.sock.send(m), read: () => new Map(td.rows),
    apply: (list) => { for (const x of list) td.rows.set(x.k, x.text); }, here: () => ({ q: td.q, w: -1 }), onPeers: (l) => { td.peers = l; } });
  td.share.live();
  await until(() => td.rows.size === 4, 'the TD has the game');
  a.set('c0', '{"a":1}');
  await until(() => td.rows.get('c0') === '{"a":1}', 'and follows a change');
  const b = await page(rm, key, new Map()); // someone joins: the editors keep; the TD doesn't
  await until(() => b.rows.size === 4, 'b joined');
  td.rows.set('c1', '{"td":"local"}'); td.share.check(); td.q = 3; td.share.moved(); // a local change and a move
  await sleep(100);
  td.share.leave();
  await sleep(50);
  assert.deepEqual(sent.filter((t) => t === 'g.put' || t === 'g.keep'), [], 'no put or keep');
  assert.ok(!b.rows.get('c1').includes('td'), 'nothing of its own reached the game');
  a.leave(); b.leave(); td.share.stop(); td.sock.close();
});

test('a room that forgot its memory (slept) gets the rows back when a page joins', async () => {
  const rm = room();
  const key = await shareKey('s', 'game1');
  const a = await page(rm, key, start);
  await until(() => rm.saved.size >= 4, 'the first page saved');
  const b = await page(rm, key, new Map(start));
  await until(() => a.peers.length && b.peers.length, 'joined');
  a.set('c0', '{"a":1}'); // put live, not kept
  await until(() => b.rows.get('c0') === '{"a":1}', 'b has it');
  b.leave();
  rm.lost();
  const c = await page(rm, key, new Map());
  await until(() => c.rows.get('c0') === '{"a":1}', 'c gets a\'s row from a, through the room');
  a.leave(); c.leave();
});

test('a page keeps only its own rows: two pages write no more than one would', async () => {
  const run = async (pages) => {
    const rm = room();
    const key = await shareKey('s', 'game1');
    const ps = [await page(rm, key, start)];
    await until(() => rm.saved.size >= 4, 'the first page saved');
    if (pages > 1) { ps.push(await page(rm, key, new Map(start))); await until(() => ps[1].peers.length, 'joined'); }
    await sleep(20);
    const w0 = rm.writes;
    for (let q = 0; q < 3; q++) {
      for (let i = 0; i < 4; i++) { ps[i % ps.length].set('c' + q, `{"q":${q},"i":${i}}`); await sleep(15); }
      for (const p of ps) { p.q = q + 2; p.share.moved(); await sleep(15); }
    }
    await sleep(30);
    for (const p of ps) p.leave();
    return rm.writes - w0;
  };
  const one = await run(1), two = await run(2);
  assert.equal(one, 3, 'one write a question');
  assert.equal(two, 3, 'the same with two pages');
});

for (const [name, fn] of tests) {
  try { await fn(); passed++; console.log('  ok ' + name); } catch (e) { console.log('  FAIL ' + name + '\n    ' + (e && e.stack || e)); process.exitCode = 1; }
}
console.log(`share engine: ${passed} passed, ${tests.length - passed} failed`);
process.exit(process.exitCode || 0); // the pages left open in a failed test hold timers
