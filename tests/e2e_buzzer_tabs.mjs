#!/usr/bin/env node
// e2e_buzzer_tabs.mjs — one player on several tabs and devices
// (buzzer/worker.js join, buzzer_pub.js claim): opening the public page
// again (its Stats, beside the buzzer) doesn't join; a tab whose buzzer is
// opened does, and counts: the room lists the player once, "(2)", on the
// moderator's card and the player's Room tab; a reload counts once; three
// devices at most; the moderator takes one device out from the card's
// list; and a device that went quiet doesn't count once the player joins
// from another.
// Against the two local dev Workers e2e_buzzer_score.mjs uses, started here.
//
//   node tests/e2e_buzzer_tabs.mjs
//
// Ports 9641 (buzzer), 9643 (qb-td), 9644 (pages), 9649 (inspector);
// QBTD_PORT_BASE=96x0 moves them.

import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, openSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openChrome, staticServer, until } from './cdp_lib.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASEP = Number(process.env.QBTD_PORT_BASE || 9640);
const BZ = BASEP + 1, W = BASEP + 3, P = BASEP + 4, I = BASEP + 9;
const API = `http://127.0.0.1:${W}`, WS = `ws://127.0.0.1:${BZ}`, PAGES = `http://127.0.0.1:${P}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0, failed = 0;
const ok = (name, cond, extra) => {
  if (cond) { passed++; console.log('  ok  ', name); } else { failed++; console.log('  FAIL', name, extra === undefined ? '' : JSON.stringify(extra).slice(0, 400)); }
};

// ---- the stack
const state = mkdtempSync(path.join(tmpdir(), 'qbtd-bztabs-'));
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
await staticServer(path.join(ROOT, 'app'), P);
await until(async () => (await fetch(API + '/pub/nothing-here')).status > 0, 'the qb-td Worker', 90000);
await until(async () => (await fetch(`http://127.0.0.1:${BZ}/`)).status > 0, 'the buzzer Worker', 90000);

const call = async (p, o = {}) => {
  const r = await fetch(API + p, { ...o, headers: { 'Content-Type': 'application/json', Origin: PAGES }, body: o.json ? JSON.stringify(o.json) : o.body });
  const text = await r.text();
  try { return JSON.parse(text); } catch (e) { return text; }
};

// ---- a tournament: 2 teams, 1 room, a buzzer in it
const TEAMS = ['Alder', 'Birch'];
const slug = 'bztabs-' + Math.random().toString(36).slice(2, 8);
const t = await call('/api/tournaments', { method: 'POST', json: { name: 'Buzzer Tabs', slug } });
const A = '/a/' + t.admin_secret;
const room = await call(A + '/buckets', { method: 'POST', json: { room_name: 'Room 1' } });
const roster = { objects: [{ type: 'Tournament', registrations: TEAMS.map((n) => ({ name: n, teams: [{ name: n, players: [1, 2].map((p) => ({ name: n + ' P' + p })) }] })) }] };
await call(A + '/roster?name=roster.qbj', { method: 'POST', body: JSON.stringify(roster) });
await call(A + '/schedule', { method: 'POST', json: { v: 1, rooms: [{ name: 'Room 1', bucket: room.id }],
  phases: [{ name: 'Prelims', rounds: [{ round: 1, games: [{ room: 0, a: { team: 'Alder' }, b: { team: 'Birch' } }], byes: [] }] }], updated: 0 } });
const PW = 'buzz-' + Math.random().toString(36).slice(2, 6);
await call(A, { method: 'POST', json: { settings: { buzzer: { online: true, rooms: [], pw: PW } } } });
await call(A + '/start', { method: 'POST' });
await call(A, { method: 'POST', json: { published: true } });

// ---- a browser, and tabs in it sharing its storage and its Web Locks
const URL_T = `${PAGES}/t.html?t=${slug}&server=${encodeURIComponent(API)}&buzzerws=${encodeURIComponent(WS)}`;
async function browser(team, name) {
  const tk = await call(`/pub/${slug}/buzzer`, { method: 'POST', json: { pw: PW } });
  const c = await openChrome(['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1']);
  await c.goto(`${PAGES}/css/td.css`); // the page's origin, to leave what this device remembers
  const me = { pw: PW, tk: tk.token, rooms: tk.rooms, region: tk.region, at: Date.now(), team, name, room: room.id };
  await c.js(`localStorage.setItem('qbtdBuzzer:${slug}', ${JSON.stringify(JSON.stringify(me))}), true`);
  return c;
}
// another tab of c's browser
async function tab(c, url) {
  const { targetId } = await c.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await c.send('Target.attachToTarget', { targetId, flatten: true });
  const S = (m, p) => c.send(m, p, sessionId);
  await S('Page.enable');
  await S('Runtime.enable');
  const js = async (expression) => {
    const r = await S('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text);
    return r.result.value;
  };
  const t2 = { targetId, S, js,
    goto: async (u) => { await S('Page.navigate', { url: u }); await sleep(300); await until(() => js(`document.readyState === 'complete'`), 'load'); },
    reload: async () => { await S('Page.reload'); await sleep(300); await until(() => js(`document.readyState === 'complete'`), 'reload'); },
    front: () => S('Page.bringToFront'),
    close: () => c.send('Target.closeTarget', { targetId }) };
  await t2.goto(url);
  return t2;
}
// the buzzer as a tab shows it: the button's word, and the line under it
const look = (x) => x.js(`(() => { const b = document.querySelector('.bzp .bzbtn'); const d = document.querySelector('.bzp .bzdown');
  return b ? { word: b.querySelector('span').textContent, down: d ? d.textContent : '' } : null; })()`);
const lookIs = (x, word, label, ms = 10000) => until(async () => { const l = await look(x); return l && l.word === word ? l : null; }, label, ms).catch(() => null);
const openSheet = (x) => x.js(`(() => { const f = document.querySelector('.bzfab'); if (!f || f.hidden) return false; f.click(); return true; })()`);
const FULL = "You're already in this room on 3 devices. Press to try again.";


// The moderator: the room's buzzer card (buzzer_read.js), on a page of its own
const info = await call('/b/' + room.secret);
const m = await openChrome(['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1']);
await m.goto(URL_T);
await m.js(`import('./js/buzzer_read.js').then((x) => (x.mountBuzzer(${JSON.stringify(info.buzzer)}, []), true))`);
await m.waitJs(`!!document.querySelector('.bzr') && !document.querySelector('.bzr.down') && !document.querySelector('.bzr .bzdown')`, 'the moderator card', 20000);
// the card's room list: each player once, with "(n)" when on more than one device
const card = () => m.js(`[...document.querySelectorAll('.bzr .bzcols > div > span')].map((s) => s.title + (s.querySelector('.bzdevs') ? ' ' + s.querySelector('.bzdevs').textContent : '')).sort().join(', ')`);
const cardIs = (want, label, ms = 8000) => until(async () => ((await card()) === want ? want : null), label, ms).catch(() => null);
// a tab's own Room tab, the same way
const roomList = (x) => x.js(`[...document.querySelectorAll('.bzp .bzpane .bzcols > div > span')].map((s) => s.title + (s.querySelector('.bzdevs') ? ' ' + s.querySelector('.bzdevs').textContent : '')).sort().join(', ')`);

const c = await browser('Alder', 'Alder P1');
const a = await tab(c, URL_T);
await until(() => openSheet(a), 'the Buzzer button in tab A', 20000);
ok('tab A: in the room', await lookIs(a, 'Buzz', 'tab A in the room', 20000));
ok('the card lists Alder P1 once, no count', await cardIs('Alder P1', 'card: one'), await card());

// the reported case of 12/11: the tournament's Stats opened in another tab
const b = await tab(c, URL_T + '#stats');
await until(() => b.js(`!!document.querySelector('.bzfab') && !document.querySelector('.bzfab').hidden`), 'the Buzzer button in tab B', 20000);
await sleep(2500);
ok('tab B opened on Stats, its buzzer closed: it does not join (still one)', (await card()) === 'Alder P1' && (await look(a)).word === 'Buzz', [await card(), await look(a)]);
// its buzzer opened: in, as a second device
await openSheet(b);
ok('tab B\'s buzzer opened: tab B is in the room [was: "Buzzer in use"]', await lookIs(b, 'Buzz', 'tab B in the room'));
ok('and tab A stays in', (await look(a)).word === 'Buzz', await look(a));
ok('the card lists Alder P1 once, with (2)', await cardIs('Alder P1 (2)', 'card: (2)'), await card());
ok('the player\'s Room tab shows (2) too', await until(async () => ((await roomList(a)) === 'Alder P1 (2)' ? 1 : null), 'room tab (2)', 5000).catch(() => null), await roomList(a));
// no one ping beside a player on two devices: each device has its own, under the name
const pingBeside = (x, root) => x.js(`(() => { const s = [...document.querySelectorAll('${root} .bzcols > div > span')].find((e) => e.title === 'Alder P1'); return s ? !!s.querySelector('.bzping') : null; })()`);
ok('no ping beside "Alder P1 (2)", on the card or the Room tab', (await pingBeside(m, '.bzr')) === false && (await pingBeside(a, '.bzp .bzpane')) === false, [await pingBeside(m, '.bzr'), await pingBeside(a, '.bzp .bzpane')]);
// the player's Room tab: (2) slides open to both devices, each with its ping, this one named so
const subOpen = (x, root) => x.js(`(() => { const s = document.querySelector('${root} .bzsub'); return s ? { open: s.classList.contains('open'), h: Math.round(s.getBoundingClientRect().height),
  rows: [...s.querySelectorAll('.bzdev')].map((r) => r.querySelector('.bzdevname').textContent + (r.querySelector('.bzping') ? ' + ping' : '')) } : null; })()`);
await a.front(); // a background tab runs no transitions
await sleep(300);
const closed = await subOpen(a, '.bzp .bzpane');
ok('Room tab: the devices start closed (no height)', closed && !closed.open && closed.h === 0, closed);
await a.js(`document.querySelector('.bzp [data-bzdevs]').click(), true`);
await sleep(400);
const opened = await subOpen(a, '.bzp .bzpane');
ok('Room tab: (2) opens them: "This device" and the other, each with a ping', opened && opened.open && opened.h > 20 && opened.rows.length === 2
  && opened.rows.filter((r) => r === 'This device + ping').length === 1 && opened.rows.every((r) => r.endsWith('+ ping')), opened);
ok('and the open list stays open when the room redraws', await (async () => { await b.js(`document.querySelector('.bzp [data-tab="Settings"]').click(), document.querySelector('.bzp [data-tab="Room"]').click(), true`); await sleep(300); const x = await subOpen(a, '.bzp .bzpane'); return x && x.open; })());
await a.js(`document.querySelector('.bzp [data-bzdevs]').click(), true`);
await sleep(400);
ok('pressed again, they close', !(await subOpen(a, '.bzp .bzpane')).open);
ok('no browser named on the Room tab', !(await a.js(`/Chrome|Safari|Firefox|Edge/.test(document.querySelector('.bzp .bzpane').textContent)`)));

// a buzz from either device is the player's: both read Buzzed
await b.js(`document.querySelector('.bzp .bzbtn').click(), true`);
ok('a buzz from tab B: tab B reads Buzzed', await lookIs(b, 'Buzzed', 'tab B buzzed'));
ok('and tab A reads Buzzed as well (the same player)', await lookIs(a, 'Buzzed', 'tab A buzzed'));
ok('the order lists the player once', (await m.js(`document.querySelectorAll('.bzr .bzorder li').length`)) === 1);
await m.js(`document.querySelector('.bzr .bzclear').click(), true`);
ok('Clear: both open again', await lookIs(a, 'Buzz', 'tab A open') && await lookIs(b, 'Buzz', 'tab B open'));

// a reload of tab A, with tab B's buzzer open: back in, counted once
await a.reload();
await sleep(3000);
ok('tab A reloaded: still (2), not (3) nor (1)', await cardIs('Alder P1 (2)', 'card after reload'), await card());
await openSheet(a);
ok('and tab A reads Buzz', await lookIs(a, 'Buzz', 'tab A after its reload', 20000));

// another device: the third
const d = await browser('Alder', 'Alder P1');
await d.goto(URL_T);
await d.waitJs(`!!document.querySelector('.bzfab') && !document.querySelector('.bzfab').hidden`, 'the other device', 20000);
await d.click('.bzfab');
ok('another device: in the room [was: it waited to be let in]', await lookIs(d, 'Buzz', 'device D in', 15000));
ok('the card: (3)', await cardIs('Alder P1 (3)', 'card: (3)'), await card());
ok('the card no longer has a "Joining from another device" box', await m.js(`!document.querySelector('.bzask')`));
// a fourth: the room is full for this player
const e4 = await browser('Alder', 'Alder P1');
await e4.goto(URL_T);
await e4.waitJs(`!!document.querySelector('.bzfab') && !document.querySelector('.bzfab').hidden`, 'the fourth device', 20000);
await e4.click('.bzfab');
const fl = await lookIs(e4, 'Full', 'the fourth device full', 15000);
ok('a fourth device: "Full", and why', fl && fl.down === FULL, fl);
ok('the card stays at (3), the other three still in', (await card()) === 'Alder P1 (3)' && (await look(a)).word === 'Buzz' && (await look(d)).word === 'Buzz', [await card(), await look(a), await look(d)]);

// the moderator opens the list of the player's devices and takes one out
const before = await m.js(`Math.round(document.querySelector('.bzr .bzsub').getBoundingClientRect().height)`);
await m.js(`document.querySelector('.bzr [data-bzdevs]').click(), true`);
const mid = await m.js(`new Promise((r) => setTimeout(() => r(Math.round(document.querySelector('.bzr .bzsub').getBoundingClientRect().height)), 60))`);
await sleep(400);
const rows = await m.js(`(() => { const s = document.querySelector('.bzr .bzsub.open'); return s ? [...s.querySelectorAll('.bzdev')].map((x) => x.querySelector('.bzdevname').textContent + ' | ' + x.querySelector('.bzdevname').title + ' | ' + !!x.querySelector('.bzping') + ' | ' + !!x.querySelector('[data-bzkickone]')) : null; })()`);
const after = await m.js(`Math.round(document.querySelector('.bzr .bzsub').getBoundingClientRect().height)`);
ok('(3) slides the devices open under the name: none, part way, all', before === 0 && mid > 0 && mid < after && after > 40, { before, mid, after });
ok('three devices, each by its system, numbered when they share one ("Mac 1"), when it joined on hover, a ping and a ×',
  rows && rows.length === 3 && rows.every((r, i) => new RegExp(`^Mac ${i + 1} \\| Mac ${i + 1} · \\d{1,2}:\\d\\d.* \\| true \\| true$`).test(r)), rows);
// no browser named anywhere, on the card or the player's page
ok('no browser named on the card', !(await m.js(`/Chrome|Safari|Firefox|Edge/.test(document.querySelector('.bzr').textContent)`)));
// the newest, device D, is the last row
await m.js(`[...document.querySelectorAll('.bzr [data-bzkickone]')].pop().click(), true`);
ok('× on one: that device is out ("Removed")', await lookIs(d, 'Removed', 'device D removed'));
ok('the others stay in, and the card shows (2)', await cardIs('Alder P1 (2)', 'card back to (2)') && (await look(a)).word === 'Buzz' && (await look(b)).word === 'Buzz', [await card(), await look(a), await look(b)]);
ok('the list follows, still open: two rows', await until(() => m.js(`document.querySelectorAll('.bzr .bzsub.open .bzdev').length === 2 || null`), 'two rows', 5000).catch(() => false));
// with room again, the fourth's press gets it in
await e4.js(`document.querySelector('.bzp .bzbtn').click(), true`);
ok('a press on "Full" once there is room: in', await lookIs(e4, 'Buzz', 'the fourth in', 10000));
ok('the card: (3), and the open list three rows', await cardIs('Alder P1 (3)', 'card (3) again') && await until(() => m.js(`document.querySelectorAll('.bzr .bzsub.open .bzdev').length === 3 || null`), 'three rows', 5000).catch(() => false), await card());
// a click off the card closes the list
await m.js(`document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })), true`);
await sleep(400);
ok('a click off the card closes the list', await m.js(`!document.querySelector('.bzr .bzsub.open') && Math.round(document.querySelector('.bzr .bzsub').getBoundingClientRect().height) === 0`));

// a tab closed: one fewer
await b.close();
ok('tab B closed: (2)', await cardIs('Alder P1 (2)', 'card (2) after a close'), await card());
e4.close();
ok('the fourth device closed: (2) → no count', await cardIs('Alder P1', 'card one after closes', 10000), await card());

// A device that went quiet (a laptop shut, a phone off its network) still
// holds a connection the room hasn't heard close. Here: a connection that
// never answers anything. The player then joins from another device.
const tk2 = await call(`/pub/${slug}/buzzer`, { method: 'POST', json: { pw: PW } });
const sockUrl = (name, dev) => `${WS}/t/${slug}/r/${room.id}/ws?` + new URLSearchParams({ token: tk2.token, name, team: 'Alder', dev, page: 'p' + Math.random().toString(36).slice(2, 9) });
const ghost = (name) => new Promise((done, fail) => {
  const s = new WebSocket(sockUrl(name, 'ghost-' + Math.random().toString(36).slice(2, 7)));
  s.heard = [];
  s.onmessage = (ev) => { try { s.heard.push(JSON.parse(ev.data).t); } catch (e) { /* hb */ } }; // hears, never answers
  s.onopen = () => done(s);
  s.onerror = fail;
});
const g1 = await ghost('Alder P2');
ok('a quiet device for Alder P2 is in the room', await cardIs('Alder P1, Alder P2', 'P2 on the card'), await card());
const p2 = await browser('Alder', 'Alder P2');
await p2.goto(URL_T);
await p2.waitJs(`!!document.querySelector('.bzfab') && !document.querySelector('.bzfab').hidden`, 'P2 on another device', 20000);
await p2.click('.bzfab');
ok('Alder P2 on another device: in the room', await lookIs(p2, 'Buzz', 'P2 in', 15000));
ok('for a moment, Alder P2 (2)', await cardIs('Alder P1, Alder P2 (2)', 'P2 (2)', 3000), await card());
ok('the quiet one is let go within moments: Alder P2 counts once', await cardIs('Alder P1, Alder P2', 'P2 once', 6000), await card());
ok('the quiet one was told to join again (rejoin)', await until(() => g1.heard.includes('rejoin') || null, 'rejoin', 5000).catch(() => false), g1.heard);
g1.close();

// at three, quiet ones are checked before a fourth is turned away
const q = [await ghost('Alder P1'), await ghost('Alder P1')];
ok('Alder P1: tab A and two quiet devices: (3)', await cardIs('Alder P1 (3), Alder P2', 'P1 (3)'), await card());
const f = await browser('Alder', 'Alder P1');
await f.goto(URL_T);
await f.waitJs(`!!document.querySelector('.bzfab') && !document.querySelector('.bzfab').hidden`, 'device F', 20000);
await f.click('.bzfab');
ok('a new device while two of three are quiet: let in, not "Full"', await lookIs(f, 'Buzz', 'device F in', 15000), await look(f));
ok('the card: tab A and the new one, (2)', await cardIs('Alder P1 (2), Alder P2', 'P1 (2)'), await card());
for (const s of q) s.close();

// a plain socket that answers keeps its place: the check lets go only the silent
const live = await new Promise((done) => { const s = new WebSocket(sockUrl('Alder P2', 'live')); s.onmessage = (ev) => { try { const x = JSON.parse(ev.data); if (x.t === 'ping') s.send(JSON.stringify({ t: 'pong', n: x.n })); } catch (e) { /* hb */ } }; s.onopen = () => done(s); });
const p2b = await browser('Alder', 'Alder P2');
await p2b.goto(URL_T);
await p2b.waitJs(`!!document.querySelector('.bzfab') && !document.querySelector('.bzfab').hidden`, 'P2 third device', 20000);
await p2b.click('.bzfab');
await lookIs(p2b, 'Buzz', 'P2 third device in', 15000);
await sleep(3500);
ok('devices that answer the check stay: Alder P2 (3)', (await card()) === 'Alder P1 (2), Alder P2 (3)', await card());
live.close();
m.close();

console.log(`\n${passed} passed, ${failed} failed`);
c.close();
process.exit(failed ? 1 : 0);
