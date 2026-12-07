// ui_e2e.js — the TD hub, room pages and public page driven in a real
// Chrome, the way people use them, with every step checked against the
// Worker (and every export parsed). Needs two local servers:
//   cd worker && npx wrangler dev --local --port 8799 --test-scheduled \
//     --var ALLOWED_ORIGIN:http://localhost:8765
//   cd app && python3 -m http.server 8765
// then: node tests/ui_e2e.js
// No dependencies: Chrome (CHROME=… to point elsewhere) is driven over the
// DevTools protocol with Node's own WebSocket. QBTD_PAGES / QBTD_BASE move
// the two servers.
//
// QBTD_CAPTURE=<dir> also writes out what a refactor must leave as it is
// (E5), for tools/ab_compare.mjs to set against another run: each download
// the suite checks, the bodies behind the hub's per-file links (fetched
// from the local Worker), every body the pages post, the hub's panes, the
// public stats after a rename, and the pages' Worker requests by route.
// Run it on a fresh local database (tools/e2e_stack.mjs --state <new dir>)
// so ids match run to run. QBTD_PAGE_BASE points the pages at another
// address for the Worker (tools/count_proxy.mjs in front of QBTD_BASE),
// whose log is written out too. QBTD_LIVE_PORT and QBTD_CDP_PORT fix the
// ports of the stand-in qb-td-live and of Chrome's DevTools (otherwise any
// free port).

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import archive from '../app/archive/ug-nats-stanford.js';
import { makeZip, readZip } from '../app/engine/zip.js';
import { parseMatch, parseRoster, buildRosterQbj } from '../app/engine/qbj.js';
import { roundRobinRounds, tagBrackets, buildSchedule, renameTeams, hasPlaceholders, fillPlaceholders, fillReport } from '../app/engine/schedule.js';
import { aggregate, dedupeMatches, standings } from '../app/engine/stats.js';
import { roundTossupBuzzes } from '../app/engine/buzz.js';
import { BASE, call, d1exec, testToken, tick, ok, summary } from './e2e_lib.js';
import { routeTemplate } from '../tools/count_proxy.mjs';
import { forfeitQbj } from '../app/engine/qbj.js';

const PAGES = process.env.QBTD_PAGES || 'http://localhost:8765';
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const started = Date.now();
const tmp = mkdtempSync(path.join(tmpdir(), 'qbtd-ui-'));
const dl = path.join(tmp, 'downloads');
const fx = path.join(tmp, 'fixtures');

/* ---------- capture (QBTD_CAPTURE) ---------- */

const CAPTURE = process.env.QBTD_CAPTURE || null;
const PAGE_BASE = process.env.QBTD_PAGE_BASE || BASE;
if (CAPTURE) { rmSync(CAPTURE, { recursive: true, force: true }); mkdirSync(CAPTURE, { recursive: true }); }
const capNames = {};       // what differs run to run, for ab_compare to put back
const capSeen = new Map(); // label -> times used, so a repeated label stays apart
function cap(kind, label, data) {
  if (!CAPTURE) return;
  const base = (kind + '-' + label).replace(/[^\w.@-]+/g, '_');
  const n = (capSeen.get(base) || 0) + 1;
  capSeen.set(base, n);
  writeFileSync(path.join(CAPTURE, base + (n > 1 ? '~' + n : '')), data);
}
const capJson = (kind, label, v) => cap(kind, label + '.json', JSON.stringify(v, null, 1));
// the section the pages' requests are counted under, here and at the proxy
let curFlow = 'start';
// (capture) the hub's panes as the TD sees them, once the page has stopped
// changing: the grid, Live now, the brackets, the rail, the protests and the
// stats note; then each cell with files opened, its labels, and the bodies
// behind its download links, fetched from the local Worker
async function capPanes(label, admin) {
  if (!CAPTURE) return;
  let last = null;
  for (let i = 0, same = 0; i < 100 && same < 4; i++) {
    await new Promise((r) => setTimeout(r, 75));
    const now = await js(`(document.getElementById('view') || {}).innerHTML || ''`);
    same = now === last ? same + 1 : 0;
    last = now;
  }
  const panes = await js(`(() => {
    const t = (sel) => [...document.querySelectorAll(sel)].map((e) => e.innerText);
    return {
      round: t('.biground'),
      grid: [...document.querySelectorAll('[data-cell]')].map((b) => b.dataset.cell + ' ' + b.className.replace(/\\s+/g, ' ').trim()
        + ' ' + b.title + ' ' + b.textContent.trim()),
      live: t('.lrow, .brow'), brackets: t('.bcols'), rail: t('.railblock'), protests: t('#protdrawer'), statsnote: t('#statsnote'),
    }; })()`);
  panes.cells = {};
  const files = ((await call('/a/' + admin)).body.files || []);
  const cells = [...new Set(files.map((f) => f.bucket_id + ':' + f.round))].sort();
  for (const cell of cells) {
    if (!(await exists(`[data-cell="${cell}"]`))) continue;
    await click(`[data-cell="${cell}"]`);
    await waitJs(`!!document.querySelector('.cellpanel')`, 'the cell ' + cell);
    const panel = await js(`(() => { const p = document.querySelector('.cellpanel');
      return { text: p.innerText, links: [...p.querySelectorAll('a[href]')].map((a) => a.getAttribute('href')) }; })()`);
    panes.cells[cell] = panel;
    for (const href of panel.links.filter((h) => h.includes('/file?key='))) {
      const u = href.startsWith(PAGE_BASE) ? BASE + href.slice(PAGE_BASE.length) : href;
      const res = await fetch(u);
      const head = JSON.stringify({ status: res.status, type: res.headers.get('content-type'), disposition: res.headers.get('content-disposition') });
      cap('file', label + '-' + cell + '-' + (new URL(u).searchParams.get('part') || 'raw') + '-' + new URL(u).searchParams.get('dl'),
        Buffer.concat([Buffer.from(head + '\n'), Buffer.from(await res.arrayBuffer())]));
    }
    await click(`[data-cell="${cell}"]`);
    await waitJs(`!document.querySelector('.cellpanel')`, 'the cell ' + cell + ' closing');
  }
  capJson('hub', label, panes);
}
const flowId = () => curFlow.split(/\s/)[0].replace(/\.$/, '');
// (capture) Worker requests the pages have in flight: a section starts once
// the last one's have landed, so none is counted under the wrong section
const inflight = new Map(); // requestId -> url
// (capture) until the pages' Worker requests have been quiet for 300 ms
async function settleNet(where) {
  if (!CAPTURE) return;
  let quietSince = Date.now();
  const end = Date.now() + 4000;
  for (; Date.now() < end;) {
    if (inflight.size) quietSince = Date.now();
    else if (Date.now() - quietSince >= 300) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  if (Date.now() >= end) console.log('     (capture: still in flight at ' + where + ': ' + [...inflight.values()].join(', ') + ')');
}
async function flow(name) {
  await settleNet(name);
  curFlow = name;
  if (PAGE_BASE !== BASE) { try { await fetch(PAGE_BASE + '/__flow?name=' + encodeURIComponent(name), { method: 'POST' }); } catch (e) { /* no proxy */ } }
}

/* ---------- Chrome over the DevTools protocol ---------- */

const udd = path.join(tmp, 'profile');
const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${process.env.QBTD_CDP_PORT || 0}`, `--user-data-dir=${udd}`,
  '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars', 'about:blank'],
{ stdio: 'ignore' });
const cleanup = () => { try { chrome.kill(); } catch (e) { /* gone */ } };
process.on('exit', cleanup);

const until = async (fn, label, ms = 15000) => {
  const end = Date.now() + ms;
  let last;
  for (;;) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    if (Date.now() > end) throw new Error('timed out: ' + label + (last instanceof Error ? ' (' + last.message + ')' : ''));
    await new Promise((r) => setTimeout(r, 100));
  }
};

// a fixed port (QBTD_CDP_PORT) says where to connect on /json/version;
// any free port is written to the profile's DevToolsActivePort
let wsUrl;
if (process.env.QBTD_CDP_PORT) {
  wsUrl = await until(async () => (await (await fetch(`http://127.0.0.1:${process.env.QBTD_CDP_PORT}/json/version`)).json()).webSocketDebuggerUrl, 'Chrome to start');
} else {
  const portFile = path.join(udd, 'DevToolsActivePort');
  await until(() => existsSync(portFile) && readFileSync(portFile, 'utf8').includes('\n'), 'Chrome to start');
  const [port, wsPath] = readFileSync(portFile, 'utf8').trim().split('\n');
  wsUrl = `ws://127.0.0.1:${port}${wsPath}`;
}
const ws = new WebSocket(wsUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

let msgId = 0;
const pending = new Map();
const listeners = [];
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    const p = pending.get(m.id);
    pending.delete(m.id);
    if (m.error) p.rej(new Error(p.method + ': ' + m.error.message)); else p.res(m.result);
  } else if (m.method) for (const fn of [...listeners]) fn(m);
};
const send = (method, params = {}, sessionId) => {
  const id = ++msgId;
  ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  return deadline(new Promise((res, rej) => pending.set(id, { res, rej, method })), 30000, 'reply to ' + method);
};
// nothing waits forever: a protocol reply or event that never comes fails the run with its name
const deadline = (p, ms, what) => Promise.race([p, new Promise((_, rej) =>
  setTimeout(() => rej(new Error('no ' + what + ' within ' + ms + 'ms')), ms))]);
const once = (pred, ms = 20000, what = 'browser event') => deadline(new Promise((res) => {
  const fn = (m) => { if (pred(m)) { listeners.splice(listeners.indexOf(fn), 1); res(m); } };
  listeners.push(fn);
}), ms, what);

const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
const S = (method, params) => send(method, params, sessionId);

const pageErrors = [];
const dialogs = [];
let dialogAccept = true; // false: the next dialogs are dismissed (Cancel)
let here = 'about:blank';
// The hub's questions about a schedule or roster saved in another tab
// (app/js/saves.js SCHED_CONFLICT, ROSTER_CONFLICT; read from its source,
// which can't load in Node). This run has one tab, so one showing means a
// save lost track of its own copy: the run fails, whatever is answered.
const conflictAsks = ['SCHED_CONFLICT', 'ROSTER_CONFLICT'].map((name) => {
  const m = new RegExp(`export const ${name} = ([^;]+);`).exec(readFileSync(new URL('../app/js/saves.js', import.meta.url), 'utf8'));
  if (!m) throw new Error('saves.js has no ' + name);
  return Function(`"use strict"; return (${m[1]});`)();
});
listeners.push((m) => {
  if (m.sessionId !== sessionId) return;
  if (m.method === 'Page.javascriptDialogOpening') {
    dialogs.push(m.params.message);
    if (conflictAsks.includes(m.params.message)) ok(`a one-tab save asks about another tab (${curFlow})`, false, m.params.message);
    S('Page.handleJavaScriptDialog', { accept: dialogAccept });
  } else if (m.method === 'Runtime.exceptionThrown') {
    const d = m.params.exceptionDetails;
    pageErrors.push(here + ': ' + ((d.exception && d.exception.description) || d.text));
  } else if (m.method === 'Page.frameNavigated' && !m.params.frame.parentId) {
    here = m.params.frame.url;
  }
});
const downloads = new Map(); // guid -> {name, done}
listeners.push((m) => {
  if (m.method === 'Browser.downloadWillBegin') downloads.set(m.params.guid, { name: m.params.suggestedFilename, done: false });
  if (m.method === 'Browser.downloadProgress' && m.params.state === 'completed') {
    const d = downloads.get(m.params.guid);
    if (d) d.done = true;
  }
});

await S('Page.enable');
await S('Runtime.enable');
await S('DOM.enable');
// what the pages ask the Worker for: [method, url]
const netReqs = [];
// (capture) every Worker request the pages make, by section and route, and
// every body they send it
const capReqs = [];
const capBodies = [];
const toWorker = (u) => u.startsWith(PAGE_BASE) || u.startsWith(BASE);
const pagePath = (u) => { try { return new URL(u).pathname; } catch (e) { return u; } };
listeners.push((m) => {
  if (m.sessionId === sessionId && m.method === 'Network.requestWillBeSent') netReqs.push([m.params.request.method, m.params.request.url]);
  if (CAPTURE && m.sessionId === sessionId && (m.method === 'Network.loadingFinished' || m.method === 'Network.loadingFailed')) inflight.delete(m.params.requestId);
  // a new document: what the old one had going is gone with it
  if (CAPTURE && m.sessionId === sessionId && m.method === 'Page.frameNavigated' && !m.params.frame.parentId) inflight.clear();
  if (CAPTURE && m.sessionId === sessionId && m.method === 'Network.requestWillBeSent' && toWorker(m.params.request.url)) {
    const r = m.params.request;
    if (m.params.type !== 'Preflight' && r.method !== 'OPTIONS') inflight.set(m.params.requestId, r.method + ' ' + r.url);
    const route = routeTemplate(r.method, r.url.slice((r.url.startsWith(PAGE_BASE) ? PAGE_BASE : BASE).length));
    capReqs.push({ flow: curFlow, page: pagePath(here), method: r.method, route, type: m.params.type || '' });
    if (r.method !== 'GET' && r.method !== 'OPTIONS' && (r.postData !== undefined || r.hasPostData)) {
      capBodies.push({ flow: curFlow, route, body: r.postData !== undefined ? Promise.resolve(r.postData)
        : S('Network.getRequestPostData', { requestId: m.params.requestId }).then((x) => x.postData, () => '(body not available)') });
    }
  }
});
await S('Network.enable');
// (capture) the pages' Math.random seeded alike on each load, so the
// schedule picker deals the same rounds run to run
if (CAPTURE) {
  await S('Page.addScriptToEvaluateOnNewDocument', { source: `(() => { let a = 20261019;
    Math.random = () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; })();` });
}
await S('Page.setInterceptFileChooserDialog', { enabled: true });
await S('Emulation.setFocusEmulationEnabled', { enabled: true });
await send('Browser.grantPermissions', { origin: new URL(PAGES).origin,
  permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] });
await send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: dl, eventsEnabled: true });

const desktop = () => S('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });
const phone = () => S('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await desktop();

async function goto(url) {
  // (capture) what the page has started is let finish, so none of it is
  // counted in one run and cut off by the navigation in another
  await settleNet('goto ' + url);
  const loaded = once((m) => m.sessionId === sessionId && m.method === 'Page.loadEventFired');
  await S('Page.navigate', { url });
  await loaded;
}
const reload = async () => {
  await settleNet('reload');
  const loaded = once((m) => m.sessionId === sessionId && m.method === 'Page.loadEventFired');
  await S('Page.reload');
  await loaded;
};
async function js(expression) {
  const r = await S('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
  if (r.exceptionDetails) {
    throw new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text);
  }
  return r.result.value;
}
const q = (s) => JSON.stringify(s);
// on a timeout, say what the page showed: its status line, its text, a screenshot
async function waitJs(expr, label, ms) {
  try { return await until(() => js(expr), label, ms); } catch (e) {
    let seen = '';
    try {
      seen = await js(`((document.querySelector('#msg') || {}).textContent || '') + ' || ' + document.body.innerText.slice(0, 600)`);
      const shot = await S('Page.captureScreenshot', { format: 'png' });
      const file = path.join(tmpdir(), 'qbtd-ui-fail-' + Date.now() + '.png');
      writeFileSync(file, Buffer.from(shot.data, 'base64'));
      seen += ' [screenshot ' + file + ']';
    } catch (e2) { /* page gone */ }
    throw new Error(e.message + ' — page: ' + seen);
  }
}
const click = (sel) => js(`(() => { const e = document.querySelector(${q(sel)});
  if (!e) throw new Error('nothing matches ${sel.replace(/'/g, "\\'")}'); e.click(); return true; })()`);
// a value typed in: the input event the page reads while typing, then change
const fill = (sel, value, events = ['input', 'change']) => js(`(() => {
  const e = document.querySelector(${q(sel)}); if (!e) throw new Error('nothing matches ' + ${q(sel)});
  e.value = ${q(value)}; for (const t of ${q(events)}) e.dispatchEvent(new Event(t, { bubbles: true }));
  return true; })()`);
// a key pressed in a field, with its modifiers ({ altKey: true }, …)
const press = (sel, key, mods = {}) => js(`(() => {
  const e = document.querySelector(${q(sel)}); if (!e) throw new Error('nothing matches ' + ${q(sel)});
  e.dispatchEvent(new KeyboardEvent('keydown', { key: ${q(key)}, bubbles: true, cancelable: true, ...${q(mods)} }));
  return true; })()`);
// text pasted into a field, as cells copied from a sheet arrive
const paste = (sel, value) => js(`(() => {
  const e = document.querySelector(${q(sel)}); if (!e) throw new Error('nothing matches ' + ${q(sel)});
  const dt = new DataTransfer(); dt.setData('text/plain', ${q(value)});
  e.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  return true; })()`);
const text = (sel) => js(`(document.querySelector(${q(sel)}) || {}).textContent || ''`);
const exists = (sel) => js(`!!document.querySelector(${q(sel)})`);
async function setFiles(sel, files) {
  const { root } = await S('DOM.getDocument', { depth: 0 });
  const { nodeId } = await S('DOM.querySelector', { nodeId: root.nodeId, selector: sel });
  if (!nodeId) throw new Error('no file input ' + sel);
  await S('DOM.setFileInputFiles', { nodeId, files });
}
// a click that opens a file picker (a hidden input clicked by a button)
// Release (or a bracket's), answering "Release packet n?" if it asks
// (rooms not started yet): after the moment it ignores clicks
async function releaseAnyway(sel) {
  await click(sel);
  if (await waitJs(`!!document.querySelector('.warnask')`, 'the Release question', 1000).then(() => true, () => false)) {
    await new Promise((r) => setTimeout(r, 700));
    await click('.warnask .primary');
  }
}

async function clickPick(sel, files) {
  const opened = once((m) => m.sessionId === sessionId && m.method === 'Page.fileChooserOpened');
  await click(sel);
  const { params } = await opened;
  await S('DOM.setFileInputFiles', { backendNodeId: params.backendNodeId, files });
}
async function download(sel) {
  const before = new Set(downloads.keys());
  await click(sel);
  const guid = await until(() => [...downloads.keys()].find((g) => !before.has(g) && downloads.get(g).done), 'download from ' + sel);
  const got = { name: downloads.get(guid).name, bytes: readFileSync(path.join(dl, guid)) };
  cap('dl', flowId() + '-' + got.name, got.bytes);
  return got;
}
// a drag from one element onto another, as the page's drag handlers see it;
// true when the target took the drop
const dragOnto = (fromExpr, toExpr) => js(`(() => { const from = ${fromExpr}, to = ${toExpr}; if (!from || !to) throw new Error('drag: nothing there');
  const dt = new DataTransfer();
  from.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
  to.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }));
  const over = to.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
  to.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
  from.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
  return !over; })()`);
// a quick check the page shows what it should; a throw from js() fails the check
async function check(name, fn) {
  let v;
  try { v = await fn(); } catch (e) { ok(name, false, e.message); return; }
  ok(name, v === true, v);
}

/* ---------- fixtures ---------- */

const TEAMS = ['Stanford', 'Berkeley', 'UIUC', 'ASU', 'Chicago', 'Michigan',
  'Yale', 'Penn', 'Rutgers', 'Columbia', 'Minnesota', 'Georgia Tech'];
const PLAYERS = 5;
const player = (team, j) => `${team} P${(j % PLAYERS) + 1}`;
const writeFx = (name, data) => {
  const p = path.join(fx, name);
  writeFileSync(p, data);
  return p;
};
mkdirSync(fx, { recursive: true });
mkdirSync(dl, { recursive: true });

// the shape qb-td accepts but MODAQ doesn't: no version, no tournament name
const badRoster = { objects: [{ type: 'Tournament', registrations: TEAMS.map((name) => ({
  name, teams: [{ name, players: Array.from({ length: PLAYERS }, (_, j) => ({ name: player(name, j) })) }] })) }] };
const badRosterPath = writeFx('bad roster.qbj', JSON.stringify(badRoster));

const CATS = [['Literature', 'American Literature'], ['Science', 'Biology'], ['History', 'World History'],
  ['Fine Arts', 'Painting'], ['Religion', null]];
const words = (n, seed) => Array.from({ length: n }, (_, i) =>
  ['this', 'author', 'wrote', 'a', 'novel', 'about', 'the', 'sea', 'and', 'its', 'people', 'who'][(i + seed) % 12]).join(' ');
const packetFor = (n, tag = '') => JSON.stringify({
  tossups: Array.from({ length: 20 }, (_, i) => ({ question: words(110 + (i * 7) % 30, i) + '. For 10 points, name this.',
    answer: `answer ${n}-${i + 1}${tag}`, category: CATS[i % CATS.length][0],
    ...(CATS[i % CATS.length][1] ? { subcategory: CATS[i % CATS.length][1] } : {}) })),
  bonuses: Array.from({ length: 20 }, (_, i) => ({ leadin: `Round ${n} bonus ${i + 1}. For 10 points each:`,
    parts: ['First part.', 'Second part.', 'Third part.'], answers: ['a', 'b', 'c'], values: [10, 10, 10],
    category: CATS[(i + 2) % CATS.length][0] })),
});
const tbPath = writeFx('tiebreakers.json', JSON.stringify({
  tossups: [{ question: 'Tiebreaker one text here.', answer: 'Treaty of Ghent' },
    { question: 'Tiebreaker two text here.', answer: 'Peace of Utrecht' }],
  bonuses: [{ leadin: 'Tiebreaker bonus.', parts: ['p1', 'p2', 'p3'], answers: ['x', 'y', 'z'], values: [10, 10, 10] }],
}));

// the archive's median real match, renamed onto two of our teams
const sample = (() => {
  const bundle = archive[Object.keys(archive).find((k) => k.endsWith('/bundle'))];
  const sized = bundle.entries.map((e) => ({ e, n: JSON.stringify(e.qbj).length })).sort((a, b) => a.n - b.n);
  return sized[Math.floor(sized.length / 2)].e.qbj;
})();
const sampleB = (sample.match_teams[1].team || {}).name;
function matchFor(round, a, b, flip) {
  const m = JSON.parse(JSON.stringify(sample));
  const names = flip ? [b, a] : [a, b];
  (m.match_teams || []).forEach((mt, i) => {
    if (mt.team) mt.team.name = names[i];
    (mt.match_players || []).forEach((mp, j) => { if (mp.player) mp.player.name = player(names[i], j); });
    (mt.lineups || []).forEach((l) => (l.players || []).forEach((p, j) => { p.name = player(names[i], j); }));
  });
  (m.match_questions || []).forEach((mq) => (mq.buzzes || []).forEach((bz) => {
    const side = bz.team && bz.team.name === sampleB ? 1 : 0;
    if (bz.team) bz.team.name = names[side];
    if (bz.player) bz.player.name = player(names[side], 0);
  }));
  delete m.notes;
  m._round = round;
  return m;
}
const played = []; // {round, bucket, qbj, filename} — every game file that should count

await flow('1. create a tournament');
/* ---------- 1. create a tournament ---------- */

d1exec("UPDATE tournaments SET creator_ip = 'earlier-run'");
await goto(`${PAGES}/index.html?server=${encodeURIComponent(PAGE_BASE)}`);
// the first tournament made here would open the tutorial over the hub
await js(`localStorage.setItem('qbtdServer', ${q(PAGE_BASE)}); localStorage.setItem('qbtdTutorial', '{"seen":true}'); true`);
await goto(`${PAGES}/index.html`);
await waitJs(`!!document.querySelector('#newname')`, 'the new-tournament form');
const slug = 'ui-e2e-' + Math.random().toString(36).slice(2, 7);
capNames.slug = slug;
const NAME = 'UI E2E Open';
await fill('#newname', 'Café Open @ USC, 2026!');
ok('1 create: the slug is written from the name as it is typed',
  (await js(`document.querySelector('#newslug').value`)) === 'cafe-open-usc-2026');
await fill('#newslug', slug);
await fill('#newname', NAME);
ok('1 create: a slug the TD typed is left alone when the name changes',
  (await js(`document.querySelector('#newslug').value`)) === slug);
await click('#newbtn');
await waitJs(`!document.querySelector('#linkmodal').hidden`, 'the save-this-link modal');
const adminLinkText = await text('#modallink');
const secret = (/[?&]a=([a-z0-9]+)/.exec(adminLinkText) || [])[1];
capNames.admin = secret;
ok('1 create: the modal shows the admin link', !!secret, adminLinkText);
await click('#modalcopy');
await waitJs(`/Copied admin link/.test(document.querySelector('#msg').textContent)`, 'copy confirmation');
ok('1 create: Copy puts the link on the clipboard',
  (await js('navigator.clipboard.readText()')) === adminLinkText);
{
  const nav = once((m) => m.sessionId === sessionId && m.method === 'Page.loadEventFired');
  await click('#modalok');
  await nav;
}
ok('1 create: Saved it closes the modal and opens the tournament', here.includes('a=' + secret), here);
await goto(`${PAGES}/index.html`);
await waitJs(`document.querySelector('#view').textContent.includes('Your tournaments')`, 'the list');
ok('1 create: the tournament is on this device\'s list',
  await js(`[...document.querySelectorAll('#view a')].some((a) => a.textContent === ${q(NAME)} && a.href.includes('a=${secret}'))`));
const A = '/a/' + secret;
// the Bye Room the hub makes is kept apart, as the hub keeps it (admin.js showDetail)
const detail = async () => {
  const x = (await call(A)).body;
  const bye = JSON.parse((x.tournament && x.tournament.settings) || '{}').byeRoom;
  if (Array.isArray(x.buckets)) x.buckets = x.buckets.filter((b) => b.id !== bye);
  return x;
};
let d = await detail();
ok('1 create: the Worker has it', d.tournament && d.tournament.slug === slug, d.tournament);
const tid = d.tournament.id;
const settingsOf = (dd) => JSON.parse(dd.tournament.settings || '{}');

await flow('2. setup steps');
/* ---------- 2. setup steps ---------- */

await goto(`${PAGES}/index.html?a=${secret}`);
await waitJs(`document.querySelectorAll('.stepbtn').length === 6`, 'the step list');
ok('2 steps: in order Rooms, Roster, Schedule, Packets + Extras, MODAQ Settings, Player page',
  JSON.stringify(await js(`[...document.querySelectorAll('.stepbtn')].map((b) => b.dataset.step + ':' + b.querySelector('.slabel').textContent)`))
  === JSON.stringify(['rooms:Rooms', 'roster:Roster', 'sched:Schedule', 'packets:Packets + Extras',
    'modaq:MODAQ Settings', 'stats:Player page']));
ok('2 hub: qb-td in the corner leads home, and the feedback footer sits under the hub',
  JSON.stringify(await js(`(() => { const a = document.querySelector('.sitehead h1 a'), f = document.querySelector('footer.sitefoot');
    return [a && a.getAttribute('href'), !!f && getComputedStyle(f).display !== 'none' && f.textContent.trim()]; })()`))
  === JSON.stringify(['index.html', 'Have issues or feedback? Please provide feedback here.']));
for (const [step, heading] of [['roster', 'Roster'], ['sched', 'Schedule'], ['packets', 'Packets'],
  ['modaq', 'MODAQ settings'], ['stats', 'Player page'], ['rooms', 'Rooms']]) {
  await click(`[data-step="${step}"]`);
  await check(`2 steps: ${step} shows its section`, () => waitJs(
    `document.querySelector('.stepbtn.on') && document.querySelector('.stepbtn.on').dataset.step === ${q(step)}
      && (document.querySelector('#setupsec h2') || {}).textContent === ${q(heading)}`, step + ' section'));
}

await flow('3. rooms');
/* ---------- 3. rooms ---------- */

await fill('#roomn', '6');
await click('#mkrooms');
d = await until(async () => { const x = await detail(); return x.buckets.length === 6 && x; }, 'six rooms in the Worker');
await waitJs(`document.querySelectorAll('[data-roomrename]').length === 6`, 'six room rows');
ok('3 rooms: six created', d.buckets.length === 6, d.buckets.map((b) => b.room_name));
const LONG = 'Grainger Library 335B';
await fill(`[data-roomrename="${d.buckets[0].id}"]`, LONG, ['change']);
d = await until(async () => { const x = await detail(); return x.buckets[0].room_name === LONG && x; }, 'rename saved');
ok('3 rooms: an inline rename reaches the Worker', d.buckets[0].room_name === LONG);
await waitJs(`document.querySelector('[data-roomrename="${d.buckets[0].id}"]').value === ${q(LONG)}`, 'renamed row');
// before Start each room also has the TD's Test link (the reader link plus
// the test token, never the admin secret)
ok('3 rooms: every room has its reader link and its Test link, and no other', await js(`(() => {
  const hrefs = [...document.querySelectorAll('.roomtable a')].map((a) => a.getAttribute('href'));
  return hrefs.length === 12 && !hrefs.some((h) => h.includes(${q(secret)}))
    && ${q(d.buckets.map((b) => b.secret))}.every((s) => hrefs.some((h) => h.endsWith('read.html?b=' + s))
      && hrefs.some((h) => h.endsWith('read.html?b=' + s + '&test=' + ${q(testToken(secret))})));
})()`));
{
  // the hub's token is the one the Worker takes: its Test link reads the room
  const href = await js(`document.querySelector('.roomtable a[href*="&test="]').getAttribute('href')`);
  const u = new URL(href, PAGES);
  const r = await call('/b/' + u.searchParams.get('b') + '?test=' + u.searchParams.get('test'));
  ok('3 rooms: a Test link reads its room before Start', r.status === 200 && r.body.test === true, r.body);
}
ok('3 rooms: a Copy button for the link on every row',
  // (the table's foot has one more: Copy all)
  await js(`document.querySelectorAll('.roomtable .linkpair button.ico').length === 6`));
await click('.roomtable tr:nth-child(2) .linkpair button');
await waitJs(`/Copied/.test(document.querySelector('#msg').textContent)`, 'room link copied');
ok('3 rooms: Copy puts the room\'s reader link on the clipboard',
  (await js('navigator.clipboard.readText()')).endsWith('read.html?b=' + d.buckets[0].secret));
const gone = d.buckets[5].id;
await click(`[data-delbucket="${gone}"]`);
d = await until(async () => { const x = await detail(); return x.buckets.length === 5 && x; }, 'room removed');
ok('3 rooms: Remove (confirmed) takes the room out', !d.buckets.some((b) => b.id === gone) && dialogs.some((x) => x.startsWith('Remove this room')));
await waitJs(`document.querySelectorAll('[data-roomrename]').length === 5`, 'five rows');
await fill('#roomn', '1');
await click('#mkrooms');
d = await until(async () => { const x = await detail(); return x.buckets.length === 6 && x; }, 'room re-added');
ok('3 rooms: adding one brings it back to six', d.buckets.length === 6);
const buckets = d.buckets;

await flow('4. roster');
/* ---------- 4. roster ---------- */

await click('[data-step="roster"]');
await waitJs(`!!document.querySelector('#rfile')`, 'roster section');
await setFiles('#rfile', [badRosterPath]);
await waitJs(`!!document.querySelector('#upconfirm')`, 'roster preview');
ok('4 roster: the upload previews 12 teams', (await text('#upreview')).includes('12 teams'));
await click('#upconfirm');
const storedRoster = async () => {
  const x = await detail();
  if (!x.tournament.roster_r2_key) return null;
  const r = await call(`${A}/file?key=${encodeURIComponent(x.tournament.roster_r2_key)}`);
  return r.status === 200 ? r.body : null;
};
let roster = await until(async () => { const r = await storedRoster(); return r && r.objects && r; }, 'roster saved', 8000)
  .catch(async (e) => { ok('4 roster: saved', false, e.message + ' / page says: ' + await text('#msg')); return null; });
const modaqValid = (r) => !!(r && r.version && Array.isArray(r.objects)
  && r.objects.some((o) => o.type === 'Tournament' && o.name && Array.isArray(o.registrations)
    && o.registrations.length && o.registrations.every((g) => (g.teams || []).every((tm) => (tm.players || []).length > 0))));
ok('4 roster: the stored roster is one MODAQ reads (version + a named tournament)', modaqValid(roster), roster && Object.keys(roster));
ok('4 roster: it keeps every team and player', roster && JSON.stringify(parseRoster(roster)) === JSON.stringify(parseRoster(badRoster)));

await waitJs(`(document.querySelector('#editroster') || {}).textContent === 'Edit roster'`, 'the saved roster on the page');
// the roster sheet: a team a row in seed order, its name in column -1 and
// its players across; the teams it holds (the empty last row is not one)
const rc = (r, c) => `.rgrid input[data-r="${r}"][data-c="${c}"]`;
const rosterRows = `document.querySelectorAll('.rgrid [data-delteam]').length`;
const cellVal = (r, c) => js(`(document.querySelector(${q(rc(r, c))}) || {}).value`);
const SJ = 'St. John\'s "A"';
await click('#editroster');
await waitJs(`${rosterRows} === 12 && !!document.querySelector(${q(rc(12, -1))})`, 'the roster editor');
ok('4 roster: the editor is a sheet: Seed, Team, five player columns and +, a row a team in seed order, an empty row last',
  JSON.stringify(await js(`[...document.querySelectorAll('.rgrid thead th')].map((e) => e.textContent)`))
    === JSON.stringify(['Seed', 'Team', 'Player 1', 'Player 2', 'Player 3', 'Player 4', 'Player 5', '+', ''])
  && JSON.stringify(await js(`[...document.querySelectorAll('.rgrid input[data-c="-1"]')].map((e) => e.value)`)) === JSON.stringify([...TEAMS, ''])
  && await cellVal(3, 4) === player(TEAMS[3], 4) && await text('#rostersave') === 'Save');
ok('4 roster: before Start a saved name types freely, with no Rename marks',
  await js(`!document.querySelector('.rgrid input[readonly]') && !document.querySelector('[data-rename], [data-pclear]')`));
// typing in the empty row adds a team; a block pasted into a cell fills across
await fill(rc(12, -1), SJ, ['input']);
await waitJs(`${rosterRows} === 13 && !!document.querySelector(${q(rc(13, -1))})`, 'a new team row');
await paste(rc(12, 0), 'Smith, Jr.\tDropped\tAnn Lee');
await waitJs(`document.querySelector(${q(rc(12, 2))}).value === 'Ann Lee'`, 'the pasted players');
ok('4 roster: a row pasted into a cell fills the cells across', await cellVal(12, 0) === 'Smith, Jr.' && await cellVal(12, 1) === 'Dropped');
// typing in the + column adds a player column
await fill(rc(12, 5), 'Sixth', ['input']);
await waitJs(`!!document.querySelector(${q(rc(12, 6))})`, 'a sixth player column');
ok('4 roster: typing in the + column adds a player column',
  await js(`[...document.querySelectorAll('.rgrid thead th')].some((e) => e.textContent === 'Player 6')`));
// a cleared player cell drops the player on save
await fill(rc(12, 1), '', ['input']);
await fill(rc(12, 5), '', ['input']);
// two rows pasted at the empty row add two teams; × removes them again
await paste(rc(13, -1), 'Temp A\tA One\nTemp B\tB One\n');
await waitJs(`${rosterRows} === 15`, 'two pasted teams');
ok('4 roster: rows pasted into the empty row add teams', await cellVal(13, -1) === 'Temp A' && await cellVal(14, 0) === 'B One');
await click('[data-delteam="14"]');
await click('[data-delteam="13"]');
await waitJs(`${rosterRows} === 13`, 'the pasted teams removed');
// a problem outlines its cell, says why on hover, and holds Save and Download
await fill(rc(12, -1), 'Yale', ['input']);
await waitJs(`document.querySelector('td[data-cell="t12"]').classList.contains('rbad')`, 'the duplicate outlined');
ok('4 roster: a duplicate team is outlined, says why, and Save and Download wait for it',
  await js(`document.querySelector('td[data-cell="t12"]').title === 'Duplicate team: Yale'
    && document.querySelector('#rostersave').disabled && document.querySelector('#rosterdl').disabled`));
await fill(rc(12, -1), SJ, ['input']);
await waitJs(`!document.querySelector('.rgrid td.rbad') && !document.querySelector('#rostersave').disabled`, 'the problem gone');
// seeds: a row's number dragged onto another row, or Alt+Up / Alt+Down
ok('4 roster: a seed dropped on another row is taken', await dragOnto(`document.querySelector('th.rseed[data-seed="12"]')`,
  `document.querySelector('.rgrid tr[data-row="10"] td')`));
await waitJs(`document.querySelector(${q(rc(10, -1))}).value === ${q(SJ)}`, 'moved by drag');
ok('4 roster: dragging a seed moves the team and says so', (await text('#msg')).includes(SJ + ' is now Seed 11'), await text('#msg'));
await press(rc(10, 0), 'ArrowDown', { altKey: true });
await waitJs(`document.querySelector(${q(rc(11, -1))}).value === ${q(SJ)}`, 'moved down a seed');
ok('4 roster: Alt+Down moves the team a seed down and says so', (await text('#msg')).includes(SJ + ' is now Seed 12')
  && await cellVal(10, -1) === 'Minnesota' && await cellVal(12, -1) === 'Georgia Tech', await text('#msg'));
await click('#rostersave');
roster = await until(async () => { const r = await storedRoster(); return r && parseRoster(r).length === 13 && r; }, 'edited roster saved');
{
  const teams = parseRoster(roster);
  ok('4 roster: the editor saves tricky names intact, in seed order, without cleared players',
    teams[11].name === SJ && JSON.stringify(teams[11].players) === JSON.stringify(['Smith, Jr.', 'Ann Lee'])
      && teams[12].name === 'Georgia Tech' && modaqValid(roster), teams.slice(10).map((t) => [t.name, t.players]));
}
await waitJs(`!document.querySelector('.rgrid')`, 'the editor closed after saving');
await click('#editroster');
await waitJs(`!!document.querySelector('[data-delteam="11"]') && document.querySelector(${q(rc(11, -1))}).value === ${q(SJ)}`, 'editor reopened');
await press(rc(11, -1), 'ArrowUp', { altKey: true });
await waitJs(`document.querySelector(${q(rc(10, -1))}).value === ${q(SJ)}`, 'moved up a seed');
ok('4 roster: Alt+Up moves the team a seed up', await cellVal(11, -1) === 'Minnesota');
await click('[data-delteam="10"]');
await waitJs(`${rosterRows} === 12`, 'team removed');
await click('#rostersave');
roster = await until(async () => { const r = await storedRoster(); return r && parseRoster(r).length === 12 && r; }, 'roster back to 12');
ok('4 roster: back to the twelve teams', JSON.stringify(parseRoster(roster).map((t) => t.name)) === JSON.stringify(TEAMS));
// Undergraduate / Division II marks: nothing without a switch, one kind of
// tag per player per switch, none for a team (its marks follow from its
// players'), and with both switched back off the roster as it was
{
  const plain = JSON.stringify(roster);
  const count = (sel) => js(`document.querySelectorAll(${q(sel)}).length`);
  // a player's UG / DII tag is a toggle, on when marked; a team's tags
  // follow in its name cell
  const tickAll = (sel) => js(`(() => { for (const k of [...document.querySelectorAll(${q(sel)})].map((e) => e.dataset.pmark)) {
    const e = document.querySelector('[data-pmark="' + k + '"]'); if (!e.classList.contains('on')) e.click(); } return true; })()`);
  const isOn = (k) => `document.querySelector('[data-pmark="${k}"]').classList.contains('on')`;
  const tags = (ti) => js(`[...document.querySelectorAll('td[data-cell="t${ti}"] .ntag')].map((e) => e.textContent).join(',')`);
  const reopen = async () => {
    await waitJs(`!document.querySelector('.rgrid')`, 'the editor closed after saving');
    await click('#editroster');
    await waitJs(`${rosterRows} === 12`, 'the roster editor again');
  };
  await reopen();
  ok('4 marks: no UG or DII boxes until a switch is on',
    await count('[data-pmark]') === 0 && await count('.ntag') === 0
      && !(await js(`document.querySelector('#trackug').checked || document.querySelector('#trackd2').checked`)));
  await click('#trackug');
  await waitJs(`document.querySelectorAll('[data-pmark]').length > 0`, 'UG boxes');
  ok('4 marks: Track Undergrad adds a UG tag per player, no DII tag, and no tag to set for a team',
    await count('[data-pmark$=".ug"]') === await js(`[...document.querySelectorAll('.rgrid input:not([data-c="-1"])')].filter((e) => e.value).length`)
      && await count('[data-pmark$=".d2"]') === 0 && await count('[data-tmark]') === 0 && await count('td.rteam .rtag') === 0
      && await count('.rtag.on') === 0);
  await click('[data-pmark="1.0.ug"]');
  ok('4 marks: one UG player does not make a team UG', await tags(1) === '' || await count('[data-pmark^="1."]') === 1, await tags(1));
  await tickAll('[data-pmark^="0."]');
  ok('4 marks: a team is tagged UG once every player is', await tags(0) === 'UG', await tags(0));
  await click('#rostersave');
  roster = await until(async () => { const r = await storedRoster(); return r && parseRoster(r).track.trackUG && r; }, 'UG roster saved');
  {
    const teams = parseRoster(roster);
    const allOf = (t) => t.marks && t.players.every((p) => t.marks[p] && t.marks[p].ug);
    ok('4 marks: the saved roster tracks UG only; a team is UG exactly when all its players are',
      !teams.track.trackDiv2 && teams[0].ug === true && teams[0].d2 === undefined && allOf(teams[0])
        && Object.keys(teams[1].marks).length === 1 && teams[1].ug === (teams[1].players.length === 1 ? true : undefined)
        && teams[2].marks === undefined && teams[2].ug === undefined
        && !JSON.stringify(roster).includes('"isD2":true') && modaqValid(roster), JSON.stringify(roster).slice(0, 300));
  }
  await reopen();
  ok('4 marks: the editor reopens with the switch, the boxes and the team tag as saved',
    await js(`document.querySelector('#trackug').checked && !document.querySelector('#trackd2').checked
      && ${isOn('0.0.ug')} && ${isOn('1.0.ug')} && !${isOn('2.0.ug')}`) && await tags(0) === 'UG');
  await click('#trackd2');
  await waitJs(`document.querySelectorAll('[data-pmark$=".d2"]').length > 0`, 'DII boxes');
  await tickAll('[data-pmark^="2."][data-pmark$=".d2"]');
  ok('4 marks: a team of DII players is tagged DII, and not UG', await tags(2) === 'DII', await tags(2));
  await click('#rostersave');
  roster = await until(async () => { const r = await storedRoster(); return r && parseRoster(r).track.trackDiv2 && r; }, 'UG + DII roster saved');
  {
    const teams = parseRoster(roster);
    ok('4 marks: with both switches on the roster holds both kinds of mark, and the teams that follow',
      teams.track.trackUG && teams[0].ug === true && teams[0].d2 === undefined
        && teams[2].d2 === true && teams[2].ug === undefined
        && teams[2].players.every((p) => teams[2].marks[p].d2 && !teams[2].marks[p].ug)
        && modaqValid(roster), JSON.stringify(roster).slice(0, 300));
  }
  await reopen();
  await click('#trackug');
  await waitJs(`document.querySelectorAll('[data-pmark$=".ug"]').length === 0`, 'UG boxes gone');
  await click('#trackd2');
  await waitJs(`document.querySelectorAll('[data-pmark]').length === 0`, 'every box gone');
  await click('#rostersave');
  roster = await until(async () => { const r = await storedRoster(); return r && !parseRoster(r).track.trackUG && !parseRoster(r).track.trackDiv2 && r; }, 'plain roster saved');
  ok('4 marks: with both switches off the saved roster is the one from before', JSON.stringify(roster) === plain,
    JSON.stringify(roster).slice(0, 200));
  await waitJs(`!document.querySelector('.rgrid')`, 'the editor closed after saving');
}
// The whole sheet pasted over the roster, from the first team's name: a
// team listed twice is outlined and holds Save; without it, the roster
// saves as it was
{
  const sheet = TEAMS.map((tm) => [tm, ...Array.from({ length: PLAYERS }, (_, j) => player(tm, j))].join('\t')).join('\n');
  const asBefore = JSON.stringify(parseRoster(roster));
  await click('#editroster');
  await waitJs(`${rosterRows} === 12`, 'the roster editor');
  await paste('input[data-r="0"][data-c="-1"]', sheet + '\nYale\tYale Extra');
  await waitJs(`${rosterRows} === 13`, 'the pasted sheet in the grid');
  ok('4 paste: a sheet pasted into the grid fills it from that cell, a team listed twice outlined and Save held',
    await js(`document.querySelector('td[data-cell="t12"]').classList.contains('rbad') && document.querySelector('#rostersave').disabled`));
  await click('[data-delteam="12"]');
  await waitJs(`!document.querySelector('#rostersave').disabled`, 'Save free');
  await click('#rostersave');
  await waitJs(`!document.querySelector('.rgrid')`, 'the editor closed after saving');
  roster = await storedRoster();
  ok('4 paste: saved, the roster is the twelve teams as they were, and MODAQ reads them', JSON.stringify(parseRoster(roster)) === asBefore && modaqValid(roster));
}
// the hidden debug roster: absent without ?debug, loads a preset with it
ok('4 roster: no test-roster loader without ?debug', !(await js(`!!document.querySelector('#dbgroster')`)));
await goto(`${PAGES}/index.html?a=${secret}&debug`);
await waitJs(`!!document.querySelector('[data-step="roster"]')`, 'the step list (debug)');
await click('[data-step="roster"]');
await waitJs(`!!document.querySelector('#dbgroster')`, 'the debug roster loader');
await js(`(() => { const s = document.querySelector('#dbgteams'); s.value = '8'; s.dispatchEvent(new Event('change')); return true; })()`);
await click('#dbgtricky');
await click('#dbgroster');
await waitJs(`!!document.querySelector('#upconfirm') && document.querySelector('#upreview').textContent.includes('8 teams')`, 'debug roster preview');
await click('#upconfirm');
{
  const r = await until(async () => { const x = await storedRoster(); return x && parseRoster(x).length === 8 && x; }, 'debug roster saved');
  const teams = parseRoster(r);
  ok('4 roster: ?debug loads a preset roster MODAQ reads, tricky names intact',
    modaqValid(r) && teams[0].name === 'Stanford' && teams[1].name === 'St. John\'s "A"'
      && teams[1].players.includes('Smith, Jr.') && teams.every((tm) => tm.players.length === 4), teams.map((tm) => tm.name));
}
await setFiles('#rfile', [badRosterPath]);
await waitJs(`!!document.querySelector('#upconfirm') && document.querySelector('#upreview').textContent.includes('12 teams')`, 'restore preview');
await click('#upconfirm');
roster = await until(async () => { const r = await storedRoster(); return r && parseRoster(r).length === 12 && r; }, 'roster restored');
ok('4 roster: the original twelve teams are back', JSON.stringify(parseRoster(roster).map((t) => t.name)) === JSON.stringify(TEAMS));
// the flag sticks to the browser: a plain admin link still shows it, until ?debug=0
await goto(`${PAGES}/index.html?a=${secret}`);
await waitJs(`!!document.querySelector('[data-step="roster"]')`, 'the step list (plain link)');
await click('[data-step="roster"]');
await check('4 roster: ?debug sticks for later visits without it', () => waitJs(`!!document.querySelector('#dbgroster')`, 'sticky debug loader'));
await goto(`${PAGES}/index.html?a=${secret}&debug=0`);
await waitJs(`!!document.querySelector('[data-step="roster"]')`, 'the step list (debug off)');
await click('[data-step="roster"]');
await waitJs(`!!document.querySelector('#rfile')`, 'roster section (debug off)');
ok('4 roster: ?debug=0 turns it off', !(await js(`!!document.querySelector('#dbgroster')`)));
await goto(`${PAGES}/index.html?a=${secret}`);
await waitJs(`document.querySelectorAll('.stepbtn').length === 6`, 'the step list again');
const rosterTeams = parseRoster(roster);

await flow('5. schedule');
/* ---------- 5. schedule ---------- */

await click('[data-step="sched"]');
await waitJs(`!!document.querySelector('select[data-fmt]')`, 'the format picker');
ok('5 schedule: the picker takes the six rooms from the Rooms step', (await text('#schedsec')).includes('6 rooms for 12 teams'), (await text('#schedsec')).slice(0, 120));
ok('5 schedule: and starts on hdwhite\'s 12-team crossover', /^Two brackets of six into two playoff brackets of six \(no repeat matches\) · 8 rounds$/.test(await js(`document.querySelector('[data-fmt]').selectedOptions[0].textContent`)),
  await js(`document.querySelector('[data-fmt]').selectedOptions[0].textContent`));
ok('5 schedule: the round count is shown big', /^8 rounds/.test(await text('.pktotal')), await text('.pktotal'));
// Custom stays Custom; changing the pools is a custom format
await fill('select[data-fmt]', 'custom', ['change']);
await waitJs(`document.querySelector('[data-fmt]').value === 'custom'`, 'Custom picked');
await fill('[data-pcount]', '3', ['change']);
await waitJs(`document.querySelector('[data-psizes]').value === '4/4/4' && document.querySelector('[data-fmt]').value === 'custom'`, 'three pools, still Custom');
ok('5 schedule: three pools split 4/4/4 and stay Custom', true);
// back to the default format, with rooms kept as generated before (the rest of the run depends on them)
await fill('select[data-fmt]', await js(`document.querySelector('[data-fmt] option').value`), ['change']);
await waitJs(`document.querySelector('[data-psizes]').value === '6/6'`, 'back to 6/6');
for (const sel of ['[data-mode="0"]', '[data-mode="1"]']) await fill(sel, 'keep', ['change']);
const seed1 = await text('.sgseed b');
await click('#optreroll');
await waitJs(`document.querySelector('.sgseed b').textContent !== ${q(seed1)}`, 'a new seed');
ok('5 schedule: Reroll draws a new seed', true);
await click('#schedgen');
const schedKey = `t/${tid}/schedule.json`;
const storedSched = async () => { const r = await call(`${A}/file?key=${encodeURIComponent(schedKey)}`); return r.status === 200 ? r.body : null; };
let sched = await until(storedSched, 'schedule saved');
ok('5 schedule: two pools of the roster\'s twelve teams, saved', sched.pools && Object.keys(sched.pools).length === 2
  && JSON.stringify(Object.values(sched.pools).flat().sort()) === JSON.stringify([...TEAMS].sort()),
  sched.pools);
ok('5 schedule: saved with its brackets, every game tagged',
  JSON.stringify(sched.brackets.map((b) => b.name)) === JSON.stringify(['Pool A', 'Pool B', 'Championship', 'Consolation'])
    && sched.phases.every((ph) => ph.rounds.every((r) => r.games.every((g) => g.bracket))), sched.brackets);
const generated = JSON.stringify(sched.phases);
await waitJs(`!!document.querySelector('.sgcell')`, 'the schedule editor');
ok('5 schedule: the grid groups rooms into bracket lanes',
  JSON.stringify(await js(`[...document.querySelectorAll('.sgphase')].map((ph) => [...ph.querySelectorAll('.sglane:not(.sglane-byes)')].map((l) => l.textContent.trim()))`))
    === JSON.stringify([['Pool A', 'Pool B'], ['Championship', 'Consolation']]));
// the problems: the toolbar's sign counts them, its list says them
const noProblems = () => js(`!!document.querySelector('.sgwarn.none') && !document.querySelector('.sgwarn .cnt')`);
const problems = async () => { if (!(await exists('.sgprobs')) && (await exists('#schedprobs'))) await click('#schedprobs'); return text('.sgprobs'); };
const slotEl = (p, r, room, side) => `[...document.querySelectorAll('.sgslot[data-ref]')].find((e) => { const x = JSON.parse(e.dataset.ref);
  return x.p === ${p} && x.r === ${r} && x.room === ${room} && x.side === ${q(side)}; })`;
const cellEl = (p, r, room) => `[...document.querySelectorAll('.sgcell')].find((e) => { const x = JSON.parse(e.dataset.cell); return x.p === ${p} && x.r === ${r} && x.room === ${room}; })`;
// real DOM drag events with a DataTransfer, the way a mouse drag fires them
const slotText2 = (p, r, room, side) => js(`(${slotEl(p, r, room, side)}).textContent`);
const gameAt = (s2, p, r, room) => s2.phases[p].rounds[r].games.find((g) => g.room === room);
const [t00, t01] = [await slotText2(0, 0, 0, 'a'), await slotText2(0, 0, 1, 'a')];
ok('5 schedule: a dragged team is a valid drop on another team', await dragOnto(slotEl(0, 0, 0, 'a'), slotEl(0, 0, 1, 'a')));
await waitJs(`(${slotEl(0, 0, 0, 'a')}).textContent === ${q(t01)}`, 'teams swapped by drag');
ok('5 schedule: the swap shows as an unsaved change', /1 unsaved change/.test(await text('.sgbar')));
await click('#schedsave');
sched = await until(async () => { const x = await storedSched(); return gameAt(x, 0, 0, 0).a.team === t01 && gameAt(x, 0, 0, 1).a.team === t00 && x; }, 'drag swap saved');
ok('5 schedule: dragging a team onto another swaps them, and Save stores it', true);
// click path: select, Swap with…, click the other team; Undo / Redo / Discard
await js(`(${slotEl(0, 0, 0, 'a')}).click(); true`);
await waitJs(`!!document.querySelector('#schedpop [data-act="swap"]')`, 'the team popover');
await click('#schedpop [data-act="swap"]');
ok('5 schedule: Swap with… closes the popover and says what to click', !(await exists('#schedpop')) && /click the other team or a bye/.test(await text('.sghint')));
await js(`(${slotEl(0, 0, 1, 'a')}).click(); true`);
await waitJs(`(${slotEl(0, 0, 0, 'a')}).textContent === ${q(t00)}`, 'swapped back by clicks');
await click('#schedundo');
await waitJs(`(${slotEl(0, 0, 0, 'a')}).textContent === ${q(t01)}`, 'undo');
await click('#schedredo');
await waitJs(`(${slotEl(0, 0, 0, 'a')}).textContent === ${q(t00)}`, 'redo');
ok('5 schedule: click Swap with…, Undo and Redo each work', true);
await click('#schedsave');
sched = await until(async () => { const x = await storedSched(); return JSON.stringify(x.phases) === generated && x; }, 'back to the generated schedule');
ok('5 schedule: saved back to the generated pairings', true);
// the old dropdown path: clear a slot from the panel's Any team list; checks notice; Discard
await js(`(${slotEl(0, 1, 2, 'b')}).click(); true`);
await waitJs(`!!document.querySelector('#schedpop select.slotsel')`, 'the Replace with dropdown');
const cleared = await slotText2(0, 1, 2, 'b');
await fill('#schedpop select.slotsel', '__clear', ['change']);
await waitJs(`(${slotEl(0, 1, 2, 'b')}).textContent === 'empty'`, 'slot cleared');
ok('5 schedule: the problem sign counts the half-empty game and the team left without one, and marks the game',
  (await text('.sgwarn .cnt')) === '2' && (await problems()).includes(cleared + ' has no game') && /missing a team/.test(await text('.sgprobs'))
    && await js(`(${cellEl(0, 1, 2)}).classList.contains('flag')`), await text('.sgprobs'));
await click('#scheddiscard');
await waitJs(`(${slotEl(0, 1, 2, 'b')}).textContent === ${q(cleared)} && /Saved/.test(document.querySelector('.sgbar').textContent)`, 'discarded');
ok('5 schedule: Discard puts the saved schedule back', await noProblems());
// whole games: drag one onto another to trade places, then back by clicks
const before = [await slotText2(0, 0, 0, 'a'), await slotText2(0, 0, 1, 'a')];
ok('5 schedule: a game card is a valid drop on another game', await dragOnto(cellEl(0, 0, 0), cellEl(0, 0, 1)));
await waitJs(`(${slotEl(0, 0, 0, 'a')}).textContent === ${q(before[1])} && (${slotEl(0, 0, 1, 'a')}).textContent === ${q(before[0])}`, 'games traded');
await click('#schedsave');
sched = await until(async () => { const x = await storedSched(); return gameAt(x, 0, 0, 0).a.team === before[1] && x; }, 'traded games saved');
ok('5 schedule: dragging a game onto another trades them, and Save stores it', true);
await js(`(${cellEl(0, 0, 1)}).querySelector('.sgh').click(); true`);
await waitJs(`!!document.querySelector('#schedpop [data-act="move"]')`, 'the game popover');
await click('#schedpop [data-act="move"]');
await js(`(${cellEl(0, 0, 0)}).click(); true`);
await waitJs(`(${slotEl(0, 0, 0, 'a')}).textContent === ${q(before[0])}`, 'traded back by clicks');
await click('#schedsave');
sched = await until(async () => { const x = await storedSched(); return JSON.stringify(x.phases) === generated && x; }, 'back to the generated schedule');
ok('5 schedule: traded back by clicks and saved as generated', true);
// the toolbar: + (a round, a phase, a room), ⋯ (Delete schedule only); a room comes out from its header, and Undo puts it back
ok('5 schedule: no Rooms or Compact buttons, nor Fill playoff slots', !(await js(`!!document.querySelector('#schedroomsbtn, #scheddense, #schedfill')`)));
await click('#schedplus');
ok('5 schedule: + adds a round, a phase or a room', (await js(`[...document.querySelectorAll('.sgdd button')].map((b) => b.textContent).join('|')`)) === 'Add a round|Add a phase|Add a room');
await click('#schedmore');
ok('5 schedule: ⋯ holds Delete schedule only', (await js(`[...document.querySelectorAll('.sgdd button')].map((b) => b.textContent).join('|')`)) === 'Delete schedule');
await click('#schedmore');
const r6 = [await slotText2(0, 0, 5, 'a'), await slotText2(0, 0, 5, 'b')];
await js(`[...document.querySelectorAll('.sgroom')].find((b) => b.textContent === 'Room 6').click(); true`);
await waitJs(`!!document.querySelector('#schedpop [data-act="droproom"]')`, 'the room popover');
await click('#schedpop [data-act="droproom"]');
await waitJs(`document.querySelectorAll('.sgphase')[0].querySelectorAll('.sgroom:not(.sgroom-byes)').length === 5`, 'room removed');
ok('5 schedule: removing a room (confirmed) drops its teams to Byes',
  JSON.stringify(await js(`[...document.querySelectorAll('[data-byes="0.0"] .sgslot')].map((b) => b.textContent)`)) === JSON.stringify(r6)
    && dialogs.some((x) => x.startsWith('Remove Room 6')));
await click('#schedundo');
await waitJs(`document.querySelectorAll('.sgphase')[0].querySelectorAll('.sgroom:not(.sgroom-byes)').length === 6 && /Saved/.test(document.querySelector('.sgbar').textContent)`, 'room removal undone');
ok('5 schedule: Undo brings the room and its games back', true);
// Add phase: a final between the top two of the Championship, a second game if needed
await click('#schedplus');
await click('#schedaddphase');
await waitJs(`!!document.querySelector('#schedapgo')`, 'the Add phase form');
await fill('[data-apab]', 'CH', ['change']);
await fill('[data-apbb]', 'CH', ['change']);
await click('#schedapgo');
await waitJs(`[...document.querySelectorAll('.sgphasehead b')].some((b) => b.textContent === 'Finals')`, 'a Finals phase');
ok('5 schedule: Add phase adds Finals, 1st against 2nd in the Championship, the second game if needed',
  /1st in Championship/.test(await text('#sgscroll')) && /2nd in Championship/.test(await text('#sgscroll'))
    && (await js(`document.querySelectorAll('.sgifneeded').length`)) === 1 && await noProblems());
ok('5 schedule: the line before Finals says what they rank on, and the tie order',
  (await exists('[data-rankby]')) && /Championship|Playoffs → Finals/.test(await text('.sgcx.two')) && /Ties/.test(await text('.sgcx.two')), await text('.sgcx.two'));
await click('#schedundo');
await waitJs(`![...document.querySelectorAll('.sgphasehead b')].some((b) => b.textContent === 'Finals') && /Saved/.test(document.querySelector('.sgbar').textContent)`, 'finals undone');
ok('5 schedule: Undo takes the Finals out again', true);
// rounds: insert then delete an empty one is no change at all
const nRounds = await js(`document.querySelectorAll('.sgrnd').length`);
await js(`document.querySelector('.sgrnd[data-rnd="0.0"]').click(); true`);
await waitJs(`!!document.querySelector('#schedpop [data-act="insround"]')`, 'the round popover');
await click('#schedpop [data-act="insround"]');
await waitJs(`document.querySelectorAll('.sgrnd').length === ${nRounds + 1}`, 'a round inserted');
ok('5 schedule: the inserted round renumbers the rest', (await js(`[...document.querySelectorAll('.sgrnd > span:first-child')].map((x) => x.textContent).join(',')`)) === '1,2,3,4,5,6,7,8,9');
await js(`document.querySelector('.sgrnd[data-rnd="0.1"]').click(); true`);
await waitJs(`!!document.querySelector('#schedpop [data-act="delround"]')`, 'the round popover');
await click('#schedpop [data-act="delround"]');
await waitJs(`document.querySelectorAll('.sgrnd').length === ${nRounds} && /Saved/.test(document.querySelector('.sgbar').textContent)`, 'round deleted, nothing to save');
ok('5 schedule: deleting the empty round leaves nothing to save', true);
// By team: each team's opponent per round, straight from the stored schedule
await click('[data-view2="teams"]');
await waitJs(`document.querySelectorAll('.sgtname').length === 12`, 'the by-team view');
{
  const g = gameAt(sched, 0, 0, 0);
  const row = await js(`(() => { const names = [...document.querySelectorAll('.sgtname')]; const i = names.findIndex((n) => n.textContent === ${q(g.a.team)});
    const cells = [...document.querySelectorAll('.sgtc')]; return cells[i * 8].textContent; })()`);
  ok('5 schedule: By team shows each team\'s round 1 opponent', row.startsWith('v ' + g.b.team), row);
}
await js(`document.querySelector('.sgtc').click(); true`);
await waitJs(`!!document.querySelector('.sggrid') && !!document.querySelector('.sgcell.on')`, 'jumped to the game');
ok('5 schedule: clicking a By team cell selects that game in the grid', true);
ok('5 schedule: Grid and By team, no Brackets view', (await js(`[...document.querySelectorAll('[data-view2]')].map((b) => b.textContent).join('|')`)) === 'Grid|By team');
await js(`document.querySelector('.sgchips [data-filter="CO"]').click(); true`);
await waitJs(`!!document.querySelector('.sggrid') && document.querySelectorAll('.sggrid').length === 1
  && [...document.querySelectorAll('.sglane:not(.sglane-byes)')].map((l) => l.textContent.trim()).join() === 'Consolation'`, 'filtered to Consolation');
ok('5 schedule: a bracket chip filters the grid to that bracket', true);
await js(`document.querySelector('.sgchips [data-filter=""]').click(); true`);

// Pool trades: two teams in different pools trade every prelim game, from
// the team's popover (Trade pools…), or by a drag in By team
{
  const before = await storedSched();
  const later = JSON.stringify(before.phases.slice(1));
  const poolOfIn = (sc, t) => Object.keys(sc.pools).find((k) => sc.pools[k].includes(t));
  const inPools = (sc) => sc.phases[0].rounds.every((r) => r.games.every((g) => poolOfIn(sc, g.a.team) === poolOfIn(sc, g.b.team)));
  await waitJs(`!!document.querySelector('.sgcell')`, 'the grid again');
  const x = await js(`${slotEl(0, 0, 0, 'a')}.textContent.trim()`);
  await js(`${slotEl(0, 0, 0, 'a')}.click(); true`);
  await waitJs(`!!document.querySelector('#schedpop [data-act="trade"]')`, 'Trade pools… in the popover');
  ok('5 trades: the popover names the team\'s pool, with Trade pools…',
    (await text('.sgpool')).includes('Pool ' + poolOfIn(before, x)) && (await text('.sgpool')).includes('Trade pools…'));
  await click('#schedpop [data-act="trade"]');
  await waitJs(`document.querySelectorAll('[data-tpteam]').length > 0`, 'the trade box');
  const y = await js(`document.querySelector('[data-tpteam]').dataset.tpteam`);
  ok('5 trades: the trade box lists only the other pool\'s teams',
    JSON.stringify(await js(`[...document.querySelectorAll('[data-tpteam]')].map((b) => b.dataset.tpteam)`))
      === JSON.stringify(before.pools[poolOfIn(before, y)]) && poolOfIn(before, x) !== poolOfIn(before, y)
      && /Trade .* with…/.test(await text('#schedpop')));
  await click(`[data-tpteam=${q(y)}]`);
  await waitJs(`/Traded pools/.test(document.querySelector('.sgbar').textContent)`, 'the trade as an unsaved change');
  await click('#schedsave');
  const traded = await until(async () => { const sc = await storedSched(); return sc && poolOfIn(sc, x) === poolOfIn(before, y) && sc; }, 'the traded schedule saved');
  const oppOf = (sc, t) => sc.phases[0].rounds.map((r) => { const g = r.games.find((gg) => gg.a.team === t || gg.b.team === t); return g ? (g.a.team === t ? g.b.team : g.a.team) : 'bye'; });
  const swapName = (n) => (n === x ? y : n === y ? x : n);
  ok('5 trades: each team takes the other\'s prelim games and pool; playoffs and checks unchanged',
    poolOfIn(traded, y) === poolOfIn(before, x) && inPools(traded)
      && JSON.stringify(oppOf(traded, x)) === JSON.stringify(oppOf(before, y).map(swapName))
      && JSON.stringify(traded.phases.slice(1)) === later && await noProblems(),
    { pools: traded.pools });
  // trade them back from the other team's popover
  await js(`[...document.querySelectorAll('.sgslot[data-ref]')].find((e) => e.textContent.trim() === ${q(x)} && JSON.parse(e.dataset.ref).p === 0).click(); true`);
  await waitJs(`!!document.querySelector('#schedpop [data-act="trade"]')`, 'Trade pools… again');
  await click('#schedpop [data-act="trade"]');
  await waitJs(`!!document.querySelector('[data-tpteam=${q(y)}]')`, 'the trade box again');
  await click(`[data-tpteam=${q(y)}]`);
  await waitJs(`/Traded pools/.test(document.querySelector('.sgbar').textContent)`, 'traded back');
  await click('#schedsave');
  await until(async () => { const sc = await storedSched(); return sc && poolOfIn(sc, x) === poolOfIn(before, x) && sc; }, 'traded back and saved');
  ok('5 trades: trading back restores the generated schedule',
    JSON.stringify((await storedSched()).phases) === generated);
  // By team: a team row dragged onto another pool's team trades them
  await click('[data-view2="teams"]');
  await waitJs(`document.querySelectorAll('.sgtname[draggable="true"]').length === 12`, 'draggable team rows');
  ok('5 trades: a team row is a valid drop on a team in another pool',
    await dragOnto(`[...document.querySelectorAll('.sgtname')].find((e) => e.dataset.team === ${q(x)})`,
      `[...document.querySelectorAll('.sgtname')].find((e) => e.dataset.team === ${q(y)})`));
  await waitJs(`/Traded pools/.test(document.querySelector('.sgbar').textContent)`, 'a dragged trade');
  ok('5 trades: dragging a team row onto another pool\'s team trades them', /1 unsaved change/.test(await text('.sgbar')));
  await click('#schedundo');
  await waitJs(`/Saved/.test(document.querySelector('.sgbar').textContent)`, 'undone');
  await click('[data-view2="grid"]');
}
sched = await storedSched();
const schedRounds = Math.max(...sched.phases.flatMap((p) => p.rounds.map((r) => r.round)));
const gameIn = (n, room) => sched.phases.flatMap((p) => p.rounds).find((r) => r.round === n).games.find((g) => g.room === room);
const roomBucket = (room) => buckets.find((b) => b.id === sched.rooms[room].bucket);

await flow('6. packets');
/* ---------- 6. packets ---------- */

await click('[data-step="packets"]');
await waitJs(`!!document.querySelector('.pkcount')`, 'packets section');
ok(`6 packets: ${schedRounds} rounds, from the schedule`,
  (await text('.pkcount')).replace(/\s+/g, ' ').trim() === `${schedRounds} rounds · from the schedule`, await text('.pkcount'));
ok('6 packets: a row per round', (await js(`document.querySelectorAll('.pktable tr[data-round]').length`)) === schedRounds);
ok('6 packets: Remove last is off at the schedule\'s count', await js(`document.querySelector('#dropslot').disabled`));
await click('#addslot');
await waitJs(`document.querySelector('.pkcount').textContent.includes('${schedRounds + 1} rounds')`, 'a round added');
d = await detail();
ok('6 packets: Add a round persists', settingsOf(d).rounds === schedRounds + 1, settingsOf(d));
ok('6 packets: the note says the schedule has fewer', (await text('.pkcount')).includes(`the schedule has ${schedRounds}`));
await click('#dropslot');
await waitJs(`document.querySelector('.pkcount').textContent.includes('${schedRounds} rounds')`, 'back to the schedule count');
d = await detail();
ok('6 packets: Remove last persists and stops at the schedule', settingsOf(d).rounds === schedRounds
  && await js(`document.querySelector('#dropslot').disabled`));
const packets = {};
for (let n = 1; n <= schedRounds; n++) packets[n] = packetFor(n);
const zipPath = writeFx('packets.zip', Buffer.from(makeZip(Array.from({ length: schedRounds }, (_, i) =>
  ({ name: `Round ${i + 1}.json`, data: packets[i + 1] })))));
await setFiles('#zipfile', [zipPath]);
await waitJs(`document.querySelectorAll('.pkstaged .chip').length === ${schedRounds}`, 'staged chips');
ok('6 packets: each staged chip guesses its round', await js(`[...document.querySelectorAll('.pkstaged .chip')].every((c) => /Round (\\d+)\\.json.*Round \\1/.test(c.textContent))`));
await click('#zipauto');
d = await until(async () => { const x = await detail(); return x.rounds.length === schedRounds && x; }, 'packets uploaded', 30000);
ok('6 packets: Assign by filename puts every packet on its round',
  d.rounds.every((r) => r.packet_name === `Round ${r.number}.json`), d.rounds.map((r) => r.number + ':' + r.packet_name));
await waitJs(`[...document.querySelectorAll('.pktable tr[data-round]')].every((tr) =>
  tr.classList.contains('has') && tr.querySelector('.pkfile .pkitem').lastChild.textContent === 'Round ' + tr.dataset.round + '.json')`, 'rows show their packets');
ok('6 packets: every row names its packet', true);
packets[1] = packetFor(1, ' (revised)');
const revised = writeFx('Round 1 revised.json', packets[1]);
await clickPick('[data-pickround="1"]', [revised]);
d = await until(async () => { const x = await detail(); return x.rounds.find((r) => r.number === 1).packet_name === 'Round 1 revised.json' && x; }, 'replacement uploaded');
await waitJs(`document.querySelector('.pktable tr[data-round="1"] .pkfile .pkitem').lastChild.textContent === 'Round 1 revised.json'`, 'row 1 renamed');
ok('6 packets: Replace puts a new file on one round', true);
ok('6 packets: with no games in, Replace asks nothing', !dialogs.some((x) => x.startsWith('Replace')), dialogs);
await setFiles('#tbfile', [tbPath]);
await waitJs(`[...document.querySelectorAll('#setupsec table tr')].filter((tr) => tr.textContent.includes('Unused')).length === 3`, 'tiebreaker questions listed');
const tb = (await call(`${A}/tiebreakers`)).body;
ok('6 packets: the tiebreaker packet splits into questions, all Unused', tb.tossups.length === 2 && tb.bonuses.length === 1);

await flow('7. MODAQ settings');
/* ---------- 7. MODAQ settings ---------- */

await click('[data-step="modaq"]');
await waitJs(`!!document.querySelector('#gformat')`, 'MODAQ section');
await fill('#gformat', 'acf', ['change']);
d = await until(async () => { const x = await detail(); return settingsOf(x).gameFormat === 'acf' && x; }, 'format saved');
ok('7 MODAQ: picking a format saves it', true);
// the step list's word on the format is the page's redraw after the save
await waitJs(`document.querySelector('[data-step="modaq"] .sdetail').textContent === 'ACF (no powers)'`, 'the saved format on the page');
ok('7 MODAQ: finishing the last step keeps the page on Setup', await exists('#gformat'));
await waitJs(`!!document.querySelector('#fmttossups') && !document.querySelector('#fmtpanel').hidden`, 'the compact format rows');
await fill('#fmttossups', '22', ['input']);
await fill('#fmtneg', '-10', ['input']);
await click('#fmtsave');
d = await until(async () => { const x = await detail(); const s = settingsOf(x); return s.formatOverrides && s.formatOverrides.regulationTossupCount === 22 && x; }, 'overrides saved');
ok('7 MODAQ: Save format stores the changed values', settingsOf(d).formatOverrides.negValue === -10 && settingsOf(d).gameFormat === 'acf', settingsOf(d));
await waitJs(`document.querySelector('#fmttossups') && document.querySelector('#fmttossups').value === '22'`, 'rerendered');
await click('#fmtreset');
d = await until(async () => { const x = await detail(); return !settingsOf(x).formatOverrides && x; }, 'reset saved');
ok('7 MODAQ: Reset to preset drops them', settingsOf(d).gameFormat === 'acf');

await flow('8. public page');
/* ---------- 8. public page ---------- */

await click('[data-step="stats"]');
await waitJs(`!!document.querySelector('#pub')`, 'public page section');
await js(`document.querySelector('#pub').checked = false; document.querySelector('#pub').dispatchEvent(new Event('change')); true`);
d = await until(async () => { const x = await detail(); return !x.tournament.published && x; }, 'public page off');
ok('8 public: switching the page off reaches the Worker', true);
await waitJs(`(document.querySelector('#pubmark') || {}).textContent === 'Page off'`, 'the mark says Page off');
ok('8 public: the header mark says Page off', true);
await waitJs(`!!document.querySelector('#pub') && !document.querySelector('#pub').checked`, 'rerendered off');
await js(`document.querySelector('#pub').checked = true; document.querySelector('#pub').dispatchEvent(new Event('change')); true`);
d = await until(async () => { const x = await detail(); return x.tournament.published && x; }, 'public page on');
ok('8 public: and back on', true);
await waitJs(`/Updating/.test((document.querySelector('#pubmark') || {}).textContent || '')`, 'the mark');
ok('8 public: turning it on marks the page Updating', true);
// the cron rebuilds; a minute on (viewers' cache), the mark reads Up to date
await tick();
d1exec(`UPDATE tournaments SET pub_built = 1000 WHERE id = ${tid}`);
await goto(`${PAGES}/index.html?a=${secret}`);
await waitJs(`!!document.querySelector('[data-view="setup"]')`, 'the hub');
await click('[data-view="setup"]');
await waitJs(`document.querySelectorAll('.stepbtn').length === 6`, 'the step list');
await waitJs(`/Up to date/.test((document.querySelector('#pubmark') || {}).textContent || '')`, 'Up to date');
ok('8 public: once rebuilt, the mark reads Up to date', (await js(`document.querySelector('#pubmark').className`)) === 'pubstat');
// a room renamed on the Rooms step: the saved schedule and the one held
// by the page both follow, and the public page rebuilds
{
  const b = buckets[1];
  const si = (await storedSched()).rooms.findIndex((r) => r.bucket === b.id);
  await click('[data-step="rooms"]');
  await waitJs(`!!document.querySelector('[data-roomrename="${b.id}"]')`, 'the room row');
  await fill(`[data-roomrename="${b.id}"]`, 'Hall 7 East', ['change']);
  const st = await until(async () => { const x = await storedSched(); return x.rooms[si].name === 'Hall 7 East' && x; }, 'schedule renamed');
  ok('8 rename: the saved schedule follows a room rename', st.rooms[si].name === 'Hall 7 East');
  await waitJs(`/Updating/.test((document.querySelector('#pubmark') || {}).textContent || '')`, 'Updating after rename');
  ok('8 rename: and the page marks the public page Updating', true);
  await click('[data-step="sched"]');
  await waitJs(`!!document.querySelector('.sgroom[data-room="${si}"]')`, 'schedule rooms');
  ok('8 rename: the schedule step shows the new name', (await js(`document.querySelector('.sgroom[data-room="${si}"]').textContent`)) === 'Hall 7 East');
  await click('[data-step="rooms"]');
  await waitJs(`!!document.querySelector('[data-roomrename="${b.id}"]')`, 'the room row');
  await fill(`[data-roomrename="${b.id}"]`, b.room_name, ['change']);
  await until(async () => (await storedSched()).rooms[si].name === b.room_name, 'renamed back');
  await click('[data-step="stats"]');
  await waitJs(`!!document.querySelector('#pub')`, 'public page section');
}
// Password-protected stats: both switches start off, and turning one on
// with no password asks for one first
await waitJs(`!!document.querySelector('#buzzmode') && !!document.querySelector('#sheetsmode')`, 'password-protected stats');
ok('8 public: scoresheets and buzzpoints start off, no password field yet',
  (await js(`document.querySelector('#buzzmode').value === '' && document.querySelector('#sheetsmode').value === '' && !document.querySelector('#statspw')`)));
await fill('#buzzmode', 'on', ['change']);
await waitJs(`!!document.querySelector('#statspw')`, 'password field');
ok('8 public: buzzpoints on with no password asks for one, and stays off',
  (await js(`document.querySelector('#buzzmode').value === ''`)) && !settingsOf(await detail()).buzz);
await fill('#statspw', 'hunter2', ['input']);
await click('#pwset');
d = await until(async () => { const x = await detail(); const b = settingsOf(x).buzz; return b && b.mode === 'password' && x; }, 'buzz password saved', 20000);
ok('8 public: buzzpoints on with a password', !!settingsOf(d).buzz.hash || !!settingsOf(d).buzz.kdf, settingsOf(d).buzz);
// with the password set, scoresheets switch on without asking again
await waitJs(`!!document.querySelector('#pwchange')`, 'Password set');
await fill('#sheetsmode', 'on', ['change']);
d = await until(async () => { const x = await detail(); return settingsOf(x).scoresheets === true && x; }, 'scoresheets saved', 20000);
ok('8 public: scoresheets on, behind the same password', settingsOf(d).buzz.mode === 'password' && !!settingsOf(d).buzz.hash);

await flow('9. start');
/* ---------- 9. start ---------- */

await waitJs(`!!document.querySelector('#starttour')`, 'Start tournament');
await click('#starttour');
d = await until(async () => { const x = await detail(); return x.tournament.started && x; }, 'started');
ok('9 start: the Worker has it started', !!d.tournament.started && dialogs.some((x) => x.startsWith('Start the tournament?')));
await waitJs(`(document.querySelector('.stepstart') || {}).textContent.includes('Started')`, 'the step list says Started');
ok('9 start: the step list says Started', true);

await flow('10–11. rooms upload, a reader starts');
/* ---------- 10–11. rooms upload, a reader starts ---------- */

const gameFiles = (round, room, flip) => {
  const g = gameIn(round, room);
  const qbj = matchFor(round, g.a.team, g.b.team, flip);
  const base = `Round_${round}_${g.a.team}_${g.b.team}`.replace(/ /g, '_');
  return { g, qbj, base };
};
// A room turns its files in over its own upload route, as the reader's
// "Upload to qb-td" does; the answers are what the Worker said of each.
async function roomUpload(bucket, round, files) {
  const out = [];
  for (const f of files) {
    out.push((await call(`/b/${bucket.secret}/upload?round=${round}&name=${encodeURIComponent(path.basename(f.path))}`,
      { method: 'POST', body: readFileSync(f.path, 'utf8') })).body);
  }
  return out;
}

// room 3 reads round 1 in the browser: pre-game screen, then Start
{
  const b = roomBucket(2);
  const g = gameIn(1, 2);
  const net0 = netReqs.length;
  await goto(`${PAGES}/read.html?b=${b.secret}`);
  await waitJs(`document.querySelectorAll('#roundrows [data-round]').length > 0 && !document.querySelector('#schedmatch').hidden
    && document.querySelector('#starters').textContent.length > 0`, 'the reader\'s pre-game screen');
  ok('11 reader: round buttons, round 1 picked', await js(`[...document.querySelectorAll('#roundrows [data-round]')].some((x) => x.dataset.round === '1')`));
  ok('11 reader: the scheduled matchup', (await text('#mteama')) === g.a.team && (await text('#mteamb')) === g.b.team,
    [await text('#mteama'), await text('#mteamb')]);
  const st = await text('#starters');
  ok('11 reader: starters listed from the roster, both teams', st.includes(player(g.a.team, 0)) && st.includes(player(g.b.team, 0)), st.slice(0, 200));
  ok('11 reader: no roster error', !/roster/i.test(await text('#msg')), await text('#msg'));
  await click('#start');
  await waitJs(`document.body.classList.contains('reading') && document.querySelector('#modaq').children.length > 0`, 'MODAQ mounted');
  ok('11 reader: Start game opens MODAQ', true);
  // its first four answers come in one request (worker.js bucketLoad)
  const asked = netReqs.slice(net0).filter(([m, u]) => m === 'GET' && u.includes('/b/' + b.secret))
    .map(([, u]) => new URL(u).pathname.replace('/b/' + b.secret, '') || '/');
  ok('11 reader: one request for the room, schedule, roster and pool, then the packet',
    asked.filter((x) => x === '/load').length === 1 && !asked.some((x) => ['/', '/schedule', '/roster', '/tiebreakers'].includes(x))
    && asked.includes('/packet'), asked);
  d = await until(async () => { const x = await detail(); return (x.starts || []).some((s) => s.bucket_id === b.id && s.round === 1) && x; }, 'start recorded');
  ok('11 reader: the Worker records the room as started', true);
}

// the same start without the one-request load (an older Worker, or the
// request failing): the page asks for each part on its own, as before
{
  const b = roomBucket(3);
  const g = gameIn(1, 3);
  await S('Network.setBlockedURLs', { urls: ['*/load*'] });
  const net0 = netReqs.length;
  await goto(`${PAGES}/read.html?b=${b.secret}`);
  await waitJs(`document.querySelectorAll('#roundrows [data-round]').length > 0 && !document.querySelector('#schedmatch').hidden
    && document.querySelector('#starters').textContent.length > 0`, 'the pre-game screen without /load');
  await S('Network.setBlockedURLs', { urls: [] });
  ok('11 reader without /load: the scheduled matchup and starters still show',
    (await text('#mteama')) === g.a.team && (await text('#mteamb')) === g.b.team
    && (await text('#starters')).includes(player(g.a.team, 0)) && !/roster/i.test(await text('#msg')),
    [await text('#mteama'), await text('#mteamb'), await text('#msg')]);
  const asked = netReqs.slice(net0).filter(([m, u]) => m === 'GET' && u.includes('/b/' + b.secret))
    .map(([, u]) => new URL(u).pathname.replace('/b/' + b.secret, '') || '/');
  ok('11 reader without /load: each part fetched on its own', ['/', '/schedule', '/roster', '/tiebreakers'].every((x) => asked.includes(x)), asked);
}

// every room turns in round 1: a split pair, a reader upload with a protest, plain .qbj
let protestTeam = null;
for (let room = 0; room < 6; room++) {
  const b = roomBucket(room);
  const { g, qbj, base } = gameFiles(1, room, room % 2 === 1);
  let files;
  if (room === 0) {
    files = [{ path: writeFx(base + '.qbj', JSON.stringify(qbj)) }, { path: writeFx(base + '_Game.json', '{"cycles":[]}') }];
    played.push({ round: 1, bucket: b.id, qbj, filename: base + '.qbj' });
  } else if (room === 1) {
    protestTeam = g.b.team;
    files = [{ path: writeFx(base + '.qbtd.json', JSON.stringify({ qbj, game: { cycles: [] }, protests: [
      { kind: 'tu', q: 3, team: g.b.team, word: 12, given: 'treaty of utrecht', reason: 'The answer line accepts it',
        to: g.b.team, from: g.a.team, gain: 25, loss: 0, detail: { tu: 10, neg: 0, bonus: 15, oppTu: 0, oppBonus: 0 } }] })) }];
    played.push({ round: 1, bucket: b.id, qbj, filename: base + '.qbj' });
  } else {
    files = [{ path: writeFx(base + '.qbj', JSON.stringify(qbj)) }];
    played.push({ round: 1, bucket: b.id, qbj, filename: base + '.qbj' });
  }
  const rows = await roomUpload(b, 1, files);
  ok(`10 room upload: ${b.room_name}'s files are taken`,
    rows.length === files.length && rows.every((r) => r && !r.error), rows);
  d = await detail();
  const mine = d.files.filter((f) => f.bucket_id === b.id && f.round === 1);
  const kinds = mine.map((f) => f.kind).sort().join(',');
  ok(`10 room upload: ${b.room_name}'s files reach the Worker (${kinds})`,
    room === 0 ? kinds === 'game,qbj' : room === 1 ? kinds === 'combined' : kinds === 'qbj', mine);
  ok(`10 room upload: ${b.room_name}'s files parse`, mine.every((f) => !f.error), mine.map((f) => f.error));
}

await flow('12, 15. Live Hub: round 1, advance, set round');
/* ---------- 12, 15. Live Hub: round 1, advance, set round ---------- */

async function openHub() {
  await goto(`${PAGES}/index.html?a=${secret}`);
  await waitJs(`!!document.querySelector('.hubtab')`, 'the hub');
  if (!(await exists('.biground'))) await click('[data-view="live"]');
  await waitJs(`!!document.querySelector('.biground')`, 'the Live Hub');
}
await openHub();
ok(`12 live: Round 1 / ${schedRounds}`, (await text('.biground')).replace(/\s+/g, ' ').trim() === `Round 1 / ${schedRounds}`, await text('.biground'));
// a round robin's plain rows (.lrow), or a bracket schedule's rows under
// their headings (.brow: the room name leads its second line)
async function liveMarks() {
  return js(`[...document.querySelectorAll('.lrow, .brow')].map((r) => [r.querySelector('.lroom')
    ? r.querySelector('.lroom').textContent : r.querySelector('.broom').firstChild.textContent,
    r.querySelector('.lmark').textContent.trim()])`);
}
const liveHeads = () => js(`[...document.querySelectorAll('.bcols .bhead b')].map((b) => b.textContent)`);
async function expectLive(label, round) {
  const x = await detail();
  const startedSet = new Set((x.starts || []).filter((s) => s.round === round).map((s) => s.bucket_id));
  // two pools: rooms under their pool's heading, in pool order, room order within
  const bix = (room) => sched.brackets.findIndex((br) => br.key === gameIn(round, room).bracket);
  const want = sched.rooms.map((_, room) => room).sort((p, q2) => bix(p) - bix(q2) || p - q2).map((room) => {
    const b = roomBucket(room);
    const inFile = x.files.some((f) => f.bucket_id === b.id && f.round === round && (f.kind === 'qbj' || f.kind === 'combined') && !f.error);
    return [b.room_name, inFile ? '✓' : startedSet.has(b.id) ? '○' : '–'];
  });
  const got = await liveMarks();
  ok(`12 live: ${label}: one row per room, marks match the Worker`, JSON.stringify(got) === JSON.stringify(want), { got, want });
  const heads = await liveHeads();
  ok(`12 live: ${label}: a heading per pool`, JSON.stringify(heads) === JSON.stringify(['Pool A', 'Pool B']), heads);
  const k = sched.rooms.filter((_, room) => startedSet.has(roomBucket(room).id)).length;
  const railText = (await text('.railtoggle')).replace(/\s+/g, ' ');
  ok(`12 live: ${label}: auto-advance says ${k}/6 started`, railText.includes(`${k}/6 started`), railText);
}
await expectLive('round 1, all in', 1);
// Replace on a round whose games are in asks first (the same file again,
// so nothing after this changes)
{
  await click('[data-view="setup"]');
  await waitJs(`!!document.querySelector('[data-step="packets"]')`, 'the step list');
  await click('[data-step="packets"]');
  await waitJs(`!!document.querySelector('[data-pickround="1"]')`, 'the packets step');
  // the games read off round 1's packet: one per pair, MODAQ game files aside
  const pairs = new Set((await detail()).files.filter((f) => f.round === 1 && (f.kind === 'qbj' || f.kind === 'combined') && !f.error)
    .map((f) => { const sum = typeof f.summary === 'string' ? JSON.parse(f.summary) : f.summary; return sum ? sum.teams.slice().sort().join('\n') : f.id; })).size;
  // Cancel keeps the packet the games were read from
  let asked = dialogs.length;
  const before = (await detail()).rounds.find((r) => r.number === 1);
  dialogAccept = false;
  await clickPick('[data-pickround="1"]', [writeFx('Round 1 other.json', packets[1])]);
  await until(() => dialogs.length > asked, 'the Replace question');
  dialogAccept = true;
  await new Promise((res) => setTimeout(res, 500));
  const kept = (await detail()).rounds.find((r) => r.number === 1);
  ok('6 packets: Cancel on the Replace question keeps the packet',
    kept.packet_name === 'Round 1 revised.json' && kept.packet_r2_key === before.packet_r2_key
    && !(await exists('.slot.up')), kept);
  asked = dialogs.length;
  await clickPick('[data-pickround="1"]', [revised]);
  await waitJs(`document.querySelector('#msg').textContent === 'Round 1: Round 1 revised.json'`, 'the replacement uploaded');
  const msg = dialogs.slice(asked).find((x) => x.startsWith('Replace'));
  ok('6 packets: Replace on a round with games in asks first', pairs > 1 && msg === `Replace Round 1's packet with Round 1 revised.json? ${pairs} games already uploaded will use the new packet for their buzzpoints and categories.`,
    [pairs, dialogs.slice(asked)]);
  await openHub();
}
// a tournament made on the home page starts with auto-advance on
ok('12 live: auto-advance is on from creation', settingsOf(await detail()).autoAdvance === true
  && await js(`document.querySelector('#autoadv').checked`));
await click('#autoadv');
d = await until(async () => { const x = await detail(); return !settingsOf(x).autoAdvance && x; }, 'auto-advance off');
ok('12 live: switching auto-advance off persists', d.tournament.current_round === 1);
await waitJs(`!!document.querySelector('#autoadv') && !document.querySelector('#autoadv').checked`, 'switch shown off');
await click('#autoadv');
d = await until(async () => { const x = await detail(); return settingsOf(x).autoAdvance === true && x; }, 'auto-advance on');
ok('12 live: the auto-advance switch persists', d.tournament.current_round === 1);
await waitJs(`!!document.querySelector('#autoadv') && document.querySelector('#autoadv').checked`, 'switch shown on');
await click('#autoadv');
d = await until(async () => { const x = await detail(); return !settingsOf(x).autoAdvance && x; }, 'auto-advance off');
ok('12 live: and off again', true);

// two pools keep their own rounds: the button advances every pool
await waitJs(`!!document.querySelector('#advall')`, 'Advance');
ok('15 rounds: the button reads Release packet 2', (await text('#advall')).trim() === 'Release packet 2', await text('#advall'));
await releaseAnyway('#advall');
d = await until(async () => { const x = await detail(); return x.tournament.current_round === 2 && x; }, 'advanced');
await waitJs(`document.querySelector('.biground').textContent.includes('Round 2')`, 'hub on round 2');
ok('15 rounds: Advance moves the Worker and the hub to round 2', true);
await fill('#curround', '1', ['input']);
await click('#setround');
d = await until(async () => { const x = await detail(); return x.tournament.current_round === 1 && x; }, 'set to 1');
await waitJs(`document.querySelector('.biground').textContent.includes('Round 1')`, 'hub on round 1');
ok('15 rounds: Set round goes back', true);

await flow('18. the status notice');
/* ---------- 18. the status notice ---------- */

await waitJs(`!!document.querySelector('#curround')`, 'set round field');
await fill('#curround', '2', ['input']);
await click('#setround');
await waitJs(`document.querySelector('#msg').classList.contains('show') && document.querySelector('#msg').textContent === 'Round 2'`, 'a confirmation notice');
d = await until(async () => { const x = await detail(); return x.tournament.current_round === 2 && x; }, 'set to 2');
ok('18 notice: a confirmation shows', true);
await check('18 notice: and fades on its own', () => waitJs(`!document.querySelector('#msg').classList.contains('show')`, 'notice gone', 6000));

await flow("18b. the Live Hub's tiebreaker count follows the pool");
/* ---------- 18b. the Live Hub's tiebreaker count follows the pool ----------
   The hub refetches the pool only when the detail's tb_stamp moves; a
   change made elsewhere must still show on its next refresh. */
const hubRefresh = () => js(`document.dispatchEvent(new Event('visibilitychange')); true`);
const tbLine = () => js(`[...document.querySelectorAll('.muted')].map((x) => x.textContent).find((x) => /^Extras /.test(x)) || ''`);
await waitJs(`[...document.querySelectorAll('.muted')].some((x) => x.textContent === 'Extras 0/3 used')`, 'tiebreaker count');
ok('18b tiebreakers: the hub counts the pool', (await tbLine()) === 'Extras 0/3 used', await tbLine());
const late = await call(`${A}/tiebreakers?name=late.json`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ tossups: [{ question: 'Late tiebreaker text.', answer: 'Congress of Vienna' }] }) });
ok('18b tiebreakers: a question added from elsewhere', late.status === 200 && late.body.tossups === 3, late.body);
await hubRefresh();
await check('18b tiebreakers: the hub shows it on its next refresh', () =>
  waitJs(`[...document.querySelectorAll('.muted')].some((x) => x.textContent === 'Extras 0/4 used')`, 'count 0/4', 10000));
await call(`${A}/tiebreakers?id=TU3`, { method: 'DELETE' });
await hubRefresh();
await check('18b tiebreakers: and drops it when it is removed', () =>
  waitJs(`[...document.querySelectorAll('.muted')].some((x) => x.textContent === 'Extras 0/3 used')`, 'count 0/3', 10000));

await flow('12–14. round 2: started, missing, the wrong room, Add a game');
/* ---------- 12–14. round 2: started, missing, the wrong room, Add a game ---------- */

const r2 = [0, 1, 2, 3, 4, 5].map((room) => gameFiles(2, room, room % 2 === 0));
await call(`/b/${roomBucket(1).secret}/start?round=2`, { method: 'POST' });
{
  const f = r2[0];
  await roomUpload(roomBucket(0), 2, [{ path: writeFx(f.base + '.qbj', JSON.stringify(f.qbj)) }]);
  played.push({ round: 2, bucket: roomBucket(0).id, qbj: f.qbj, filename: f.base + '.qbj' });
}
await openHub();
await expectLive('round 2, one in, one started, four not started', 2);

// room 4 turns in its own game and room 3's
{
  const b4 = roomBucket(4);
  const f3 = r2[3];
  const f4 = r2[4];
  await roomUpload(b4, 2, [{ path: writeFx(f4.base + '.qbj', JSON.stringify(f4.qbj)) },
    { path: writeFx(f3.base + '.qbj', JSON.stringify(f3.qbj)) }]);
  played.push({ round: 2, bucket: b4.id, qbj: f4.qbj, filename: f4.base + '.qbj' });
  played.push({ round: 2, bucket: roomBucket(3).id, qbj: f3.qbj, filename: f3.base + '.qbj' });
}
await openHub();
const b3 = roomBucket(3), b4 = roomBucket(4), b5 = roomBucket(5);
const cellText = (bid, n) => js(`(document.querySelector('[data-cell="${bid}:${n}"]') || document.querySelector('.ugrid')).textContent.trim()`);
ok('13 uploads: the room with two games shows its check with a 2 beside it', (await cellText(b4.id, 2)) === '✓2'
  && await js(`!!document.querySelector('[data-cell="${b4.id}:2"] sup.ucount')`), await cellText(b4.id, 2));
ok('13 uploads: the two games are different, so the 2 is a warning',
  await js(`document.querySelector('[data-cell="${b4.id}:2"]').classList.contains('warn')`));
ok('13 uploads: the room whose game went elsewhere shows –', (await cellText(b3.id, 2)) === '–', await cellText(b3.id, 2));
await click(`[data-cell="${b4.id}:2"]`);
await waitJs(`document.querySelectorAll('.cellpanel .pfile').length === 2`, 'the cell\'s files');
ok('13 uploads: each file has its own room picker', (await js(`document.querySelectorAll('.cellpanel select[data-movefile]').length`)) === 2);
ok('13 uploads: the misplaced game says where it was scheduled',
  (await text('.cellpanel')).includes(`Scheduled in ${b3.room_name}.`), await text('.cellpanel'));
ok('13 uploads: the cell\'s panel floats after the grid, not in a row of it',
  await js(`!!document.querySelector('.ugridbox > .tablewrap:has(table.ugrid) + #cellpop.cellpop.cellpanel') && !document.querySelector('.ugrid .cellpanel')`));
d = await detail();
const stray = d.files.find((f) => f.bucket_id === b4.id && f.round === 2 && f.filename.startsWith(r2[3].base));
await fill(`select[data-movefile="${stray.id}"]`, String(b3.id), ['change']);
d = await until(async () => { const x = await detail(); return x.files.find((f) => f.id === stray.id).bucket_id === b3.id && x; }, 'file moved');
ok('13 uploads: moving it through its picker reaches the Worker', true);
await waitJs(`document.querySelector('[data-cell="${b3.id}:2"]').textContent.trim() === '✓'
  && document.querySelector('[data-cell="${b4.id}:2"]').textContent.trim() === '✓'`, 'grid updated');
ok('13 uploads: the grid follows (✓ in both rooms)', true);
// the tournament moves on to round 3 while room 2 is still playing round 2:
// its round 2 cell stays Started, and a room that never started is Missing
{
  const b1 = roomBucket(1);
  const b2 = roomBucket(2);
  await call(A, { method: 'POST', json: { current_round: 3 } });
  await openHub();
  await waitJs(`document.querySelector('.biground').textContent.includes('Round 3')`, 'hub on round 3');
  const title = (bid) => js(`document.querySelector('[data-cell="${bid}:2"]').title`);
  ok('13 uploads: a past round a room started but has not turned in reads Started, not Missing',
    (await cellText(b1.id, 2)) === '○' && (await title(b1.id)).endsWith('Started, not uploaded'), [await cellText(b1.id, 2), await title(b1.id)]);
  ok('13 uploads: a past round a room never started reads Missing',
    (await cellText(b2.id, 2)) === '–' && (await title(b2.id)).endsWith(': Missing'), [await cellText(b2.id, 2), await title(b2.id)]);
  await call(A, { method: 'POST', json: { current_round: 2 } });
  await openHub();
  await waitJs(`document.querySelector('.biground').textContent.includes('Round 2')`, 'hub back on round 2');
}

// a match file that says round 1, for the Round field's checks below
const saysRound1 = writeFx('Round_1_elsewhere.qbj', JSON.stringify({ ...r2[5].qbj, _round: 1 }));
const addWarn = async () => (await text('#addwarn')).replace(/\s+/g, ' ').trim();
// Add a game from an empty grid cell keeps that cell's round, and a file
// that says another is pointed out
{
  const b2 = roomBucket(2);
  await click(`[data-cell="${b2.id}:2"]`);
  await waitJs(`!document.querySelector('#addpanel').hidden`, 'the Add a game panel, from a cell');
  await setFiles('#addfile', [saysRound1]);
  await waitJs(`!!document.querySelector('#addwarn')`, 'the round warning');
  ok('14 add a game: from a grid cell, Round stays the cell\'s and the file\'s round is pointed out',
    await js(`document.querySelector('#addround').value`) === '2'
    && await addWarn() === 'The match file says round 1. It will be counted as round 2.', await addWarn());
  await click('#addcancel');
}
// Add a game: room 6, round 2, the match file and its MODAQ game file
await click('#addtoggle');
await waitJs(`!document.querySelector('#addpanel').hidden`, 'the Add a game panel');
{
  const f = r2[5];
  await fill('#addroom', String(b5.id), ['change']);
  await setFiles('#addfile', [saysRound1]);
  await waitJs(`document.querySelector('#addround').value === '1'`, 'Round filled in from the file');
  ok('14 add a game: Round fills in with the round the match file says', !(await exists('#addwarn')));
  await fill('#addround', '2', ['input']);
  await waitJs(`!!document.querySelector('#addwarn')`, 'the round warning');
  ok('14 add a game: another round picked is pointed out',
    await addWarn() === 'The match file says round 1. It will be counted as round 2.', await addWarn());
  // picked again: the round typed in stays
  await setFiles('#addfile', [writeFx('Round_1_again.qbj', JSON.stringify({ ...f.qbj, _round: 1 }))]);
  await waitJs(`document.querySelector('#addlist').textContent.includes('Round_1_again.qbj') && !!document.querySelector('#addwarn')`, 'the new pick listed');
  ok('14 add a game: a round typed in stays when files are picked again', await js(`document.querySelector('#addround').value`) === '2');
  await setFiles('#addfile', [writeFx(f.base + '_Game.json', '{"cycles":[]}'), writeFx(f.base + '.qbj', JSON.stringify(f.qbj))]);
  await waitJs(`document.querySelectorAll('#addlist .addfile').length === 2`, 'the picked files listed');
  ok('14 add a game: both files are labelled', (await text('#addlist')).includes('Match file') && (await text('#addlist')).includes('MODAQ game file'));
  await waitJs(`!document.querySelector('#addwarn')`, 'the warning gone');
  await click('#addgame');
  d = await until(async () => { const x = await detail(); return x.files.filter((y) => y.bucket_id === b5.id && y.round === 2).length === 2 && x; }, 'both added');
  const kinds = d.files.filter((y) => y.bucket_id === b5.id && y.round === 2).map((y) => y.kind).sort().join(',');
  ok('14 add a game: both files land in that room and round', kinds === 'game,qbj', kinds);
  played.push({ round: 2, bucket: b5.id, qbj: f.qbj, filename: f.base + '.qbj' });
}
await waitJs(`document.querySelectorAll('.cellpanel .pfile').length === 2`, 'the new cell open');
{
  // the MODAQ game file added with its match file shows beside it, not as an older upload
  const game = d.files.find((y) => y.bucket_id === b5.id && y.round === 2 && y.kind === 'game');
  ok('13 uploads: the game file added with its match file shows beside it, with nothing behind Show previous uploads',
    (await exists(`[data-delfile="${game.id}"]`)) && !(await exists('.cellpanel [data-prevuploads]')));
  await click(`[data-delfile="${game.id}"]`);
  d = await until(async () => { const x = await detail(); return !x.files.some((y) => y.id === game.id) && x; }, 'file deleted');
  ok('13 uploads: Delete (confirmed) removes the file', dialogs.some((x) => x.startsWith('Delete this file')));
}

await flow('18. an error notice stays');
/* ---------- 18. an error notice stays ---------- */

await click('#addtoggle');
await waitJs(`!document.querySelector('#addpanel').hidden`, 'the panel again');
await click('#addgame');
await waitJs(`document.querySelector('#msg').classList.contains('bad') && document.querySelector('#msg').classList.contains('show')`, 'an error notice');
await new Promise((r) => setTimeout(r, 5500));
ok('18 notice: an error is still up after 5 seconds', await js(`document.querySelector('#msg').classList.contains('show')`));
await click('#msg');
ok('18 notice: and a click dismisses it', !(await js(`document.querySelector('#msg').classList.contains('show')`)));
await click('#addcancel');

await flow('16. protests');
/* ---------- 16. protests ---------- */

await openHub();
await waitJs(`!!document.querySelector('.pcompact')`, 'the open protest in the rail');
ok('16 protests: the rail shows the open protest', (await text('.pcompact')).includes('R1') && (await text('.pcompact')).includes(protestTeam),
  await text('.pcompact'));
ok('16 protests: with the note', (await text('.liverail')).includes('For your records only. The moderator should fix the game in MODAQ and re-export.'));
const pkey = await js(`document.querySelector('.pcompact [data-rule]').dataset.rule`);
await fill(`#protdrawer [data-rnote="${pkey}"]`, 'Checked against the answer line', ['change']);
d = await until(async () => { const x = await detail(); const r = JSON.parse(x.tournament.rulings || '{}')[pkey]; return r && r.note && x; }, 'note saved');
ok('16 protests: a ruling note persists', JSON.parse(d.tournament.rulings)[pkey].r === 'open');
await waitJs(`!!document.querySelector('.pcompact [data-rule]')`, 'rail select');
await fill('.pcompact [data-rule]', 'denied', ['change']);
d = await until(async () => { const x = await detail(); const r = JSON.parse(x.tournament.rulings || '{}')[pkey]; return r && r.r === 'denied' && x; }, 'ruling saved');
ok('16 protests: the rail\'s ruling persists with its note', JSON.parse(d.tournament.rulings)[pkey].note === 'Checked against the answer line');
await waitJs(`document.querySelector('.liverail').textContent.includes('Nothing open')`, 'nothing open');
ok('16 protests: then nothing is open', true);

await flow('17. stats + exports');
/* ---------- 17. stats + exports ---------- */

d = await detail();
const good = d.files.filter((f) => (f.kind === 'qbj' || f.kind === 'combined') && !f.error);
const parsed = played.map((p) => parseMatch(JSON.parse(JSON.stringify(p.qbj)), { filename: p.filename }));
const deduped = dedupeMatches(parsed);
const expectAgg = aggregate(deduped, rosterTeams);
// Show stats: the table under the grid, opened if it's closed, and filled
async function showStats(what = 'stats') {
  if (await js(`document.querySelector('#statsec').hidden`)) await click('#showstats');
  await waitJs(`(() => { const o = document.querySelector('#statsout');
    return !document.querySelector('#statsec').hidden && !!o.querySelector('table') && !document.querySelector('#dlmenu').disabled; })()`, what, 30000);
}
ok('17 stats: every download is on with no stats shown', await js(`['dlmenu', 'dlyft4', 'dlyft3', 'dlreport', 'dlreportfiles', 'dlzip', 'rebuild'].every((id) => !document.getElementById(id).disabled)`));
await showStats('stats shown');
ok('17 stats: Show stats renders the stats', (await text('#statsnote')) === `${good.length} games in these stats`, await text('#statsnote'));
ok('17 stats: the table shows no errors', !(await exists('#statsout .bad')), await js(`[...document.querySelectorAll('#statsout .bad')].map((x) => x.textContent).join(' | ')`));
ok('17 stats: every download is on after', await js(`['dlmenu', 'dlyft4', 'dlyft3', 'dlreport', 'dlreportfiles', 'dlzip', 'rebuild'].every((id) => !document.getElementById(id).disabled)`));
const menu = async (id) => {
  await click('#dlmenu');
  await waitJs(`!document.querySelector('#dlpanel').hidden`, 'the menu');
  const f = await download('#' + id);
  await waitJs(`document.querySelector('#dlpanel').hidden`, 'the menu closing after ' + id);
  return f;
};
{
  const f = await menu('dlyft4');
  const y = JSON.parse(f.bytes.toString('utf8'));
  const t = y.objects[0];
  const games = t.phases.flatMap((p) => p.rounds.flatMap((r) => r.matches)).length;
  console.log('     .yft stages:', t.phases.map((p) => `${p.name} (${p.pools.map((x) => x.name + (x.YfData.hasCarryover ? '*' : '')).join(', ')})`).join(' / '));
  ok('17 exports: YellowFruit 4 .yft parses, 12 teams, every game', f.name === slug + '-yf4.yft'
    && t.registrations.flatMap((r) => r.teams).length === 12 && games === deduped.length,
  { name: f.name, teams: t.registrations.length, games, want: deduped.length });
}
{
  const f = await menu('dlyft3');
  const lines = f.bytes.toString('utf8').split('\n').map((l) => JSON.parse(l));
  ok('17 exports: YellowFruit 3 .yft parses, 12 teams, every game', f.name === slug + '-yf3.yft'
    && lines.length === 6 && lines[4].length === 12 && lines[5].length === deduped.length,
  { name: f.name, teams: lines[4].length, games: lines[5].length });
}
{
  const f = await menu('dlreport');
  const names = (await readZip(new Uint8Array(f.bytes))).map((e) => e.name);
  ok('17 exports: the HTML report zip has the six named pages', f.name === slug + '-report.zip'
    && ['standings', 'individuals', 'games', 'teamdetail', 'playerdetail', 'rounds'].every((p) => names.includes(`${slug}_${p}.html`)), names);
}
{
  // the same six pages as separate files, each the zip's own
  const zipped = await readZip(new Uint8Array((await menu('dlreport')).bytes));
  const before = new Set(downloads.keys());
  await click('#dlmenu');
  await waitJs(`!document.querySelector('#dlpanel').hidden`, 'the menu');
  await click('#dlreportfiles');
  const got = await until(() => {
    const fresh = [...downloads.keys()].filter((g) => !before.has(g));
    return fresh.length === 6 && fresh.every((g) => downloads.get(g).done) && fresh;
  }, 'six report files', 20000);
  const files = got.map((g) => ({ name: downloads.get(g).name, text: readFileSync(path.join(dl, g), 'utf8') }));
  for (const f of [...files].sort((x, y) => x.name.localeCompare(y.name))) cap('dl', flowId() + '-six-' + f.name, f.text);
  ok('17 exports: the HTML report as six separate files, the same pages as the zip',
    files.every((f) => zipped.some((z) => z.name === f.name && new TextDecoder().decode(z.data) === f.text))
      && new Set(files.map((f) => f.name)).size === 6, files.map((f) => f.name));
}
{
  const f = await menu('dlzip');
  const entries = await readZip(new Uint8Array(f.bytes));
  const names = entries.map((e) => e.name);
  // a reader upload goes in under MODAQ's own names (engine/modaqfile.js):
  // its teams in the order its QBJ lists them; a .qbj added by hand keeps its name
  const teamsOf = (g) => { try { return JSON.parse(g.summary).teams; } catch (e) { return null; } };
  const modaqName = (g, ext) => `round-${g.round}/Round_${g.round}_${teamsOf(g).join('_')}${ext}`;
  const wantQbj = good.map((g) => (g.kind === 'combined' ? modaqName(g, '.qbj') : `round-${g.round}/${g.filename}`));
  const wantGame = d.files.filter((g) => g.kind === 'combined').map((g) => modaqName(g, '_Game.json'))
    .concat(d.files.filter((g) => g.kind === 'game').map((g) => `round-${g.round}/${g.filename}`));
  ok('17 exports: the QBJ bundle has every game as a .qbj', wantQbj.every((n) => names.includes(n)), { names, wantQbj });
  ok('17 exports: one .qbj per game the stats count', names.filter((n) => /^round-\d+\/.*\.qbj$/.test(n)).length === deduped.length,
    { names, games: deduped.length });
  ok('17 exports: and every MODAQ game file, split out', wantGame.length >= 2 && wantGame.every((n) => names.includes(n)), { names, wantGame });
  ok('17 exports: no combined .qbtd.json in it', !names.some((n) => /\.qbtd\.json$/i.test(n)), names);
  ok('17 exports: everything in round folders, plus the roster', names.every((n) => /^round-\d+\//.test(n) || n === 'roster.qbj'), names);
  const pq = entries.find((e) => e.name === wantQbj[0]);
  ok('17 exports: a bundled .qbj is a match file', !!parseMatch(JSON.parse(new TextDecoder().decode(pq.data)), { filename: wantQbj[0] }));
}
await click('#dlmenu');
await waitJs(`!document.querySelector('#dlpanel').hidden`, 'the menu');
await click('#rebuild');
await waitJs(`/Stats data rebuilt \\(${good.length} games\\)/.test(document.querySelector('#msg').textContent)`, 'rebuild done', 20000);
ok('17 exports: Rebuild player page posts every game', true);
await tick();
{
  // the tick returns before its rebuild finishes: wait for the rounds to show
  const st = await until(async () => { const b = (await call('/pub/' + slug)).body; return b && b.rounds && Object.keys(b.rounds).length && b; }, 'public rounds rebuilt');
  const q2 = Object.entries(st.rounds || {}).map(([n, v]) => n + '@' + v).join(',');
  const shards = (await call(`/pub/${slug}/rounds?n=${q2}`)).body.rounds;
  const n = shards.reduce((k, s) => k + s.entries.length, 0);
  ok('17 exports: after the cron tick the public data carries every game', n === good.length && Object.keys(st.rounds).sort().join() === '1,2',
    { n, want: good.length, rounds: Object.keys(st.rounds) });
}

if (CAPTURE) {
  await openHub();
  await capPanes('17', secret);
}
await flow('19–24. the public page');
/* ---------- 19–24. the public page ---------- */

const pubUrl = `${PAGES}/t.html?t=${slug}`;
await goto(pubUrl);
await waitJs(`!!document.querySelector('.nowgrid')`, 'the public Now view', 20000);
const st = (await call('/pub/' + slug)).body;
{
  const h = await js(`[...document.querySelectorAll('.nowhead')].map((x) => [x.querySelector('h3').textContent, x.querySelector('.nowtag').textContent])`);
  ok('19 public: Now opens on the live round, then the next', JSON.stringify(h)
    === JSON.stringify([[`Round ${st.current_round}`, 'Live now'], [`Round ${st.current_round + 1}`, 'Up next']]), h);
}
const shownGames = () => js(`[...document.querySelectorAll('.nowblock')[0].querySelectorAll('.gg')].map((g) => ({
  room: (g.querySelector('.groom') || {}).textContent,
  lines: [...g.querySelectorAll('.gl')].map((l) => ({ t: l.querySelector('.t').textContent, s: l.querySelector('.s') ? Number(l.querySelector('.s').textContent) : null, won: l.classList.contains('won') })) }))`);
{
  const games = await shownGames();
  const want = deduped.filter((m) => m.round === 2);
  let right = games.length === 6;
  for (const g of games) {
    const m = want.find((x) => x.teams.map((t) => t.name).sort().join() === g.lines.map((l) => l.t).sort().join());
    if (!m) { if (g.lines.some((l) => l.s !== null || l.won)) right = false; continue; }
    for (const l of g.lines) {
      const t = m.teams.find((x) => x.name === l.t);
      const o = m.teams.find((x) => x.name !== l.t);
      if (l.s !== t.points || l.won !== (t.points > o.points)) right = false;
    }
  }
  ok('19 public: live-round scores match the games, winners marked', right && games.filter((g) => g.lines.some((l) => l.won)).length === want.length,
    { games, want: want.map((m) => m.teams.map((t) => t.name + ' ' + t.points)) });
}
ok('19 public: Up next lists the next round\'s games',
  (await js(`document.querySelectorAll('.nowblock')[1].querySelectorAll('.gg').length`)) === sched.phases.flatMap((p) => p.rounds).find((r) => r.round === 3).games.length);
await click('[data-pool="Pool A"]');
await waitJs(`document.querySelector('[data-pool="Pool A"]').classList.contains('on')`, 'Pool A chip on');
ok('19 public: the Pool A chip leaves only Pool A\'s games', await js(`(() => {
  const a = ${q(sched.pools.A)};
  const gs = [...document.querySelectorAll('.gg')];
  return gs.length > 0 && gs.every((g) => [...g.querySelectorAll('.gl .t')].every((t) => a.includes(t.textContent)));
})()`));
await click('[data-pool=""]');
await click('[data-schedview="all"]');
await waitJs(`!!document.querySelector('table.sched')`, 'the All rounds grid');
{
  const want = sched.phases.flatMap((p) => p.rounds.flatMap((r) => r.games)).length;
  const got = await js(`document.querySelectorAll('table.sched td.la:not(.bye) > .gl').length`);
  ok('20 public: All rounds lists every scheduled game', got === want, { got, want });
}
await reload();
await waitJs(`!!document.querySelector('[data-schedview="all"].on')`, 'All rounds kept after reload');
ok('20 public: the view choice survives a reload', true);

await click('#tab-stats');
await waitJs(`!!document.querySelector('iframe.report')`, 'the classic report');
ok('21 stats: Classic is the default', await js(`document.querySelector('[data-layout="classic"]').classList.contains('on')`));
await check('21 stats: the classic report renders its standings', () => waitJs(`(() => { const f = document.querySelector('iframe.report');
  return (f.srcdoc || '').includes('Team Standings'); })()`, 'report content'));
// sandboxed, the report runs in an origin of its own (the page can't
// reach into it, nor it into the page), and still sizes itself by message
await check('21 stats: the classic report is sandboxed and still sized to its content', () => waitJs(`(() => {
  const f = document.querySelector('iframe.report');
  const s = (f.getAttribute('sandbox') || '').split(' ');
  return s.includes('allow-scripts') && !s.includes('allow-same-origin') && f.contentDocument === null
    && parseInt(f.style.height, 10) > 400; })()`, 'a sandboxed, sized report'));
await click('[data-layout="new"]');
await waitJs(`document.querySelectorAll('table.nstats').length > 0`, 'the New layout');
{
  const rows = await js(`[...document.querySelectorAll('table.nstats tr')].slice(0).filter((r) => r.querySelector('td.name'))
    .map((r) => { const c = [...r.querySelectorAll('td')];
      // the name cell also carries the rank a phone shows in place of the rank column (span.nrk)
      const rank = c[1].querySelector('.nrk');
      return [c[1].textContent.slice(rank ? rank.textContent.length : 0), Number(c[2].textContent), Number(c[3].textContent)]; })`);
  const want = expectAgg.teams.map((t) => [t.name, t.w, t.l]);
  const sort = (x) => JSON.stringify([...x].sort((a, b) => a[0].localeCompare(b[0])));
  ok('21 stats: New standings W/L match the games, per pool', sort(rows) === sort(want)
    && (await js(`document.querySelectorAll('.poolhead').length`)) === 2, { rows, want });
}
await reload();
await click('#tab-stats');
await waitJs(`document.querySelectorAll('table.nstats').length > 0`, 'New kept after reload');
ok('21 stats: the layout choice survives a reload', await js(`document.querySelector('[data-layout="new"]').classList.contains('on')`));

const expectPowers = expectAgg.players.some((p) => (p.counts[15] || 0) > 0);
await click('#tab-cats');
await waitJs(`!document.querySelector('#tab-cats').hidden && document.querySelector('#out table')`, 'categories');
{
  const heads = await js(`[...document.querySelector('#out table').querySelectorAll('th')].map((t) => t.textContent)`);
  ok('22 categories: the table renders, the 15 column only when there are powers', heads.includes('15') === expectPowers && heads.includes('10'),
    { heads, expectPowers });
}

await click('#tab-buzz');
await waitJs(`!!document.querySelector('#buzzpw')`, 'the buzzpoints password');
await fill('#buzzpw', 'hunter2', ['input']);
await click('#buzzgo');
await waitJs(`document.querySelectorAll('details.qd').length > 0`, 'buzzpoints for round 1', 20000);
{
  const entries = played.filter((p) => p.round === 1).map((p) => ({ round: 1, room: '', qbj: p.qbj }));
  const want = roundTossupBuzzes(entries, 1).map((t) => ({ tossup: t.tossup,
    gets: t.buzzes.filter((b) => b.value > 0).length, negs: t.buzzes.filter((b) => b.value < 0).length }));
  const got = await js(`[...document.querySelectorAll('details.qd')].filter((x) => /^T\\d+$/.test(x.querySelector('.roundcell').textContent.trim()))
    .map((x) => ({ tossup: Number(x.querySelector('.roundcell').textContent.trim().slice(1)),
      gets: x.querySelectorAll('.bdot.get, .bdot.pow').length, negs: x.querySelectorAll('.bdot.neg').length }))`);
  const same = want.every((w) => { const g = got.find((x) => x.tossup === w.tossup); return g && g.gets === w.gets && g.negs === w.negs; });
  ok('23 buzzpoints: a track per tossup, get and neg dots match the games', same && want.length > 0, { got: got.slice(0, 5), want: want.slice(0, 5) });
}

await phone();
await reload();
await waitJs(`!!document.querySelector('.tab')`, 'the public page on a phone');
ok('24 phone: no tab wraps or overflows', await js(`[...document.querySelectorAll('.tab')].filter((t) => !t.hidden).every((t) => {
  const lh = parseFloat(getComputedStyle(t).lineHeight) || 24;
  return t.scrollWidth <= t.clientWidth + 1 && t.getBoundingClientRect().height < lh * 1.9 + 16; })`));
await click('#tab-cats');
await waitJs(`!!document.querySelector('#out table')`, 'categories on a phone');
ok('22 categories (phone): the chips are one swipeable row', await js(`(() => { const c = document.querySelector('#out .chips');
  const chips = [...c.querySelectorAll('.chip')]; const tops = new Set(chips.map((x) => Math.round(x.getBoundingClientRect().top)));
  return getComputedStyle(c).flexWrap === 'nowrap' && tops.size === 1 && c.scrollWidth > c.clientWidth; })()`));
ok('22 categories (phone): the team rides under the player', await js(`(() => {
  const sub = document.querySelector('#out .subteam'); const col = document.querySelector('#out td.teamcol');
  return !!sub && getComputedStyle(sub).display === 'block' && sub.textContent.length > 0 && (!col || getComputedStyle(col).display === 'none'); })()`));
await click('#tab-buzz');
await waitJs(`document.querySelectorAll('details.qd .btrack').length > 0`, 'buzz tracks on a phone', 20000);
ok('23 buzzpoints (phone): the tracks run full width', await js(`(() => { const t = document.querySelector('details.qd .btrack');
  return t.getBoundingClientRect().width > window.innerWidth * 0.6; })()`));
await click('#tab-schedule');
await waitJs(`!!document.querySelector('.schedviews')`, 'schedule on a phone');
ok('24 phone: the schedule view has no sideways page scroll', await js(`document.documentElement.scrollWidth <= window.innerWidth + 1`));
await desktop();

await flow('5b. the schedule editor at scale');
/* ---------- 5b. the schedule editor at scale ---------- */

// 48 teams in 4 pools of 12, 24 rooms, 11 prelim rounds + 6 rounds of
// finish-position pools (double round robin): bigger than the format
// picker goes, built from the engine's own round robins
{
  d1exec("UPDATE tournaments SET creator_ip = 'earlier-run'");
  const big = (await call('/api/tournaments', { method: 'POST', json: { name: 'UI E2E Big', slug: 'ui-big-' + Math.random().toString(36).slice(2, 7) } })).body;
  const BA = '/a/' + big.admin_secret;
  const teams = Array.from({ length: 48 }, (_, i) => 'Team ' + String(i + 1).padStart(2, '0'));
  await call(BA + '/roster?name=roster.qbj', { method: 'POST', body: JSON.stringify(buildRosterQbj('UI E2E Big', teams.map((n) => ({ name: n, players: [n + ' P1'] })))) });
  const pools = { A: [], B: [], C: [], D: [] };
  teams.forEach((t, i) => { const row = Math.floor(i / 4), col = i % 4; pools['ABCD'[row % 2 ? 3 - col : col]].push(t); });
  const pre = { name: 'Prelims', rounds: roundRobinRounds(12).map((rd, r) => ({ round: r + 1, byes: [],
    games: Object.values(pools).flatMap((m, p) => rd.pairs.map(([x, y], gi) => ({ room: p * 6 + gi, a: { team: m[x] }, b: { team: m[y] } }))) })) };
  const rr4 = roundRobinRounds(4);
  const play = { name: 'Playoffs', meet: 2, rounds: [...rr4, ...rr4].map((rd, r) => ({ round: 12 + r, byes: [],
    games: Array.from({ length: 12 }, (_, i) => i + 1).flatMap((pos) => rd.pairs.map(([x, y], gi) => ({ room: (pos - 1) * 2 + gi, a: { label: 'ABCD'[x] + pos }, b: { label: 'ABCD'[y] + pos } }))) })) };
  const bigSched = { v: 1, rooms: Array.from({ length: 24 }, (_, i) => ({ name: 'Room ' + (i + 1), bucket: null })), phases: [pre, play], pools, updated: 0 };
  tagBrackets(bigSched);
  ok('5b scale: a 48-team schedule saves', (await call(BA + '/schedule', { method: 'POST', json: bigSched })).status === 200);
  await goto(`${PAGES}/index.html?a=${big.admin_secret}`);
  await waitJs(`!!document.querySelector('[data-step="sched"]')`, 'big: steps');
  await click('[data-step="sched"]');
  await waitJs(`document.querySelectorAll('.sgcell').length > 0`, 'big: the grid');
  ok('5b scale: every room column in both phases', JSON.stringify(await js(`[...document.querySelectorAll('.sggrid')].map((g) => g.querySelectorAll('.sgroom:not(.sgroom-byes)').length)`)) === '[24,24]');
  ok('5b scale: all 17 rounds and 408 games', (await js(`document.querySelectorAll('.sgrnd').length`)) === 17 && (await js(`document.querySelectorAll('.sgcell:not(.empty)').length`)) === 408);
  ok('5b scale: 16 bracket lanes, and the double round robin is not flagged', (await js(`document.querySelectorAll('.sglane:not(.sglane-byes)').length`)) === 16
    && await noProblems());
  ok('5b scale: the grid scrolls inside its own box', await js(`(() => { const b = document.querySelector('#sgscroll'); return b.scrollWidth > b.clientWidth && b.scrollHeight > b.clientHeight; })()`));
  await js(`[...document.querySelectorAll('.sgchips .chip')].find((c) => c.textContent.trim() === 'Pool C').click(); true`);
  await waitJs(`document.querySelectorAll('.sggrid').length === 1 && document.querySelectorAll('.sgroom:not(.sgroom-byes)').length === 6`, 'big: Pool C only');
  ok('5b scale: a pool chip narrows the grid to that pool\'s six rooms', true);
  const t0 = Date.now();
  await dragOnto(`document.querySelectorAll('.sgslot[data-ref]')[0]`, `document.querySelectorAll('.sgslot[data-ref]')[3]`);
  await waitJs(`/1 unsaved change/.test(document.querySelector('.sgbar').textContent)`, 'big: a drag');
  ok('5b scale: a drag redraws quickly', Date.now() - t0 < 1500, Date.now() - t0);
  await click('#scheddiscard');
  await waitJs(`/Saved/.test(document.querySelector('.sgbar').textContent)`, 'big: discarded');
}

await flow('12b. brackets that keep their own rounds');
/* ---------- 12b. brackets that keep their own rounds ---------- */

// Two pools, set up through the Worker: Pool A a round ahead of Pool B, a
// Pool A room that started round 3 without its round 2 game, and a Pool B
// room that uploaded a round 3 game early. Then a round robin, which must
// look exactly as it always has.
async function bracketDay(name, format) {
  d1exec("UPDATE tournaments SET creator_ip = 'earlier-run'");
  const t = (await call('/api/tournaments', { method: 'POST', json: { name, slug: 'ui-bk-' + Math.random().toString(36).slice(2, 7) } })).body;
  const TA = '/a/' + t.admin_secret;
  const rooms = [];
  for (let i = 0; i < 6; i++) rooms.push((await call(TA + '/buckets', { method: 'POST', json: { room_name: 'Hall ' + (i + 1) } })).body);
  await call(TA + '/roster?name=roster.qbj', { method: 'POST',
    body: JSON.stringify(buildRosterQbj(name, TEAMS.map((n) => ({ name: n, players: [player(n, 0)] })))) });
  const s2 = buildSchedule(format, TEAMS, rooms.map((r) => ({ name: r.room_name, bucket: r.id })));
  await call(TA + '/schedule', { method: 'POST', json: s2 });
  const last = Math.max(...s2.phases.flatMap((p) => p.rounds.map((r) => r.round)));
  for (let n = 1; n <= last; n++) {
    await call(`${TA}/packet?round=${n}&name=P${n}.json`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: packetFor(n) });
  }
  await call(TA, { method: 'POST', json: { settings: { gameFormat: 'acf', autoAdvance: true } } });
  await call(TA + '/start', { method: 'POST' });
  const games = (n, key) => s2.phases.flatMap((p) => p.rounds).find((r) => r.round === n).games.filter((g) => g.a && g.b && (!key || g.bracket === key));
  const room = (g) => rooms[g.room];
  const start = (g, n) => call(`/b/${room(g).secret}/start?round=${n}`, { method: 'POST' });
  const upload = (g, n) => call(`/b/${room(g).secret}/upload?round=${n}&name=${encodeURIComponent(`Round_${n}_${g.a.team}.qbj`)}`,
    { method: 'POST', body: JSON.stringify(matchFor(n, g.a.team, g.b.team, g.room % 2 === 1)) });
  return { t, TA, rooms, s2, last, games, room, start, upload, detail: async () => (await call(TA)).body };
}
async function openHubOf(adminSecret) {
  await goto(`${PAGES}/index.html?a=${adminSecret}`);
  await waitJs(`!!document.querySelector('.hubtab')`, 'the hub');
  if (!(await exists('.biground'))) await click('[data-view="live"]');
  await waitJs(`!!document.querySelector('.biground')`, 'the Live Hub');
}
{
  const P = await bracketDay('UI E2E Pools', 'pools2');
  for (const g of P.games(1)) { await P.start(g, 1); await P.upload(g, 1); }
  for (const g of P.games(2, 'A')) await P.start(g, 2);
  for (const g of P.games(2, 'A').slice(0, 2)) await P.upload(g, 2);
  const lateA = P.games(3, 'A').find((g) => g.room === P.games(2, 'A')[2].room);
  await P.start(lateA, 3);                                   // round 2 still not in
  await P.upload(P.games(2, 'B')[0], 2);
  const earlyB = P.games(3, 'B')[2];
  await P.upload(earlyB, 3);                                  // before round 3 opened for Pool B
  let x = await P.detail();
  const br = JSON.parse(x.tournament.bracket_rounds);
  ok('12b brackets: the Worker has Pool A on round 3, Pool B on 2', x.tournament.current_round === 2 && br.A === 3 && br.B === 2, br);

  await openHubOf(P.t.admin_secret);
  ok('12b brackets: Round 3 / 8, Prelims round 3 of 5, one pool behind',
    (await text('.biground')).replace(/\s+/g, ' ').trim() === 'Round 3 / 8'
      && (await text('.roundline')).replace(/\s+/g, ' ').includes('Prelims · round 3 of 5 · 1 bracket still on round 2'),
    await text('.roundline'));
  ok('12b brackets: Live now has a heading per pool', JSON.stringify(await liveHeads()) === JSON.stringify(['Pool A', 'Pool B']), await liveHeads());
  // each heading's count, worked out from the Worker's files
  const good = (f) => (f.kind === 'qbj' || f.kind === 'combined') && !f.error;
  for (const key of ['A', 'B']) {
    const gs = P.games(br[key], key);
    const nIn = gs.filter((g) => x.files.some((f) => f.bucket_id === P.room(g).id && f.round === br[key] && good(f))).length;
    const head = (await js(`document.querySelector('.bgroup[data-bracket="${key}"] .bhead').textContent`)).replace(/\s+/g, ' ');
    ok(`12b brackets: Pool ${key}'s heading says ${nIn}/${gs.length} in${key === 'B' ? ' and that it is still on round 2' : ''}`,
      head.includes(`${nIn}/${gs.length} in`) && (key === 'B') === head.includes('still on round 2'), head);
  }
  const rowNote = (bid) => js(`((document.querySelector('.brow[data-room="${bid}"] .bnote') || {}).textContent || '')`);
  const rowMark = (bid) => js(`document.querySelector('.brow[data-room="${bid}"] .lmark').textContent.trim()`);
  ok('12b brackets: a room that started round 3 without its round 2 game is flagged',
    (await rowNote(P.room(lateA).id)) === 'Round 2 game still not in. Started round 3 anyway.' && (await rowMark(P.room(lateA).id)) === '!',
    await rowNote(P.room(lateA).id));
  ok('12b brackets: a room that uploaded for a round it hasn\'t reached is flagged',
    (await rowNote(P.room(earlyB).id)) === 'Also uploaded a round 3 game before round 3 opened. Check its round number.'
      && (await rowMark(P.room(earlyB).id)) === '!' && x.early.length === 1,
    [await rowNote(P.room(earlyB).id), x.early]);
  ok('12b brackets: every other row is unflagged', (await js(`document.querySelectorAll('.brow .bnote').length`)) === 2);
  const startedNow = P.rooms.filter((b) => (x.starts || []).some((s2) => s2.bucket_id === b.id && s2.round === x.room_rounds[b.id])).length;
  const rail = (await text('.railtoggle')).replace(/\s+/g, ' ');
  ok(`12b brackets: auto-advance says ${startedNow}/6 started`, rail.includes(`${startedNow}/6 started`), rail);
  const lines = await js(`[...document.querySelectorAll('.bline')].map((l) => l.textContent.replace(/\\s+/g, ' ').trim())`);
  ok('12b brackets: the rail lists each pool, its round and its own Release',
    lines.length === 2 && lines[0].startsWith('Pool A rd 3') && lines[1].startsWith('Pool B rd 2') && lines.every((l) => l.endsWith('Release')), lines);
  ok('12b brackets: Release packet 4, and who catches up',
    (await text('#advall')).trim() === 'Release packet 4' && (await text('.liverail')).includes('Pool B catches up to round 4 too.'));
  ok('12b brackets: the uploads grid names the phases over the rounds',
    JSON.stringify(await js(`[...document.querySelectorAll('.ugrid tr.uphase th span')].map((e) => e.textContent)`)) === JSON.stringify(['Prelims', 'Playoffs']));
  ok('12b brackets: and groups its rooms by pool',
    JSON.stringify(await js(`[...document.querySelectorAll('.ugrid tr.ugroup b')].map((e) => e.textContent)`)) === JSON.stringify(['Pool A', 'Pool B']));
  const a0 = P.room(P.games(1, 'A')[0]).id;
  ok('12b brackets: a cell says its round and pool',
    (await js(`document.querySelector('[data-cell="${a0}:1"]').title`)) === 'Round 1 · Pool A: Game in',
    await js(`document.querySelector('[data-cell="${a0}:1"]').title`));

  // Pool B's own Advance, through the page, reaches the Worker
  await releaseAnyway('[data-advbracket="B"]');
  x = await until(async () => { const y = await P.detail(); return JSON.parse(y.tournament.bracket_rounds).B === 3 && y; }, 'Pool B advanced');
  ok('12b brackets: Pool B\'s Advance moves Pool B only, and the Worker agrees',
    x.tournament.current_round === 3 && JSON.parse(x.tournament.bracket_rounds).A === 3, x.tournament);
  await waitJs(`!document.querySelector('.bgroup[data-bracket="B"] .bhead').textContent.includes('still on round')`, 'Pool B caught up on the page');
  ok('12b brackets: the hub follows', (await text('.roundline')).replace(/\s+/g, ' ').includes('Prelims · round 3 of 5')
    && !(await text('.roundline')).includes('still on round'));

  // the reader of a Pool B room says which pool it is in
  const gB = P.games(3, 'B')[0];
  const bB = P.room(gB);
  await goto(`${PAGES}/read.html?b=${bB.secret}`);
  await waitJs(`!document.querySelector('#schedpanel').hidden && !document.querySelector('#schedmatch').hidden`, 'the Pool B reader');
  ok('12b reader: the header says the room, its round and its pool',
    (await text('#room')).replace(/\s+/g, ' ').trim() === `${bB.room_name} · Round 3 · Pool B`, await text('#room'));
  ok('12b reader: From the schedule names the pool',
    (await text('#schedfrom')).replace(/\s+/g, ' ').trim() === `From the schedule · Pool B · Round 3 in ${bB.room_name}`, await text('#schedfrom'));
  const heads = await js(`[...document.querySelectorAll('#schedrows tr.bhrow')].map((r) => r.textContent.trim())`);
  ok('12b reader: this room\'s schedule splits under phase and bracket headings',
    heads.length === 2 && heads[0] === 'Prelims · Pool B' && /^Playoffs · (Championship|Consolation)$/.test(heads[1]), heads);
  ok('12b reader: playoff games read as placeholders until filled',
    (await js(`[...document.querySelectorAll('#schedrows tr:not(.bhrow)')].slice(-1)[0].textContent`)).match(/Pool [AB] \d+(st|nd|rd|th) v Pool [AB] \d+(st|nd|rd|th)/) !== null,
    await js(`[...document.querySelectorAll('#schedrows tr:not(.bhrow)')].slice(-1)[0].textContent`));
  // the upload page is gone; its old address lands on the reader
  await goto(`${PAGES}/bucket.html?b=${bB.secret}`);
  await waitJs(`location.pathname.endsWith('/read.html') && !document.querySelector('#schedpanel').hidden`, 'the old upload-page link');
  ok('12b room page: an old upload-page link opens the reader',
    (await js('location.search')) === '?b=' + bB.secret && !(await exists('#bucketlink')), await js('location.href'));
}
{
  // Fill playoff slots: every prelim game in but one, so the editor says
  // which one before it fills; with that game in, nothing is missing
  const F = await bracketDay('UI E2E Fill', 'pools2');
  const prelims = F.s2.phases[0].rounds.map((r) => r.round);
  const held = F.games(prelims[1])[0];
  for (const n of prelims) {
    for (const g of F.games(n)) {
      await F.start(g, n);
      if (g !== held) await F.upload(g, n);
    }
  }
  // no Fill button: the hub fills the playoff slots by itself, once every
  // prelim game is in
  const stored = async () => { const r = await call(`${F.TA}/file?key=${encodeURIComponent(`t/${F.t.id}/schedule.json`)}`); return r.status === 200 ? r.body : null; };
  const open = (sc) => JSON.stringify(sc.phases.slice(1)).includes('"label"');
  await openHubOf(F.t.admin_secret);
  await click('[data-view="setup"]');
  await waitJs(`!!document.querySelector('[data-step="sched"]')`, 'the step list (fill)');
  await click('[data-step="sched"]');
  await waitJs(`!!document.querySelector('.sgbar')`, 'the editor (fill)');
  ok('12c fill: no Fill playoff slots button; with a prelim game missing the slots stay open',
    !(await exists('#schedfill')) && (await js(`document.querySelectorAll('.sgslot.ph').length`)) > 0 && open(await stored()));
  await F.upload(held, prelims[1]);
  await openHubOf(F.t.admin_secret);
  await until(async () => { const sc = await stored(); return sc && !open(sc); }, 'the hub filled the slots', 30000);
  ok('12c fill: with every game in, the hub fills the playoff slots', true);
}
{
  // A team renamed after round 1 from another tab: the roster keeps the old
  // name and the schedule follows. The hub open since before picks up the
  // new names on its next check and fills both pools' playoff slots, the
  // renamed team's round 1 game (uploaded under the old name) counted.
  const R = await bracketDay('UI E2E Rename Fill', 'pools2');
  const [first, ...rest] = R.s2.phases[0].rounds.map((r) => r.round);
  for (const g of R.games(first)) { await R.start(g, first); await R.upload(g, first); }
  await openHubOf(R.t.admin_secret);
  const from = R.games(first)[0].a.team;
  const to = from + ' Cardinal';
  await call(R.TA + '/roster?name=roster.qbj', { method: 'POST',
    body: JSON.stringify(buildRosterQbj('UI E2E Rename Fill', TEAMS.map((n) => (n === from
      ? { name: to, players: [player(n, 0)], formerNames: [from] } : { name: n, players: [player(n, 0)] })))) });
  const renamed = JSON.parse(JSON.stringify(R.s2));
  renameTeams(renamed, { [from]: to });
  await call(R.TA + '/schedule', { method: 'POST', json: renamed });
  // the rest of the prelims, under the new name
  for (const n of rest) {
    for (const g of renamed.phases[0].rounds.find((r) => r.round === n).games.filter((x) => x.a && x.b)) {
      await R.start(g, n);
      await R.upload(g, n);
    }
  }
  // the hub's next check, as on a return to the tab
  await js(`document.dispatchEvent(new Event('visibilitychange')); true`);
  await waitJs(`/Filled the playoff slots/.test(document.querySelector('#msg').textContent)`, 'the playoff slots filled', 20000);
  const savedSched = () => call(`${R.TA}/file?key=${encodeURIComponent(`t/${R.t.id}/schedule.json`)}`).then((x) => x.body);
  const filled = await until(async () => { const x = await savedSched(); return x && !hasPlaceholders(x) && x; }, 'every playoff slot filled', 10000)
    .catch(() => null);
  ok('12d rename: the hub fills the renamed team\'s pool too, with no slot left open', !!filled, await text('#msg'));
  ok('12d rename: the playoff slots name the team by its new name',
    !!filled && JSON.stringify(filled).includes(JSON.stringify(to)) && !JSON.stringify(filled).includes(JSON.stringify(from)));
  // and hold the teams the standings put there, all the prelim games
  // counted under the new name, as the Fill button would fill them
  const swap = (n) => (n === from ? to : n);
  const prelims = [
    ...R.games(first).map((g) => matchFor(first, swap(g.a.team), swap(g.b.team), g.room % 2 === 1)),
    ...rest.flatMap((n) => renamed.phases[0].rounds.find((r) => r.round === n).games.filter((x) => x.a && x.b)
      .map((g) => matchFor(n, g.a.team, g.b.team, g.room % 2 === 1))),
  ].map((m) => parseMatch(m));
  const want = JSON.parse(JSON.stringify(renamed));
  fillPlaceholders(want, fillReport(renamed, standings(prelims)).ranks);
  const slots = (x) => x.phases.flatMap((ph) => ph.rounds.flatMap((r) => [...r.games.flatMap((g) => [g.a, g.b]), ...r.byes]))
    .filter((y) => y && y.from).map((y) => y.from + ' ' + y.team);
  ok('12d rename: each playoff slot holds the team the standings put there',
    !!filled && !hasPlaceholders(want) && JSON.stringify(slots(filled)) === JSON.stringify(slots(want)), [filled && slots(filled), slots(want)]);
}
{
  // a round robin: one bracket, no bracket anything
  const R = await bracketDay('UI E2E Round Robin', 'rr');
  for (const g of R.games(1)) { await R.start(g, 1); await R.upload(g, 1); }
  const x = await R.detail();
  ok('12b round robin: the Worker keeps one round', x.tournament.bracket_rounds === null && x.tournament.current_round === 2, x.tournament);
  await openHubOf(R.t.admin_secret);
  ok('12b round robin: Live now is the plain list, no headings',
    (await js(`document.querySelectorAll('.bcols, .bgroup, .brow').length`)) === 0 && (await js(`document.querySelectorAll('.lrow').length`)) === 6);
  ok('12b round robin: no phase line, the usual Release',
    !/round \d+ of \d+/.test(await text('.roundline')) && (await text('#advround')).trim() === 'Release packet 3'
      && !(await exists('.bline')) && !(await exists('.ugrid tr.ugroup')) && !(await exists('.ugrid tr.uphase')));
  await goto(`${PAGES}/read.html?b=${R.rooms[0].secret}`);
  await waitJs(`!document.querySelector('#schedpanel').hidden`, 'the round robin reader');
  ok('12b round robin: the reader header has no bracket', (await text('#room')).replace(/\s+/g, ' ').trim() === `${R.rooms[0].room_name} · Round 2`
    && !(await exists('#schedrows tr.bhrow')), await text('#room'));
  await openHubOf(R.t.admin_secret);
  // on the schedule's last round there is no round to advance to
  await fill('#curround', String(R.last), ['input']);
  await click('#setround');
  await until(async () => (await R.detail()).tournament.current_round === R.last, 'set to the last round');
  await waitJs(`!document.querySelector('#advround') && !document.querySelector('#advall')`, 'no Advance on the last round');
  ok('12b round robin: on the last round, Advance is grayed out and a note says why',
    (await js(`document.querySelector('.liverail button.advance').disabled`))
      && (await text('.liverail')).includes(`Round ${R.last} is the last round in the schedule.`) && await exists('#setround'), await text('.liverail'));
}

await flow('24b. the public state from qb-td-live');
/* ---------- 24b. the public state from qb-td-live ----------
   A stand-in for the files-only Worker (worker.js "public state on
   qb-td-live"): serves /t/<slug>.json as the real one does (CORS, max-age
   0), in whatever state a check needs. The page's fetches are recorded,
   so each check can count exactly the Worker requests for the state. */
{
  const { createServer } = await import('node:http');
  const real = (await call('/pub/' + slug)).body;
  let mode = 'ok';
  let liveHits = 0;
  let bodyAt = Date.now();
  const fileFor = () => {
    const now = Date.now();
    if (mode === 'older') return { ...real, name: 'OLDER ' + real.name, at: bodyAt - 60000, hb_ms: 600000, hb_until: now + 3600000 };
    if (mode === 'frozen') return { ...real, name: 'FROZEN ' + real.name, at: now - 30 * 60000, hb_ms: 600000, hb_until: now + 3600000 };
    bodyAt = now;
    return { ...real, name: 'LIVE ' + real.name, at: now, hb_ms: 600000, hb_until: now + 3600000 };
  };
  const server = createServer((req, res) => {
    liveHits++;
    const head = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=0, must-revalidate' };
    if (req.url !== '/t/' + slug + '.json' || mode === '404') { res.writeHead(404, head); res.end('not found'); return; }
    if (mode === '500') { res.writeHead(500, head); res.end('oops'); return; }
    if (mode === 'hang') { setTimeout(() => { try { res.writeHead(200, head); res.end('{}'); } catch (e) { /* gone */ } }, 7000); return; }
    res.writeHead(200, { ...head, 'Content-Type': 'application/json' });
    res.end(JSON.stringify(fileFor()));
  });
  await new Promise((r) => server.listen(Number(process.env.QBTD_LIVE_PORT || 0), '127.0.0.1', r));
  const LIVE_URL = 'http://127.0.0.1:' + server.address().port;
  const { identifier } = await S('Page.addScriptToEvaluateOnNewDocument', { source:
    `window.__urls = []; const __f = window.fetch; window.fetch = (u, o) => { window.__urls.push(String(u)); return __f(u, o); };` });
  const liveUrl = `${PAGES}/t.html?t=${slug}&live=${encodeURIComponent(LIVE_URL)}`;
  // Worker requests for the state itself (not its blobs), with their ?fb=
  const stateCalls = () => js(`window.__urls.filter((u) => { try { return new URL(u).pathname === '/pub/' + ${q(slug)}; }
    catch (e) { return false; } }).map((u) => new URL(u).searchParams.get('fb'))`);
  const shownName = () => text('#tname');
  // a fresh tab state: no latch, then load
  const fresh = async (m, url = liveUrl) => {
    mode = m;
    await goto(url);
    await js('sessionStorage.clear(); true');
    await reload();
  };
  const refresh = async () => { await click('#refresh'); await new Promise((r) => setTimeout(r, 400)); };

  await fresh('ok');
  await waitJs(`document.querySelector('#tname').textContent === ${q('LIVE ' + real.name)}`, 'the state from the live file');
  ok('24b live: the state comes from the file, no Worker state request', JSON.stringify(await stateCalls()) === '[]', await stateCalls());
  const hits = liveHits;
  await refresh();
  ok('24b live: refresh re-reads the file, still no Worker state request',
    liveHits > hits && JSON.stringify(await stateCalls()) === '[]', { liveHits, calls: await stateCalls() });

  mode = 'older';
  await refresh();
  ok('24b live: an older file on refresh is "nothing new"', (await shownName()) === 'LIVE ' + real.name
    && JSON.stringify(await stateCalls()) === '[]', { name: await shownName(), calls: await stateCalls() });

  await fresh('404');
  await waitJs(`document.querySelector('#tname').textContent === ${q(real.name)}`, 'the Worker after a 404');
  ok('24b live: 404 -> exactly one Worker request, no latch', JSON.stringify(await stateCalls()) === '["404"]'
    && !(await js(`sessionStorage.getItem('qbtd-live-off')`)), await stateCalls());

  await fresh('500');
  await waitJs(`document.querySelector('#tname').textContent === ${q(real.name)}`, 'the Worker after a 500');
  ok('24b live: 500 -> exactly one Worker request, latched', JSON.stringify(await stateCalls()) === '["err"]'
    && !!(await js(`sessionStorage.getItem('qbtd-live-off')`)), await stateCalls());
  mode = 'ok';
  const latchedHits = liveHits;
  await refresh();
  ok('24b live: latched tab skips the file for now: one Worker request per refresh',
    liveHits === latchedHits && JSON.stringify(await stateCalls()) === '["err","latched"]', { calls: await stateCalls() });

  await fresh('frozen');
  await waitJs(`document.querySelector('#tname').textContent === ${q(real.name)}`, 'the Worker for a frozen file');
  ok('24b live: a file overdue for its heartbeat -> the Worker, once', JSON.stringify(await stateCalls()) === '["old"]', await stateCalls());

  await fresh('hang');
  await waitJs(`document.querySelector('#tname').textContent === ${q(real.name)}`, 'the Worker after a timeout', 12000);
  ok('24b live: a hung file times out -> exactly one Worker request', JSON.stringify(await stateCalls()) === '["err"]', await stateCalls());

  await fresh('ok', `${PAGES}/t.html?t=${slug}&live=off`);
  await waitJs(`document.querySelector('#tname').textContent === ${q(real.name)}`, 'the Worker with ?live=off');
  ok('24b live: ?live=off asks the Worker as before (no fb)', JSON.stringify(await stateCalls()) === '[null]', await stateCalls());

  await S('Page.removeScriptToEvaluateOnNewDocument', { identifier });
  await new Promise((r) => server.close(r));
}

await flow('24c. renaming a team and a player after games are in');
/* ---------- 24c. renaming a team and a player after games are in ----------
   Typing over a saved name renames it: the editor says so, the roster
   keeps the old name, and the games already played count under the new
   one in the hub's stats, the exports and the public page. */
{
  const oldTeam = played[0].qbj.match_teams[0].team.name;
  const oldPlayer = player(oldTeam, 0);
  const newTeam = oldTeam + ' Cardinal';
  const newPlayer = 'Renamed Player One';
  const before = expectAgg.teams.find((x) => x.name === oldTeam);
  await goto(`${PAGES}/index.html?a=${secret}`);
  await waitJs(`!!document.querySelector('[data-view="setup"]')`, 'the hub');
  await click('[data-view="setup"]');
  await waitJs(`!!document.querySelector('[data-step="roster"]')`, 'the step list');
  await click('[data-step="roster"]');
  await waitJs(`!!document.querySelector('#editroster')`, 'the roster step');
  await click('#editroster');
  await waitJs(`${rosterRows} === 12`, 'the roster editor');
  const ti = await js(`[...document.querySelectorAll('.rgrid input[data-c="-1"]')].findIndex((e) => e.value === ${q(oldTeam)})`);
  const pi = await js(`[...document.querySelectorAll('.rgrid input[data-r="${ti}"]:not([data-c="-1"])')].findIndex((e) => e.value === ${q(oldPlayer)})`);
  const tcell = `td[data-cell="t${ti}"]`;
  const pcell = `td[data-cell="p${ti}.${pi}"]`;
  // after Start a saved name is not typed over: its Rename box changes it
  ok('24c rename: after Start the saved names are read-only, each with its Rename button',
    await js(`document.querySelector(${q(rc(ti, -1))}).readOnly && document.querySelector(${q(rc(ti, pi))}).readOnly
      && !document.querySelector(${q(rc(12, -1))}).readOnly`)
      && await exists(`[data-rename="${ti}.-1"]`) && await exists(`[data-rename="${ti}.${pi}"]`) && await exists(`[data-pclear="${ti}.${pi}"]`));
  const renameTo = async (name) => {
    await waitJs(`!!document.querySelector('.rpop #rpopname')`, 'the Rename box');
    await fill('#rpopname', name, ['input']);
    await click('#rpopok');
    await waitJs(`!document.querySelector('.rpop')`, 'the Rename box closed');
  };
  await click(`[data-rename="${ti}.-1"]`);
  ok('24c rename: ✎ opens the Rename box on the name', await js(`document.querySelector('#rpopname').value === ${q(oldTeam)}
    && document.querySelector('#rpopok').textContent === 'Rename'`));
  await renameTo(newTeam);
  // a letter typed on a saved name opens its Rename box with that letter
  await press(rc(ti, pi), 'R');
  await waitJs(`!!document.querySelector('#rpopname')`, 'the Rename box from typing');
  ok('24c rename: typing on a saved name opens its Rename box with what was typed', await js(`document.querySelector('#rpopname').value`) === 'R');
  await click('#rpopno');
  await waitJs(`!document.querySelector('.rpop') && document.querySelector(${q(rc(ti, pi))}).value === ${q(oldPlayer)}`, 'the Rename box cancelled');
  await press(rc(ti, pi), 'Enter');
  await renameTo(newPlayer);
  ok('24c rename: the team and the player each show they were renamed, and from what',
    await js(`document.querySelector(${q(tcell)}).classList.contains('rnamed') && document.querySelector(${q(pcell)}).classList.contains('rnamed')`)
      && (await js(`document.querySelector(${q(tcell)}).title`)).includes('Formerly ' + oldTeam)
      && (await js(`document.querySelector(${q(pcell)}).title`)).includes('Formerly ' + oldPlayer)
      && await cellVal(ti, -1) === newTeam && await cellVal(ti, pi) === newPlayer
      && await exists(`[data-tundo="${ti}"]`) && await exists(`[data-pundo="${ti}.${pi}"]`) && !(await exists('[data-pnew]')));
  // Undo puts the old name back; rename it again, by F2 this time
  await click(`[data-tundo="${ti}"]`);
  await waitJs(`document.querySelector(${q(rc(ti, -1))}).value === ${q(oldTeam)}`, 'the team name undone');
  ok('24c rename: Undo puts the old team name back', !(await js(`document.querySelector(${q(tcell)}).classList.contains('rnamed')`)));
  await press(rc(ti, -1), 'F2');
  await renameTo(newTeam);
  // another team can't take the old name while its games are this one's
  const other = ti === 0 ? 1 : 0;
  const otherName = await cellVal(other, -1);
  await click(`[data-rename="${other}.-1"]`);
  await renameTo(oldTeam);
  ok('24c rename: a freed name is refused for another team',
    (await js(`document.querySelector('td[data-cell="t${other}"].rbad').title`)).includes(`${oldTeam} was the name of ${newTeam}`)
      && await js(`document.querySelector('#rostersave').disabled`));
  await click(`[data-tundo="${other}"]`);
  await waitJs(`document.querySelector(${q(rc(other, -1))}).value === ${q(otherName)} && !document.querySelector('#rostersave').disabled`, 'the other team as it was');
  await click('#rostersave');
  const saved = await until(async () => { const r = await storedRoster(); return r && parseRoster(r).some((x) => x.name === newTeam) && r; }, 'the renamed roster', 10000);
  const t = parseRoster(saved).find((x) => x.name === newTeam);
  ok('24c rename: the roster keeps the old names', JSON.stringify(t.formerNames) === JSON.stringify([oldTeam])
    && JSON.stringify(t.formerPlayers) === JSON.stringify({ [newPlayer]: [oldPlayer] }), t);
  ok('24c rename: MODAQ still reads the roster', modaqValid(saved));
  await waitJs(`!document.querySelector('.rgrid')`, 'the editor closed after saving');
  if (CAPTURE) {
    // the hub's labels right after this tab's own rename, before any reload
    await click('[data-view="live"]');
    await waitJs(`!!document.querySelector('.biground')`, 'the Live Hub after the rename');
    await capPanes('24c-same-tab', secret);
    await click('[data-view="setup"]');
    await waitJs(`!!document.querySelector('[data-step="roster"]')`, 'the step list');
    await click('[data-step="roster"]');
  }
  // the Download beside the roster's name: the file as it leaves qb-td
  await waitJs(`!!document.querySelector('#rosterget')`, 'the roster Download');
  const got = await download('#rosterget');
  const gotText = got.bytes.toString('utf8');
  ok('24c rename: the roster Download leaves out the former names, and MODAQ reads it',
    !gotText.includes('_formerNames') && parseRoster(JSON.parse(gotText)).some((x) => x.name === newTeam)
      && modaqValid(JSON.parse(gotText)) && got.name === 'roster.qbj', got.name);
  await click('#editroster');
  await waitJs(`${rosterRows} === 12`, 'the roster editor again');
  ok('24c rename: reopened, the editor shows the former names',
    (await js(`document.querySelector(${q(tcell)}).title`)).includes('Formerly ' + oldTeam)
      && (await js(`document.querySelector(${q(pcell)}).title`)).includes('Formerly ' + oldPlayer)
      && !(await exists('.rgrid td.rnamed')));
  {
    // the editor's own Download: the roster as the editor holds it, built in the page
    const f = await download('#rosterdl');
    const json = JSON.parse(f.bytes.toString('utf8'));
    ok('24c rename: the editor\'s Download leaves out the former names too, and MODAQ reads it',
      f.name === 'roster.qbj' && !f.bytes.toString('utf8').includes('_formerNames') && parseRoster(json).some((x) => x.name === newTeam)
        && modaqValid(json) && f.bytes.toString('utf8') === JSON.stringify(json, null, 2), f.name);
  }
  {
    // × on a saved player takes them out of the sheet (left unsaved: the
    // hub below is a fresh load)
    const other = ti === 0 ? 1 : 0;
    const gone = await cellVal(other, 1);
    await click(`[data-pclear="${other}.1"]`);
    await waitJs(`document.querySelector(${q(rc(other, PLAYERS - 1))}).value === ''`, 'the player removed');
    ok('24c rename: × removes a saved player, the rest move up', await cellVal(other, 1) === player(await cellVal(other, -1), 2)
      && !(await js(`[...document.querySelectorAll('.rgrid input[data-r="${other}"]')].some((e) => e.value === ${q(gone)})`)));
  }

  // the hub's stats: one row under the new name, with every game it played
  await openHub();
  await showStats('stats again');
  const cells = await js(`[...document.querySelectorAll('#statsout td')].map((c) => c.textContent.replace(/\s*\?$/, '').trim())`);
  ok('24c rename: the hub stats show the new names only', cells.includes(newTeam) && cells.includes(newPlayer)
    && !cells.includes(oldTeam) && !cells.includes(oldPlayer), cells.filter((c) => c.includes(oldTeam)));
  ok('24c rename: and no name is flagged as not in the roster', !(await exists('#statsout .bad')));
  const y = JSON.parse((await menu('dlyft4')).bytes.toString('utf8')).objects[0];
  const yNames = y.registrations.flatMap((r) => r.teams.map((x) => x.name));
  const yText = JSON.stringify(y);
  ok('24c rename: the YellowFruit export has the new names and games, not the old',
    yNames.includes(newTeam) && !yNames.includes(oldTeam) && yText.includes(newPlayer) && !yText.includes(`"${oldPlayer}"`), yNames);
  const report = (await readZip(new Uint8Array((await menu('dlreport')).bytes)))
    .map((e) => new TextDecoder().decode(e.data)).join('');
  ok('24c rename: the HTML report too', report.includes(newTeam) && !report.includes(`>${oldTeam}<`) && !report.includes(oldPlayer));

  // the public page, after the Worker publishes the roster
  await tick();
  await goto(`${PAGES}/t.html?t=${slug}`);
  // (capture) the first load finishes before the next, so the requests
  // counted don't depend on where the navigation cut it off
  if (CAPTURE) await waitJs(`document.querySelector('#out').children.length > 0 && !/Loading/.test(document.querySelector('#msg').textContent)`, 'the public page', 20000);
  await js(`localStorage.qbtdStatsLayout = 'new'; true`);
  await goto(`${PAGES}/t.html?t=${slug}&stats=new#stats`); // a new URL, so a real load
  await waitJs(`document.querySelectorAll('.nstats td').length > 0`, 'the public stats', 20000);
  const pub = await js(`document.querySelector('#statbody, main, body').innerText`);
  const row = await js(`(() => { const a = [...document.querySelectorAll('.nstats a')].find((x) => x.textContent === ${q(newTeam)}); return a ? a.closest('tr').innerText : ''; })()`);
  ok('24c rename: the public stats show the new names only', pub.includes(newTeam) && !pub.split(/\n|\t/).map((x) => x.trim()).includes(oldTeam), row);
  ok('24c rename: with the team\'s whole record', row.split('\t').map((x) => x.trim()).includes(String(before.w)), { row, w: before.w, l: before.l });
  capJson('dom', '24c-public-stats', { text: pub, table: await js(`[...document.querySelectorAll('.nstats')].map((e) => e.innerHTML)`) });
}

await flow('24d. recording a forfeit');
/* ---------- 24d. recording a forfeit ----------
   The TD records one from the hub: it goes up the room's own route, the
   hub lists it as a forfeit, the stats count a win and a loss, and the
   public page shows the result. */
{
  const room = roomBucket(2); // turned nothing in for round 2
  await openHub();
  await click('#fftoggle');
  await waitJs(`!!document.querySelector('#ffpanel')`, 'the forfeit panel');
  await fill('#ffroom', String(room.id), ['change']);
  await waitJs(`document.querySelector('#ffroom') && document.querySelector('#ffroom').value === '${room.id}' && document.querySelector('#fflose').value`, 'the room picked');
  const lose = await js(`document.querySelector('#fflose').value`);
  const win = await js(`document.querySelector('#ffwin').value`);
  ok('24d forfeit: the panel fills in the two teams scheduled there', !!lose && !!win && lose !== win, [lose, win]);
  const wl = async (team) => js(`(() => {
    const t = [...document.querySelectorAll('#statsout table')].find((x) => [...x.rows[0].cells].some((c) => c.textContent.trim() === 'W'));
    const head = [...t.rows[0].cells].map((c) => c.textContent.trim());
    const row = [...t.rows].find((r) => [...r.cells].some((c) => c.classList.contains('name') && c.firstChild && c.firstChild.textContent.trim() === ${q(team)}));
    return row ? [Number(row.cells[head.indexOf('W')].textContent), Number(row.cells[head.indexOf('L')].textContent)] : null;
  })()`);
  await showStats('stats before');
  const before = [await wl(win), await wl(lose)];
  await click('#ffsave');
  const ffFile = await until(async () => {
    const x = await detail();
    return x.files.find((f) => f.bucket_id === room.id && f.round === 2 && /_Forfeit\.qbj$/.test(f.filename) && !f.error);
  }, 'the forfeit at the Worker', 15000);
  ok('24d forfeit: recorded through the room, as a game the Worker reads', !!ffFile);
  await waitJs(`(document.querySelector('[data-cell="${room.id}:2"]') || {}).textContent.trim() === '✓'`, 'the grid shows it in');
  // recording opens that cell's files
  if (!(await exists('.cellpanel .pfile'))) await click(`[data-cell="${room.id}:2"]`);
  await waitJs(`!!document.querySelector('.cellpanel .pfile')`, 'the cell panel');
  ok('24d forfeit: the hub lists it as a forfeit', (await text('.cellpanel')).includes(`${win} defeats ${lose} by forfeit`), await text('.cellpanel'));
  await showStats('stats after');
  const after = [await wl(win), await wl(lose)];
  ok('24d forfeit: a win for one, a loss for the other, in the hub stats',
    before[0] && after[0][0] === before[0][0] + 1 && after[0][1] === before[0][1] && after[1][1] === before[1][1] + 1 && after[1][0] === before[1][0],
    { before, after });
  ok('24d forfeit: the hub stats list the game as a forfeit',
    (await text('#statsout')).includes(`${win} defeats ${lose} by forfeit`));
  await tick();
  await goto(`${PAGES}/t.html?t=${slug}`);
  // (capture) the first load finishes before the next, so the requests
  // counted don't depend on where the navigation cut it off
  if (CAPTURE) await waitJs(`document.querySelector('#out').children.length > 0 && !/Loading/.test(document.querySelector('#msg').textContent)`, 'the public page', 20000);
  await js(`localStorage.qbtdStatsLayout = 'new'; true`);
  await goto(`${PAGES}/t.html?t=${slug}&ff=1#stats`);
  await waitJs(`!!document.querySelector('[data-statssec="games"]')`, 'the public stats', 20000);
  await click('[data-statssec="games"]');
  await waitJs(`document.body.innerText.includes('by forfeit')`, 'the public scoreboard', 15000);
  ok('24d forfeit: the public scoreboard shows the result', (await js('document.body.innerText')).includes(`${win} defeats ${lose} by forfeit`));
}

await flow('24e. the set editor: settings saves and the question ledger');
/* ---------- 24e. the set editor: settings saves and the question ledger ----------
   A settings save sends the whole object, so one built from a stale copy
   writes an earlier change back out: the mirror-buzzpoints lock must
   survive Add a packet, a tab switch and a format change. A question
   ledger the page can't use is refused, never overwritten, and the parse
   review says when MODAQ will not load a packet. */
{
  // sets made by earlier runs don't count against this one's per-IP cap
  d1exec("UPDATE sets SET creator_ip = 'earlier-run'");
  const created = await call('/api/sets', { method: 'POST', json: { name: 'UI Set', slug: 'ui-set-' + Math.random().toString(36).slice(2, 7) } });
  const SS = '/s/' + created.body.admin_secret;
  const saved = async () => JSON.parse((await call(SS)).body.set.settings || '{}');
  const toTab = async (key) => {
    await click(`[data-settab="${key}"]`);
    await waitJs(`document.querySelector('[data-settab="${key}"]').classList.contains('active')`, 'the ' + key + ' tab');
  };
  const lockBox = async (locked) => {
    await js(`(() => { const c = document.querySelector('#mirrorbuzz'); c.checked = ${!locked};
      c.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    await waitJs(`/${locked ? 'Mirror buzzpoints are off' : 'Mirrors may run their own buzzpoints'}/.test(document.querySelector('#msg').textContent)`, 'the lock saved');
  };
  await goto(`${PAGES}/set.html?a=${created.body.admin_secret}`);
  await waitJs(`!!document.querySelector('#addslot')`, 'the set dashboard');

  await toTab('settings');
  await lockBox(true);
  ok('24e set: unticking the box locks mirror buzzpoints', (await saved()).lockMirrorBuzz === true);
  await toTab('packets');
  await click('#addslot');
  await until(async () => (await saved()).rounds === 2, 'the second packet slot');
  ok('24e set: Add a packet keeps the lock', (await saved()).lockMirrorBuzz === true, await saved());

  // a toggle, then a tab switch with nothing refetched in between
  await toTab('settings');
  await lockBox(false);
  await toTab('mirrors');
  await toTab('settings');
  ok('24e set: Settings drawn again show the box as last saved', await js(`document.querySelector('#mirrorbuzz').checked`));
  await lockBox(true);
  await toTab('mirrors');
  await toTab('settings');
  ok('24e set: and again once it is unticked', await js(`!document.querySelector('#mirrorbuzz').checked`));
  await fill('#gformat', 'acf', ['change']);
  await until(async () => (await saved()).gameFormat === 'acf', 'the format saved');
  const after = await saved();
  ok('24e set: a format change keeps the lock and the packet count', after.lockMirrorBuzz === true && after.rounds === 2, after);

  // packets uploaded straight to the Worker: packet 1 carries a ledger
  // from a newer qb-td, packet 2 waits to be matched, and its bonus has
  // no point values
  const two = JSON.parse(packetFor(2));
  delete two.bonuses[0].values;
  await call(`${SS}/packet?packet=1&name=One.json`, { method: 'POST', body: packetFor(1) });
  await call(`${SS}/packet?packet=2&name=Two.json`, { method: 'POST', body: JSON.stringify(two) });
  const ledgerOf = async () => (await call(SS + '/ledger')).body;
  for (const [what, ledger, said] of [
    ['a ledger from a newer qb-td', JSON.stringify({ v: 2, seq: 40, questions: { 7: { kind: 't' } } }), /newer version of this page, so nothing was changed\. Please reload/],
    ['a ledger that is not JSON', '{not json}', /could not be read, so nothing was changed\. Please report the problem/],
  ]) {
    const before = await ledgerOf();
    const etag = before.split('\n')[0] || null;
    const put = await call(SS + '/qmap', { method: 'POST',
      body: JSON.stringify({ packet: 1, v: 1, q: { t: [], b: [] }, etag }) + '\n' + ledger });
    ok('24e set: ' + what + ' is stored', put.status === 200, put.body);
    const stored = await ledgerOf();
    await reload();
    await waitJs(`!!document.querySelector('[data-match="2:1"]')`, 'the Match button');
    await click('[data-match="2:1"]');
    await waitJs(`${said}.test(document.querySelector('#msg').textContent)`, 'the refusal');
    ok('24e set: Match refuses ' + what + ' and says so', said.test(await text('#msg')), await text('#msg'));
    ok('24e set: ' + what + ' is left as it is', (await ledgerOf()) === stored);
  }
  await click('[data-review="2:1"]');
  await waitJs(`!!document.querySelector('.review')`, 'the parse review');
  ok('24e set: the review still shows, and says its labels may be incomplete',
    /could not be read, so the question labels below may be incomplete/.test(await text('#msg')), await text('#msg'));
  ok('24e set: the review says MODAQ will not load a bonus with no point values',
    (await text('.review')).includes('This bonus has no point values, so MODAQ will not load this packet.'));
}

await flow('24f. Fix buzzes on a game whose file says another round');
/* ---------- 24f. Fix stats on a game whose file says another round ----------
   A game added before uploads took their filed round can say one round
   and be filed under another. The fix goes up under the filed round, so
   the original takes that round first: the stats keep one game, not two. */
{
  const orig = (await detail()).files.find((f) => f.round === 2 && f.kind === 'qbj' && !f.error && !/_Forfeit\.qbj$/.test(f.filename));
  d1exec(`UPDATE files SET round = 3 WHERE id = ${orig.id}`);
  const stored = async (f) => parseMatch(await (await fetch(`${BASE}${A}/file?key=${encodeURIComponent(f.r2_key)}`)).json(),
    { filename: f.filename });
  await openHub();
  await click(`[data-cell="${orig.bucket_id}:3"]`);
  await waitJs(`!!document.querySelector('[data-fixbuzz="${orig.id}"]')`, 'Fix stats on the game');
  {
    // (Edit in MODAQ only for a reader upload; a single file's Download is a plain link, not a menu)
    const acts = await js(`(() => { const acts = document.querySelector('[data-fixbuzz="${orig.id}"]').closest('.pacts');
      return [...acts.querySelectorAll(':scope > button, :scope > details > summary, :scope > a')].map((e) => e.textContent.trim()).filter((x) => x).join('|'); })()`);
    ok('24f fix stats: the game\'s actions are Edit in MODAQ, Fix stats, Download, Delete',
      /^(Edit in MODAQ\|)?Fix stats\|Download( ▾)?\|Delete$/.test(acts), acts);
  }
  await click(`[data-fixbuzz="${orig.id}"]`);
  // (it opens on Lineups: the swaps are the next tab)
  await waitJs(`!!document.querySelector('[data-fixtab="swap"]')`, 'the Fix stats panel');
  await click('[data-fixtab="swap"]');
  await waitJs(`!!document.querySelector('[data-fswap="0:0"]')`, 'the Fix stats swaps');
  ok('24f fix stats: tabs for lineups, swapping and all buzzes, and a TUH column per team',
    /^Lineups\|Swap player buzzes(\|All buzzes)?$/.test(await js(`[...document.querySelectorAll('[data-fixtab]')].map((e) => e.textContent).join('|')`))
      && await js(`[...document.querySelectorAll('.fxteam')].length === 2 && [...document.querySelectorAll('.fxteam')].every((tb) => [...tb.rows[0].cells].some((c) => c.textContent === 'TUH'))`));
  // the name of a roster player the moderator never entered
  await fill('[data-fswap="0:0"]', await js(`document.querySelector('[data-fswap="0:0"] optgroup option').value`), ['change']);
  await waitJs(`!document.querySelector('#fixsave').disabled`, 'a swap to save');
  await click('#fixsave');
  const fix = await until(async () => (await detail()).files.find((f) => f.id > orig.id && f.bucket_id === orig.bucket_id && f.round === 3), 'the fix uploaded');
  if (CAPTURE) cap('file', '24f-fix-stored', Buffer.from(await (await fetch(`${BASE}${A}/file?key=${encodeURIComponent(fix.r2_key)}`)).arrayBuffer()));
  const both = [{ ...(await stored(orig)), fileId: orig.id }, { ...(await stored(fix)), fileId: fix.id }];
  ok('24f fix buzzes: the original and its fix both say the round they are filed under', both.every((m) => m.round === 3), both.map((m) => m.round));
  ok('24f fix buzzes: the stats count the game once', dedupeMatches(both).length === 1 && dedupeMatches(both)[0].fileId === fix.id);
  // the panel shows the upload that counts; the original waits behind Show previous uploads
  await openHub();
  await click(`[data-cell="${orig.bucket_id}:3"]`);
  await waitJs(`!!document.querySelector('.cellpanel [data-delfile="${fix.id}"]')`, 'the fix in the panel');
  ok('24f fix stats: the panel shows the fix, and the original only behind Show previous uploads',
    !(await exists(`.cellpanel [data-delfile="${orig.id}"]`)) && (await text('.cellpanel [data-prevuploads]')).trim() === 'Show previous uploads (1)');
  await click('.cellpanel [data-prevuploads]');
  await waitJs(`!!document.querySelector('.cellpanel [data-delfile="${orig.id}"]')`, 'the previous upload');
  ok('24f fix stats: Show previous uploads lists the original, marked superseded',
    (await js(`document.querySelector('.cellpanel [data-delfile="${orig.id}"]').closest('.pfile').classList.contains('old')`))
      && (await text('.cellpanel [data-prevuploads]')).trim() === 'Hide previous uploads');
  // back as it was
  await call(`${A}/files/${fix.id}`, { method: 'DELETE' });
  await call(`${A}/files/${orig.id}`, { method: 'POST', json: { round: 2 } });
}

await flow('24g. Edit in MODAQ keeps where questions were replaced');
/* ---------- 24g. Edit in MODAQ keeps where questions were replaced ----------
   A reader upload carries its question record (read_core readerUpload).
   Edit in MODAQ writes it into the game it hands the reader, so the
   correction is numbered as the game was, and leaves the tiebreaker log as
   the game's upload left it; an upload without one that can't be rebuilt
   opens without one, as before. */
{
  const room = roomBucket(1);
  const { qbj, base } = gameFiles(1, 1, true);
  // the saved game's packet: the packet's own 20 tossups and the one put in
  const qs = (n) => Array.from({ length: n }, () => ({ question: 'q', answer: 'a' }));
  const store = { game: { cycles: [], packet: { tossups: qs(21), bonuses: qs(20) } }, uiState: {} };
  const map = { t: 20, b: 20, tuAt: { 9: 'TU1' }, boAt: {} };
  const [withRec, without] = await roomUpload(room, 1, [
    { path: writeFx(base + '_rec.qbtd.json', JSON.stringify({ qbj, game: store, tb: { used: ['TU1'], map } })) },
    { path: writeFx(base + '_old.qbtd.json', JSON.stringify({ qbj, game: store, tb: { used: [] } })) }]);
  ok('24g edit: both uploads are taken', withRec && !withRec.error && without && !without.error, [withRec, without]);
  // the reader's tab is not opened here; its link is kept to look up the game
  const opened = async (fileId) => {
    await openHub();
    await click(`[data-cell="${room.id}:1"]`);
    // the older of the two uploads waits behind Show previous uploads
    await waitJs(`!!document.querySelector('.cellpanel [data-editfile="${fileId}"], .cellpanel [data-prevuploads]')`, 'the cell panel');
    if (!(await exists(`.cellpanel [data-editfile="${fileId}"]`))) await click('.cellpanel [data-prevuploads]');
    await waitJs(`!!document.querySelector('.cellpanel [data-editfile="${fileId}"]')`, 'Edit in MODAQ');
    await js(`window.qbtdOpened = []; window.open = (u) => { window.qbtdOpened.push(u); return null; }; true`);
    await click(`.cellpanel [data-editfile="${fileId}"]`);
    const link = await waitJs(`window.qbtdOpened[0] || ''`, 'the reader link');
    return js(`JSON.parse(localStorage.getItem('qbtdMeta:${room.secret}:' + new URL(${q(link)}, location.href).searchParams.get('g')))`);
  };
  const meta = await opened(withRec.id);
  ok('24g edit: the reader gets the upload\'s question record', JSON.stringify(meta && meta.tb) === JSON.stringify(map)
    && meta.tbLogged === true, meta);
  const old = await opened(without.id);
  ok('24g edit: an upload with none to rebuild opens as before', old && old.round === 1 && old.tb === undefined
    && old.tbLogged === undefined, old);
  capJson('meta', '24g', { withRecord: meta, without: old });
  {
    // a reader upload's Download menu: its qbj, its game, and Both as a zip
    const menu = await js(`(() => { const b = document.querySelector('.cellpanel [data-dlboth="${without.id}"]'); const m = b && b.closest('details.fdl');
      return m && { summary: m.querySelector('summary').textContent, items: [...m.querySelectorAll('.fdlpanel a, .fdlpanel button')].map((e) => e.textContent),
        names: [...m.querySelectorAll('.fdlpanel a')].map((e) => new URL(e.href).searchParams.get('dl')), id: m.querySelector('[data-dlboth]').dataset.dlboth }; })()`);
    ok('24g edit: Download ▾ offers qbj, game and Both', !!menu && menu.summary === 'Download ▾'
      && JSON.stringify(menu.items) === JSON.stringify(['qbj', 'game', 'Both']), menu);
    const acts = await js(`(() => { const p = document.querySelector('.cellpanel [data-delfile="${without.id}"]').closest('.pacts');
      return [...p.querySelectorAll(':scope > button, :scope > details > summary, :scope > a')].map((e) => e.textContent.trim()).join('|'); })()`);
    ok('24g edit: a reader upload\'s actions are Edit in MODAQ, Fix stats, Download, Delete',
      acts === 'Edit in MODAQ|Fix stats|Download ▾|Delete', acts);
    if (menu) {
      await js(`document.querySelector('.cellpanel [data-dlboth="${without.id}"]').closest('details').open = true; true`);
      const z = await download(`.cellpanel [data-dlboth="${menu.id}"]`);
      const entries = await readZip(new Uint8Array(z.bytes));
      ok('24g edit: Both downloads one zip of the qbj and the game, under their own names',
        z.name.endsWith('.zip') && JSON.stringify(entries.map((e) => e.name)) === JSON.stringify(menu.names)
          && !!parseMatch(JSON.parse(new TextDecoder().decode(entries[0].data)), { filename: entries[0].name })
          && !!JSON.parse(new TextDecoder().decode(entries[1].data)),
        [z.name, entries.map((e) => e.name), menu.names]);
    }
  }
}

await flow('24h. games of every shape in one hub');
/* ---------- 24h. games of every shape in one hub ----------
   One tournament holding each kind of upload the hub reads its own way: a
   reader game and its re-export with the teams the other way round, a
   reader upload with no game half, one from before MODAQ's own files rode
   along, .qbj files added by hand (compact, and indented with CRLF) with a
   game file, a forfeit, a team saved with a trailing space that the roster
   renames, a renamed player, a file that won't parse, and a game from a
   room since deleted. The hub lists, counts and exports them as it always
   has: each game once in the stats. Since 10/20 the QBJ bundle holds the
   same games: the re-export alone, and the upload with no game half as
   its .qbj. */
{
  const SHAPES = ['Alder', 'Birch', 'Cedar', 'Dogwood', 'Elm', 'Fir', 'Gum', 'Hazel'];
  const t = (await call('/api/tournaments', { method: 'POST', json: { name: 'UI E2E Shapes',
    slug: 'ui-e7-' + Math.random().toString(36).slice(2, 7) } })).body;
  capNames.shapesSlug = t.slug;
  capNames.shapesAdmin = t.admin_secret;
  const TA = '/a/' + t.admin_secret;
  const rooms = [];
  for (let k = 0; k < 4; k++) rooms.push((await call(TA + '/buckets', { method: 'POST', json: { room_name: 'Shape Room ' + (k + 1) } })).body);
  const reg = (name, extra = {}, players = Array.from({ length: PLAYERS }, (_, j) => ({ name: player(name, j) }))) =>
    ({ name: extra.name || name, teams: [{ name: extra.name || name, players, ...(extra.name ? { _formerNames: [name] } : {}) }] });
  const rosterOf = (regs) => JSON.stringify({ version: '2.1.1', objects: [{ type: 'Tournament', name: 'UI E2E Shapes', registrations: regs }] });
  await call(TA + '/roster?name=roster.qbj', { method: 'POST', body: rosterOf(SHAPES.map((n) => reg(n))) });
  for (const n of [1, 2]) await call(`${TA}/packet?round=${n}&name=P${n}.pdf`, { method: 'POST', body: 'PDF'.repeat(100) });
  await call(TA + '/start', { method: 'POST' });
  await call(TA, { method: 'POST', json: { published: true, current_round: 2 } });
  const up = async (k, round, name, body) =>
    (await call(`/b/${rooms[k].secret}/upload?round=${round}&name=${encodeURIComponent(name)}`, { method: 'POST', body })).body;
  const game = { players: [], cycles: [], packet: { tossups: [{ question: 'q', answer: 'a' }], bonuses: [] } };
  const reader = (qbj, extra = {}) => JSON.stringify({ qbj, game: { game, uiState: {} },
    modaq: { qbj: JSON.stringify(qbj, null, 4), game: JSON.stringify(game, null, 2) }, ...extra });
  const shapes = [];
  shapes.push(await up(0, 1, 'Round_1_Alder_Birch.qbtd.json', reader(matchFor(1, 'Alder', 'Birch', false))));
  shapes.push(await up(0, 1, 'Round_1_Birch_Alder.qbtd.json', reader(matchFor(1, 'Birch', 'Alder', false))));
  shapes.push(await up(1, 1, 'Round_1_Cedar_Dogwood.qbtd.json', JSON.stringify({ qbj: matchFor(1, 'Cedar', 'Dogwood', false), game: null })));
  shapes.push(await up(2, 1, 'Round_1_Elm_Fir.qbtd.json', JSON.stringify({ qbj: matchFor(1, 'Elm', 'Fir', false), game: { game, uiState: {} } })));
  shapes.push(await up(3, 1, 'Round_1_Gum_Hazel.qbj', JSON.stringify(matchFor(1, 'Gum', 'Hazel', false))));
  shapes.push(await up(0, 2, 'Round_2_Alder_Cedar.qbj', JSON.stringify(matchFor(2, 'Alder', 'Cedar', false))));
  shapes.push(await up(0, 2, 'Round_2_Alder_Cedar_Game.json', JSON.stringify(game, null, 2)));
  shapes.push(await up(1, 2, 'Round_2_Birch_Dogwood.qbj', JSON.stringify(matchFor(2, 'Birch', 'Dogwood', true), null, 2).replace(/\n/g, '\r\n')));
  shapes.push(await up(2, 2, 'Round_2_Elm_Gum_Forfeit.qbj', JSON.stringify(forfeitQbj(2, 'Elm', 'Gum'))));
  const spaced = matchFor(2, 'Fir', 'Hazel', false);
  spaced.match_teams[0].team.name = 'Fir ';
  shapes.push(await up(3, 2, 'Round_2_Fir_Hazel.qbj', JSON.stringify(spaced)));
  shapes.push(await up(3, 2, 'Round_2_broken.qbj', '{"match_teams": "no"}'));
  ok('24h shapes: every upload is taken (one of them with its error)', shapes.length === 11
    && shapes.filter((x) => x && x.error).length === 1, shapes.map((x) => x && (x.error || x.kind)));
  // mid-tournament: Fir is Spruce now, and Alder's first player has a new name
  const alder = Array.from({ length: PLAYERS }, (_, j) => (j ? { name: player('Alder', j) } : { name: 'Alder Renamed', _formerNames: [player('Alder', 0)] }));
  await call(TA + '/roster?name=roster.qbj', { method: 'POST', body: rosterOf(SHAPES.map((n) => (n === 'Fir' ? reg('Fir', { name: 'Spruce' })
    : n === 'Alder' ? reg('Alder', {}, alder) : reg(n)))) });
  // a room deleted after its game came in
  await call(`${TA}/buckets/${rooms[3].id}`, { method: 'DELETE' });

  await openHubOf(t.admin_secret);
  await capPanes('24h', t.admin_secret);
  await openHubOf(t.admin_secret);
  await showStats('stats of every shape');
  const note = await text('#statsnote');
  capJson('stats', '24h', { note, out: await js(`document.querySelector('#statsout').innerText`) });
  ok('24h shapes: the stats count the re-exported game once (8 games)', note === '8 games in these stats', note);
  const zip = await readZip(new Uint8Array((await menu('dlzip')).bytes));
  const zn = zip.map((e) => e.name);
  // the games the stats count, the newest upload of each: the game re-read
  // with its teams the other way round is in it once
  ok('24h shapes: the QBJ bundle holds the re-exported game once, as its newest upload',
    zn.filter((n) => /^round-1\/Round_1_(Alder_Birch|Birch_Alder)(\.qbj|_Game\.json)$/.test(n)).join()
      === 'round-1/Round_1_Birch_Alder.qbj,round-1/Round_1_Birch_Alder_Game.json', zn);
  ok('24h shapes: one .qbj per game the stats count (8)', zn.filter((n) => /^round-\d+\/.*\.qbj$/.test(n)).length === 8, zn);
  {
    // a reader upload saved without its game half: its .qbj as its own
    // download gives it, and no game file, as its download has none
    const f = (await call(TA)).body.files.find((x) => x.filename === 'Round_1_Cedar_Dogwood.qbtd.json');
    const own = await fetch(`${BASE}${TA}/file?key=${encodeURIComponent(f.r2_key)}&part=qbj`);
    const ownGame = await fetch(`${BASE}${TA}/file?key=${encodeURIComponent(f.r2_key)}&part=game`);
    const inZip = zip.find((e) => e.name === 'round-1/Round_1_Cedar_Dogwood.qbj');
    const ownText = await own.text();
    ok('24h shapes: a reader upload without its game half gives its .qbj, as its own download', !!inZip && own.status === 200
      && new TextDecoder().decode(inZip.data) === ownText && ownGame.status === 404 && !zn.includes('round-1/Round_1_Cedar_Dogwood_Game.json'),
    { names: zn, status: [own.status, ownGame.status] });
  }
  for (const id of ['dlyft4', 'dlyft3', 'dlreport']) await menu(id);
  await click('#dlmenu');
  await waitJs(`!document.querySelector('#dlpanel').hidden`, 'the menu');
  await click('#rebuild');
  await waitJs(`/Stats data rebuilt/.test(document.querySelector('#msg').textContent)`, 'the shapes rebuilt', 20000);
  await tick();
  await goto(`${PAGES}/t.html?t=${t.slug}#stats`);
  await waitJs(`document.querySelectorAll('#out td').length > 0`, 'the shapes public stats', 20000);
  capJson('dom', '24h-public-stats', { text: await js(`document.getElementById('out').innerText`) });
}

await flow('25. no page errors anywhere');
/* ---------- 25. no page errors anywhere ---------- */

ok('25 no uncaught page errors on any page', pageErrors.length === 0, pageErrors);
ok('25 no save asked about a schedule or roster saved in another tab', !dialogs.some((x) => conflictAsks.includes(x)),
  dialogs.filter((x) => conflictAsks.includes(x)));

if (CAPTURE) {
  // the pages' Worker requests, counted by section, page and route
  const counts = {};
  for (const r of capReqs) {
    const k = [r.flow, r.page, r.route].join(' | ') + (r.type === 'Preflight' ? ' (preflight)' : '');
    counts[k] = (counts[k] || 0) + 1;
  }
  capJson('requests', 'cdp', counts);
  capJson('requests', 'bodies', await Promise.all(capBodies.map(async (b) => ({ flow: b.flow, route: b.route, body: await b.body }))));
  if (PAGE_BASE !== BASE) {
    try { capJson('requests', 'proxy', await (await fetch(PAGE_BASE + '/__log')).json()); } catch (e) { capJson('requests', 'proxy', { error: e.message }); }
  }
  capJson('names', 'run', capNames);
}

ws.close();
cleanup();
try { rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* leave it */ }
console.log(`(${((Date.now() - started) / 1000).toFixed(1)}s)`);
summary('ui e2e');
process.exit(process.exitCode || 0);
