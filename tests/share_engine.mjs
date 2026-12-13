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
const { gameRows, applyRows, storeFromRows, mergeGameRow } = await import('../app/js/share_modaq.js');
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

test('mergeGameRow: the same buzz with bonus parts marked on each laptop: both parts', () => {
  const base = newGame();
  correct(base.app, 0, 'A1');
  const root = gameRows(base.app, base.meta).get('c0');
  const x = newGame(), y = newGame();
  for (const g of [x, y]) applyRows(g.app, g.meta, [{ k: 'c0', text: root }]);
  part(x.app, 0, 0, 'Alpha', 10);
  part(y.app, 0, 2, 'Alpha', 10);
  const merged = mergeGameRow(root, gameRows(x.app, x.meta).get('c0'), gameRows(y.app, y.meta).get('c0'), 'c0');
  const z = newGame();
  applyRows(z.app, z.meta, [{ k: 'c0', text: merged }]);
  assert.deepEqual(z.app.game.finalScore, [30, 0], 'tossup 10 and both parts');
});

test('mergeGameRow: the tossup given to a different team on each laptop: one whole outcome, never a buzz from one and a bonus from the other', () => {
  const base = newGame();
  const root = gameRows(base.app, base.meta).get('c0');
  const x = newGame(), y = newGame();
  correct(x.app, 0, 'A1'); part(x.app, 0, 0, 'Alpha', 10);
  correct(y.app, 0, 'B1'); part(y.app, 0, 0, 'Beta', 10); part(y.app, 0, 1, 'Beta', 10);
  const merged = JSON.parse(mergeGameRow(root, gameRows(x.app, x.meta).get('c0'), gameRows(y.app, y.meta).get('c0'), 'c0'));
  assert.equal(merged.correctBuzz.marker.player.teamName, 'Alpha', 'this page\'s (the later)');
  assert.equal(merged.bonusAnswer.receivingTeamName, 'Alpha', 'its bonus with it');
  const z = newGame();
  applyRows(z.app, z.meta, [{ k: 'c0', text: JSON.stringify(merged) }]);
  assert.deepEqual(z.app.game.finalScore, [20, 0]);
});

test('mergeGameRow guards what the plain JSON merge gets wrong: a bonus from two laptops\' different buzzes', async () => {
  const { mergeRows } = await import('../app/js/share.js');
  const base = newGame();
  const root = gameRows(base.app, base.meta).get('c0');
  const x = newGame(), y = newGame();
  correct(x.app, 0, 'A1'); part(x.app, 0, 0, 'Alpha', 10);
  correct(y.app, 0, 'B1'); part(y.app, 0, 0, 'Beta', 10); part(y.app, 0, 1, 'Beta', 10);
  const plain = JSON.parse(mergeRows(root, gameRows(x.app, x.meta).get('c0'), gameRows(y.app, y.meta).get('c0')));
  assert.notEqual(plain.bonusAnswer.parts.length, 3, 'the plain merge breaks the bonus');
});

test('mergeGameRow: the same buzz put in on both with no bonus before, parts marked on each: one bonus, both parts (not six parts)', () => {
  const base = newGame();
  const root = gameRows(base.app, base.meta).get('c0');
  const x = newGame(), y = newGame();
  correct(x.app, 0, 'A1'); correct(y.app, 0, 'A1');
  part(x.app, 0, 0, 'Alpha', 10); part(y.app, 0, 1, 'Alpha', 10);
  const merged = JSON.parse(mergeGameRow(root, gameRows(x.app, x.meta).get('c0'), gameRows(y.app, y.meta).get('c0'), 'c0'));
  assert.equal(merged.bonusAnswer.parts.length, 3);
  const z = newGame();
  applyRows(z.app, z.meta, [{ k: 'c0', text: JSON.stringify(merged) }]);
  assert.deepEqual(z.app.game.finalScore, [30, 0]);
});

test('mergeGameRow: a neg on one laptop and a sub on the other: both; the packet row never mixed', () => {
  const root = { correctBuzz: null, wrongBuzzes: [], subs: [] };
  const mine = { ...root, wrongBuzzes: [{ p: 'B1' }] };
  const theirs = { ...root, subs: [{ in: 'A3', out: 'A1' }] };
  assert.deepEqual(JSON.parse(mergeGameRow(JSON.stringify(root), JSON.stringify(mine), JSON.stringify(theirs), 'c4')), { correctBuzz: null, wrongBuzzes: [{ p: 'B1' }], subs: [{ in: 'A3', out: 'A1' }] });
  assert.equal(mergeGameRow('{"p":1}', '{"p":2}', '{"p":3,"tb":1}', 'pk'), '{"p":2}');
});

test('a question row past the game\'s end (Undo after Replace) isn\'t added; it comes in if the game grows to it', () => {
  const x = newGame();
  const n = x.app.game.cycles.length;
  const extra = newGame();
  runInAction(() => extra.app.game.cycles.push(new (x.app.game.cycles[0].constructor)()));
  correct(extra.app, n, 'A1');
  const row = gameRows(extra.app, extra.meta).get('c' + n);
  applyRows(x.app, x.meta, [{ k: 'gm', text: gameRows(x.app, x.meta).get('gm') }, { k: 'c' + n, text: row }]);
  assert.equal(x.app.game.cycles.length, n, 'no phantom question');
  assert.ok(!gameRows(x.app, x.meta).has('c' + n), 'and none to send');
  applyRows(x.app, x.meta, [{ k: 'gm', text: gameRows(extra.app, extra.meta).get('gm') }]);
  assert.equal(x.app.game.cycles.length, n + 1);
  assert.equal(gameRows(x.app, x.meta).get('c' + n), row, 'the set-aside question came in');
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

// LiveRoom's rules, in memory: stamps, rows to the others (quiet ones
// too), puts made on a row another page changed since sent back to merge,
// keeps written, sync answered
function room() {
  const r = { rows: new Map(), saved: new Map(), last: 0, socks: new Set(), writes: 0, frames: 0, behind: 0, syncs: 0, lost() { r.rows = new Map(r.saved); }, woke() { for (const x of r.socks) if (x.g && x.open) to(x, { t: 'g.lost', g: x.g, have: Object.fromEntries([...r.rows].map(([k, y]) => [k, y.s])) }); }, keeps: [] };
  r.save = () => { if ([...r.rows].some(([k, x]) => (r.saved.get(k) || {}).s !== x.s)) { r.writes++; r.saved = new Map(r.rows); } };
  const stamp = () => (r.last = Math.max(Date.now() * 100, r.last + 1));
  // each socket's frames arrive in order, as a WebSocket's do, a few ms apart
  // (a chain a socket: timers due in the same ms may fire in any order)
  const later = (chain, fn) => chain.then(() => sleep(1 + Math.random() * 3)).then(fn);
  const to = (sock, m) => {
    if (sock.deaf) return; // (a page that hears nothing: frozen, or the room missing it)
    const copy = JSON.parse(JSON.stringify(m));
    sock.down = later(sock.down || Promise.resolve(), () => { if (sock.open) sock.on(copy); });
  };
  r.connect = (on) => {
    const sock = { on, open: true, g: null, id: null };
    r.socks.add(sock);
    sock.send = (m) => {
      if (!sock.open) return false;
      if (sock.mute) return true; // half open: it goes, and never arrives
      m = JSON.parse(JSON.stringify(m));
      sock.up = later(sock.up || Promise.resolve(), () => {
        const others = [...r.socks].filter((x) => x !== sock && x.g && x.open);
        if (m.t === 'g.join') {
          sock.g = m.g; sock.id = m.p;
          to(sock, { t: 'g.doc', g: m.g, rows: [...r.rows].filter(([, x]) => x.s > m.since).map(([k, x]) => ({ k, ...x })), peers: others.map((x) => ({ id: x.id, q: 1, w: -1 })) });
          for (const x of others) to(x, { t: 'g.peer', id: sock.id, q: 1, w: -1 });
        } else if (m.t === 'g.put') {
          const behind = [];
          const refused = m.rows.filter((x) => !/^(m|pk|gm|c\d{1,2})$/.test(x.k)).map((x) => x.k);
          const ins = m.rows.filter((x) => {
            if (refused.includes(x.k)) return false;
            const had = r.rows.get(x.k);
            if (!had || x.b === undefined || had.s <= x.b || had.w === sock.id) return true;
            behind.push({ k: x.k, s: had.s, v: had.v });
            return false;
          });
          const rows = ins.map((x) => { const row = { s: stamp(), v: x.v, w: sock.id }; r.rows.set(x.k, row); return { k: x.k, s: row.s, v: row.v }; });
          r.behind += behind.length;
          to(sock, { t: 'g.ok', n: m.n, rows: rows.map(({ k, s }) => ({ k, s })), ...(behind.length ? { behind } : {}), ...(refused.length ? { refused } : {}) });
          if (rows.length) for (const x of others) to(x, { t: 'g.rows', rows });
          if (m.keep) r.save();
          r.frames++;
        } else if (m.t === 'g.keep') {
          r.keeps.push(m.rows.map((x) => x.k));
          const back = [];
          for (const x of m.rows) { const had = r.rows.get(x.k); if (had && had.s >= x.s) continue; r.rows.set(x.k, { s: x.s, v: x.v, w: sock.id }); back.push(x); }
          if (back.length) for (const x of others) to(x, { t: 'g.rows', rows: back });
          r.save();
          r.frames++;
        } else if (m.t === 'g.sync') {
          const rows = [...r.rows].filter(([k, x]) => !(m.have[k] >= x.s)).map(([k, x]) => ({ k, s: x.s, v: x.v }));
          const want = Object.keys(m.have).filter((k) => !r.rows.has(k) || r.rows.get(k).s < m.have[k]);
          r.syncs++;
          to(sock, { t: 'g.synced', g: sock.g, rows, want, peers: others.map((x) => ({ id: x.id, q: 1, w: -1 })) });
          for (const x of others) to(x, { t: 'g.peer', id: sock.id, q: 1, w: -1 });
          r.frames++;
        } else if (m.t === 'g.here') {
          for (const x of others) to(x, { t: 'g.peer', id: sock.id, q: m.q, w: m.w });
          r.frames++;
        } else r.frames++;
      });
      return true;
    };
    // a close arrives after what the socket sent before it, as a WebSocket's does
    sock.close = () => {
      sock.open = false;
      sock.up = later(sock.up || Promise.resolve(), () => { r.socks.delete(sock); for (const x of r.socks) if (x.g) to(x, { t: 'g.gone', id: sock.id }); });
    };
    return sock;
  };
  return r;
}

// a page: a plain map of rows standing in for its MODAQ game
let pageN = 0;
async function page(rm, key, rows, { seen = {}, saved = null, syncMs } = {}) {
  const p = { rows: new Map(rows), peers: [], q: 1, readies: 0, owed: 0, failNext: 0 };
  const connect = () => {
    p.sock = rm.connect((m) => p.share.frame(m));
    p.share.live();
  };
  p.share = shareGame({
    gid: 'game1', key, page: 'page' + (++pageN), send: (m) => (p.sock ? p.sock.send(m) : false), read: () => new Map(p.rows),
    apply: (list) => {
      if (p.failNext > 0) { p.failNext--; throw new Error('apply failed (test)'); }
      for (const x of list) p.rows.set(x.k, x.text);
    }, here: () => ({ q: p.q, w: -1 }),
    seen, save: (s) => { if (saved) saved.s = s; }, onPeers: (l) => { p.peers = l; },
    onReady: () => { p.readies++; }, onOwed: () => { p.owed++; }, ...(syncMs ? { syncMs } : {}),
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

test('the same row changed on both at once: both end with the same row, each one\'s last change in it', async () => {
  const rm = room();
  const key = await shareKey('s', 'game1');
  const a = await page(rm, key, start);
  await until(() => rm.saved.size >= 4, 'the first page saved');
  const b = await page(rm, key, new Map(start));
  await until(() => a.peers.length && b.peers.length, 'joined');
  // each changes its own part of the question (as a reader marking the
  // tossup and a scorekeeper the bonus), on the row as it has it
  const edit = (p, f, i) => p.set('c2', JSON.stringify({ ...JSON.parse(p.rows.get('c2')), [f]: i }));
  for (let i = 0; i < 20; i++) {
    edit(a, 'a', i);
    edit(b, 'b', i);
    await sleep(Math.random() * 4);
  }
  await until(() => a.share.ready() && b.share.ready() && a.rows.get('c2') === b.rows.get('c2'), 'settled', 3000);
  await sleep(50);
  assert.equal(a.rows.get('c2'), b.rows.get('c2'));
  assert.deepEqual(JSON.parse(a.rows.get('c2')), { a: 19, b: 19 }, a.rows.get('c2'));
  assert.ok(rm.behind > 0, 'the room sent some back to merge');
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

/* ---------- out of step: the defenses (12/12) ---------- */

test('mergeRows: each side\'s changes kept; where both changed one thing, the later', async () => {
  const { mergeRows } = await import('../app/js/share.js');
  const m = (r, x, y) => JSON.parse(mergeRows(JSON.stringify(r), JSON.stringify(x), JSON.stringify(y)));
  // a tossup marked here, a bonus part there
  assert.deepEqual(m({ cb: null, bonus: { parts: [0, 0, 0] } }, { cb: { p: 'A1' }, bonus: { parts: [0, 0, 0] } }, { cb: null, bonus: { parts: [10, 0, 0] } }),
    { cb: { p: 'A1' }, bonus: { parts: [10, 0, 0] } });
  // bonus parts, one each: item by item
  assert.deepEqual(m({ parts: [0, 0, 0] }, { parts: [10, 0, 0] }, { parts: [0, 0, 10] }), { parts: [10, 0, 10] });
  // a neg each: both negs
  assert.deepEqual(m({ wb: [] }, { wb: [{ p: 'A1' }] }, { wb: [{ p: 'B1' }] }), { wb: [{ p: 'A1' }, { p: 'B1' }] });
  // one took a neg out, the other added one
  assert.deepEqual(m({ wb: [{ p: 'A1' }] }, { wb: [] }, { wb: [{ p: 'A1' }, { p: 'B1' }] }), { wb: [{ p: 'B1' }] });
  // the same thing changed on both: this page's (the later)
  assert.deepEqual(m({ cb: null }, { cb: { p: 'A1' } }, { cb: { p: 'B1' } }), { cb: { p: 'A1' } });
  // taken out on one side only
  assert.deepEqual(m({ cb: { p: 'A1' }, x: 1 }, { x: 1 }, { cb: { p: 'A1' }, x: 2 }), { x: 2 });
  assert.equal(mergeRows('{"a":1}', 'not json', '{"a":2}'), 'not json');
  assert.equal(mergeRows(undefined, '{"wb":[1]}', '{"wb":[]}'), '{"wb":[1]}', 'no row it was made on: mine, as before');
});

test('a mark made as the connection died (sent, never stamped) goes up on rejoining and wins', async () => {
  const rm = room();
  const key = await shareKey('s', 'game1');
  const a = await page(rm, key, start);
  await until(() => rm.saved.size >= 4, 'the first page saved');
  const b = await page(rm, key, new Map(start));
  await until(() => a.peers.length && b.peers.length && a.share.ready() && b.share.ready(), 'joined');
  b.sock.mute = true; // half open: b doesn't know yet
  b.set('c1', '{"lost":1}');
  await sleep(40);
  assert.notEqual(a.rows.get('c1'), '{"lost":1}', 'it never arrived');
  assert.equal(b.share.ready(), false, 'b waits on its stamp');
  b.drop(); b.back();
  await until(() => a.rows.get('c1') === '{"lost":1}', 'a gets it after b rejoins');
  await until(() => b.share.ready(), 'b in step again');
  a.leave(); b.leave();
});

test('a page that heard nothing for a while (a frozen tab) gets what it missed from its next check', async () => {
  const rm = room();
  const key = await shareKey('s', 'game1');
  const a = await page(rm, key, start);
  await until(() => rm.saved.size >= 4, 'the first page saved');
  const b = await page(rm, key, new Map(start));
  await until(() => a.peers.length && b.peers.length, 'joined');
  b.sock.deaf = true;
  a.set('c0', '{"a":"tossup"}');
  a.set('c1', '{"a":"bonus"}');
  await sleep(40);
  b.sock.deaf = false;
  assert.notEqual(b.rows.get('c0'), '{"a":"tossup"}');
  b.share.sync(); // (as on being shown again, or every minute)
  await until(() => b.rows.get('c0') === '{"a":"tossup"}' && b.rows.get('c1') === '{"a":"bonus"}', 'b caught up');
  a.leave(); b.leave();
});

test('the minute\'s check: a page behind catches up by itself', async () => {
  const rm = room();
  const key = await shareKey('s', 'game1');
  const a = await page(rm, key, start);
  await until(() => rm.saved.size >= 4, 'the first page saved');
  const b = await page(rm, key, new Map(start), { syncMs: 60 });
  await until(() => a.peers.length && b.peers.length, 'joined');
  b.sock.deaf = true;
  a.set('c2', '{"missed":1}');
  await sleep(30);
  b.sock.deaf = false;
  await until(() => b.rows.get('c2') === '{"missed":1}', 'b caught up on its own', 2000);
  a.leave(); b.leave();
});

test('a page behind that marks a question it missed: the other\'s marks stay, its own go in', async () => {
  const rm = room();
  const key = await shareKey('s', 'game1');
  const a = await page(rm, key, new Map([...start, ['c3', '{"cb":null,"parts":[0,0,0]}']]));
  await until(() => rm.saved.size >= 5, 'the first page saved');
  const b = await page(rm, key, new Map([...start, ['c3', '{"cb":null,"parts":[0,0,0]}']]));
  await until(() => a.peers.length && b.peers.length, 'joined');
  b.sock.deaf = true;
  a.set('c3', '{"cb":"Hull","parts":[10,10,10]}'); // the tossup and bonus, from the reader
  await sleep(40);
  b.sock.deaf = false;
  assert.equal(b.rows.get('c3'), '{"cb":null,"parts":[0,0,0]}', 'b missed it');
  b.set('c3', '{"cb":null,"parts":[0,0,0],"sub":"B2"}'); // b changes something else on that question
  await until(() => a.rows.get('c3') === b.rows.get('c3') && b.share.ready(), 'the two agree');
  assert.deepEqual(JSON.parse(a.rows.get('c3')), { cb: 'Hull', parts: [10, 10, 10], sub: 'B2' });
  assert.ok(rm.behind >= 1, 'b\'s change came back to merge');
  assert.ok(b.owed >= 1, 'b owes its score again (its change is in the game)');
  a.leave(); b.leave();
});

test('a row that wouldn\'t go into the game is taken again at the next check', async () => {
  const rm = room();
  const key = await shareKey('s', 'game1');
  const a = await page(rm, key, start);
  await until(() => rm.saved.size >= 4, 'the first page saved');
  const b = await page(rm, key, new Map(start));
  await until(() => a.peers.length && b.peers.length, 'joined');
  await until(() => a.share.ready() && b.share.ready(), 'settled');
  await sleep(80); // (the keeps on joining, and their rows, done)
  const top = b.share.stamp();
  const warn = console.warn;
  console.warn = () => {}; // (the failures it logs)
  b.failNext = 2; // the batch and the row alone
  a.set('c0', '{"a":1}');
  await sleep(40);
  assert.equal(b.rows.get('c0'), '{}', 'not in');
  assert.equal(b.share.stamp(), top, 'and not counted as had');
  b.share.sync();
  await until(() => b.rows.get('c0') === '{"a":1}', 'in at the check');
  console.warn = warn;
  a.leave(); b.leave();
});

test('ready: not before the room\'s copy is in, nor while a change waits on its stamp; a score turned down waits for the rows', async () => {
  const rm = room();
  const key = await shareKey('s', 'game1');
  const a = await page(rm, key, start);
  await until(() => rm.saved.size >= 4, 'the first page saved');
  const b = await page(rm, key, new Map(start));
  assert.equal(b.share.ready(), false, 'not before its first copy');
  await until(() => b.share.ready(), 'ready once joined');
  assert.ok(b.readies >= 1, 'told');
  b.set('c0', '{"b":1}');
  assert.equal(b.share.ready(), false, 'its change not stamped yet');
  await until(() => b.share.ready(), 'stamped');
  assert.ok(b.share.stamp() < rm.rows.get('c0').s, 'its stamp is what it has had from the room: its own row doesn\'t count');
  // the room turns b's score down: b has rows up to s, the room more
  b.sock.deaf = true;
  a.set('c1', '{"a":1}');
  await sleep(30);
  b.sock.deaf = false;
  const r0 = b.readies;
  b.share.frame({ t: 'g.stale', s: rm.rows.get('c1').s });
  assert.equal(b.share.ready(), false, 'behind');
  assert.ok(b.owed >= 1, 'owes its score');
  await until(() => b.share.ready() && b.readies > r0, 'caught up (the check) and told');
  assert.equal(b.rows.get('c1'), '{"a":1}');
  a.leave(); b.leave();
});

test('rows that won\'t open (junk from someone with the room link): pages stay in step, and their next change replaces it', async () => {
  const rm = room();
  const key = await shareKey('s', 'game1');
  const a = await page(rm, key, start);
  await until(() => rm.saved.size >= 4, 'the first page saved');
  const b = await page(rm, key, new Map(start));
  await until(() => a.peers.length && b.peers.length && a.share.ready() && b.share.ready(), 'joined');
  const x = rm.connect(() => {});
  x.send({ t: 'g.join', g: 'game1', p: 'attacker1', since: 0, q: 1, w: -1 });
  await sleep(20);
  x.send({ t: 'g.put', n: 1, rows: [{ k: 'c1', v: 'AAAAjunkjunkjunk' }] });
  await until(() => rm.rows.get('c1').w === 'attacker1', 'the junk in the room');
  await until(() => a.share.stamp() >= rm.rows.get('c1').s && b.share.stamp() >= rm.rows.get('c1').s, 'counted as had');
  assert.equal(a.rows.get('c1'), '{}', 'never put into the game');
  assert.ok(a.share.ready() && b.share.ready(), 'still in step (their scores still go)');
  a.set('c1', '{"a":"after junk"}');
  await until(() => b.rows.get('c1') === '{"a":"after junk"}' && a.share.ready(), 'the honest change replaces it');
  assert.equal(await unseal(key, 'c1', rm.rows.get('c1').v), '{"a":"after junk"}');
  x.close(); a.leave(); b.leave();
});

test('a late send-back for an earlier change, after a later one was taken: no step back, one resend at most', async () => {
  const key = await shareKey('s', 'game1');
  const sent = [];
  const p = { rows: new Map([['c0', '{"x":0}']]) };
  const sh = shareGame({ gid: 'game1', key, page: 'handpage1', send: (m) => { sent.push(m); return true; }, read: () => new Map(p.rows),
    apply: (list) => { for (const x of list) p.rows.set(x.k, x.text); }, here: () => ({ q: 1, w: -1 }) });
  sh.live();
  const v0 = await seal(key, 'c0', '{"x":0}');
  sh.frame({ t: 'g.doc', g: 'game1', rows: [{ k: 'c0', s: 100, v: v0 }], peers: [{ id: 'other', q: 1, w: -1 }] });
  await until(() => sh.ready(), 'joined');
  const puts = () => sent.filter((m) => m.t === 'g.put');
  p.rows.set('c0', '{"x":1}'); sh.check();
  p.rows.set('c0', '{"x":2}'); sh.check();
  await until(() => puts().length === 2, 'two puts');
  const [p1, p2] = puts();
  assert.deepEqual([p1.rows[0].b, p2.rows[0].b], [100, 100], 'both made on s 100');
  // out of order (the room keeps a socket's order; this is the page being
  // sure anyway): put 2 taken at 160, then put 1 sent back with another
  // page's row at 150, older than what this page has
  sh.frame({ t: 'g.ok', n: p2.n, rows: [{ k: 'c0', s: 160 }] });
  const vOther = await seal(key, 'c0', '{"x":0,"y":1}');
  sh.frame({ t: 'g.ok', n: p1.n, rows: [], behind: [{ k: 'c0', s: 150, v: vOther }] });
  await sleep(50);
  assert.equal(p.rows.get('c0'), '{"x":2}', 'no step back to a merge on the older row');
  assert.equal(puts().length, 2, 'nothing sent again');
  assert.ok(sh.ready());
  sh.stop();
});

test('two changes made on an old row, both sent back with the same newer row: merged and sent once, and it reaches the room', async () => {
  const key = await shareKey('s', 'game1');
  const sent = [];
  const p = { rows: new Map([['c0', '{"x":0}']]) };
  const sh = shareGame({ gid: 'game1', key, page: 'handpage2', send: (m) => { sent.push(m); return true; }, read: () => new Map(p.rows),
    apply: (list) => { for (const x of list) p.rows.set(x.k, x.text); }, here: () => ({ q: 1, w: -1 }) });
  sh.live();
  sh.frame({ t: 'g.doc', g: 'game1', rows: [{ k: 'c0', s: 100, v: await seal(key, 'c0', '{"x":0}') }], peers: [{ id: 'other', q: 1, w: -1 }] });
  await until(() => sh.ready(), 'joined');
  const puts = () => sent.filter((m) => m.t === 'g.put');
  p.rows.set('c0', '{"x":1}'); sh.check();
  p.rows.set('c0', '{"x":2}'); sh.check();
  await until(() => puts().length === 2, 'two puts');
  const [p1, p2] = puts();
  const theirs = { k: 'c0', s: 150, v: await seal(key, 'c0', '{"x":0,"y":1}') };
  sh.frame({ t: 'g.ok', n: p1.n, rows: [], behind: [theirs] });
  sh.frame({ t: 'g.ok', n: p2.n, rows: [], behind: [theirs] });
  await until(() => puts().length === 3, 'sent again');
  await sleep(50);
  const p3 = puts()[2];
  assert.equal(puts().length, 3, 'once');
  assert.equal(p3.rows[0].b, 150, 'made on the newer row');
  assert.equal(await unseal(key, 'c0', p3.rows[0].v), '{"x":2,"y":1}', 'both changes in it');
  assert.equal(p.rows.get('c0'), '{"x":2,"y":1}');
  sh.frame({ t: 'g.ok', n: p3.n, rows: [{ k: 'c0', s: 170 }] });
  await until(() => sh.ready(), 'in step');
  sh.stop();
});

test('two changes sent back with a newer row that adds nothing (the other page sent the same again): this page\'s still goes up', async () => {
  const key = await shareKey('s', 'game1');
  const sent = [];
  const p = { rows: new Map([['c0', '{"x":0}']]) };
  const sh = shareGame({ gid: 'game1', key, page: 'handpage3', send: (m) => { sent.push(m); return true; }, read: () => new Map(p.rows),
    apply: (list) => { for (const x of list) p.rows.set(x.k, x.text); }, here: () => ({ q: 1, w: -1 }) });
  sh.live();
  sh.frame({ t: 'g.doc', g: 'game1', rows: [{ k: 'c0', s: 100, v: await seal(key, 'c0', '{"x":0}') }], peers: [{ id: 'other', q: 1, w: -1 }] });
  await until(() => sh.ready(), 'joined');
  const puts = () => sent.filter((m) => m.t === 'g.put');
  p.rows.set('c0', '{"x":1}'); sh.check();
  p.rows.set('c0', '{"x":2}'); sh.check();
  await until(() => puts().length === 2, 'two puts');
  const [p1, p2] = puts();
  const theirs = { k: 'c0', s: 150, v: await seal(key, 'c0', '{"x":0}') };
  sh.frame({ t: 'g.ok', n: p1.n, rows: [], behind: [theirs] });
  sh.frame({ t: 'g.ok', n: p2.n, rows: [], behind: [theirs] });
  await until(() => puts().length === 3, 'sent again', 1500);
  await sleep(50);
  assert.equal(puts().length, 3, 'once');
  assert.equal(puts()[2].rows[0].b, 150);
  assert.equal(await unseal(key, 'c0', puts()[2].rows[0].v), '{"x":2}');
  sh.stop();
});

test('the room slept with a change not kept and a page rejoined: the change comes back from the page that made it (g.lost)', async () => {
  const rm = room();
  const key = await shareKey('s', 'game1');
  const a = await page(rm, key, start);
  await until(() => rm.saved.size >= 4, 'the first page saved');
  const b = await page(rm, key, new Map(start));
  await until(() => a.peers.length && b.peers.length && a.share.ready() && b.share.ready(), 'joined');
  b.sock.deaf = true; // b's tab frozen
  a.set('c3', '{"q4":"Beta P2"}'); // put, not kept (a stays on the question)
  await until(() => a.share.ready(), 'stamped');
  rm.lost(); // the room slept
  b.sock.deaf = false;
  b.drop(); b.back(); // b's socket comes back: the room reads the game back...
  rm.woke(); // ...and asks the pages on it for everything
  await until(() => b.rows.get('c3') === '{"q4":"Beta P2"}', 'b gets the row the room had lost');
  await until(() => rm.saved.has('c3'), 'and the room keeps it');
  a.leave(); b.leave();
});

test('a reload after marking offline while the other laptop marked the same question: both marks stay', async () => {
  const rm = room();
  const key = await shareKey('s', 'game1');
  const saved = {};
  const a = await page(rm, key, start, { saved });
  await until(() => rm.saved.size >= 4, 'the first page saved');
  const b = await page(rm, key, new Map(start));
  await until(() => a.peers.length && b.peers.length && a.share.ready() && b.share.ready(), 'joined');
  await sleep(1100); // (a's record saved)
  a.drop(); // offline
  a.set('c1', '{"a":"tossup"}'); // marked while offline: not sent
  await sleep(1100);
  b.set('c1', '{"b":"bonus"}');
  await until(() => b.share.ready(), 'b\'s mark stamped');
  a.share.stop(); a.sock.close();
  // a's page reloads with what it had
  const a2 = await page(rm, key, new Map(a.rows), { seen: saved.s });
  await until(() => a2.rows.get('c1') === b.rows.get('c1') && a2.share.ready() && b.share.ready(), 'the two agree', 4000);
  assert.deepEqual(JSON.parse(b.rows.get('c1')), { b: 'bonus', a: 'tossup' }, 'both marks');
  a2.leave(); b.leave();
});

test('a reload right after taking in the other laptop\'s change: that change isn\'t lost', async () => {
  const rm = room();
  const key = await shareKey('s', 'game1');
  const saved = {};
  const a = await page(rm, key, start, { saved });
  await until(() => rm.saved.size >= 4, 'the first page saved');
  const b = await page(rm, key, new Map(start));
  await until(() => a.peers.length && b.peers.length && a.share.ready() && b.share.ready(), 'joined');
  a.set('c2', '{"a":1}');
  await until(() => b.rows.get('c2') === '{"a":1}' && a.share.ready(), 'b has it');
  await sleep(1100);
  b.set('c2', '{"a":1,"b":2}');
  await until(() => a.rows.get('c2') === '{"a":1,"b":2}', 'a takes b\'s change');
  await sleep(1100); // (a's record saved with it)
  a.leave();
  const kept = new Map(a.rows);
  const a2 = await page(rm, key, kept, { seen: saved.s });
  await until(() => a2.share.ready(), 'a2 in step');
  await sleep(200);
  assert.equal(a2.rows.get('c2'), '{"a":1,"b":2}');
  assert.equal(await unseal(key, 'c2', rm.rows.get('c2').v), '{"a":1,"b":2}', 'and the room still has b\'s change');
  a2.leave(); b.leave();
});

test('g.lost with the room\'s stamps: a page sends only rows the room lost, or an empty keep', async () => {
  const rm = room();
  const key = await shareKey('s', 'game1');
  const a = await page(rm, key, start);
  await until(() => rm.saved.size >= 4 && a.share.ready(), 'saved');
  const b = await page(rm, key, new Map(start));
  await until(() => a.peers.length && b.share.ready() && a.share.ready(), 'joined');
  await sleep(100);
  rm.keeps.length = 0;
  rm.woke(); // nothing lost
  await until(() => rm.keeps.length >= 2, 'both answer');
  assert.deepEqual(rm.keeps, [[], []], 'empty keeps: nothing to send back');
  a.set('c0', '{"unkept":1}');
  await until(() => a.share.ready(), 'stamped');
  rm.lost(); rm.keeps.length = 0;
  rm.woke();
  await until(() => rm.keeps.some((k) => k.includes('c0')), 'a sends c0 back');
  assert.ok(rm.keeps.every((k) => k.every((x) => x === 'c0')), 'and nothing else: ' + JSON.stringify(rm.keeps));
  a.leave(); b.leave();
});

test('a row the room refuses: the page doesn\'t wait on it (its score still goes)', async () => {
  const rm = room();
  const key = await shareKey('s', 'game1');
  const a = await page(rm, key, start);
  await until(() => rm.saved.size >= 4, 'saved');
  const b = await page(rm, key, new Map(start));
  await until(() => a.peers.length && a.share.ready(), 'joined');
  const warn = console.warn; console.warn = () => {};
  a.set('zz', '{"bad":1}');
  await until(() => a.share.ready(), 'ready again', 2000);
  console.warn = warn;
  a.leave(); b.leave();
});

// (ONLY=<part of a name> runs those tests alone)
for (const [name, fn] of tests.filter(([n]) => !process.env.ONLY || n.includes(process.env.ONLY))) {
  try { await fn(); passed++; console.log('  ok ' + name); } catch (e) { console.log('  FAIL ' + name + '\n    ' + (e && e.stack || e)); process.exitCode = 1; }
}
console.log(`share engine: ${passed} passed, ${tests.filter(([n]) => !process.env.ONLY || n.includes(process.env.ONLY)).length - passed} failed`);
process.exit(process.exitCode || 0); // the pages left open in a failed test hold timers
