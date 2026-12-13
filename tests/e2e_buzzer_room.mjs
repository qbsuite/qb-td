#!/usr/bin/env node
// e2e_buzzer_room.mjs — from the 12/12 player feedback, against the two
// local dev Workers (as e2e_buzzer_tabs.mjs):
//   - the buzz order says how long after the first buzz each later one
//     came ("+0.230 s"), not the player's ping, and keeps the buzzes behind
//     the first in the order of those times (buzzer/worker.js resolve, the
//     locked path), on the player's page and the moderator's card;
//   - the moderator's card has a × beside each player that takes them out
//     of the room; they see Removed, and a press brings them back;
//   - the player's page names players in full and shows each one's ping in
//     the Room tab;
//   - a player whose next game is in the room they're in reads "This room"
//     in the Schedule tab (another room: Go to room, as before).
//
//   node tests/e2e_buzzer_room.mjs
//
// Ports 9751 (buzzer), 9753 (qb-td), 9754 (pages), 9759 (inspector);
// QBTD_PORT_BASE=97x0 moves them.

import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, openSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openChrome, staticServer, until } from './cdp_lib.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASEP = Number(process.env.QBTD_PORT_BASE || 9750);
const BZ = BASEP + 1, W = BASEP + 3, P = BASEP + 4, I = BASEP + 9;
const API = `http://127.0.0.1:${W}`, WS = `ws://127.0.0.1:${BZ}`, PAGES = `http://127.0.0.1:${P}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0, failed = 0;
const ok = (name, cond, extra) => {
  if (cond) { passed++; console.log('  ok  ', name); } else { failed++; console.log('  FAIL', name, extra === undefined ? '' : JSON.stringify(extra).slice(0, 400)); }
};

// ---- the stack
const state = mkdtempSync(path.join(tmpdir(), 'qbtd-bzroom-'));
const env = { ...process.env, WRANGLER_SEND_METRICS: 'false', NO_UPDATE_NOTIFIER: '1' };
const kids = [];
const stop = () => { for (const k of kids) { try { k.kill('SIGTERM'); } catch (e) { /* gone */ } } try { rmSync(state, { recursive: true, force: true }); } catch (e) { /* busy */ } };
process.on('exit', stop);
process.on('SIGINT', () => process.exit(1));
execFileSync('npx', ['wrangler', 'd1', 'execute', 'qb-td', '--local', '--file', 'schema.sql', '--persist-to', state], { cwd: path.join(ROOT, 'worker'), env, stdio: 'ignore' });
const log = openSync(path.join(state, 'dev.log'), 'a');
kids.push(spawn('npx', ['wrangler', 'dev', '--local', '--port', String(BZ), '--ip', '127.0.0.1', '--persist-to', state, '--inspector-port', String(I - 1),
  '--show-interactive-dev-session=false'], { cwd: path.join(ROOT, 'buzzer'), env, stdio: ['ignore', log, log] }));
kids.push(spawn('npx', ['wrangler', 'dev', '--local', '--port', String(W), '--ip', '127.0.0.1', '--persist-to', state, '--inspector-port', String(I),
  '--var', `ALLOWED_ORIGIN:${PAGES}`, '--var', 'LIVE_ROOMS:1', '--test-scheduled', '--show-interactive-dev-session=false'], { cwd: path.join(ROOT, 'worker'), env, stdio: ['ignore', log, log] }));
await staticServer(path.join(ROOT, 'app'), P);
await until(async () => (await fetch(API + '/pub/nothing-here')).status > 0, 'the qb-td Worker', 90000);
await until(async () => (await fetch(`http://127.0.0.1:${BZ}/`)).status > 0, 'the buzzer Worker', 90000);

const call = async (p, o = {}) => {
  const r = await fetch(API + p, { ...o, headers: { 'Content-Type': 'application/json', Origin: PAGES }, body: o.json ? JSON.stringify(o.json) : o.body });
  const text = await r.text();
  try { return JSON.parse(text); } catch (e) { return text; }
};

// ---- 4 teams, 2 rooms, 2 rounds: Alder plays both in Room 1, Birch moves
// to Room 2. Round 1 is in.
const ROSTER = { Alder: ['Elena Papadopoulos', 'Marcus Chen'], Birch: ['Hannah Lindqvist', 'Jonah Whitfield'], Cedar: ['Ravi Subramanian', 'Claire Dubois'], Dogwood: ['Mei Lin', 'Ethan Brooks'] };
const slug = 'bzroom-' + Math.random().toString(36).slice(2, 8);
const t = await call('/api/tournaments', { method: 'POST', json: { name: 'Buzzer Room', slug } });
const A = '/a/' + t.admin_secret;
const r1 = await call(A + '/buckets', { method: 'POST', json: { room_name: 'Room 1' } });
const r2 = await call(A + '/buckets', { method: 'POST', json: { room_name: 'Room 2' } });
const roster = { version: '2.1.1', objects: [{ type: 'Tournament', name: 'Buzzer Room', registrations: Object.entries(ROSTER).map(([n, ps]) => ({ name: n, teams: [{ name: n, players: ps.map((name) => ({ name })) }] })) }] };
await call(A + '/roster?name=roster.qbj', { method: 'POST', body: JSON.stringify(roster) });
const G = (room, a, b) => ({ room, a: { team: a }, b: { team: b } });
await call(A + '/schedule', { method: 'POST', json: { v: 1, rooms: [{ name: 'Room 1', bucket: r1.id }, { name: 'Room 2', bucket: r2.id }],
  phases: [{ name: 'Prelims', rounds: [{ round: 1, games: [G(0, 'Alder', 'Birch'), G(1, 'Cedar', 'Dogwood')], byes: [] },
    { round: 2, games: [G(0, 'Alder', 'Cedar'), G(1, 'Birch', 'Dogwood')], byes: [] }] }], updated: 0 } });
const PW = 'buzz-' + Math.random().toString(36).slice(2, 6);
await call(A, { method: 'POST', json: { settings: { buzzer: { online: true, rooms: [], pw: PW } } } });
await call(A + '/start', { method: 'POST' });
await call(A, { method: 'POST', json: { published: true } });
const match = (a, b, ta, tb) => JSON.stringify({ tossups_read: 20, _round: 1, match_teams: [[a, ta], [b, tb]].map(([name, n]) => ({ team: { name }, bonus_points: n * 10,
  match_players: ROSTER[name].map((p, i) => ({ player: { name: p }, tossups_heard: 20, answer_counts: i ? [] : [{ number: n, answer: { value: 10 } }] })) })) });
await call(`/b/${r1.secret}/upload?round=1&name=Round_1_Alder_Birch.qbj`, { method: 'POST', body: match('Alder', 'Birch', 9, 6) });
await call(`/b/${r2.secret}/upload?round=1&name=Round_1_Cedar_Dogwood.qbj`, { method: 'POST', body: match('Cedar', 'Dogwood', 7, 8) });
for (let i = 0; i < 4; i++) await fetch(API + '/__scheduled');

// ---- players: two in browsers, the rest plain sockets that buzz on cue
const tk = await call(`/pub/${slug}/buzzer`, { method: 'POST', json: { pw: PW } });
const URL_T = `${PAGES}/t.html?t=${slug}&server=${encodeURIComponent(API)}&buzzerws=${encodeURIComponent(WS)}`;
async function browser(team, name) {
  const c = await openChrome(['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1']);
  await c.goto(`${PAGES}/css/td.css`);
  const me = { pw: PW, tk: tk.token, rooms: tk.rooms, region: tk.region, at: Date.now(), team, name, room: r1.id };
  await c.js(`localStorage.setItem('qbtdBuzzer:${slug}', ${JSON.stringify(JSON.stringify(me))}), true`);
  await c.goto(URL_T);
  await until(() => c.js(`(() => { const f = document.querySelector('.bzfab'); if (!f || f.hidden) return false; f.click(); return true; })()`), 'the Buzzer button', 30000);
  return c;
}
const word = (c) => c.js(`(document.querySelector('.bzp .bzbtn span') || {}).textContent || ''`);
const wordIs = (c, w, label, ms = 15000) => until(async () => ((await word(c)) === w ? w : null), label, ms).catch(() => null);
// a socket player; lag: how long it sits on each ping before answering
function sock(team, name, lag = 0) {
  const q = new URLSearchParams({ name, team, token: tk.token, dev: 'sock-' + name });
  const ws = new WebSocket(`${WS}/t/${slug}/r/${r1.id}/ws?${q}`);
  const s = { ws, last: null, removed: false, rtt: null };
  ws.onmessage = (e) => {
    if (e.data === 'hb') return;
    const m = JSON.parse(e.data);
    if (m.t === 'ping') setTimeout(() => ws.send(JSON.stringify({ t: 'pong', n: m.n })), lag);
    if (m.t === 'buzz') s.last = m.list;
    if (m.t === 'clear') s.last = null;
    if (m.t === 'removed') s.removed = true;
    if (m.t === 'players') { const me = m.players.find((p) => p.name === name); if (me) s.rtt = me.rtt; }
  };
  s.buzz = () => ws.send(JSON.stringify({ t: 'buzz' }));
  s.open = () => new Promise((res) => { if (ws.readyState === 1) res(); else ws.addEventListener('open', res); });
  return s;
}

const elena = await browser('Alder', 'Elena Papadopoulos');
ok('Elena (Alder) in Room 1', await wordIs(elena, 'Buzz', 'Elena in the room', 20000));
const marcus = sock('Alder', 'Marcus Chen');
const ravi = sock('Cedar', 'Ravi Subramanian');
const slow = sock('Cedar', 'Claire Dubois', 180); // a slow connection: about 90 ms of lag evening
const jonah = sock('Birch', 'Jonah Whitfield');
await Promise.all([marcus, ravi, slow, jonah].map((s) => s.open()));
await until(() => slow.rtt != null && slow.rtt >= 150, 'the slow player\'s ping measured', 10000).catch(() => null);

// the moderator: the room's card on a page of its own (as e2e_buzzer_tabs)
const info = await call('/b/' + r1.secret);
const mod = await openChrome(['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1']);
await mod.goto(URL_T);
await mod.js(`import('./js/buzzer_read.js').then((x) => (x.mountBuzzer(${JSON.stringify(info.buzzer)}, ${JSON.stringify(Object.values(ROSTER).flat())}), true))`);
await mod.waitJs(`!!document.querySelector('.bzr') && !document.querySelector('.bzr.down') && !document.querySelector('.bzr .bzdown')`, 'the moderator card', 20000);
const clear = () => mod.js(`(() => { const b = document.querySelector('.bzclear'); if (b && !b.disabled) b.click(); return true; })()`);
const rows = (c, sel) => c.js(`[...document.querySelectorAll('${sel} .bzorder li')].map((li) => ({ name: li.querySelector('b').textContent, t: (li.querySelector('.bzafter') || {}).textContent || '', ping: !!li.querySelector('.bzping') }))`);

// ---- the buzz order: Elena first, then Ravi and Jonah a moment later
await elena.js(`document.querySelector('.bzp .bzbtn').click(), true`);
await sleep(250); ravi.buzz();
await sleep(150); jonah.buzz();
const pr = await until(async () => { const x = await rows(elena, '.bzp'); return x.length === 3 ? x : null; }, 'three in the player\'s order', 8000).catch(() => null);
const secs = (x) => Number(/^\+(\d+\.\d{3}) s$/.exec(x.t)?.[1]);
ok('player\'s order: the first has no time, the rest "+0.000 s" after it', pr && pr[0].t === '' && pr.slice(1).every((x) => Number.isFinite(secs(x))), pr);
ok('the times rise and match the presses (Ravi ~0.25 s, Jonah ~0.40 s)', pr && secs(pr[1]) > 0.15 && secs(pr[1]) < 0.45 && secs(pr[2]) > secs(pr[1]) && secs(pr[2]) < 0.65, pr);
ok('no ping in the order any more', pr && pr.every((x) => !x.ping), pr);
ok('the player\'s order names players in full', pr && pr.map((x) => x.name).join() === 'Elena Papadopoulos,Ravi Subramanian,Jonah Whitfield', pr);
const cr = await until(async () => { const x = await rows(mod, '.bzr'); return x.length === 3 ? x : null; }, 'three on the card', 8000).catch(() => null);
ok('the card shows the same times', cr && pr && cr.map((x) => x.t).join() === pr.map((x) => x.t).join(), [cr, pr]);
ok('and keeps short names (Elena, Ravi, Jonah)', cr && cr.map((x) => x.name).join() === 'Elena,Ravi,Jonah', cr);
await clear();
await wordIs(elena, 'Buzz', 'cleared');

// ---- behind the first, by time: Marcus first; then a fast press, and the
// slow player's press 40 ms later, which the lag evening puts ~50 ms earlier
marcus.buzz();
await until(() => marcus.last, 'Marcus has it', 5000);
await sleep(400);
ravi.buzz();
await sleep(40);
slow.buzz();
const lr = await until(() => (marcus.last && marcus.last.length === 3 ? marcus.last : null), 'three in the order', 5000).catch(() => null);
ok('a late buzz from a slower connection is placed by its time, ahead of one it came before [was: as it arrived]',
  lr && lr.map((x) => x.name).join() === 'Marcus Chen,Claire Dubois,Ravi Subramanian' && lr[1].d <= lr[2].d, lr && lr.map((x) => [x.name, x.d, x.rtt]));
ok('the room sends d (0 for the first) and the first\'s at', lr && lr[0].d === 0 && Number.isFinite(lr[0].at) && lr.slice(1).every((x) => x.d > 300), lr);
await clear();
await sleep(300);

// ---- the player's page: full names and each one's ping in the Room tab
const room = await elena.js(`[...document.querySelectorAll('.bzp .bzpane .bzcols span')].map((s) => ({ name: s.querySelector('em') ? s.querySelector('em').textContent : s.textContent, ping: !!s.querySelector('.bzping') }))`);
ok('Room tab: players named in full, each with a ping', room.length === 5 && room.some((x) => x.name === 'Elena Papadopoulos') && room.every((x) => x.ping), room);

// ---- the moderator removes Jonah (last round's Birch player)
const kicks = await mod.js(`[...document.querySelectorAll('.bzr .bzcols [data-bzkick]')].map((b) => [b.dataset.n, getComputedStyle(b).visibility])`);
ok('the card has a × beside each player, hidden until the pointer is over the name', kicks.length === 5 && kicks.every(([, v]) => v === 'hidden'), kicks);
const at = await mod.js(`(() => { const s = [...document.querySelectorAll('.bzr .bzcols span')].find((x) => x.title === 'Jonah Whitfield'); const b = s.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()`);
await mod.S('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y: at.y });
await sleep(100);
ok('hovering Jonah shows his ×', await mod.js(`getComputedStyle([...document.querySelectorAll('.bzr [data-bzkick]')].find((b) => b.dataset.n === 'Jonah Whitfield')).visibility`) === 'visible');
await mod.js(`[...document.querySelectorAll('.bzr [data-bzkick]')].find((b) => b.dataset.n === 'Jonah Whitfield').click(), true`);
ok('the room tells Jonah he was removed', await until(() => jonah.removed, 'Jonah removed', 5000).catch(() => false));
ok('and he is off the card\'s list', await until(async () => !(await mod.js(`[...document.querySelectorAll('.bzr .bzcols span')].some((s) => s.title === 'Jonah Whitfield')`)), 'off the card', 5000).catch(() => false));
// in a browser: Elena removed sees it, and a press brings her back
await mod.js(`[...document.querySelectorAll('.bzr [data-bzkick]')].find((b) => b.dataset.n === 'Elena Papadopoulos').click(), true`);
ok('Elena removed: her button reads Removed', await wordIs(elena, 'Removed', 'Elena removed', 8000));
const down = await elena.js(`(document.querySelector('.bzp .bzdown') || {}).textContent`);
ok('with "The moderator removed you from this room. Press to join again."', down === 'The moderator removed you from this room. Press to join again.', down);
await sleep(2500);
ok('her page doesn\'t join again by itself', (await word(elena)) === 'Removed' && !(await mod.js(`[...document.querySelectorAll('.bzr .bzcols span')].some((s) => s.title === 'Elena Papadopoulos')`)));
await elena.js(`document.querySelector('.bzp .bzbtn').click(), true`);
ok('a press: back in the room', await wordIs(elena, 'Buzz', 'Elena back', 10000));
ok('and back on the card', await until(() => mod.js(`[...document.querySelectorAll('.bzr .bzcols span')].some((s) => s.title === 'Elena Papadopoulos')`), 'on the card', 5000).catch(() => false));
ok('nobody else was touched (Marcus still in)', !marcus.removed && marcus.ws.readyState === 1);

// ---- the next game: here, or elsewhere
const sched = (c) => c.js(`(() => { document.querySelector('.bztabs [data-tab="Schedule"]').click(); return [...document.querySelectorAll('.bzsched tr')].slice(1).map((r) => r.querySelector('.res').textContent.trim()); })()`);
const es = await until(async () => { const x = await sched(elena); return x[0] && x[0].startsWith('W') ? x : null; }, 'round 1 in', 15000).catch(() => sched(elena));
ok('Elena\'s round 2 is in Room 1, where she is: "This room"', es[1] === 'This room', es);
const hannah = await browser('Birch', 'Hannah Lindqvist');
await wordIs(hannah, 'Buzz', 'Hannah in the room', 20000);
const hs = await until(async () => { const x = await sched(hannah); return x[0] && x[0].startsWith('L') ? x : null; }, 'round 1 in', 15000).catch(() => sched(hannah));
ok('Hannah\'s round 2 is in Room 2: Go to room, as before', hs[1] === 'Go to room', hs);

// ---- the real room link, in a room with no packets uploaded (read from
// elsewhere): the card still names players by first name, from the roster
const rl = await openChrome(['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1']);
await rl.goto(`${PAGES}/css/td.css`);
await rl.js(`localStorage.setItem('qbtdShareIntro', '1'), true`);
await rl.goto(`${PAGES}/read.html?b=${r1.secret}&server=${encodeURIComponent(API)}&buzzerws=${encodeURIComponent(WS)}&live=off`);
const firsts = await until(async () => {
  const x = await rl.js(`[...document.querySelectorAll('.bzr .bzcols span em')].map((e) => e.textContent).sort().join()`);
  return x.includes('Elena') && !x.includes('Papadopoulos') ? x : null;
}, 'first names on the card', 20000).catch(() => rl.js(`[...document.querySelectorAll('.bzr .bzcols span em')].map((e) => e.textContent).sort().join()`));
ok('room link with no packets: the card names players by first name [was: in full, the roster never loaded]', firsts === 'Claire,Elena,Hannah,Marcus,Ravi', firsts);

for (const c of [elena, hannah, mod, rl]) ok('no page errors', c.errors.length === 0, c.errors);
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
