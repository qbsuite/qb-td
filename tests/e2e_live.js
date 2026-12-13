// e2e_live.js — live rooms end to end (worker.js "live rooms",
// buzzer/worker.js LiveRoom) against two local dev Workers:
//   (cd buzzer && npx wrangler dev --local --port 8889 --var LIVE_DAILY_CAP:6)
//   (cd worker && npx wrangler dev --local --port 8887 --test-scheduled)
//   QBTD_BASE=http://127.0.0.1:8887 QBTD_BUZZ=ws://127.0.0.1:8889 node tests/e2e_live.js
// Both read BUZZER_SECRET from their .dev.vars (the same value). Checks:
// each role gets its token where it should and nowhere else, the hub
// hears uploads, starts and the TD's own changes, scores reach the hub
// and the public page and end with the game, a bad or borrowed token is
// refused, shared games pass between their pages and stay in their room,
// and viewers past the day's cap are turned away.
import { call, tick, ok, summary, d1exec } from './e2e_lib.js';

const BUZZ = process.env.QBTD_BUZZ || 'ws://127.0.0.1:8889';
const CAP = 6; // the buzzer dev Worker's LIVE_DAILY_CAP for this run
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// a socket that records what it hears; .ready resolves on open (or rejects)
function join(slug, token) {
  const ws = new WebSocket(`${BUZZ}/t/${slug}/live?token=${encodeURIComponent(token)}`);
  const got = [];
  ws.onmessage = (e) => { if (e.data !== 'hb') got.push(JSON.parse(e.data)); };
  const ready = new Promise((res, rej) => { ws.onopen = () => res(ws); ws.onerror = () => rej(new Error('refused')); ws.onclose = () => rej(new Error('closed')); });
  return { ws, got, ready, wait: async (pred, ms = 3000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { const m = got.find(pred); if (m) return m; await sleep(25); }
    return null;
  } };
}

d1exec("UPDATE tournaments SET creator_ip = 'earlier-run'");
const slug = 'e2elive-' + Math.random().toString(36).slice(2, 8);
let r = await call('/api/tournaments', { method: 'POST', json: { name: 'E2E Live', slug } });
ok('TD creates the tournament', r.status === 200, r.body);
const A = '/a/' + r.body.admin_secret;
const rooms = [];
for (let k = 0; k < 2; k++) {
  r = await call(A + '/buckets', { method: 'POST', json: { room_name: 'Room ' + (k + 1) } });
  rooms.push({ id: r.body.id, secret: r.body.secret });
}
await call(A + '/start', { method: 'POST' });
await call(A, { method: 'POST', json: { published: true } });

r = await call(A);
const td = r.body.tournament.rt;
ok('the hub detail carries a TD token with the slug', td && td.token && td.slug === slug, td);
r = await call('/b/' + rooms[0].secret);
const sc = r.body.rt;
ok('a room state carries a scorer token', sc && sc.token && sc.slug === slug, sc);
r = await call('/b/' + rooms[0].secret + '?test=1');
await tick();
r = await call('/pub/' + slug);
const vw = r.body.rt;
ok('the public state carries a viewer token', vw && vw.token, vw);
ok('the public state carries no other role\'s token', vw && vw.token !== td.token && vw.token !== sc.token);

const hub = join(slug, td.token);
const viewer = join(slug, vw.token);
await Promise.all([hub.ready, viewer.ready]);
ok('the hub and a viewer join and get a hello', !!(await hub.wait((m) => m.t === 'hello')) && !!(await viewer.wait((m) => m.t === 'hello')));

const scorer = join(slug, sc.token);
await scorer.ready;
scorer.ws.send(JSON.stringify({ t: 'score', round: 1, a: 'Alpha', b: 'Beta', sa: 30, sb: 10, tu: 3, of: 20 }));
const seen = await viewer.wait((m) => m.t === 'score');
ok('a score reaches the viewer, with its room', seen && seen.room === rooms[0].id && seen.sa === 30 && seen.sb === 10 && seen.tu === 3, seen);
ok('and the hub', !!(await hub.wait((m) => m.t === 'score')));
// a team name as long as qb-td allows (MAX_NAME 120) comes through whole: the
// public page finds the game's live score by its exact names
viewer.got.length = 0;
const longName = 'Thomas Jefferson High School for Science and Technology (Alexandria, VA) A'.padEnd(120, ' B');
scorer.ws.send(JSON.stringify({ t: 'score', round: 1, a: longName, b: 'Beta', sa: 40, sb: 10, tu: 4, of: 20 }));
const long = await viewer.wait((m) => m.t === 'score' && m.sa === 40);
ok('a 120-character team name reaches the viewer whole', long && long.a === longName && long.b === 'Beta', long && long.a.length);
scorer.ws.send(JSON.stringify({ t: 'score', round: 1, a: 'Alpha', b: 'Beta', sa: 30, sb: 10, question: 'never sent on' }));
const extra = await viewer.wait((m) => m.t === 'score' && 'question' in m, 600);
ok('the room passes on only teams and points', !extra);
// the live scoresheet: rows by team, checked field by field
viewer.got.length = 0;
const sh = [[1, 15, null, '101', null, 35, 0], [2, -5, 10, null, '000', 30, 10]];
scorer.ws.send(JSON.stringify({ t: 'score', round: 1, a: 'Alpha', b: 'Beta', sa: 30, sb: 10, tu: 3, of: 20, sh }));
const withSheet = await viewer.wait((m) => m.t === 'score' && m.sh);
ok('a score carries the questions finished, by team', withSheet && JSON.stringify(withSheet.sh) === JSON.stringify(sh), withSheet);
viewer.got.length = 0;
scorer.ws.send(JSON.stringify({ t: 'score', round: 1, a: 'Alpha', b: 'Beta', sa: 30, sb: 10, tu: 3, of: 20, sh: [[1, 15, null, '101', null, 35, 0, 'Jane Player']] }));
const badSheet = await viewer.wait((m) => m.t === 'score');
ok('a sheet with anything more on a row is dropped, the score still goes', badSheet && !badSheet.sh, badSheet);
// beside it, who played and who buzzed (scoresheet.js livePlayers), for the buzzer's sheet by player
const pl = { p: [['Ann Lee', 'Bo Ray'], ['Cy Dunn']], l: [[[1, [0, 1]]], [[1, [0]]]], w: [[0, null], [1, 0]] };
viewer.got.length = 0;
scorer.ws.send(JSON.stringify({ t: 'score', round: 1, a: 'Alpha', b: 'Beta', sa: 30, sb: 10, tu: 3, of: 20, sh, pl }));
const withPl = await viewer.wait((m) => m.t === 'score' && m.pl);
ok('and who played and who buzzed, whole', withPl && JSON.stringify(withPl.pl) === JSON.stringify(pl) && JSON.stringify(withPl.sh) === JSON.stringify(sh), withPl);
viewer.got.length = 0;
scorer.ws.send(JSON.stringify({ t: 'score', round: 1, a: 'Alpha', b: 'Beta', sa: 30, sb: 10, tu: 3, of: 20, sh, pl: { ...pl, w: [[0, null]] } }));
const shortPl = await viewer.wait((m) => m.t === 'score');
ok('players that don\'t match the rows are dropped, the sheet by team still goes', shortPl && !shortPl.pl && !!shortPl.sh, shortPl);
viewer.got.length = 0;
scorer.ws.send(JSON.stringify({ t: 'score', round: 1, a: 'Alpha', b: 'Beta', sa: 30, sb: 10, tu: 3, of: 20, sh, pl: { ...pl, w: [[7, null], [1, 0]], q: 'the answer' } }));
const oddPl = await viewer.wait((m) => m.t === 'score');
ok('a buzzer past the team\'s list is no one, and nothing else rides along', oddPl && oddPl.pl && JSON.stringify(oddPl.pl.w) === '[[null,null],[1,0]]' && !('q' in oddPl.pl), oddPl);
scorer.ws.send(JSON.stringify({ t: 'score', round: 1, a: 'Alpha', b: 'Beta', sa: 30, sb: 10, tu: 3, of: 20, sh, pl }));
await viewer.wait((m) => m.t === 'score' && m.pl);

const late = join(slug, vw.token);
await late.ready;
const hello = await late.wait((m) => m.t === 'hello');
ok('a viewer joining later gets the running score in its hello', hello && hello.scores.length === 1 && hello.scores[0].room === rooms[0].id, hello);
ok('and the sheet so far', hello && JSON.stringify(hello.scores[0].sh) === JSON.stringify(sh), hello);
ok('and who played', hello && JSON.stringify(hello.scores[0].pl) === JSON.stringify(pl), hello);
ok('viewers never get the hub\'s notices', !viewer.got.some((m) => m.t === 'rev'));

hub.got.length = 0;
r = await call('/b/' + rooms[1].secret + '/start?round=1', { method: 'POST' });
const startRev = await hub.wait((m) => m.t === 'rev' && m.room === rooms[1].id);
ok('a room starting a round tells the hub', !!startRev, hub.got);
hub.got.length = 0;
r = await call('/b/' + rooms[1].secret + '/start?round=1', { method: 'POST' });
ok('a start already counted tells it nothing', !(await hub.wait((m) => m.t === 'rev', 800)));
r = await call(A + '/buckets/' + rooms[1].id, { method: 'POST', json: { room_name: 'Room Two' } });
ok('a TD change tells the hub', r.status === 200 && !!(await hub.wait((m) => m.t === 'rev')));
hub.got.length = 0;
r = await call(A);
ok('a TD read tells it nothing', !(await hub.wait((m) => m.t === 'rev', 800)));

// an upload the Worker can't read still moves the hub, but leaves the score running
viewer.got.length = 0;
r = await call(`/b/${rooms[0].secret}/upload?round=1&name=junk.qbj`, { method: 'POST', body: 'not a game' });
ok('an upload tells the hub', !!(await hub.wait((m) => m.t === 'rev' && m.room === rooms[0].id)), r.body);
ok('an unreadable upload leaves the live score running', !(await viewer.wait((m) => m.t === 'end', 800)));
scorer.ws.send(JSON.stringify({ t: 'done', round: 1 }));
const end = await viewer.wait((m) => m.t === 'end');
ok('the reader\'s done ends the room\'s live score', end && end.room === rooms[0].id && end.round === 1, end);
const after = join(slug, vw.token);
await after.ready;
const h2 = await after.wait((m) => m.t === 'hello');
ok('and a viewer joining after sees none', h2 && h2.scores.length === 0, h2);

// refusals
const bad = join(slug, vw.token.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A')));
ok('a forged token is refused', await bad.ready.then(() => false, () => true));
const other = join('e2elive-other', vw.token);
ok('a token for another tournament is refused', await other.ready.then(() => false, () => true));
const asBuzzer = new WebSocket(`${BUZZ}/t/${slug}/r/${rooms[0].id}/ws?token=${encodeURIComponent(td.token)}`);
ok('a live token opens no buzzer room', await new Promise((res) => { asBuzzer.onopen = () => res(false); asBuzzer.onerror = asBuzzer.onclose = () => res(true); }));

// a buzzer room keeps a long team name whole too: the reader opens the
// buzzing player's row in MODAQ's menu under that team's exact name
r = await call(A);
const st0 = JSON.parse(r.body.tournament.settings || '{}');
r = await call(A, { method: 'POST', json: { settings: { ...st0, buzzer: { online: true, rooms: [], pw: 'e2e-buzz' } } } });
r = await call('/pub/' + slug + '/buzzer', { method: 'POST', json: { pw: 'e2e-buzz' } });
const ptk = r.body && r.body.token;
ok('a player gets a buzzer token with the password', !!ptk, r.status);
const bzq = (name, team) => `${BUZZ}/t/${slug}/r/${rooms[0].id}/ws?` + new URLSearchParams({ name, team, token: ptk });
const longPlayer = 'Maximiliana '.padEnd(120, 'x');
const p1 = new WebSocket(bzq(longPlayer, longName));
const p2 = new WebSocket(bzq('Short Name', 'Beta'));
const heard = [];
p2.onmessage = (e) => { if (e.data !== 'hb') heard.push(JSON.parse(e.data)); };
await Promise.all([p1, p2].map((w) => new Promise((res, rej) => { w.onopen = res; w.onerror = rej; })));
await sleep(300);
p1.send(JSON.stringify({ t: 'buzz' }));
let bz = null;
for (let i = 0; i < 120 && !bz; i++) { bz = heard.find((m) => m.t === 'buzz'); if (!bz) await sleep(25); }
ok('a buzz names the 120-character player and team whole', bz && bz.name === longPlayer && bz.team === longName, bz && [bz.name.length, bz.team.length]);
p1.close(); p2.close();

// shared games (LiveRoom "Shared games"): rows are opaque to the room; it
// stamps them, passes them to the game's other pages, and writes on a keep
{
  const sc2 = (await call('/b/' + rooms[1].secret)).body.rt;
  const ed1 = join(slug, sc.token), ed2 = join(slug, sc.token), ed3 = join(slug, sc.token), far = join(slug, sc2.token);
  await Promise.all([ed1.ready, ed2.ready, ed3.ready, far.ready]);
  const send = (e, m) => e.ws.send(JSON.stringify(m));
  const g = 'e2eshare' + Math.random().toString(36).slice(2, 6);
  send(ed1, { t: 'g.join', g, p: 'pageone1', since: 0, q: 1, w: -1 });
  const doc1 = await ed1.wait((m) => m.t === 'g.doc');
  ok('a page joining a new game gets an empty copy and nobody else', doc1 && doc1.g === g && doc1.rows.length === 0 && doc1.peers.length === 0, doc1);
  send(ed1, { t: 'g.put', n: 1, rows: [{ k: 'm', v: 'META-CIPHER' }, { k: 'c0', v: 'ROW0' }, { k: 'pk', v: 'P'.repeat(200000) }] });
  const ok1 = await ed1.wait((m) => m.t === 'g.ok' && m.n === 1);
  ok('a put is stamped, rising, the large packet row too', ok1 && ok1.rows.length === 3 && ok1.rows[0].s < ok1.rows[1].s && ok1.rows[1].s < ok1.rows[2].s, ok1);
  send(ed1, { t: 'g.put', n: 2, rows: [{ k: 'nope', v: 'x' }, { k: 'c1', v: 42 }, { k: 'c100', v: 'x' }, { k: 'c99', v: 'x' }, { k: 'c7', v: 'x'.repeat(17 * 1024) }] });
  const ok2 = await ed1.wait((m) => m.t === 'g.ok' && m.n === 2);
  ok('rows by any other name (c100 and up), not text, or over 16 KB are dropped', ok2 && ok2.rows.length === 1 && ok2.rows[0].k === 'c99', ok2);
  const stamps = Object.fromEntries([...ok1.rows, ...ok2.rows].map((r) => [r.k, r.s]));
  send(ed1, { t: 'g.keep', rows: [{ k: 'm', s: stamps.m, v: 'META-CIPHER' }, { k: 'c0', s: stamps.c0, v: 'ROW0' }, { k: 'pk', s: stamps.pk, v: 'P'.repeat(200000) }] });
  await sleep(300);
  send(ed2, { t: 'g.join', g, p: 'pagetwo2', d: 'DEVICE-TWO', since: 0, q: 3, w: 7 });
  const doc2 = await ed2.wait((m) => m.t === 'g.doc');
  ok('a second page gets the game\'s rows and who is there', doc2 && doc2.rows.length === 4 && doc2.rows.find((r) => r.k === 'm').v === 'META-CIPHER'
    && JSON.stringify(doc2.peers) === JSON.stringify([{ id: 'pageone1', q: 1, w: -1 }]), doc2);
  const seen = await ed1.wait((m) => m.t === 'g.peer');
  ok('and the first page hears it came, on question 3 at word 7, with its device', seen && seen.id === 'pagetwo2' && seen.q === 3 && seen.w === 7 && seen.d === 'DEVICE-TWO', seen);
  send(ed2, { t: 'g.join', g, p: 'pagetwo2', since: stamps.c0, q: 3, w: 7 });
  const doc2b = await ed2.wait((m) => m.t === 'g.doc' && m !== doc2);
  ok('rejoining with since gets only the newer rows', doc2b && doc2b.rows.map((r) => r.k).sort().join() === 'c99,pk', doc2b && doc2b.rows.map((r) => r.k));
  ed1.got.length = 0;
  send(ed2, { t: 'g.put', n: 1, rows: [{ k: 'c0', v: 'ROW0-B' }] });
  const rows = await ed1.wait((m) => m.t === 'g.rows');
  ok('a put reaches the game\'s other page with its stamp', rows && rows.rows[0].k === 'c0' && rows.rows[0].v === 'ROW0-B' && rows.rows[0].s > stamps.pk, rows);
  send(ed2, { t: 'g.here', q: 4, w: -1 });
  ok('and so does where a page is', !!(await ed1.wait((m) => m.t === 'g.peer' && m.q === 4)));
  // a page of another room can't read or write it
  send(far, { t: 'g.join', g, p: 'farpage1', since: 0, q: 1, w: -1 });
  ok('another room\'s page is turned away', !!(await far.wait((m) => m.t === 'g.no' && m.g === g)) && !far.got.some((m) => m.t === 'g.doc'));
  send(far, { t: 'g.put', n: 1, rows: [{ k: 'c0', v: 'EVIL' }] });
  ok('and its puts go nowhere', !(await far.wait((m) => m.t === 'g.ok', 600)) && !ed1.got.some((m) => m.t === 'g.rows' && m.rows.some((r) => r.v === 'EVIL')));
  // the room's list of saved games, with who has each open
  send(ed3, { t: 'g.list' });
  const list = await ed3.wait((m) => m.t === 'g.games');
  const mine = list && list.games.find((x) => x.g === g);
  ok('the room lists its saved games, the m row, how many pages have each open, their devices and when it was saved', mine && mine.v === 'META-CIPHER' && mine.eds === 2
    && JSON.stringify(mine.who) === '[{"d":"DEVICE-TWO"}]' && Number.isSafeInteger(mine.up) && mine.up <= Date.now(), list);
  send(far, { t: 'g.list' });
  const farList = await far.wait((m) => m.t === 'g.games');
  ok('another room\'s list doesn\'t have it', farList && !farList.games.some((x) => x.g === g), farList);
  // the same page on a new socket is one page; its old socket closing says nothing
  const ed2b = join(slug, sc.token);
  await ed2b.ready;
  ed3.got.length = 0;
  send(ed2b, { t: 'g.join', g, p: 'pagetwo2', since: 0, q: 4, w: -1 });
  await ed2b.wait((m) => m.t === 'g.doc');
  const pushed = await ed3.wait((m) => m.t === 'g.games');
  ok('a room page that asked for the list gets it again when a page joins a game, without asking', pushed && pushed.games.some((x) => x.g === g), pushed);
  ed1.got.length = 0;
  ed2.ws.close(1000);
  ok('a page that rejoined on a new socket stays when its old one closes', !(await ed1.wait((m) => m.t === 'g.gone', 800)));
  ed2b.ws.close(1000);
  const gone = await ed1.wait((m) => m.t === 'g.gone');
  ok('and goes when that one does', gone && gone.id === 'pagetwo2', gone);
  // the TD's hub: which game a room's score is, and who is on the room's games
  {
    const tdw = join(slug, td.token);
    await tdw.ready;
    const hello = await tdw.wait((m) => m.t === 'hello');
    ok('the hub\'s hello lists the games being edited, by room', hello && hello.live && Array.isArray(hello.live[rooms[0].id])
      && hello.live[rooms[0].id].some((x) => x.g === g && x.eds >= 1), hello && hello.live);
    send(ed1, { t: 'score', round: 1, a: 'Alpha', b: 'Beta', sa: 10, sb: 0, tu: 2, of: 20 });
    const fr = await tdw.wait((m) => m.t === 'score' && m.sa === 10);
    ok('the hub\'s scores say which game they are', fr && fr.g === g, fr);
    const vs = await viewer.wait((m) => m.t === 'score' && m.sa === 10);
    ok('a viewer\'s don\'t', vs && !('g' in vs), vs);
    tdw.got.length = 0;
    const t3 = join(slug, sc.token);
    await t3.ready;
    send(t3, { t: 'g.join', g, p: 'pagethree', d: 'DEVICE-THREE', since: 0, q: 1, w: -1 });
    const gl = await tdw.wait((m) => m.t === 'g.live' && m.room === rooms[0].id);
    ok('a page coming to a game tells the hub who is on it', gl && gl.games.some((x) => x.g === g && x.who.some((w) => w.d === 'DEVICE-THREE')), gl);
    tdw.got.length = 0;
    t3.ws.close(1000);
    const gl2 = await tdw.wait((m) => m.t === 'g.live' && m.room === rooms[0].id);
    ok('and going from it', gl2 && !gl2.games.some((x) => x.who.some((w) => w.d === 'DEVICE-THREE')), gl2);
    tdw.ws.close(1000);
  }
  // two tabs of one browser (the same v) are one device in the list, and each tab hears the other's v
  {
    const t1 = join(slug, sc.token), t2 = join(slug, sc.token);
    await Promise.all([t1.ready, t2.ready]);
    const g2 = g + 'tabs';
    send(t1, { t: 'g.join', g: g2, p: 'tabone11', d: 'SEALED-A', v: 'browserAAA1', since: 0, q: 1, w: -1 });
    await t1.wait((m) => m.t === 'g.doc');
    send(t1, { t: 'g.put', n: 1, keep: true, rows: [{ k: 'm', v: 'M2' }] });
    await t1.wait((m) => m.t === 'g.ok');
    send(t2, { t: 'g.join', g: g2, p: 'tabtwo22', d: 'SEALED-A2', v: 'browserAAA1', since: 0, q: 2, w: -1 });
    const d2 = await t2.wait((m) => m.t === 'g.doc');
    ok('a second tab hears the first, with the same browser tag', d2 && d2.peers.length === 1 && d2.peers[0].v === 'browserAAA1', d2 && d2.peers);
    send(ed3, { t: 'g.list' });
    const l2 = await ed3.wait((m) => m.t === 'g.games' && m.games.some((x) => x.g === g2 && x.eds === 2));
    const it = l2 && l2.games.find((x) => x.g === g2);
    ok('the list counts both tabs open but names the browser once', it && it.eds === 2 && it.who.length === 1 && it.who[0].v === 'browserAAA1', it);
    t1.ws.close(1000); t2.ws.close(1000);
  }
  // out of step (12/12): a put made on a row another page changed since
  // comes back to merge; a score from a page behind is turned down; a
  // page's check against the room gets what it is missing
  {
    const x1 = join(slug, sc.token), x2 = join(slug, sc.token);
    await Promise.all([x1.ready, x2.ready]);
    const g3 = g + 'step';
    send(x1, { t: 'g.join', g: g3, p: 'stepone1', since: 0, q: 1, w: -1 });
    await x1.wait((m) => m.t === 'g.doc');
    send(x1, { t: 'g.put', n: 1, keep: true, rows: [{ k: 'm', v: 'M3', b: 0 }, { k: 'c0', v: 'Q1-EMPTY', b: 0 }] });
    const o1 = await x1.wait((m) => m.t === 'g.ok' && m.n === 1);
    const s0 = o1.rows.find((r) => r.k === 'c0').s;
    send(x2, { t: 'g.join', g: g3, p: 'steptwo2', since: 0, q: 1, w: -1 });
    await x2.wait((m) => m.t === 'g.doc');
    // (x1 hears x2 came and keeps what it held, as a page does: here nothing)
    await x1.wait((m) => m.t === 'g.peer' && m.id === 'steptwo2');
    send(x1, { t: 'g.keep', rows: [] });
    await sleep(100);
    send(x1, { t: 'g.put', n: 2, rows: [{ k: 'c0', v: 'Q1-READER', b: s0 }] });
    const s1 = (await x1.wait((m) => m.t === 'g.ok' && m.n === 2)).rows[0].s;
    x1.got.length = 0;
    send(x2, { t: 'g.put', n: 1, rows: [{ k: 'c0', v: 'Q1-STALE', b: s0 }] });
    const back = await x2.wait((m) => m.t === 'g.ok' && m.n === 1);
    ok('a put made on a row another page changed since comes back with the room\'s row, to merge', back && back.rows.length === 0
      && JSON.stringify(back.behind) === JSON.stringify([{ k: 'c0', s: s1, v: 'Q1-READER' }]), back);
    ok('and never reaches the other page', !(await x1.wait((m) => m.t === 'g.rows', 500)));
    viewer.got.length = 0;
    send(x2, { t: 'score', round: 1, a: 'Alpha', b: 'Beta', sa: 320, sb: 310, tu: 18, of: 20, s: s0 });
    const stale = await x2.wait((m) => m.t === 'g.stale');
    ok('a score from a page behind the room\'s copy is turned down, with the s to catch up to', stale && stale.s === s1, stale);
    ok('and no viewer hears it', !(await viewer.wait((m) => m.t === 'score' && m.sa === 320, 500)));
    send(x2, { t: 'g.sync', have: { m: o1.rows.find((r) => r.k === 'm').s, c0: s0, c4: 7 } });
    const syn = await x2.wait((m) => m.t === 'g.synced');
    ok('a page\'s check: the row it is missing, the one the room hasn\'t, who is here', syn && syn.g === g3
      && JSON.stringify(syn.rows.map((r) => [r.k, r.v])) === '[["c0","Q1-READER"]]' && JSON.stringify(syn.want) === '["c4"]'
      && syn.peers.length === 1 && syn.peers[0].id === 'stepone1', syn);
    send(x2, { t: 'score', round: 1, a: 'Alpha', b: 'Beta', sa: 350, sb: 350, tu: 19, of: 20, s: s1 });
    ok('caught up, its score goes out', !!(await viewer.wait((m) => m.t === 'score' && m.sa === 350 && m.sb === 350)));
    x1.ws.close(1000); x2.ws.close(1000);
  }
  for (const e of [ed1, ed3, far]) e.ws.close(1000);
}

// the day's cap: this run's viewers so far are viewer, late and after
let refused = 0; let n = 3;
const extras = [];
for (let i = 0; i < CAP; i++) {
  const v = join(slug, vw.token);
  extras.push(v);
  if (await v.ready.then(() => false, () => true)) refused++; else n++;
}
ok(`viewers past the day's cap of ${CAP} are refused`, n === CAP && refused === 3, { n, refused });
const hub2 = join(slug, td.token);
ok('the hub still joins past the cap', await hub2.ready.then(() => true, () => false));

for (const s of [hub, viewer, scorer, late, after, hub2, ...extras]) { try { s.ws.close(); } catch (e) { /* */ } }
summary('e2e_live');
process.exit(0);
