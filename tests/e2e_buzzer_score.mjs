#!/usr/bin/env node
// e2e_buzzer_score.mjs — the running score on the buzzer's player sheet
// (buzzer_pub.js scoreHtml, fed by pubview.js live scores), on the real
// public page in headless Chrome, against two local dev Workers it starts
// itself: the buzzer Worker (rooms and the tournament's live room) and the
// qb-td Worker with live rooms on. Readers are stood in for by scorer
// sockets sending what read_main.js sends. Both Workers read BUZZER_SECRET
// from their .dev.vars (the same value). Nothing here reaches the internet.
//
//   node tests/e2e_buzzer_score.mjs
//
// Ports 9681 (buzzer), 9683 (qb-td), 9684 (pages), 9689 (inspector);
// QBTD_PORT_BASE=96x0 moves them.

import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, openSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openChrome, staticServer, until } from './cdp_lib.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASEP = Number(process.env.QBTD_PORT_BASE || 9680);
const BZ = BASEP + 1, W = BASEP + 3, P = BASEP + 4, I = BASEP + 9;
const API = `http://127.0.0.1:${W}`, WS = `ws://127.0.0.1:${BZ}`, PAGES = `http://127.0.0.1:${P}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0, failed = 0;
const ok = (name, cond, extra) => {
  if (cond) { passed++; console.log('  ok  ', name); } else { failed++; console.log('  FAIL', name, extra === undefined ? '' : JSON.stringify(extra).slice(0, 400)); }
};

// ---- the stack
const state = mkdtempSync(path.join(tmpdir(), 'qbtd-bzscore-'));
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
  '--var', `ALLOWED_ORIGIN:${PAGES}`, '--var', 'LIVE_ROOMS:1', '--show-interactive-dev-session=false'], { cwd: path.join(ROOT, 'worker'), env, stdio: ['ignore', log, log] }));
const pages = await staticServer(path.join(ROOT, 'app'), P);
await until(async () => (await fetch(API + '/pub/nothing-here')).status > 0, 'the qb-td Worker', 90000);
await until(async () => (await fetch(`http://127.0.0.1:${BZ}/`)).status > 0, 'the buzzer Worker', 90000);

const call = async (p, o = {}) => {
  const r = await fetch(API + p, { ...o, headers: { 'Content-Type': 'application/json', Origin: PAGES }, body: o.json ? JSON.stringify(o.json) : o.body });
  const text = await r.text();
  try { return JSON.parse(text); } catch (e) { return text; }
};

// ---- the tournament: 4 teams, 3 rooms, 2 rounds, buzzers in every room
const TEAMS = ['Alder', 'Birch', 'Cedar', 'Dogwood'];
// a long name in round 2, to see it cut rather than push the line wider
const LONG = 'They Will Just Let Anyone Edit Chicago Open These Days';
const slug = 'bzscore-' + Math.random().toString(36).slice(2, 8);
const t = await call('/api/tournaments', { method: 'POST', json: { name: 'Buzzer Score', slug } });
const A = '/a/' + t.admin_secret;
const rooms = [];
for (let k = 0; k < 3; k++) rooms.push(await call(A + '/buckets', { method: 'POST', json: { room_name: 'Room ' + (k + 1) } }));
const roster = { objects: [{ type: 'Tournament', registrations: TEAMS.map((n) => ({ name: n, teams: [{ name: n, players: [1, 2, 3, 4].map((p) => ({ name: n + ' P' + p })) }] })) }] };
await call(A + '/roster?name=roster.qbj', { method: 'POST', body: JSON.stringify(roster) });
const games = [[[0, 1], [2, 3]], [[0, 2], [1, 3]]];
await call(A + '/schedule', { method: 'POST', json: { v: 1, rooms: rooms.map((b, i) => ({ name: 'Room ' + (i + 1), bucket: b.id })),
  phases: [{ name: 'Prelims', rounds: games.map((g, ri) => ({ round: ri + 1, games: g.map(([a, b], room) => ({ room, a: { team: TEAMS[a] }, b: { team: TEAMS[b] } })), byes: [] })) }], updated: 0 } });
const PW = 'buzz-' + Math.random().toString(36).slice(2, 6);
await call(A, { method: 'POST', json: { settings: { buzzer: { online: true, rooms: [], pw: PW } } } });
await call(A + '/start', { method: 'POST' });
await call(A, { method: 'POST', json: { published: true } });
const st = await call('/pub/' + slug);
ok('setup: the public state has a buzzer and a live token', st.buzzer === 1 && st.rt && st.rt.token, { buzzer: st.buzzer, rt: !!st.rt });

// a reader's score socket per room (live_client.js scoreLive)
async function scorer(room) {
  const s = await call('/b/' + room.secret);
  const ws = new WebSocket(`${WS}/t/${slug}/live?token=${encodeURIComponent(s.rt.token)}`);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('scorer refused')); });
  return { score: (x) => ws.send(JSON.stringify({ t: 'score', ...x })), done: (round) => ws.send(JSON.stringify({ t: 'done', round })), ws };
}
const sc = [];
for (const r of rooms) sc.push(await scorer(r));

// ---- players: each in a Chrome of their own, on a phone-sized page
async function player(team, name, room) {
  const tk = await call(`/pub/${slug}/buzzer`, { method: 'POST', json: { pw: PW } });
  const c = await openChrome(['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1']);
  await c.S('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await c.goto(`${PAGES}/css/td.css`); // the page's origin, to leave what this device remembers
  const me = { pw: PW, tk: tk.token, rooms: tk.rooms, region: tk.region, at: Date.now(), team, name, room: rooms[room].id };
  await c.js(`localStorage.setItem('qbtdBuzzer:${slug}', ${JSON.stringify(JSON.stringify(me))}), true`);
  await c.goto(`${PAGES}/t.html?t=${slug}&server=${encodeURIComponent(API)}&buzzerws=${encodeURIComponent(WS)}`);
  await c.waitJs(`!!document.querySelector('.bzfab') && !document.querySelector('.bzfab').hidden`, 'the Buzzer button', 20000);
  await c.click('.bzfab');
  await c.waitJs(`(document.querySelector('.bzbtn') || {}).textContent?.includes('Buzz')`, 'in the room', 20000);
  return c;
}
// what the score line shows, or null
const line = (c) => c.js(`(() => { const b = document.querySelector('.bzsheet:not([hidden]) .bzscore'); if (!b) return null;
  const q = (s) => b.querySelector(s); const r = b.getBoundingClientRect();
  return { a: q('.t.a').textContent, b: q('.t.b').textContent, sa: q('.n.a').textContent, sb: q('.n.b').textContent,
    me: [...b.querySelectorAll('.t.me')].map((e) => e.textContent), bar: q('.gbar i') ? q('.gbar i').style.width : null,
    cyc: q('.cyc') ? q('.cyc').textContent : null,
    fits: b.scrollWidth <= b.clientWidth + 1 && r.right <= innerWidth, above: !!(b.compareDocumentPosition(document.querySelector('.bzwell')) & 4) }; })()`);
const waitLine = (c, pred, label, ms = 8000) => until(async () => { const l = await line(c); return pred(l) ? l || 'none' : null; }, label, ms).catch(() => null);

const alder = await player('Alder', 'Alder P1', 0);  // plays in Room 1
const cedar = await player('Cedar', 'Cedar P2', 0);  // plays in Room 2, but is in Room 1

ok('no game yet: no score line', (await line(alder)) === null && (await line(cedar)) === null);

sc[0].score({ round: 1, a: 'Alder', b: 'Birch', sa: 0, sb: 0, tu: 1, of: 20 });
let l = await waitLine(alder, (x) => x && x.sa === '0', 'the first score');
ok('the game starts: 0–0, the room\'s teams, the player\'s own team bold', l && l.a === 'Alder' && l.b === 'Birch' && l.sa === '0' && l.sb === '0' && l.me.join() === 'Alder', l);
ok('under the bar, the cycle: Cycle 1 of 20', l && l.cyc === 'Cycle 1 of 20', l);
ok('the line sits over the button', l && l.above, l);

sc[0].score({ round: 1, a: 'Alder', b: 'Birch', sa: 30, sb: 10, tu: 4, of: 20 });
l = await waitLine(alder, (x) => x && x.sa === '30', 'a new score');
ok('the score moves on with the room: 30–10, the bar a fifth full, Cycle 4 of 20', l && l.sa === '30' && l.sb === '10' && l.bar === '20%' && l.cyc === 'Cycle 4 of 20', l);
const c1 = await waitLine(cedar, (x) => x && x.sa === '30', 'the other team\'s player');
ok('a player from another team in that room sees the same score and cycle, nothing bold', c1 && c1.a === 'Alder' && c1.b === 'Birch' && c1.sa === '30' && c1.sb === '10' && c1.cyc === 'Cycle 4 of 20' && c1.me.length === 0, c1);
// the moderator moves on with no points scored: only the cycle changes
sc[0].score({ round: 1, a: 'Alder', b: 'Birch', sa: 30, sb: 10, tu: 5, of: 20 });
l = await waitLine(alder, (x) => x && x.cyc === 'Cycle 5 of 20', 'the next cycle');
ok('a new question with no points moves the cycle on', l && l.cyc === 'Cycle 5 of 20' && l.sa === '30' && l.bar === '25%', l);

// Room 2's game must not show in Room 1
sc[1].score({ round: 1, a: 'Cedar', b: 'Dogwood', sa: 55, sb: 20, tu: 6, of: 20 });
await sleep(600);
l = await line(alder);
ok('another room\'s game leaves this room\'s line alone', l && l.a === 'Alder' && l.sa === '30', l);

// the select keeps its place while scores come in (only the line redraws)
await alder.js(`window.__sel = document.querySelector('#bzroomsel'), true`);
sc[0].score({ round: 1, a: 'Alder', b: 'Birch', sa: 30, sb: 25, tu: 6, of: 20 });
await waitLine(alder, (x) => x && x.sb === '25', 'the next score');
ok('a score redraws only the line (the room picker is the same element)', await alder.js(`window.__sel === document.querySelector('#bzroomsel')`));

// Cedar's player goes to their own room: that room's game, their team bold
await cedar.js(`(() => { const s = document.querySelector('#bzroomsel'); s.value = '${rooms[1].id}'; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
l = await waitLine(cedar, (x) => x && x.a === 'Cedar', 'Room 2\'s score');
ok('switching rooms shows the new room\'s game and cycle, own team bold', l && l.a === 'Cedar' && l.b === 'Dogwood' && l.sa === '55' && l.sb === '20' && l.cyc === 'Cycle 6 of 20' && l.me.join() === 'Cedar', l);
// a room whose game hasn't started shows nothing
await cedar.js(`(() => { const s = document.querySelector('#bzroomsel'); s.value = '${rooms[2].id}'; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
await cedar.waitJs(`document.querySelector('#bzroomsel').value === '${rooms[2].id}'`, 'Room 3', 5000);
await sleep(400);
ok('a room with no game running: no line', (await line(cedar)) === null, await line(cedar));
await cedar.js(`(() => { const s = document.querySelector('#bzroomsel'); s.value = '${rooms[1].id}'; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
await waitLine(cedar, (x) => x && x.a === 'Cedar', 'back in Room 2');

// the reader keeps the teams the other way round: the line follows the room's order
sc[1].score({ round: 1, a: 'Dogwood', b: 'Cedar', sa: 20, sb: 60, tu: 7, of: 20 });
l = await waitLine(cedar, (x) => x && x.a === 'Dogwood', 'swapped sides');
ok('teams in the room\'s order, each score with its team, own team still bold', l && l.a === 'Dogwood' && l.sa === '20' && l.b === 'Cedar' && l.sb === '60' && l.me.join() === 'Cedar', l);

// tapping the line opens the game's live scoresheet over the buzzer
await alder.click('.bzscore');
const sheet = await alder.waitJs(`(() => { const s = document.querySelector('#livesheet'); if (!s) return null; const r = s.querySelector('.modal').getBoundingClientRect();
  const top = document.elementFromPoint(r.left + r.width / 2, r.top + 10); return { on: s.contains(top), head: s.querySelector('h2').textContent }; })()`, 'the scoresheet', 5000).catch(() => null);
ok('tapping the line opens the live scoresheet, over the buzzer', sheet && sheet.on && sheet.head.includes('Room 1'), sheet);
await alder.js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })), true`);
ok('Escape closes it, the buzzer still open', await alder.js(`!document.querySelector('#livesheet') && !document.querySelector('.bzsheet').hidden`));

// Settings: Score Hide / Show, remembered on the device
await alder.click('.bztabs [data-tab="Settings"]');
ok('Settings has Score with Show chosen', await alder.js(`(() => { const g = document.querySelector('.bzwhen[aria-label="Score"]'); return !!g && g.querySelector('[data-score="show"]').getAttribute('aria-pressed') === 'true'; })()`));
await alder.click('[data-score="hide"]');
ok('Hide takes the line away', (await line(alder)) === null);
sc[0].score({ round: 1, a: 'Alder', b: 'Birch', sa: 40, sb: 25, tu: 7, of: 20 });
await sleep(600);
ok('and a new score doesn\'t bring it back', (await line(alder)) === null);
ok('the other player still has theirs', !!(await line(cedar)));
await alder.goto(`${PAGES}/t.html?t=${slug}&server=${encodeURIComponent(API)}&buzzerws=${encodeURIComponent(WS)}`);
await alder.waitJs(`!!document.querySelector('.bzfab') && !document.querySelector('.bzfab').hidden`, 'the Buzzer button again', 20000);
await alder.click('.bzfab');
await alder.waitJs(`(document.querySelector('.bzbtn') || {}).textContent?.includes('Buzz')`, 'in the room again', 20000);
await sleep(1500);
ok('after a reload it stays hidden', (await line(alder)) === null);
await alder.click('.bztabs [data-tab="Settings"]');
await alder.click('[data-score="show"]');
l = await waitLine(alder, (x) => x && x.sa === '40', 'shown again');
ok('Show brings it back, with the latest score', l && l.sa === '40' && l.sb === '25', l);

// overtime: past the last regulation cycle, the bar stays full
sc[0].score({ round: 1, a: 'Alder', b: 'Birch', sa: 200, sb: 200, tu: 20, of: 20 });
l = await waitLine(alder, (x) => x && x.cyc === 'Cycle 20 of 20', 'the last cycle');
ok('the last regulation cycle: Cycle 20 of 20, the bar full', l && l.bar === '100%', l);
sc[0].score({ round: 1, a: 'Alder', b: 'Birch', sa: 210, sb: 200, tu: 21, of: 20 });
l = await waitLine(alder, (x) => x && x.cyc === 'Cycle 21 of 20', 'overtime');
ok('overtime: Cycle 21 of 20, the bar still full', l && l.bar === '100%' && l.sa === '210', l);
// a frame with no cycle in it: the score alone, no bar, no caption
sc[0].score({ round: 1, a: 'Alder', b: 'Birch', sa: 210, sb: 215 });
l = await waitLine(alder, (x) => x && x.sb === '215', 'a score with no cycle');
ok('a score with no cycle shows the score alone', l && l.cyc === null && l.bar === null, l);

// the game ends: the line goes
sc[0].done(1);
ok('the reader finishes the game: the line goes', !!(await until(async () => (await line(alder)) === null, 'the line to go', 6000).catch(() => false)));

// round 2 in Room 1: new teams, a long name cut to fit a phone
sc[0].score({ round: 2, a: LONG, b: 'Alder', sa: 10, sb: 0, tu: 2, of: 20 });
l = await waitLine(alder, (x) => x && x.sa === '10', 'round 2');
ok('the next game shows up by itself, the long name cut so the line fits', l && l.a === LONG && l.b === 'Alder' && l.me.join() === 'Alder' && l.fits, l);

ok('no page errors', !alder.errors.length && !cedar.errors.length, [...alder.errors, ...cedar.errors]);

// a look at the line and at Settings, for the record
if (process.env.SHOTS) {
  const { writeFileSync } = await import('node:fs');
  sc[0].score({ round: 2, a: 'Alder', b: 'Birch', sa: 145, sb: 90, tu: 13, of: 20 });
  await waitLine(alder, (x) => x && x.sa === '145', 'shot score');
  await alder.click('.bztabs [data-tab="Room"]');
  for (const size of ['phone', 'laptop']) {
  await alder.S('Emulation.setDeviceMetricsOverride', size === 'phone' ? { width: 390, height: 844, deviceScaleFactor: 1, mobile: true } : { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  for (const [k0, scheme] of [['light', 'light'], ['dark', 'dark']]) {
    const k = size + '-' + k0;
    await alder.S('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
    await alder.click(`.bztabs [data-tab="Room"]`);
    writeFileSync(path.join(process.env.SHOTS, `room-${k}.png`), Buffer.from((await alder.S('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
    await alder.click(`.bztabs [data-tab="Settings"]`);
    writeFileSync(path.join(process.env.SHOTS, `settings-${k}.png`), Buffer.from((await alder.S('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
    await alder.click('[data-score="hide"]');
    writeFileSync(path.join(process.env.SHOTS, `hidden-${k}.png`), Buffer.from((await alder.S('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
    await alder.click('[data-score="show"]');
  }
  }
  await alder.S('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
  await alder.S('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await alder.click('.bztabs [data-tab="Room"]');
  sc[0].score({ round: 2, a: 'Alder', b: 'Birch', sa: 230, sb: 220, tu: 21, of: 20 });
  await waitLine(alder, (x) => x && x.sa === '230', 'shot overtime');
  writeFileSync(path.join(process.env.SHOTS, 'phone-overtime.png'), Buffer.from((await alder.S('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
}

alder.close(); cedar.close(); pages.server.close();
for (const s of sc) s.ws.close();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
