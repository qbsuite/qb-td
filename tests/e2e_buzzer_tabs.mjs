#!/usr/bin/env node
// e2e_buzzer_tabs.mjs — one player, two tabs of the same tournament in one
// browser (buzzer_pub.js claim: Web Locks): opening the public page again
// (its Stats, beside the buzzer) leaves the buzzer where it is; a press in
// the other tab moves it there; a reload of the tab that has it gets it
// back; closing it hands it to a tab with its buzzer open. And the room
// letting a page go for another device leaves that page a way back.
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
const ELSEWHERE = 'Open in another tab or device. Press to use it here.';

const c = await browser('Alder', 'Alder P1');
const a = await tab(c, URL_T);
await until(() => openSheet(a), 'the Buzzer button in tab A', 20000);
ok('tab A: in the room', await lookIs(a, 'Buzz', 'tab A in the room', 20000));

// the reported case: the tournament's Stats opened in another tab
const b = await tab(c, URL_T + '#stats');
await until(() => b.js(`!!document.querySelector('.bzfab') && !document.querySelector('.bzfab').hidden`), 'the Buzzer button in tab B', 20000);
await sleep(2500);
ok('tab B opened on Stats: tab A keeps the buzzer', (await look(a)).word === 'Buzz', await look(a));
await openSheet(b);
const bl = await lookIs(b, 'Buzzer in use', 'tab B says the buzzer is elsewhere');
ok('tab B\'s buzzer: "Buzzer in use", and how to take it', bl && bl.down === ELSEWHERE, bl);
ok('tab A still in the room after tab B\'s buzzer opened', (await look(a)).word === 'Buzz', await look(a));

// a press in tab B moves the buzzer there
await b.js(`document.querySelector('.bzp .bzbtn').click(), true`);
ok('a press in tab B: tab B in the room', await lookIs(b, 'Buzz', 'tab B in the room'));
const al = await lookIs(a, 'Buzzer in use', 'tab A steps aside');
ok('and tab A says the buzzer is elsewhere', al && al.down === ELSEWHERE, al);
ok('the press only moved the buzzer: nobody has buzzed', (await look(b)).word === 'Buzz');
// and back
await a.js(`document.querySelector('.bzp .bzbtn').click(), true`);
ok('a press in tab A takes it back', await lookIs(a, 'Buzz', 'tab A back') && await lookIs(b, 'Buzzer in use', 'tab B aside'));

// a reload of tab A, with tab B's buzzer closed: tab A gets it back
await b.js(`document.querySelector('.bzclose').click(), true`);
await a.reload();
await until(() => openSheet(a), 'the Buzzer button after the reload', 20000);
ok('tab A reloaded: back in the room', await lookIs(a, 'Buzz', 'tab A after its reload', 20000));
await sleep(1500);
await openSheet(b);
ok('tab B (its buzzer was closed through the reload) did not take it', (await lookIs(b, 'Buzzer in use', 'tab B', 4000)) && (await look(a)).word === 'Buzz', [await look(a), await look(b)]);

// tab A closes while tab B's buzzer is open: tab B takes it on
await a.close();
ok('tab A closed: tab B, its buzzer open, takes it on', await lookIs(b, 'Buzz', 'tab B in the room', 15000));

// The moderator: the room's buzzer card (buzzer_read.js), on a page of its own
const info = await call('/b/' + room.secret);
const m = await openChrome(['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1']);
await m.goto(URL_T);
await m.js(`import('./js/buzzer_read.js').then((x) => (x.mountBuzzer(${JSON.stringify(info.buzzer)}, []), true))`);
await m.waitJs(`!!document.querySelector('.bzr') && !document.querySelector('.bzr.down') && !document.querySelector('.bzr .bzdown')`, 'the moderator card', 20000);
const asks = () => m.js(`[...document.querySelectorAll('.bzaskrow')].map((r) => r.querySelector('b').textContent + ' | ' + [...r.querySelectorAll('button')].map((x) => x.textContent).join(' '))`);
const WAITING = 'Your name is in use on another device. Waiting for the moderator to let you in.';

// another browser (another device) as the same player, while tab B has the
// name: it waits, and tab B stays in
const d = await browser('Alder', 'Alder P1');
await d.goto(URL_T);
await d.waitJs(`!!document.querySelector('.bzfab') && !document.querySelector('.bzfab').hidden`, 'the other device', 20000);
// its buzzer closed (the page in the background): it stays out, and asks the moderator nothing
await sleep(4000);
ok('the other device with its buzzer closed asks nothing: the card lists no one, the player stays in',
  (await asks()).length === 0 && (await look(b)).word === 'Buzz', [await asks(), await look(b)]);
await d.click('#refresh');
await sleep(3500);
ok('nor after Refresh reads the tournament again (no asking on every load)', (await asks()).length === 0, await asks());
await d.click('.bzfab');
const dw = await lookIs(d, 'Waiting', 'the other device waiting', 15000);
ok('the same player from another device: it waits to be let in [was: it took the room and knocked the player out]', dw && dw.down === WAITING, dw);
await sleep(1500);
ok('and the player in the room stays in', (await look(b)).word === 'Buzz', await look(b));
const ask = await until(async () => { const x = await asks(); return x.length ? x : null; }, 'the card lists it', 8000).catch(() => null);
ok('the moderator\'s card lists it under "Joining from another device": Alder P1, Let in, Deny', ask && ask.join() === 'Alder P1 | Let in Deny'
  && await m.js(`document.querySelector('.bzaskhead').textContent`) === 'Joining from another device', ask);
await d.js(`document.querySelector('.bzp .bzbtn').click(), true`);
await sleep(2000);
ok('a press while waiting asks again, and still waits (the player is there)', (await look(d)).word === 'Waiting' && (await look(b)).word === 'Buzz', [await look(d), await look(b)]);

// the moderator lets it in: the name moves to it
await m.js(`document.querySelector('[data-bzallow]').click(), true`);
ok('Let in: the other device is in the room', await lookIs(d, 'Buzz', 'the other device in', 10000));
const bl2 = await lookIs(b, 'Buzzer in use', 'tab B out', 10000);
ok('and tab B is out, with its way back', bl2 && bl2.down === ELSEWHERE, bl2);
ok('the card no longer lists it', (await until(async () => ((await asks()).length === 0 ? 'none' : null), 'the list empty', 5000).catch(() => null)) === 'none', await asks());

// tab B presses to take it back: the other device is there now, so tab B waits
await b.js(`document.querySelector('.bzp .bzbtn').click(), true`);
const bw = await lookIs(b, 'Waiting', 'tab B waiting', 10000);
ok('tab B, pressing to take it back, waits in its turn (nobody knocks anybody out)', bw && bw.down === WAITING && (await look(d)).word === 'Buzz', [bw, await look(d)]);
// a third device tries the same name: the moderator denies it, and it goes
// back to picking a name; tab B still waits
const e3 = await browser('Alder', 'Alder P1');
await e3.goto(URL_T);
await e3.waitJs(`!!document.querySelector('.bzfab') && !document.querySelector('.bzfab').hidden`, 'the third device', 20000);
await e3.click('.bzfab');
await lookIs(e3, 'Waiting', 'the third device waiting', 15000);
const two = await until(async () => { const x = await asks(); return x.length === 2 ? x : null; }, 'two waiting', 8000).catch(() => null);
ok('two devices waiting for the name: both listed', two && two.every((x) => x === 'Alder P1 | Let in Deny'), two);
await m.js(`document.querySelectorAll('[data-bzdeny]')[1].click(), true`);
const dn = await until(() => e3.js(`(() => { const b = document.querySelector('.bzwhostep .bad'); return b && b.textContent; })()`), 'denied', 10000).catch(() => null);
ok('Deny: that device goes back to picking a name, told why', dn === 'The moderator didn\'t let you in as Alder P1.' && await e3.js(`!!document.querySelector('#bzwho')`), dn);
ok('the card lists the other one still waiting, and tab B still waits', (await until(async () => ((await asks()).length === 1 ? 'one' : null), 'one left', 5000).catch(() => null)) === 'one'
  && (await look(b)).word === 'Waiting', [await asks(), await look(b)]);
e3.close();
// the other device leaves: after a moment tab B gets the name, no moderator needed
await d.close();
ok('the other device leaves: tab B is let in after a moment', await lookIs(b, 'Buzz', 'tab B in', 15000));
ok('the card lists nobody waiting', (await until(async () => ((await asks()).length === 0 ? 'none' : null), 'the list empty', 5000).catch(() => null)) === 'none', await asks());
// tab B reloads: the same browser, let straight back in
await b.reload();
await until(() => openSheet(b), 'the Buzzer button after the reload', 20000);
ok('tab B reloads: the same browser is let straight back in', await lookIs(b, 'Buzz', 'tab B after its reload', 20000));
m.close();

console.log(`\n${passed} passed, ${failed} failed`);
c.close();
process.exit(failed ? 1 : 0);
