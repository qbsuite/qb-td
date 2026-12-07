#!/usr/bin/env node
// ui_full_sets.js — question sets, driven in a real headless Chrome the way
// an editor and a mirror's director use them: the home page's Tournament /
// Set switch and its "Your sets" list (index.html), a set's dashboard
// (set.html: Packets and Extras, Sites, Stats, Settings with the three-way
// locks, buzzpoints passwords and MODAQ settings), a site's invite page
// (index.html?i=), a site's own hub with the set's locks, and the public
// set page (s.html).
// Each check asserts what a person sees — the page's text, which buttons
// are there and enabled, dialogs, downloaded files opened and read — or
// what the page sent to the Worker, never the page's internals.
//
// Run it (nothing else needed; it starts and stops its own servers):
//   node tests/ui_full_sets.js
// It starts, on a fresh local database:
//   - the Worker: wrangler dev --local on 127.0.0.1:9671 (--test-scheduled,
//     inspector 9679), with no secrets, so it reaches nothing outside;
//   - the app's pages on http://localhost:9672 (a small static server here);
//   - headless Chrome, DevTools on 9673.
// Every page is loaded with ?server=<the local Worker>&live=off. Packets are
// JSON only (a .docx would go to the outside YAPP parser), and the browser
// blocks production hosts; one check at the end fails if any page tried to
// reach a host other than this machine.
//
// Before vs after (the code before the 10/19-10/20 changes is 173a444):
//   mkdir -p /tmp/qbtd-before
//   git -C <repo> archive 173a444 app worker | tar -x -C /tmp/qbtd-before
//   QBTD_ROOT=/tmp/qbtd-before node tests/ui_full_sets.js > /tmp/sets-before.txt
//   node tests/ui_full_sets.js > /tmp/sets-after.txt
//   diff <(grep -E '^(  ok|FAIL)' /tmp/sets-before.txt | cut -c1-160) \
//        <(grep -E '^(  ok|FAIL)' /tmp/sets-after.txt | cut -c1-160)
// git archive copies the two folders out without touching any checkout (a
// `git worktree add` of 173a444 works too). QBTD_ROOT points the stack at
// that copy's app/ and worker/ (and its schema.sql); this file, its zip
// reader and wrangler stay this checkout's, so the copy needs no npm install.
// Checks named "[changed: <release note>]" expect what an approved 10/19
// change brought, so they are the ones expected to fail on the older code.
// The older code also throws in set.html once a set has a packet (the
// Remove-packet row's missing anchor), which the last check reports.
// Checks marked "(known bug …)" pass while a reported bug still reproduces
// and print a note once it no longer does.
//
// Options (environment):
//   QBTD_ROOT                  the checkout whose app/ and worker/ are tested
//   QBTD_SETS_WORKER_PORT      9671    QBTD_SETS_PAGES_PORT      9672
//   QBTD_CDP_PORT              9673    QBTD_SETS_INSPECTOR_PORT  9679
//   QBTD_SETS_KEEP=1           keep the temporary folder (database, downloads, logs)
//   CHROME                     the Chrome binary
//   QBTD_BASE, QBTD_PAGES, QBTD_PERSIST   use a stack that is already running
//                              (tools/e2e_stack.mjs prints them) instead

import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeZip, readZip } from '../app/engine/zip.js';
import { buzzCredentials } from '../app/js/buzzkey.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TOOLS = path.resolve(HERE, '..');
const ROOT = path.resolve(process.env.QBTD_ROOT || TOOLS);
const WRANGLER = path.join(TOOLS, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const portOf = (name, dflt) => Number(process.env[name] || dflt);
const W_PORT = portOf('QBTD_SETS_WORKER_PORT', 9671);
const P_PORT = portOf('QBTD_SETS_PAGES_PORT', 9672);
const CDP_PORT = portOf('QBTD_CDP_PORT', 9673);
const I_PORT = portOf('QBTD_SETS_INSPECTOR_PORT', 9679);
const KEEP = process.env.QBTD_SETS_KEEP === '1';
const startedAt = Date.now();
const tmp = mkdtempSync(path.join(tmpdir(), 'qbtd-sets-ui-'));
const dlDir = path.join(tmp, 'downloads');
const fxDir = path.join(tmp, 'fixtures');
mkdirSync(dlDir, { recursive: true });
mkdirSync(fxDir, { recursive: true });
const WENV = { ...process.env, WRANGLER_SEND_METRICS: 'false', NO_UPDATE_NOTIFIER: '1' };
const RUN = Math.random().toString(36).slice(2, 7);
const DAY = 24 * 3600 * 1000;

// the 10/19 release notes these checks follow (app/changelog.txt)
const CH = {
  lock: '[changed: Turning off mirror buzzpoints is no longer undone by adding or removing a packet or changing the format afterward.]',
  modaq: '[changed: The parse review says when MODAQ will not load a packet, for example a bonus with no point values.]',
  ledger: "[changed: A question ledger or category map that can't be read is left as it is, and the editor says so, instead of being overwritten.]",
  many: '[changed: Packet uploads and removals work for sets with many mirrors.]',
  dl: '[changed: Game downloads and public page updates use less server time.]',
  tb: '[changed: The Live Hub fetches the tiebreaker pool only when it has changed.]',
  bye: "[changed: The set page no longer waits on a mirror's Bye Room before showing a round as finished.]",
  room: '[changed: Renaming a room updates the room name shown with buzzes on set pages.]',
};

/* ---------- tally ---------- */

let passed = 0;
let failed = 0;
const knownNotes = [];
function ok(name, cond, extra) {
  if (cond) { passed++; console.log('  ok', name); return; }
  failed++;
  let more = '';
  if (extra !== undefined) more = typeof extra === 'string' ? extra : JSON.stringify(extra);
  console.error('FAIL', name, more.length > 900 ? more.slice(0, 900) + '…' : more);
}
// a check whose body may throw: a throw fails it with the reason
async function check(name, fn) {
  let v;
  try { v = await fn(); } catch (e) { ok(name, false, e.message); return; }
  ok(name, v === true, v);
}
// A reported bug, checked as it behaves now: it passes while the bug
// reproduces, and says so once it no longer does (the check then needs
// its expected result turned around).
function knownBug(name, reproduces, extra) {
  passed++;
  if (reproduces) console.log('  ok', name, '(known bug, still reproduces)');
  else {
    knownNotes.push(name);
    console.log('  ok', name, '(NOTE: this known bug no longer reproduces; update the check)', extra === undefined ? '' : JSON.stringify(extra).slice(0, 400));
  }
}

/* ---------- the stack: a dev Worker, the pages, Chrome ---------- */

const kids = [];
const servers = [];
function stopAll() {
  for (const k of kids) {
    try { process.kill(-k.pid, 'SIGTERM'); } catch (e) { try { k.kill('SIGTERM'); } catch (e2) { /* gone */ } }
  }
  for (const s of servers) { try { s.close(); } catch (e) { /* closed */ } }
  kids.length = 0;
  servers.length = 0;
}
process.on('exit', stopAll);
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { stopAll(); process.exit(130); });

const until = async (fn, label, ms = 15000) => {
  const end = Date.now() + ms;
  let last;
  for (;;) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    if (Date.now() > end) throw new Error('timed out: ' + label + (last instanceof Error ? ' (' + last.message + ')' : ''));
    await new Promise((r) => setTimeout(r, 60));
  }
};
const portBusy = (port) => new Promise((res) => {
  const s = createConnection(port, '127.0.0.1');
  s.on('connect', () => { s.end(); res(true); });
  s.on('error', () => res(false));
});

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8', '.woff2': 'font/woff2', '.wasm': 'application/wasm' };
// the app's static files, as GitHub Pages serves them (no caching here)
function staticServer(root, port) {
  const server = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    let file = path.join(root, decodeURIComponent(u.pathname));
    if (!file.startsWith(root)) { res.writeHead(403); res.end(); return; }
    try { if (statSync(file).isDirectory()) file = path.join(file, 'index.html'); } catch (e) { /* missing */ }
    if (!existsSync(file)) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found'); return; }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(readFileSync(file));
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

let BASE;
let PAGES;
let STATE;
const external = !!(process.env.QBTD_BASE && process.env.QBTD_PAGES && process.env.QBTD_PERSIST);
if (external) {
  BASE = process.env.QBTD_BASE.replace(/\/$/, '');
  PAGES = process.env.QBTD_PAGES.replace(/\/$/, '');
  STATE = path.resolve(process.env.QBTD_PERSIST);
} else {
  for (const p of [W_PORT, P_PORT, CDP_PORT, I_PORT]) {
    if (p < 9600 || p > 9699) { console.error('ports must be 9600-9699'); process.exit(2); }
    if (await portBusy(p)) { console.error(`port ${p} is in use; pick others (see the header)`); process.exit(2); }
  }
  STATE = path.join(tmp, 'state');
  mkdirSync(STATE, { recursive: true });
  execFileSync(process.execPath, [WRANGLER, 'd1', 'execute', 'qb-td', '--local', '--file', 'schema.sql', '--persist-to', STATE],
    { cwd: path.join(ROOT, 'worker'), env: WENV, stdio: 'ignore' });
  const log = openSync(path.join(tmp, 'wrangler_dev.log'), 'a');
  kids.push(spawn(process.execPath, [WRANGLER, 'dev', '--local', '--port', String(W_PORT), '--ip', '127.0.0.1', '--test-scheduled',
    '--persist-to', STATE, '--var', `ALLOWED_ORIGIN:http://localhost:${P_PORT}`, '--var', 'LIVE_ROOMS:0', '--show-interactive-dev-session=false',
    '--inspector-port', String(I_PORT)], { cwd: path.join(ROOT, 'worker'), env: WENV, stdio: ['ignore', log, log], detached: true }));
  servers.push(await staticServer(path.join(ROOT, 'app'), P_PORT));
  BASE = `http://127.0.0.1:${W_PORT}`;
  PAGES = `http://localhost:${P_PORT}`;
  await until(async () => (await fetch(BASE + '/')).ok, 'the dev Worker (see ' + path.join(tmp, 'wrangler_dev.log') + ')', 120000);
}
console.log(`stack: Worker ${BASE}, pages ${PAGES}, code under test ${ROOT}`);

/* ---------- the Worker, its database and its bucket, from Node ---------- */

const wrangler = (args) => execFileSync(process.execPath, [WRANGLER, ...args],
  { cwd: path.join(ROOT, 'worker'), env: WENV, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
// rows of the last statement (several may be given, ;-separated)
function d1(sql) {
  const out = wrangler(['d1', 'execute', 'qb-td', '--local', '--json', '--command', sql, '--persist-to', STATE]);
  const parsed = JSON.parse(out.slice(out.search(/^\[/m)));
  return parsed[parsed.length - 1].results;
}
const r2file = () => path.join(tmp, 'r2-' + Math.random().toString(36).slice(2));
function r2get(key) {
  const f = r2file();
  wrangler(['r2', 'object', 'get', 'qb-td-data/' + key, '--local', '--file', f, '--persist-to', STATE]);
  const b = readFileSync(f);
  rmSync(f);
  return b;
}
function r2put(key, body) {
  const f = r2file();
  writeFileSync(f, body);
  wrangler(['r2', 'object', 'put', 'qb-td-data/' + key, '--local', '--file', f, '--persist-to', STATE]);
  rmSync(f);
}
const r2del = (key) => wrangler(['r2', 'object', 'delete', 'qb-td-data/' + key, '--local', '--persist-to', STATE]);

// The wrangler CLI resets the dev server's keep-alive sockets: one retry
// on a fresh connection.
async function fetchRetry(url, opts) {
  for (let attempt = 0; ; attempt++) {
    try { return await fetch(url, opts); } catch (e) {
      if (attempt >= 2) throw e;
      await new Promise((r) => setTimeout(r, 300));
    }
  }
}
async function call(p, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (opts.json !== undefined) {
    headers['Content-Type'] = 'application/json';
    opts = { ...opts, body: JSON.stringify(opts.json) };
  }
  const res = await fetchRetry(BASE + p, { ...opts, headers });
  const ct = res.headers.get('content-type') || '';
  const body = ct.includes('json') ? await res.json() : await res.text();
  return { status: res.status, body };
}
async function api(p, opts) {
  const r = await call(p, opts);
  if (r.status !== 200) throw new Error(`${opts && opts.method || 'GET'} ${p} -> ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}
const tick = async () => { const r = await fetchRetry(BASE + '/__scheduled'); await r.text(); };
const setDetail = (secret) => api('/s/' + secret);
const settingsOf = async (secret) => JSON.parse((await setDetail(secret)).set.settings || '{}');
const packetsOf = async (secret) => (await setDetail(secret)).packets;
const ledgerOf = async (secret) => (await call(`/s/${secret}/ledger`)).body;
const noQs = (file) => file;
async function createSetApi(name, slug) {
  const b = await api('/api/sets', { method: 'POST', json: { name, slug } });
  return { secret: b.admin_secret, slug: b.slug, name: b.name, id: b.id, closes: b.closes };
}
const uploadApi = (secret, packet, name, body) =>
  api(`/s/${secret}/packet?packet=${packet}&name=${encodeURIComponent(name)}`, { method: 'POST', body });
// a mirror started from a fresh invite, the way the invite page does it
// (the TD names nothing: the URL name rides on the invite, as an older
// one's could, and the tournament is named after the site's label)
async function startMirrorApi(secret, name, slug) {
  const inv = await api(`/s/${secret}/mirrors`, { method: 'POST', json: { name, slug } });
  const t = await api('/i/' + inv.invite, { method: 'POST', json: {} });
  return { mirrorId: inv.id, invite: inv.invite, admin: t.admin_secret, tid: t.id, slug: t.slug };
}

/* ---------- Chrome over the DevTools protocol ---------- */

const chromeDir = path.join(tmp, 'chrome');
kids.push(spawn(CHROME, ['--headless=new', `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${chromeDir}`,
  '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars', '--disable-background-networking',
  '--disable-component-update', '--disable-sync', '--disable-features=Translate,OptimizationHints,MediaRouter', 'about:blank'],
{ stdio: 'ignore', detached: true }));
const wsUrl = await until(async () => (await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json()).webSocketDebuggerUrl,
  'Chrome to start', 30000);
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
const deadline = (p, ms, what) => Promise.race([p, new Promise((_, rej) =>
  setTimeout(() => rej(new Error('no ' + what + ' within ' + ms + 'ms')), ms))]);
const send = (method, params = {}, sessionId) => {
  const id = ++msgId;
  ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  return deadline(new Promise((res, rej) => pending.set(id, { res, rej, method })), 60000, 'reply to ' + method);
};
const once = (pred, ms = 20000, what = 'browser event') => deadline(new Promise((res) => {
  const fn = (m) => { if (pred(m)) { listeners.splice(listeners.indexOf(fn), 1); res(m); } };
  listeners.push(fn);
}), ms, what);
const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
const S = (method, params) => send(method, params, sessionId);

const pageErrors = [];
const dialogs = [];
let dialogAccept = true;   // false: the next confirm() is answered Cancel
const netLog = [];         // {method, url, type}
const offHost = [];        // requests for anything but this machine
const downloads = new Map();
const pausedQmap = [];     // requests held by the ledger-race check
let here = 'about:blank';
listeners.push((m) => {
  if (m.method === 'Browser.downloadWillBegin') downloads.set(m.params.guid, { name: m.params.suggestedFilename, done: false });
  if (m.method === 'Browser.downloadProgress' && m.params.state === 'completed') {
    const d = downloads.get(m.params.guid);
    if (d) d.done = true;
  }
  if (m.sessionId !== sessionId) return;
  if (m.method === 'Page.javascriptDialogOpening') {
    dialogs.push(m.params.message);
    S('Page.handleJavaScriptDialog', { accept: dialogAccept });
  } else if (m.method === 'Runtime.exceptionThrown') {
    const d = m.params.exceptionDetails;
    pageErrors.push(here + ': ' + ((d.exception && d.exception.description) || d.text));
  } else if (m.method === 'Page.frameNavigated' && !m.params.frame.parentId) {
    here = m.params.frame.url;
  } else if (m.method === 'Network.requestWillBeSent') {
    const r = m.params.request;
    netLog.push({ method: r.method, url: r.url, type: m.params.type || '' });
    if (/^(https?|wss?):/.test(r.url) && !['localhost', '127.0.0.1'].includes(new URL(r.url).hostname)) offHost.push(r.url);
  } else if (m.method === 'Fetch.requestPaused') {
    pausedQmap.push(m.params);
  }
});
await S('Page.enable');
await S('Runtime.enable');
await S('DOM.enable');
await S('Network.enable');
await S('Network.setCacheDisabled', { cacheDisabled: true });
// production and the outside parser are out of reach for these pages
await S('Network.setBlockedURLs', { urls: ['*quizbowlreader.com*', '*workers.dev*', '*github.io*', '*githubusercontent.com*',
  '*github.com*', '*cloudflare.com*', '*googleapis.com*', '*gstatic.com*'] });
await S('Page.setInterceptFileChooserDialog', { enabled: true });
await S('Emulation.setFocusEmulationEnabled', { enabled: true });
const ORIGIN = new URL(PAGES).origin;
const grantClipboard = () => send('Browser.grantPermissions', { origin: ORIGIN, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] });
await grantClipboard();
await send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: dlDir, eventsEnabled: true });
const desktop = (height = 1000) => S('Emulation.setDeviceMetricsOverride', { width: 1280, height, deviceScaleFactor: 1, mobile: false });
await desktop();

/* ---------- page helpers ---------- */

const q = (s) => JSON.stringify(s);
async function js(expression) {
  const r = await S('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
  if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text);
  return r.result.value;
}
async function seen() {
  try {
    return ' — page: ' + await js(`((document.querySelector('#msg') || {}).textContent || '') + ' || '
      + document.body.innerText.replace(/\\s+/g, ' ').slice(0, 500)`);
  } catch (e) { return ''; }
}
async function waitJs(expr, label, ms = 15000) {
  try { return await until(() => js(expr), label, ms); } catch (e) { throw new Error(e.message + await seen()); }
}
const click = (sel) => js(`(() => { const e = document.querySelector(${q(sel)});
  if (!e) throw new Error('nothing matches ' + ${q(sel)}); e.click(); return true; })()`);
const fill = (sel, value, events = ['input', 'change']) => js(`(() => {
  const e = document.querySelector(${q(sel)}); if (!e) throw new Error('nothing matches ' + ${q(sel)});
  e.value = ${q(value)}; for (const t of ${q(events)}) e.dispatchEvent(new Event(t, { bubbles: true }));
  return true; })()`);
const text = (sel) => js(`((document.querySelector(${q(sel)}) || {}).textContent || '').replace(/\\s+/g, ' ').trim()`);
const exists = (sel) => js(`!!document.querySelector(${q(sel)})`);
const msgText = () => js(`document.querySelector('#msg').textContent`);
const msgBad = () => js(`document.querySelector('#msg').classList.contains('bad')`);
const clearMsg = () => js(`(() => { const m = document.querySelector('#msg'); if (m) m.textContent = ''; return true; })()`);
async function waitMsg(re, label) {
  await waitJs(`${re}.test(document.querySelector('#msg').textContent)`, label || 'the message ' + re);
  return msgText();
}
const clipboard = () => js('navigator.clipboard.readText()');
const workerReqs = (since) => netLog.slice(since).filter((r) => r.url.startsWith(BASE) && r.method !== 'OPTIONS' && r.type !== 'Preflight');
// a short settle, only where a check is that something does NOT happen
const settle = (ms = 400) => js(`new Promise((r) => setTimeout(() => r(true), ${ms}))`);

function pageUrl(file, params = {}) {
  const u = new URL(PAGES + '/' + file);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  u.searchParams.set('server', BASE);
  u.searchParams.set('live', 'off');
  return u.href;
}
async function goto(url) {
  const loaded = once((m) => m.sessionId === sessionId && m.method === 'Page.loadEventFired', 30000, 'load of ' + url);
  await S('Page.navigate', { url });
  await loaded;
}
const open = (file, params) => goto(pageUrl(file, params));
async function toTab(key) {
  await click(`[data-settab="${key}"]`);
  await waitJs(`document.querySelector('[data-settab="${key}"]').classList.contains('on')`, 'the ' + key + ' tab');
}
async function openSet(secret, tab = 'packets') {
  await open('set.html', { a: secret });
  await waitJs(`!!document.querySelector('[data-settab]') && !!document.querySelector('#setbody').children.length`, 'the set dashboard');
  if (tab !== 'packets') await toTab(tab);
  else await waitJs(`!!document.querySelector('.pktable')`, 'the packet slots');
}
async function pick(sel, files) {
  const opened = once((m) => m.sessionId === sessionId && m.method === 'Page.fileChooserOpened', 10000, 'a file chooser from ' + sel);
  await click(sel);
  const { params } = await opened;
  await S('DOM.setFileInputFiles', { backendNodeId: params.backendNodeId, files });
}
async function download(trigger, label) {
  const before = new Set(downloads.keys());
  await trigger();
  const guid = await until(() => [...downloads.keys()].find((g) => !before.has(g) && downloads.get(g).done), 'the download of ' + label, 30000);
  return { name: downloads.get(guid).name, bytes: readFileSync(path.join(dlDir, guid)) };
}
// real DOM drag events with a DataTransfer, as a mouse drag fires them
const dragOnto = (fromExpr, toExpr) => js(`(() => {
  const from = ${fromExpr}; const to = ${toExpr};
  if (!from || !to) throw new Error('drag: nothing to drag from (' + !!from + ') or onto (' + !!to + ')');
  const dt = new DataTransfer();
  const ev = (el, type) => el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
  ev(from, 'dragstart'); ev(to, 'dragenter'); ev(to, 'dragover'); ev(to, 'drop'); ev(from, 'dragend');
  return true; })()`);
const chipExpr = (name) => `[...document.querySelectorAll('[data-chip]')].find((c) => c.textContent.trim().startsWith(${q(name)}))`;
const slotExpr = (n) => `document.querySelector('.slot[data-round="${n}"]')`;
const chips = () => js(`[...document.querySelectorAll('[data-chip]')].map((c) => c.textContent.replace(/\\s+/g, ' ').trim())`);
// every sample of `fn` (page source of a function) as the DOM changes, until samples()
async function observe(fn) {
  await js(`(() => { window.__samples = []; let last = null;
    const take = () => { let v; try { v = JSON.stringify((${fn})()); } catch (e) { v = 'null'; }
      if (v !== last) { last = v; window.__samples.push(JSON.parse(v)); } };
    take(); if (window.__obs) window.__obs.disconnect();
    window.__obs = new MutationObserver(take);
    window.__obs.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
    return true; })()`);
}
const samples = () => js(`(() => { if (window.__obs) window.__obs.disconnect(); return window.__samples || []; })()`);
const slotRows = () => js(`[...document.querySelectorAll('.pktable tr.slot')].map((tr) => ({
  n: Number(tr.dataset.round), label: tr.querySelector('.pkn').textContent,
  file: tr.querySelector('.pkfile').textContent.replace(/\\s+/g, ' ').trim(), warn: tr.classList.contains('warn'),
  pick: (tr.querySelector('[data-pickround]') || {}).title || null, preview: !!tr.querySelector('[data-preview]'),
  dl: tr.querySelector('a.icon[download]') ? tr.querySelector('a.icon[download]').getAttribute('href') : null,
  drag: !!tr.querySelector('[data-move]') }))`);
// this device's sets as the home page lists them ("Your sets")
const homeSetRows = () => js(`[...document.querySelectorAll('details[data-fold="sets"] .trow')].map((r) => { const a = r.querySelector('a.nm');
  return { name: a.textContent, href: a.getAttribute('href'), muted: a.classList.contains('muted'), st: r.querySelector('.st').textContent,
    forget: (r.querySelector('[data-forgetset]') || {}).textContent || null }; })`);
const shortDay = (ms) => js(`new Date(${ms}).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })`);
const longDay = (ms) => js(`new Date(${ms}).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })`);
// the Settings tab's lock table: [label, [[button, on], …]]
// the three-way locks (the Set is clear row is its own switch)
const lockTable = () => js(`[...document.querySelectorAll('.locktable tr')].filter((tr) => tr.querySelector('[data-lock]')).map((tr) => [tr.querySelector('td').firstChild.textContent.trim(),
  [...tr.querySelectorAll('[data-lock]')].map((b) => [b.textContent, b.classList.contains('on')])])`);
const lockOn = async (label) => { const row = (await lockTable()).find((r) => r[0] === label); return row ? (row[1].find((x) => x[1]) || [null])[0] : null; };
const storedLinks = () => js(`JSON.parse(localStorage.getItem('qbtdSetLinks') || '[]')`);
const today = () => js(`new Date().toLocaleDateString()`);

/* ---------- fixtures: JSON packets only ---------- */

function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
// made-up words, so no two questions share phrasing by accident
const SYL = ['ka', 'lo', 'mi', 'ne', 'ru', 'sa', 'to', 'vi', 'ze', 'po', 'qu', 'de', 'fa', 'gi', 'ho', 'ju',
  'bel', 'dor', 'fen', 'gal', 'hun', 'lir', 'mor', 'nas', 'pel', 'rin', 'sol', 'tav', 'ulm', 'wen', 'yor', 'zan'];
function wordsFrom(seed) {
  const r = prng(seed);
  const word = () => [0, 1, 2].map(() => SYL[Math.floor(r() * SYL.length)]).join('');
  return (n) => Array.from({ length: n }, word).join(' ');
}
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const CATS = ['History', 'Literature', 'Science', 'Fine Arts'];
// a packet the parse review finds nothing wrong with
function cleanPacket(seed, { tossups = 4, bonuses = 4, meta = false, diff = false } = {}) {
  const w = wordsFrom(seed);
  return {
    tossups: Array.from({ length: tossups }, (_, i) => ({
      question: `${cap(w(30))}. For 10 points, name this ${w(2)}.`,
      answer: `<b><u>${cap(w(1))}</u></b> [accept ${w(1)}]`,
      category: CATS[i % CATS.length],
      ...(meta ? { metadata: `Editor ${i + 1}, ${CATS[i % CATS.length]}` } : {}),
    })),
    bonuses: Array.from({ length: bonuses }, (_, i) => ({
      leadin: `${cap(w(10))}. For 10 points each:`,
      parts: [0, 1, 2].map(() => `${cap(w(8))}.`),
      answers: [0, 1, 2].map(() => `<b>${cap(w(1))}</b>`),
      values: [10, 10, 10],
      category: CATS[(i + 1) % CATS.length],
      ...(diff && i === 0 ? { difficultyModifiers: ['e', 'm', 'h'] } : {}),
    })),
  };
}
const clone = (x) => JSON.parse(JSON.stringify(x));
const labelOf = (tu) => /<u>([^<]+)<\/u>/.exec(tu.answer)[1];
const reword = (tu) => ({ ...tu, question: tu.question.replace(/^((?:\S+ ){5})\S+/, '$1reworded') });
function fx(rel, data) {
  const p = path.join(fxDir, rel);
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, typeof data === 'string' || data instanceof Uint8Array ? data : JSON.stringify(data));
  return p;
}

const A_P1 = cleanPacket(101);
const A_P2 = cleanPacket(202, { meta: true, diff: true });
const A_P3 = cleanPacket(303);
const A_P1v2 = clone(A_P1);
A_P1v2.tossups[0] = reword(A_P1.tossups[0]);
A_P1v2.tossups[2] = clone(A_P2.tossups[3]);
const A_NEWP = cleanPacket(505, { tossups: 1, bonuses: 1 });
// a tossup inserted at the top and a bonus added at the end (5 and 5: no count warning)
const A_P1v4 = { tossups: [A_NEWP.tossups[0], ...clone(A_P1v2.tossups)], bonuses: [...clone(A_P1v2.bonuses), A_NEWP.bonuses[0]] };

// every parse warning the review gives, and every MODAQ-will-not-load one
const W = wordsFrom(909);
const okTu = (extra = '') => `${cap(W(30))}${extra}. For 10 points, name this ${W(2)}.`;
const WARN = {
  tossups: [
    { question: '', answer: '<b>Empty question</b>', category: 'History' },
    { question: 'Short question here. For 10 points, name it.', answer: '<b>Shorty</b>', category: 'History' },
    { question: `${cap(W(230))}. For 10 points, name this.`, answer: '<b>Longform</b>', category: 'History' },
    { question: okTu(), answer: '', category: 'History' },
    { question: okTu(), answer: W(45), category: 'History' },
    { question: okTu(' ANSWER: leaked'), answer: '<b>Leaky</b>', category: 'History' },
    { question: '1. ' + okTu(), answer: '<b>Labelled</b>', category: 'History' },
    { question: `${cap(W(10))} (*) ${W(10)} (*) ${W(10)}. For 10 points, name this.`, answer: '<b>Twopower</b>', category: 'History' },
    { question: `${cap(W(30))}. Name this ${W(2)}.`, answer: '<b>Shared</b>', category: 'History' },
    { question: `${cap(W(15))} (*) ${W(15)}. For 10 points, name this.`, answer: '<b>Shared</b>', metadata: 5 },
  ],
  bonuses: [
    { leadin: 'Two parts here. For 10 points each:', parts: [`${cap(W(6))}.`, `${cap(W(6))}.`], answers: ['<b>Ba</b>', '<b>Bb</b>'], values: [10, 10], category: 'Science' },
    { leadin: 'Few answers. For 10 points each:', parts: [`${cap(W(6))}.`, `${cap(W(6))}.`, `${cap(W(6))}.`], answers: ['<b>Ca</b>', '<b>Cb</b>'], values: [10, 10, 10], category: 'Science' },
    { leadin: 'An empty part. For 10 points each:', parts: [`${cap(W(6))}.`, '', `${cap(W(6))}.`], answers: ['<b>Da</b>', '<b>Db</b>', '<b>Dc</b>'], values: [10, 10, 10], category: 'Science' },
    { leadin: 'A marker left in. For 10 points each:', parts: [`[10] ${cap(W(6))}.`, `${cap(W(6))}.`, `${cap(W(6))}.`], answers: ['<b>Ea</b>', '<b>Eb</b>', '<b>Ec</b>'], values: [10, 10, 10], category: 'Science' },
    { leadin: 'A short part. For 10 points each:', parts: [`${cap(W(6))}.`, `${cap(W(6))}.`, 'Too short.'], answers: ['<b>Fa</b>', '<b>Fb</b>', '<b>Fc</b>'], values: [10, 10, 10], category: 'Science' },
    { leadin: 'An empty answer. For 10 points each:', parts: [`${cap(W(6))}.`, `${cap(W(6))}.`, `${cap(W(6))}.`], answers: ['<b>Ga</b>', '', '<b>Gc</b>'], values: [10, 10, 10], category: 'Science' },
    { leadin: 'Values short. For 10 points each:', parts: [`${cap(W(6))}.`, `${cap(W(6))}.`, `${cap(W(6))}.`], answers: ['<b>Ha</b>', '<b>Hb</b>', '<b>Hc</b>'], values: [10, 10], category: 'Science' },
    { leadin: 'A zero value. For 10 points each:', parts: [`${cap(W(6))}.`, `${cap(W(6))}.`, `${cap(W(6))}.`], answers: ['<b>Ia</b>', '<b>Ib</b>', '<b>Ic</b>'], values: [10, 0, 10], category: 'Science' },
    { leadin: '', parts: [`${cap(W(6))}.`, `${cap(W(6))}.`, `${cap(W(6))}.`], answers: ['<b>Ja</b>', '<b>Jb</b>', '<b>Jc</b>'], values: [10, 10, 10], category: 'Science' },
    { leadin: 'No values at all. For 10 points each:', parts: [`${cap(W(6))}.`, `${cap(W(6))}.`, `${cap(W(6))}.`], answers: ['<b>Ka</b>', '<b>Kb</b>', '<b>Kc</b>'], category: 'Science', metadata: { editor: 'X' } },
    { leadin: [`Lead in as a list ${W(4)}. For 10 points each:`], parts: [`${cap(W(6))}.`, [`${W(5)}`], `${cap(W(6))}.`], answers: ['<b>La</b>', '<b>Lb</b>', [`${W(2)}`]], values: [10, 10, 10], category: 'Science' },
    5,
  ],
};
const WARN_EXPECTED = {
  T1: ['no question text'], T2: [/^very short \(\d+ words\)$/],
  T3: [/^very long \(\d+ words\) — two questions run together\?$/], T4: ['no answerline'],
  T5: ['answerline is 45 words — question text in the answer?'], T6: ['"ANSWER:" inside the question text'],
  T7: ['starts with a question label'], T8: ['2 power marks'], T9: ['no "For 10 points"'],
  T10: ['This tossup\'s metadata is not text, so MODAQ will not load this packet.'],
  B1: ['2 parts'], B2: ['2 answers for 3 parts'], B3: ['part 2 is empty'], B4: ['part 1 still carries its "[10]" marker'],
  B5: ['part 3 is very short'], B6: ['answer 2 is empty'], B7: ['values do not match the parts'], B8: ['a part has no point value'],
  B9: ['no lead-in'],
  B10: ['This bonus has no point values, so MODAQ will not load this packet.', 'This bonus\'s metadata is not text, so MODAQ will not load this packet.'],
  B11: ['Part 2 is not text, so MODAQ will not load this packet.', 'Answer 3 is not text, so MODAQ will not load this packet.',
    'This bonus\'s lead-in is not text, so MODAQ will not load this packet.'],
  B12: ['This entry is not a bonus, so MODAQ will not load this packet.'],
};
const MODAQ_KEYS = new Set(['T10', 'B10', 'B11', 'B12']);
const WARN_PACKET_LEVEL = ['10 tossups but 12 bonuses', '1 of 10 tossups carry a power mark', 'T9 and T10 share an answerline (Shared)',
  '1 tossups without category data'];
WARN.tossups[3].category = undefined; // T4 has no category data (and no metadata)
const NOCAT = { tossups: cleanPacket(808, { bonuses: 0 }).tossups.map(({ category, ...tu }) => tu) };

/* ---------- sections ---------- */

async function section(name, fn) {
  console.log('\n# ' + name);
  try { await fn(); } catch (e) {
    ok(name + ': the section ran to its end', false, (e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : String(e)));
  }
}

let A = null; // the main set, made with the form
let B = null; // a set whose ledger and category map go bad
let C = null; // a set with mirrors
let D = null; // a set with 20 mirrors, then 200
let E = null; // a set past its year

await section('setup: this device points at the local Worker', async () => {
  await open('index.html');
  await js(`localStorage.setItem('qbtdServer', ${q(BASE)}); localStorage.setItem('qbtdLive', 'off');
    localStorage.removeItem('qbtdSetLinks'); localStorage.removeItem('qbtdAdminLinks'); localStorage.removeItem('qbtdHomeKind'); true`);
  // a stack that ran before: its sets and mirrors don't count against this run's daily caps
  if (external) d1("UPDATE sets SET creator_ip = 'earlier-run'; UPDATE tournaments SET creator_ip = 'earlier-run'");
});

/* ---------- SET-01: sets on the home page ---------- */

await section('SET-01 set.html with no set link goes home; the home page\'s Tournament / Set switch', async () => {
  await open('set.html');
  await waitJs(`location.pathname.endsWith('/index.html') && !!document.querySelector('#newbtn')`, 'the home page');
  ok('SET-01: set.html with no set link opens the home page (index.html)', true);
  const seg = await js(`[...document.querySelectorAll('[data-kind]')].map((b) => [b.dataset.kind, b.textContent, b.classList.contains('on')])`);
  ok('SET-01: the create row has a Tournament / Set switch, Tournament first and on',
    JSON.stringify(seg) === JSON.stringify([['tournament', 'Tournament', true], ['set', 'Set', false]]), seg);
  ok('SET-01: with no sets on this device there is no "Your sets" list', !(await exists('details[data-fold="sets"]')));
  await fill('#newname', 'Kept Name');
  // the switch changes the form in place: the page is not drawn again
  await js(`window.__samePage = document.querySelector('#tside'); true`);
  await click('[data-kind="set"]');
  const after = await js(`({ btn: document.querySelector('#newbtn').textContent, on: document.querySelector('[data-kind="set"]').classList.contains('on'),
    name: document.querySelector('#newname').value, slugShown: !!document.querySelector('#newslug').offsetParent,
    hint: document.querySelector('#newhint').textContent, kept: localStorage.getItem('qbtdHomeKind'),
    same: window.__samePage === document.querySelector('#tside') })`);
  ok('SET-01: "Set" turns the button into "Create set" and keeps what was typed',
    after.btn === 'Create set' && after.on && after.name === 'Kept Name', after);
  ok('SET-01: the switch does not redraw the page', after.same, after);
  ok('SET-01: a set has no URL name box (its URL name comes from its name)', !after.slugShown && after.hint === '', after);
  await click('[data-kind="tournament"]');
  ok('SET-01: back on Tournament, the URL name box and its hint are back',
    await js(`!!document.querySelector('#newslug').offsetParent && document.querySelector('#newslug').value === 'kept-name' && /kept-name/.test(document.querySelector('#newhint').textContent)`));
  await click('[data-kind="set"]');
  ok('SET-01: the choice is kept on this device', after.kept === 'set', after.kept);
  await open('index.html');
  await waitJs(`!!document.querySelector('#newbtn')`, 'the home page');
  ok('SET-01: … and the home page opens on it next time', (await text('#newbtn')) === 'Create set');
});

/* ---------- SET-02: Create set ---------- */

await section('SET-02 create a set from the home page, and the Save this link modal', async () => {
  await fill('#newname', 'Sets UI Main');
  const mark = netLog.length;
  await click('#newbtn');
  await waitJs(`location.pathname.endsWith('/set.html') && !!document.querySelector('#linkmodal') && !document.querySelector('#linkmodal').hidden
    && !!document.querySelector('[data-settab]')`, 'the Save this link modal on the new set');
  const link = await js(`document.querySelector('#modallink').textContent`);
  const m = /\/set\.html\?a=([a-z0-9]+)$/.exec(link);
  ok('SET-02: Create set sends the set to the Worker (POST /api/sets)',
    netLog.slice(mark).some((r) => r.method === 'POST' && r.url === BASE + '/api/sets'));
  ok('SET-02: the new set opens with "Save this link" showing the set link, set.html?a=…', !!m && link === `${PAGES}/set.html?a=${m[1]}`
    && (await text('#linkmodal h2')) === 'Save this link', link);
  A = { secret: m[1], name: 'Sets UI Main' };
  ok('SET-02: the address is the set link itself (the "new" mark is dropped)', await js(`location.search === ${q('?a=' + A.secret)}`), await js('location.search'));
  const d = await setDetail(A.secret);
  A.id = d.set.id;
  A.closes = d.set.closes;
  A.slug = d.set.slug;
  const slug = A.slug;
  ok('SET-02: the link opens the set just made, its URL name from its name (-2… on a stack that ran before)',
    /^sets-ui-main(-\d+)?$/.test(d.set.slug) && d.set.name === 'Sets UI Main', d.set);
  ok('SET-02: the set link lives two years', A.closes > Date.now() + 729 * DAY && A.closes < Date.now() + 731 * DAY, A.closes);
  ok('SET-02: the modal is the TD\'s: "This link works across devices."', await js(`[...document.querySelectorAll('#linkmodal p')].map((p) => p.textContent.trim()).join('|') === 'This link works across devices.'`));
  ok('SET-02: this device lists the new set straight away', (await storedLinks())[0].slug === slug);
  await clearMsg();
  await click('#modalcopy');
  await waitMsg(/^Copied set link$/);
  ok('SET-02: "Copy link" says "Copied set link"', (await msgText()) === 'Copied set link');
  ok('SET-02: "Copy link" puts the set link on the clipboard', (await clipboard()) === link);
  await click('#modalok');
  await waitJs(`document.querySelector('#linkmodal').hidden`, 'the modal closed');
  ok('SET-02: OK closes the modal on the new set\'s dashboard', await exists('[data-settab]'));
  ok('SET-02: the dashboard (no ?server= in its address) reads the local Worker that localStorage names',
    netLog.slice(mark).some((r) => r.method === 'GET' && r.url === `${BASE}/s/${A.secret}`));
  await open('index.html');
  await waitJs(`!!document.querySelector('details[data-fold="sets"] .trow')`, 'Your sets');
  const rows = await homeSetRows();
  ok('SET-02: the home page lists it under "Your sets", as a link to its dashboard',
    rows.length === 1 && rows[0].name === 'Sets UI Main' && rows[0].href === `${PAGES}/set.html?a=${A.secret}` && !rows[0].muted, rows);
  ok('SET-02: … with "open until <date>" and Remove', rows[0] && rows[0].st === 'open until ' + await shortDay(A.closes) && rows[0].forget === 'Remove', rows[0]);
  ok('SET-02: the list is headed "Your sets", "1 on this device"',
    (await text('details[data-fold="sets"] summary')) === 'Your sets1 on this device', await text('details[data-fold="sets"] summary'));
});

/* ---------- SET-03: what Create set refuses ---------- */

await section('SET-03 create-set errors', async () => {
  await open('index.html');
  await waitJs(`document.querySelector('#newbtn').textContent === 'Create set'`, 'the home page in Set mode');
  const tryCreate = async (name) => {
    await clearMsg();
    await fill('#newname', name);
    await click('#newbtn');
    await waitJs(`document.querySelector('#msg').textContent !== ''`, 'an answer to Create set');
    return { text: await msgText(), red: await msgBad(), stayed: await js(`location.pathname.endsWith('/index.html')`) };
  };
  for (const [what, name, want] of [
    ['a missing name', '', 'name required'],
  ]) {
    const r = await tryCreate(name);
    ok(`SET-03: ${what} says "${want}" in red, and the page stays home`, r.text === want && r.red && r.stayed, r);
  }
  // four more sets (this run's others) reach the five-a-day limit
  B = await createSetApi('Sets UI Ledger', 'sets-ui-b-' + RUN);
  C = await createSetApi('Sets UI Mirrors', 'sets-ui-c-' + RUN);
  D = await createSetApi('Sets UI Many', 'sets-ui-d-' + RUN);
  E = await createSetApi('Sets UI Closed', 'sets-ui-e-' + RUN);
  const r = await tryCreate('Sixth');
  ok('SET-03: a sixth set from one address in a day says "creation limit reached, try again tomorrow" in red',
    r.text === 'creation limit reached, try again tomorrow' && r.red && r.stayed, r);
  ok('SET-03: the device list did not gain a set', (await storedLinks()).length === 1, await storedLinks());
  // E is a set opened a year ago; and the cap is lifted for the rest of the run
  const n = d1(`UPDATE sets SET created = 1 WHERE id = ${E.id}; UPDATE sets SET creator_ip = 'earlier-run';
    SELECT COUNT(*) AS n FROM sets WHERE slug LIKE '%-${RUN}' OR id = ${A.id}`)[0].n;
  ok('SET-03: nothing refused was created (five sets made in this run)', n === 5, n);
});

/* ---------- SET-04: opening a set link ---------- */

await section('SET-04 opening a set link: bad, closed, valid; the home page\'s list', async () => {
  const onlyAllSets = () => js(`(() => { const links = [...document.querySelectorAll('#view a')];
    return links.length === 1 && links[0].textContent === 'All sets' && links[0].getAttribute('href') === 'set.html'
      && !document.querySelector('[data-settab]'); })()`);
  await open('set.html', { a: 'abcdefghjkmnpqrstuvw' });
  await waitMsg(/./, 'an answer for an unknown link');
  ok('SET-04: an unknown set link says "bad link" in red', (await msgText()) === 'bad link' && await msgBad(), await msgText());
  await new Promise((r) => setTimeout(r, 400)); // its fade in
  ok('SET-04: the message shows (the notice at the bottom of the window)', await js(`document.querySelector('#msg').classList.contains('show') && getComputedStyle(document.querySelector('#msg')).opacity === '1'`));
  ok('SET-04: … with only an "All sets" link', await onlyAllSets());
  await open('set.html', { a: E.secret });
  await waitMsg(/./, 'an answer for a closed set');
  ok('SET-04: a closed set says "Set closed (set links work for two years)" in red',
    (await msgText()) === 'Set closed (set links work for two years)' && await msgBad(), await msgText());
  ok('SET-04: … with only an "All sets" link', await onlyAllSets());
  ok('SET-04: a closed set is not added to this device\'s list', !(await storedLinks()).some((e) => e.slug === E.slug));
  await openSet(B.secret);
  ok('SET-04: a valid link opens the dashboard and adds the set to this device\'s list', (await storedLinks())[0].slug === B.slug);
  await openSet(A.secret);
  const list = await storedLinks();
  ok('SET-04: opening a set again moves it to the top, once', list.map((e) => e.slug).join() === [A.slug, B.slug].join(), list);
  // a device that already keeps 30 sets, some past their year
  const fakes = Array.from({ length: 30 }, (_, i) => ({ secret: 'fakesecret' + String(i).padStart(10, '0'), slug: `old-set-${i}`,
    name: `Old set ${i}`, closes: i % 2 ? Date.now() - DAY : Date.now() + 30 * DAY }));
  await js(`localStorage.setItem('qbtdSetLinks', ${q(JSON.stringify(fakes))}); true`);
  await openSet(B.secret);
  const after = await storedLinks();
  ok('SET-04: opening one more keeps 30, the newest first, and drops the oldest',
    after.length === 30 && after[0].slug === B.slug && !after.some((e) => e.slug === 'old-set-29'), after.map((e) => e.slug));
  await open('index.html');
  await waitJs(`!!document.querySelector('details[data-fold="sets"] .trow')`, 'Your sets');
  const rows = await homeSetRows();
  ok('SET-01: the home page lists this device\'s sets, newest first', rows.length === 30 && rows[0].name === 'Sets UI Ledger', rows.length);
  const closed = rows.find((r) => r.name === 'Old set 1');
  ok('SET-01: a set past its year is greyed out and reads "closed"', closed && closed.muted && closed.st === 'closed', closed);
  const openRow = rows.find((r) => r.name === 'Old set 0');
  ok('SET-01: an open set is a link to set.html?a=<secret> with "open until <date>"', openRow && !openRow.muted
    && openRow.href === `${PAGES}/set.html?a=${fakes[0].secret}` && openRow.st === 'open until ' + await shortDay(fakes[0].closes), openRow);
  let n = dialogs.length;
  dialogAccept = false;
  await click(`[data-forgetset="${fakes[0].secret}"]`);
  await until(() => dialogs.length > n, 'the remove question');
  dialogAccept = true;
  await settle();
  ok('SET-01: Remove asks "Remove "Old set 0" from this device?"; Cancel keeps it',
    dialogs[n] === 'Remove "Old set 0" from this device?' && (await storedLinks()).some((e) => e.slug === 'old-set-0'), dialogs.slice(n));
  n = dialogs.length;
  await click(`[data-forgetset="${fakes[0].secret}"]`);
  await waitJs(`![...document.querySelectorAll('details[data-fold="sets"] .trow a.nm')].some((a) => a.textContent === 'Old set 0')`, 'Old set 0 gone');
  ok('SET-01: OK takes it off this device\'s list only', !(await storedLinks()).some((e) => e.slug === 'old-set-0'));
  // back to this run's sets only
  await js(`localStorage.setItem('qbtdSetLinks', JSON.stringify(JSON.parse(localStorage.getItem('qbtdSetLinks')).filter((e) => !e.slug.startsWith('old-set-')))); true`);
});

/* ---------- SET-05: header and tabs ---------- */

await section('SET-05 the dashboard header and tabs', async () => {
  await openSet(A.secret);
  const head = await js(`(() => ({ name: document.querySelector('.hubtitle h1').textContent,
      sub: document.querySelector('.hubtitle > .muted').textContent.replace(/\\s+/g, ' ').trim(),
      slug: document.querySelector('.hubtitle .slug').textContent,
      home: [...document.querySelectorAll('.sitehead a')].map((a) => [a.textContent, a.getAttribute('href')]),
      tabs: [...document.querySelectorAll('[data-settab]')].map((b) => b.textContent.replace(/\\s+/g, ' ').trim()),
      active: document.querySelector('[data-settab].on').dataset.settab, hubtabs: document.querySelectorAll('.hubnav .hubtab[data-settab]').length }))()`);
  ok('SET-05: the header is the set\'s name, "Set · open until <date>" and its URL name',
    head.name === 'Sets UI Main' && head.sub === 'Set · open until ' + await longDay(A.closes) && head.slug === A.slug, head);
  ok('SET-05: the site header is the one on the other pages: Home, About, Tutorials and Changelog',
    JSON.stringify(head.home) === JSON.stringify([['Home', 'index.html'], ['About', 'about.html'], ['Tutorials', 'tutorials.html'], ['Changelog', 'changelog.html']]), head.home);
  ok('SET-05: the tabs are Packets, Sites 0/0, Stats and Settings, as hub tabs, Packets first',
    head.tabs.join('|') === 'Packets|Sites 0/0|Stats|Settings' && head.active === 'packets' && head.hubtabs === 4, head);
  const mark = netLog.length;
  for (const k of ['sites', 'settings', 'packets', 'settings', 'sites', 'packets']) await toTab(k);
  ok('SET-05: switching between Packets, Sites and Settings asks the Worker nothing', workerReqs(mark).length === 0,
    workerReqs(mark).map((r) => r.method + ' ' + r.url));
  // a short window, scrolled: a tab click keeps the place
  await desktop(300);
  await toTab('settings');
  await js('window.scrollTo(0, 150); true');
  const y0 = await js('window.scrollY');
  await click('[data-settab="settings"]');
  const y1 = await js('window.scrollY');
  await click('[data-settab="packets"]');
  const y2 = await js('window.scrollY');
  await desktop();
  ok('SET-05: a tab click redraws without moving the scroll position', y0 === 150 && y1 === 150 && y2 === 150, [y0, y1, y2]);
});

/* ---------- SET-06: how many packet slots ---------- */

await section('SET-06 Add a packet / Remove last (and SET-41: they keep the buzzpoints lock)', async () => {
  await openSet(A.secret);
  const count = () => text('.pkcount');
  const dropOff = () => js(`document.querySelector('#dropslot').disabled`);
  ok('SET-06: a new set has "1 packet", an empty Packet 1, and Remove last off',
    (await count()) === '1 packet' && await dropOff() && JSON.stringify((await slotRows()).map((r) => [r.label, r.file]))
      === JSON.stringify([['Packet 1', 'No packet yet']]), [await count(), await slotRows()]);
  await toTab('settings');
  await clearMsg();
  await click('[data-lock="buzz"][data-v="off"]');
  await waitMsg(/^Buzzpoints: Off$/);
  ok('SET-41: "Off" on the Buzzpoints lock says "Buzzpoints: Off" and saves locks.buzz', ((await settingsOf(A.secret)).locks || {}).buzz === 'off');
  await toTab('packets');
  const slotsTo = async (n, btn) => {
    await click(btn);
    await until(async () => (await settingsOf(A.secret)).rounds === n, 'rounds ' + n);
    await waitJs(`document.querySelectorAll('.pktable tr.slot').length === ${n}`, n + ' slots');
  };
  await slotsTo(2, '#addslot');
  ok('SET-06: "Add a packet" saves 2 and adds an empty "Packet 2" row; the heading reads "2 packets"', (await count()) === '2 packets'
    && JSON.stringify((await slotRows())[1]) === JSON.stringify({ n: 2, label: 'Packet 2', file: 'No packet yet', warn: false,
      pick: 'Upload', preview: false, dl: null, drag: false }), await slotRows());
  ok('SET-06: Remove last is on once there are 2', !(await dropOff()));
  await slotsTo(3, '#addslot');
  await slotsTo(2, '#dropslot');
  ok('SET-06: "Remove last" saves one fewer', (await count()) === '2 packets');
  ok(`SET-41: "Remove last" keeps the buzzpoints lock ${CH.lock}`, ((await settingsOf(A.secret)).locks || {}).buzz === 'off',
    await settingsOf(A.secret));
  await slotsTo(1, '#dropslot');
  ok('SET-06: at 1, Remove last is off again', await dropOff() && (await count()) === '1 packet');
  await slotsTo(2, '#addslot');
});

/* ---------- SET-07: staging ---------- */

const pPacket1 = fx('loose/Packet 1.json', A_P1);
const pPacket2 = fx('loose/Packet 2.json', A_P2);
const pRound3 = fx('loose/Round 3.json', A_P3);
const pExtra = fx('loose/extra.json', cleanPacket(404));
const pCopy1 = fx('loose/Packet 1 copy.json', cleanPacket(111));
const enc = (o) => new TextEncoder().encode(typeof o === 'string' ? o : JSON.stringify(o));
async function stage(files, want) {
  await clearMsg();
  await pick('#pickfiles', files);
  await waitMsg(/staged$/);
  await waitJs(`document.querySelectorAll('[data-chip]').length >= ${want || files.length}`, 'the staged chips');
}
const clearStaged = async () => {
  if (await exists('#zipclear')) { await click('#zipclear'); await waitJs(`!document.querySelector('.pkstaged')`, 'the staging row cleared'); }
};

await section('SET-07 staging: Upload packet zip / Upload packets / Clear', async () => {
  await openSet(A.secret);
  const zip = fx('zips/packets.zip', makeZip([
    { name: 'Packets/Packet 1.json', data: enc(A_P1) },
    { name: 'Packets/Packet 2.json', data: enc(A_P2) },
    { name: 'Packets/Round 3.json', data: enc(A_P3) },
    { name: 'Packets/extra.json', data: enc(cleanPacket(404)) },
    { name: 'Packets/notes.txt', data: enc('read me') },
    { name: '__MACOSX/Packets/._Packet 1.json', data: enc('resource fork') },
    { name: 'Packets/.hidden 4.json', data: enc(A_P3) },
  ]));
  await clearMsg();
  await pick('#pickzip', [zip]);
  await waitMsg(/staged$/);
  ok('SET-07: a zip stages only its .json files, not __MACOSX, dotfiles or notes: "4 packets staged"', (await msgText()) === '4 packets staged',
    await msgText());
  ok('SET-07: each chip names its file, and "→ Packet N" when the name has a number', JSON.stringify(await chips()) === JSON.stringify(
    ['Packet 1.json → Packet 1', 'Packet 2.json → Packet 2', 'Round 3.json → Packet 3', 'extra.json']), await chips());
  ok('SET-07: while chips are staged an empty slot reads "No packet yet · drop one here"',
    (await slotRows()).every((r) => r.file === 'No packet yet · drop one here'), await slotRows());
  ok('SET-07: the staging row has "Assign by filename" and "Clear"',
    (await text('#zipauto')) === 'Assign by filename' && (await text('#zipclear')) === 'Clear');
  await clearStaged();
  ok('SET-07: "Clear" empties the staging row', !(await exists('[data-chip]'))
    && (await slotRows()).every((r) => r.file === 'No packet yet'), await slotRows());
  const none = fx('zips/none.zip', makeZip([{ name: 'readme.txt', data: enc('nothing') }, { name: 'scores.csv', data: enc('a,b') }]));
  await clearMsg();
  await pick('#pickzip', [none]);
  await waitMsg(/./);
  ok('SET-07: a zip without packets says "No .json or .docx files in the zip" in red, and stages nothing',
    (await msgText()) === 'No .json or .docx files in the zip' && await msgBad() && !(await exists('[data-chip]')), await msgText());
  const stuck = await js(`({ zip: document.querySelector('#pickzip').disabled, label: document.querySelector('#pickzip').textContent,
    files: document.querySelector('#pickfiles').disabled, add: document.querySelector('#addslot').disabled })`);
  ok('SET-07: after a zip with no packets, "Upload packet zip" is usable again at once, and Upload packets and Add a packet are on',
    !stuck.zip && stuck.label !== 'Reading zip…' && !stuck.files && !stuck.add, stuck);
  await stage([pPacket2]);
  ok('SET-07: "Upload packets" stages loose files the same way: "1 packet staged"', (await msgText()) === '1 packet staged'
    && JSON.stringify(await chips()) === JSON.stringify(['Packet 2.json → Packet 2']), [await msgText(), await chips()]);
  await stage([pRound3, pExtra], 3);
  ok('SET-07: more loose files join the staged ones: "2 packets staged"', (await msgText()) === '2 packets staged'
    && (await chips()).length === 3, await chips());
  await clearStaged();
});

/* ---------- SET-08: Assign by filename ---------- */

await section('SET-08 Assign by filename', async () => {
  await stage([pExtra]);
  await clearMsg();
  await click('#zipauto');
  await waitMsg(/./);
  ok('SET-08: with no staged name naming a packet it says so in red, and uploads nothing',
    (await msgText()) === 'No staged packet has a free round in its name: drag them onto rounds' && await msgBad()
      && (await packetsOf(A.secret)).length === 0, await msgText());
  ok('SET-08: … and the chip stays staged', (await chips()).length === 1);
  await clearStaged();
  await stage([pPacket1, pPacket2, pCopy1, pRound3, pExtra]);
  // a file named for a packet past the last slot makes room for it
  ok('SET-08: staging "Round 3.json" makes room for packet 3', await js(`document.querySelectorAll('.pktable tr.slot').length === 3`));
  await observe(`() => ({ btn: (document.querySelector('#zipauto') || {}).textContent || '',
    up: [...document.querySelectorAll('.slot.up')].map((s) => s.dataset.round) })`);
  await clearMsg();
  await click('#zipauto');
  await waitMsg(/assigned/);
  const smp = await samples();
  ok('SET-08: Packets 1, 2 and 3 land; the second "1" and the unnumbered file stay: "3 assigned, 2 left to drag"',
    (await msgText()) === '3 assigned, 2 left to drag' && !(await msgBad()), await msgText());
  ok('SET-08: the button counts up as it uploads ("Uploading packets… 1 of 3" … "3 of 3")',
    smp.some((s) => s.btn.includes('Uploading packets… 1 of 3')) && smp.some((s) => s.btn.includes('Uploading packets… 3 of 3')),
    smp.map((s) => s.btn));
  const ups = smp.map((s) => s.up.join()).filter(Boolean).filter((x, i, a) => a[i - 1] !== x);
  ok('SET-08: one slot spins at a time, Packet 1, 2 and then 3', ups.join('|') === '1|2|3' && !smp.some((s) => s.up.length > 1), ups);
  await waitJs(`document.querySelectorAll('[data-chip]').length === 2 && /Round 3\.json/.test(document.querySelector('.slot[data-round="3"]').textContent)`, 'the slots filled');
  ok('SET-08: the chips not placed stay staged', JSON.stringify(await chips())
    === JSON.stringify(['Packet 1 copy.json → Packet 1', 'extra.json']), await chips());
  const pk = await packetsOf(A.secret);
  ok('SET-08: the Worker has Packet 1.json, Packet 2.json and Round 3.json as packets 1-3, nothing else',
    pk.map((p) => `${p.packet}:${p.version}:${p.name}`).join() === '1:1:Packet 1.json,2:1:Packet 2.json,3:1:Round 3.json', pk);
  ok('SET-08: the final message replaces each upload\'s own summary (as built: "3 assigned, …")', (await msgText()) === '3 assigned, 2 left to drag');
  // a packet the Worker refuses: over the 16 MB packet cap
  const huge = fx('huge/Huge 4.json', JSON.stringify({ tossups: [{ question: 'kalo '.repeat(3500000), answer: 'a' }] }));
  await click('#addslot');
  await waitJs(`document.querySelectorAll('.pktable tr.slot').length === 4`, '4 slots');
  await stage([huge], 3);
  await clearMsg();
  await click('#zipauto');
  await waitMsg(/^Uploaded/, 'the failed upload', 60000);
  ok('SET-08: a failed upload says which and why, and that the rest are still staged',
    (await msgText()) === 'Uploaded 0 of 1. Huge 4.json: packet too large. The rest are still staged: press Assign by filename to try again.'
      && await msgBad(), await msgText());
  ok('SET-08: the one that failed stays staged with the others', JSON.stringify(await chips())
    === JSON.stringify(['Packet 1 copy.json → Packet 1', 'extra.json', 'Huge 4.json → Packet 4']), await chips());
  ok('SET-08: Round 3.json went up as packet 3; nothing went up as packet 4',
    (await packetsOf(A.secret)).map((p) => `${p.packet}:${p.name}`).join() === '1:Packet 1.json,2:Packet 2.json,3:Round 3.json');
  await clearStaged();
  // Remove last over a slot that holds a packet (inventory: gap)
  await click('#dropslot');
  await until(async () => (await settingsOf(A.secret)).rounds === 3, 'rounds 3');
  await waitJs(`document.querySelectorAll('.pktable tr.slot').length === 3`, '3 slots');
  ok('SET-06: with a packet in the last slot, Remove last is disabled',
    await js(`document.querySelector('#dropslot').disabled`), (await settingsOf(A.secret)).rounds);
  await click('#addslot');
  await until(async () => (await settingsOf(A.secret)).rounds === 4, 'rounds 4');
  await waitJs(`document.querySelectorAll('.pktable tr.slot').length === 4`, '4 slots');
});

/* ---------- SET-09, SET-11: dragging a staged packet onto a slot ---------- */

const pFix = fx('v2/P1 fix.json', A_P1v2);
const pFixAgain = fx('v3/P1 fix again.json', A_P1v2);
const pV4 = fx('v4/P1 v4.json', A_P1v4);
const pUnread = fx('bad/Unreadable 3.json', { bonuses: [] });
const pWarn = fx('warn/Warnings 3.json', WARN);

async function dropAndWait(file, slot, re) {
  const name = path.basename(file);
  await stage([file], 1);
  await clearMsg();
  await dragOnto(chipExpr(name), slotExpr(slot));
  const m = await waitMsg(re, 'the upload of ' + name);
  await waitJs(`!document.querySelector('[data-chip]') && document.querySelector('.slot[data-round="${slot}"]').textContent.includes(${q(name)})`,
    name + ' in its slot');
  return m;
}
// a version's question map (text-free, in the set's category map)
const qmapOf = async (secret, packet, v) => ((((await api(`/s/${secret}/cats`)).packets || {})[packet] || {})[v] || {}).q || null;

await section('SET-09/SET-11 drop a staged packet on a slot; what the upload says', async () => {
  const before = dialogs.length;
  const mark = netLog.length;
  const m = await dropAndWait(pFix, 1, /^Packet 1 uploaded/);
  // this fix moved packet 2's T4 into packet 1, and packet 2 still has it: the editor is told, in red
  ok('SET-11: an upload says "Packet 1 uploaded", and that packet 2 still holds the question it moved in',
    m === `Packet 1 uploaded. Warning: ${labelOf(A_P2.tossups[3])} (Fine Arts) is in packet 2` && await msgBad(), m);
  ok('SET-09: an occupied slot takes the dropped file as its next version, with no question asked', dialogs.length === before, dialogs.slice(before));
  ok('SET-09: the chip leaves the staging row and the message stays', !(await exists('.pkstaged')) && (await msgText()) === m);
  const sent = workerReqs(mark).map((r) => r.method + ' ' + r.url.slice(BASE.length));
  ok('SET-11: the page uploads it, records its parse count, reads the ledger and saves the question map',
    sent.includes(`POST /s/${A.secret}/packet?packet=1&name=P1%20fix.json`) && sent.includes(`POST /s/${A.secret}/packet/status`)
      && sent.includes(`GET /s/${A.secret}/ledger`) && sent.includes(`POST /s/${A.secret}/qmap`), sent);
  const pk = (await packetsOf(A.secret)).filter((p) => p.packet === 1);
  ok('SET-09: the old version is retired, the new one current, with 0 warnings recorded',
    pk.length === 2 && pk[0].retired === 1 && pk[1].retired === 0 && pk[1].warnings === 0, pk);
  // buzzpoints follow the questions: the map says T1 is v1's T1 reworded, T3 is packet 2's T4
  const v1 = await qmapOf(A.secret, 1, 1);
  const v2 = await qmapOf(A.secret, 1, 2);
  const p2 = await qmapOf(A.secret, 2, 1);
  ok('SET-11: the upload is matched against the set: T1 keeps its question (a new wording), T3 is packet 2\'s T4, T2 unchanged',
    !!v2 && v2.t[0][0] === v1.t[0][0] && v2.t[0][1] === 2 && v2.t[2][0] === p2.t[3][0] && JSON.stringify(v2.t[1]) === JSON.stringify(v1.t[1]), { v1, v2 });
  ok('SET-11: the same file again says "Packet 1 uploaded"', (await dropAndWait(pFixAgain, 1, /^Packet 1 uploaded/)) === 'Packet 1 uploaded');
  ok('SET-11: … and its map is v2\'s', JSON.stringify(await qmapOf(A.secret, 1, 3)) === JSON.stringify(v2));
  ok('SET-11: a tossup added at the top and a bonus at the end upload the same way',
    (await dropAndWait(pV4, 1, /^Packet 1 uploaded/)) === 'Packet 1 uploaded', await msgText());
  const v4 = await qmapOf(A.secret, 1, 4);
  ok('SET-11: … and its map moves v3\'s questions down one', !!v4 && v4.t[1][0] === v2.t[0][0] && v4.t.length === 5 && v4.b.length === 5, v4);
  const un = await dropAndWait(pUnread, 3, /^Packet 3 /);
  ok('SET-11: a packet whose questions cannot be read still uploads, and says "Packet 3 could not be parsed" in red',
    un === 'Packet 3 could not be parsed' && await msgBad(), un);
  await waitJs(`/Could not be parsed/.test(document.querySelector('.slot[data-round="3"]').textContent)`, 'the unparsed mark');
  ok('SET-12: its row is red, "Could not be parsed" beside the name', JSON.stringify((({ file, warn }) => ({ file, warn }))((await slotRows())[2]))
    === JSON.stringify({ file: 'Unreadable 3.json Could not be parsed', warn: true }), (await slotRows())[2]);
  ok('SET-11: the version is recorded as unparsed (warnings -1)',
    (await packetsOf(A.secret)).some((p) => p.packet === 3 && p.version === 2 && p.warnings === -1));
  const wm = await dropAndWait(pWarn, 3, /^Packet 3 uploaded/);
  const v3 = (await packetsOf(A.secret)).find((p) => p.packet === 3 && p.version === 3);
  const k = v3 && v3.warnings;
  const kw = `${k} parse warning${k === 1 ? '' : 's'}`;
  ok('SET-11: a packet with parse warnings says "Packet 3 uploaded with K parse warnings" in red',
    k > 0 && wm === `Packet 3 uploaded with ${kw}` && await msgBad(), [wm, k]);
  await waitJs(`!!document.querySelector('.slot[data-round="3"] [data-warnings]')`, 'the warnings link');
  ok('SET-12: its row is red, with a "K parse warnings" link beside the name', JSON.stringify((({ file, warn }) => ({ file: noQs(file), warn }))((await slotRows())[2]))
    === JSON.stringify({ file: 'Warnings 3.json ' + kw, warn: true }), (await slotRows())[2]);
  ok('SET-12: the warnings list is hidden until asked for', await js(`document.querySelector('#pkwarnings').hidden`));
  await click('.slot[data-round="3"] [data-warnings]');
  await waitJs(`/parse warnings/.test(document.querySelector('#pkwarnings').textContent) && !document.querySelector('#pkwarnings').hidden`, 'the warnings list');
  const wl = await js(`(() => { const b = document.querySelector('#pkwarnings'); return { head: b.querySelector('h3').textContent,
    items: [...b.querySelectorAll('li')].map((li) => li.textContent) }; })()`);
  ok('SET-12: the link lists them under "Packet 3 parse warnings", one per line, each with its question (T1, B2…)',
    wl.head === 'Packet 3 parse warnings' && wl.items.length === k && wl.items.every((x) => /^([TB]\d+ )?\S/.test(x))
      && wl.items.some((x) => /^[TB]\d+ /.test(x)), { head: wl.head, n: wl.items.length, k });
  // a placed packet does not move on a set
  ok('SET-09: a placed packet has no drag handle on a set', (await slotRows()).every((r) => !r.drag));
  const mark2 = netLog.length;
  await js(`(() => { const dt = new DataTransfer(); dt.setData('text/plain', 'round:1');
    ${slotExpr(2)}.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt })); return true; })()`);
  await settle();
  ok('SET-09: dropping a placed packet on another slot does nothing (no request, no Undo)',
    workerReqs(mark2).length === 0 && !(await exists('.pkundo')), workerReqs(mark2));
  ok('SET-22: there is no parse review, Versions table or Match button any more',
    !(await exists('[data-review]')) && !(await exists('[data-match]')) && !(await js(`[...document.querySelectorAll('#setbody summary')].some((x) => x.textContent.trim() === 'Versions')`)));
});

/* ---------- SET-10: the row's upload icon ---------- */

const pAgain = fx('again/P2 again.json', A_P2);
const pNoTu = fx('notu/No tossups 4.json', { tossups: [] });
await section('SET-10 the per-row Upload/Replace icon', async () => {
  const rows = await slotRows();
  ok('SET-10: an occupied row\'s icon says "Replace", an empty one\'s "Upload"', rows[1].pick === 'Replace' && rows[3].pick === 'Upload',
    rows.map((r) => r.pick));
  await clearMsg();
  await pick('[data-pickround="2"]', [pAgain]);
  await waitJs(`document.querySelector('.slot[data-round="2"]').textContent.includes('P2 again.json')`, 'packet 2 v2 in its slot');
  const pk = (await packetsOf(A.secret)).filter((p) => p.packet === 2);
  ok('SET-10: Replace uploads the picked file as the packet\'s next version', pk.length === 2 && pk[0].retired === 1
    && pk[1].name === 'P2 again.json' && pk[1].retired === 0, pk);
  await waitMsg(/^Packet 2 uploaded/, 'the row upload\'s message');
  // (packet 2 again still holds the question packet 1 took from it)
  ok('SET-10: a row upload keeps the upload\'s own message', (await msgText()) === `Packet 2 uploaded. Warning: ${labelOf(A_P2.tossups[3])} (Fine Arts) is in packet 1`, await msgText());
  await clearMsg();
  await pick('[data-pickround="4"]', [pNoTu]);
  await waitJs(`document.querySelector('.slot[data-round="4"]').textContent.includes('No tossups 4.json')`, 'packet 4 in its slot');
  ok('SET-10: Upload on an empty slot makes its first version', (await packetsOf(A.secret)).some((p) => p.packet === 4 && p.version === 1));
  await waitMsg(/^Packet 4 could not be parsed/, 'the unreadable upload\'s message');
  ok('SET-10: an upload whose questions can\'t be read says "Packet 4 could not be parsed" in red',
    (await msgText()) === 'Packet 4 could not be parsed' && await msgBad(), [await msgText(), await msgBad()]);
});

/* ---------- SET-12, SET-13, SET-14 ---------- */

await section('SET-12 packet rows: the file name, Download', async () => {
  const rows = await slotRows();
  ok('SET-12: each occupied slot reads its file name, and an unparsed one says so', JSON.stringify(rows.map((r) => noQs(r.file).replace(/ \d+ parse warnings?$/, ' (warnings)'))) === JSON.stringify([
    'P1 v4.json', 'P2 again.json', 'Warnings 3.json (warnings)', 'No tossups 4.json Could not be parsed']), rows.map((r) => r.file));
  ok('SET-12: no Questions link on any packet', !(await js(`!!document.querySelector('[data-questions]')`)));
  ok('SET-12: only the flagged slots are red', JSON.stringify(rows.map((r) => r.warn)) === JSON.stringify([false, false, true, true]), rows.map((r) => r.warn));
  ok('SET-12: the download icon points at /s/<secret>/file?packet=&v=', rows[1].dl === `${BASE}/s/${A.secret}/file?packet=2&v=2`, rows[1].dl);
  const got = await download(() => click('.slot[data-round="2"] a.icon[download]'), 'packet 2');
  ok('SET-12: Download saves the file under its uploaded name, as uploaded (decrypted)',
    got.name === 'P2 again.json' && Buffer.compare(got.bytes, readFileSync(pAgain)) === 0, got.name);
});

await section('SET-13 the packet preview dialog', async () => {
  const first = await js(`(() => { document.querySelector('[data-preview="2"]').click(); const v = document.querySelector('.pkview');
    return v && { role: v.getAttribute('role'), label: v.getAttribute('aria-label'), name: v.querySelector('.pkviewname').textContent,
      loading: v.querySelector('.pkpage').textContent.trim() }; })()`);
  const slotName = 'P2 again.json';
  ok(`SET-13: the eye icon opens a dialog named "Packet 2 · ${slotName}", "Loading the packet" first`, first && first.role === 'dialog'
    && first.label === slotName && first.name === 'Packet 2 · ' + slotName && first.loading === 'Loading the packet', first);
  await waitJs(`!!document.querySelector('.pkview .pktitle')`, 'the packet pages');
  const pv = await js(`(() => { const v = document.querySelector('.pkview');
    return { title: v.querySelector('.pktitle').textContent, counts: v.querySelector('.pkcounts').textContent,
      pairs: [...v.querySelectorAll('.pkpair')].map((p) => [...p.querySelectorAll('.pkno')].map((n) => n.textContent)),
      answers: [...v.querySelectorAll('.pka')].map((a) => a.textContent), meta: [...v.querySelectorAll('.pkm')].map((m) => m.textContent),
      firstQ: v.querySelector('.pkpair .pkq').textContent, dl: v.querySelector('.pkviewbar a.icon[download]').getAttribute('href') }; })()`);
  ok('SET-13: it shows the name and "4 tossups, 4 bonuses"', pv.title === slotName && pv.counts === '4 tossups, 4 bonuses', pv);
  ok('SET-13: pages go tossup 1, bonus 1, tossup 2, … with part markers ([10e]/[10m]/[10h] where the packet has them)',
    JSON.stringify(pv.pairs[0]) === JSON.stringify(['1.', 'B1.', '[10e]', '[10m]', '[10h]'])
      && JSON.stringify(pv.pairs[1]) === JSON.stringify(['2.', 'B2.', '[10]', '[10]', '[10]']) && pv.pairs.length === 4, pv.pairs);
  ok('SET-13: the question text is there in full', pv.firstQ === '1. ' + A_P2.tossups[0].question, pv.firstQ);
  ok('SET-13: each tossup and each part has its ANSWER line', pv.answers.length === 16 && pv.answers.every((a) => a.startsWith('ANSWER: '))
    && pv.answers[0] === 'ANSWER: ' + labelOf(A_P2.tossups[0]) + ' ' + A_P2.tossups[0].answer.replace(/^.*<\/b> /, ''), pv.answers.slice(0, 2));
  ok('SET-13: metadata lines show as <…>', JSON.stringify(pv.meta) === JSON.stringify(A_P2.tossups.map((t) => `<${t.metadata}>`)), pv.meta);
  ok('SET-13: the dialog has a Download icon for the same file', pv.dl === `${BASE}/s/${A.secret}/file?packet=2&v=2`, pv.dl);
  await click('.pkview [data-close]');
  ok('SET-13: the X closes it', !(await exists('.pkview')));
  const reopen = async () => { await click('[data-preview="2"]'); await waitJs(`!!document.querySelector('.pkview .pktitle')`, 'the preview'); };
  await reopen();
  await S('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await S('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await waitJs(`!document.querySelector('.pkview')`, 'Escape to close the preview');
  ok('SET-13: Escape closes it', true);
  await reopen();
  await click('.pkview .pkpage');
  ok('SET-13: a click on the page itself leaves it open', await exists('.pkview'));
  await click('.pkview');
  ok('SET-13: a click on the backdrop closes it', !(await exists('.pkview')));
});

await section('SET-14 no notes under the slots or the Extras heading', async () => {
  const notes = await js(`[...document.querySelectorAll('#setbody div.muted, #setbody p.secnote')].map((d) => d.textContent.replace(/\\s+/g, ' ').trim()).filter(Boolean)`);
  ok('SET-14: the Packets tab carries no explanatory note', !notes.some((t) => /Packets are the set|Extra questions for every mirror/.test(t)), notes);
});

/* ---------- SET-19, SET-20 ---------- */

const A_P6 = cleanPacket(707);
await section('SET-19 two editors at once: an upload whose match loses the ledger race tries again', async () => {
  const pRace = fx('race/Race 4.json', A_P6);
  await stage([pRace], 1);
  await S('Fetch.enable', { patterns: [{ urlPattern: `*/s/${A.secret}/qmap*`, requestStage: 'Request' }] });
  pausedQmap.length = 0;
  try {
    await clearMsg();
    await dragOnto(chipExpr('Race 4.json'), slotExpr(4));
    await until(() => pausedQmap.length === 1, 'the first question-map save');
    // meanwhile, another editor saves a question map over the same ledger
    const [etag, ...rest] = (await ledgerOf(A.secret)).split('\n');
    const ledger = JSON.parse(rest.join('\n'));
    ledger.seq += 1;
    ledger.questions[String(ledger.seq)] = { kind: 't', revs: [{ key: 'other editor wording', answer: 'other editor', label: 'Other Editor' }], at: null };
    const q1 = await qmapOf(A.secret, 1, 4);
    await api(`/s/${A.secret}/qmap`, { method: 'POST', body: JSON.stringify({ packet: 1, v: 4, q: q1, etag }) + '\n' + JSON.stringify(ledger) });
    await S('Fetch.continueRequest', { requestId: pausedQmap[0].requestId });
    await until(() => pausedQmap.length === 2, 'the save tried again');
    await S('Fetch.continueRequest', { requestId: pausedQmap[1].requestId });
    await waitMsg(/^Packet 4 uploaded/);
  } finally { await S('Fetch.disable'); }
  ok('SET-19: the page saved twice and says "Packet 4 uploaded" with no error',
    pausedQmap.length === 2 && (await msgText()) === 'Packet 4 uploaded' && !(await msgBad()), await msgText());
  const after = JSON.parse((await ledgerOf(A.secret)).split('\n').slice(1).join('\n'));
  const labels = Object.values(after.questions).map((x) => x.revs[x.revs.length - 1].label);
  ok('SET-19: the retry built on the other editor\'s ledger: both their question and the new packet\'s are in it',
    labels.includes('Other Editor') && labels.includes(labelOf(A_P6.tossups[0])), labels.length);
});

await section('SET-20 remove a packet from the set', async () => {
  await waitJs(`!!document.querySelector('.pktable')`, 'the slots');
  ok('SET-20: the "Remove packet" select lists the packets, with "Remove from set" beside it',
    (await exists('#rmbtn')) && (await js(`[...document.querySelectorAll('#rmround option')].map((o) => o.value).join()`)).length > 0);
  // the removal itself, made through the Worker, shows on the page
  await api(`/s/${A.secret}/packet?packet=4`, { method: 'DELETE' });
  await openSet(A.secret);
  ok('SET-20: a packet removed (through the Worker) leaves its slot empty, and its versions are retired',
    ((await slotRows()).find((r) => r.n === 4) || {}).file === 'No packet yet'
      && (await packetsOf(A.secret)).filter((p) => p.packet === 4).every((p) => p.retired), await slotRows());
});

/* ---------- SET-30, SET-31: the set's tiebreaker pool ---------- */

const tb1 = fx('tb/tb1.json', { tossups: [{ question: 'Tiebreaker one text here.', answer: 'Treaty of Ghent' },
  { question: 'Tiebreaker two text here.', answer: 'Peace of Utrecht' }],
bonuses: [{ leadin: 'Tiebreaker bonus.', parts: ['p1', 'p2', 'p3'], answers: ['x', 'y', 'z'], values: [10, 10, 10] }] });
const tb2 = fx('tb/tb2.json', { tossups: [{ question: 'Spare tossup.', answer: 'Spare One' }] });
const tb3 = fx('tb/tb3.json', { bonuses: [{ leadin: 'Spare bonus.', parts: ['a', 'b', 'c'], answers: ['d', 'e', 'f'], values: [10, 10, 10] }] });
const tb4 = fx('tb/tb4.json', { tossups: [{ question: 'Fourth spare.', answer: 'Spare Four' }] });
const tbBad = fx('tb/bad.json', { foo: 1 });
const tbTxt = fx('tb/notes.txt', 'not a packet');
const tb5 = fx('tb/tb5.json', { tossups: [{ question: 'Chip spare.', answer: 'Spare Five' }] });
const tbRows = () => js(`(() => { const sec = [...document.querySelectorAll('h2')].find((h) => /^Extras/.test(h.textContent));
  let el = sec; const out = { heads: null, rows: [], none: false };
  while ((el = el.nextElementSibling)) {
    if (el.classList.contains('tablewrap')) { const trs = [...el.querySelectorAll('tr')];
      out.heads = [...trs[0].querySelectorAll('th')].map((t) => t.textContent);
      out.rows = trs.slice(1).map((tr) => ({ id: tr.querySelector('td').textContent, cells: [...tr.querySelectorAll('td')].map((td) => td.textContent.replace(/\\s+/g, ' ').trim()),
        remove: !!tr.querySelector('[data-tbremove]') })); }
    if (el.classList.contains('muted') && el.textContent === 'No extra questions yet') out.none = true;
  } return out; })()`);
await section('SET-30/SET-31 the set\'s backup questions and tiebreakers', async () => {
  ok('SET-31: with no questions it reads "No extra questions yet", with no Delete pool', (await tbRows()).none && !(await exists('#tbclear')));
  ok('SET-30: the section is "Extras"', await js(`[...document.querySelectorAll('#setbody h2')].some((h) => h.textContent === 'Extras')`));
  await clearMsg();
  await pick('#picktb', [tb1]);
  await waitMsg(/split into/);
  ok('SET-30: one file says "tb1.json split into 2 tossups + 1 bonus"', (await msgText()) === 'tb1.json split into 2 tossups + 1 bonus');
  await waitJs(`!!document.querySelector('#tbclear')`, 'the pool table');
  let t = await tbRows();
  ok('SET-31: the table has Question, Kind and Answer, a Remove column, and no Status on a set',
    JSON.stringify(t.heads) === JSON.stringify(['Question', 'Kind', 'Answer', '']), t.heads);
  ok('SET-31: rows read TU1, TU2, B1 with "<answer> (<file>)"', JSON.stringify(t.rows.map((r) => r.cells.slice(0, 3))) === JSON.stringify([
    ['TU1', 'Tossup', 'Treaty of Ghent (tb1.json)'], ['TU2', 'Tossup', 'Peace of Utrecht (tb1.json)'], ['B1', 'Bonus', 'x / y / z (tb1.json)']]),
  t.rows);
  await clearMsg();
  await pick('#picktb', [tb2, tb3]);
  await waitMsg(/files were added/);
  ok('SET-30: several files in the order picked: "2 files were added to the pool."', (await msgText()) === '2 files were added to the pool.');
  await waitJs(`document.querySelectorAll('[data-tbremove]').length === 5`, 'five questions');
  await clearMsg();
  await pick('#picktb', [tb4, tbTxt, tbBad]);
  await waitMsg(/files were added/);
  ok('SET-30: some unreadable: "1 of 3 files were added. These could not be read: notes.txt, bad.json." in red',
    (await msgText()) === '1 of 3 files were added. These could not be read: notes.txt, bad.json.' && await msgBad(), await msgText());
  await clearMsg();
  await pick('#picktb', [tbTxt]);
  await waitMsg(/./);
  ok('SET-30: another kind of file says "Extras packets need to be .json or .docx files."',
    (await msgText()) === 'Extras packets need to be .json or .docx files.' && await msgBad(), await msgText());
  await waitJs(`document.querySelectorAll('[data-tbremove]').length === 6`, 'six questions');
  await stage([tb5]);
  await clearMsg();
  await dragOnto(chipExpr('tb5.json'), `document.querySelector('#tbdrop')`);
  await waitMsg(/^tb5.json split/);
  ok('SET-30: a staged .json chip dropped on "Or drop a staged .json packet chip here" is split the same way',
    (await msgText()) === 'tb5.json split into 1 tossup + 0 bonuses');
  await waitJs(`document.querySelectorAll('[data-tbremove]').length === 7 && !document.querySelector('[data-chip]')`, 'the chip used up');
  ok('SET-30: … and the chip leaves the staging row', true);
  dialogAccept = false;
  let n = dialogs.length;
  await click('[data-tbremove="TU1"]');
  await until(() => dialogs.length > n, 'the remove question');
  dialogAccept = true;
  await settle();
  ok('SET-31: Remove asks "Remove TU1 from the pool?"; Cancel keeps it', dialogs[n] === 'Remove TU1 from the pool?'
    && (await tbRows()).rows.some((r) => r.id === 'TU1'), dialogs.slice(n));
  await clearMsg();
  await click('[data-tbremove="TU1"]');
  await waitMsg(/removed from the pool/);
  await waitJs(`!document.querySelector('[data-tbremove="TU1"]')`, 'TU1 gone');
  ok('SET-31: OK says "TU1 was removed from the pool." and the row goes', (await msgText()) === 'TU1 was removed from the pool.');
  n = dialogs.length;
  dialogAccept = false;
  await click('#tbclear');
  await until(() => dialogs.length > n, 'the delete question');
  dialogAccept = true;
  await settle();
  ok('SET-31: Delete pool asks "Delete the extras pool?"; Cancel keeps it', dialogs[n] === 'Delete the extras pool?' && (await tbRows()).rows.length === 6);
  await click('#tbclear');
  await waitJs(`!document.querySelector('#tbclear')`, 'the pool emptied');
  ok('SET-31: OK empties it: "No extra questions yet"', (await tbRows()).none);
  await clearMsg();
  await pick('#picktb', [tb2]);
  await waitMsg(/split into/);
  await waitJs(`!!document.querySelector('#tbclear')`, 'the pool table again');
  t = await tbRows();
  ok('SET-31: question ids keep counting after Delete pool (no second TU1)', t.rows.length === 1 && t.rows[0].id === 'TU6', t.rows.map((r) => r.id));
});

/* ---------- SET-39 .. SET-42: Settings ---------- */

await section('SET-39 the public set page switch: only once the set is public', async () => {
  await openSet(A.secret, 'settings');
  ok('SET-39: an unpublished set has no Public set page section', !(await exists('#pub'))
    && !(await js(`[...document.querySelectorAll('#setbody h2')].some((h) => h.textContent === 'Public set page')`)));
  await api('/s/' + A.secret, { method: 'POST', json: { published: true } });
  await openSet(A.secret, 'settings');
  const link = `${PAGES}/s.html?s=${A.slug}`;
  const shown = await js(`(() => { const s = document.querySelector('#setbody a.mono');
    return { s: s && [s.getAttribute('href'), s.target], checked: !!document.querySelector('#pub') && document.querySelector('#pub').checked }; })()`);
  ok('SET-39: a public set shows "Public page", ticked, with the s.html link (new tab)', shown.checked && shown.s && shown.s[0] === link && shown.s[1] === '_blank', shown);
  await open('s.html', { s: A.slug });
  await waitJs(`document.querySelector('#sname').textContent === 'Sets UI Main'`, 'the public set page');
  ok('SET-39: s.html now serves the set', (await text('#sites')) === '0 sites', await text('#sites'));
  ok('SET-39: the set page has "qb-td /" before its name, leading to the home page',
    await js(`(() => { const a = document.querySelector('header a.homemark'); return !!a && a.textContent === 'qb-td'
      && new URL(a.href).pathname.endsWith('/index.html') && a.nextElementSibling.nextElementSibling === document.querySelector('#sname'); })()`));
  await openSet(A.secret, 'settings');
  await clearMsg();
  await click('#pub');
  await waitMsg(/^Set page is private$/);
  await waitJs(`!document.querySelector('#pub')`, 'the section gone');
  ok('SET-39: unticking says "Set page is private" and the section goes', true);
  await open('s.html', { s: A.slug });
  await waitJs(`/not found/.test(document.querySelector('.setmsg').textContent)`, 'the closed public page');
  ok('SET-39: s.html then says "not found"', (await text('.setmsg')) === 'not found' && await js(`document.querySelector('.setmsg').classList.contains('bad')`));
});

// the TD hub's own warning before No password, which the set's "Set is clear" repeats
const CLEAR_WARNING = 'Anyone with the player link will see buzzpoints and detailed scoresheets, and buzzpoints show the '
  + 'questions of finished rounds. Please only choose this once the question set is clear.';
await section('SET-40 Tournament settings: the three-way locks, the scoresheet example, Set is clear', async () => {
  await openSet(A.secret, 'settings');
  const heads = await js(`[...document.querySelectorAll('#setbody h2')].map((h) => h.textContent)`);
  ok('SET-40: Settings is Tournament settings, MODAQ settings and Set link',
    heads.join('|') === 'Tournament settings|MODAQ settings|Set link', heads);
  const table = await lockTable();
  ok('SET-40: Category stats, then Buzzpoints and Detailed scoresheets, each "TD picks | On | Off"; no Disable password row',
    table.map((r) => r[0]).join('|') === 'Category stats|Buzzpoints|Detailed scoresheets'
      && table.every((r) => r[1].map((x) => x[0]).join('|') === 'TD picks|On|Off'), table);
  ok('SET-40: Buzzpoints and Detailed scoresheets sit under "Password-protected stats"', await js(`(() => {
    const h = document.querySelector('#setbody h3.lockgroup'); const t = h && h.nextElementSibling;
    return !!h && h.textContent === 'Password-protected stats' && t.matches('table.locktable')
      && [...t.querySelectorAll('tr')].map((tr) => tr.querySelector('td').firstChild.textContent.trim()).join('|') === 'Buzzpoints|Detailed scoresheets'; })()`));
  ok('SET-40: Buzzpoints shows Off (SET-06), the rest TD picks', await lockOn('Buzzpoints') === 'Off'
    && await lockOn('Detailed scoresheets') === 'TD picks' && await lockOn('Category stats') === 'TD picks', table);
  ok('SET-40: no buzzpoints passwords on a set (the TDs set their own)', !(await exists('#pwadd')) && !(await exists('.pwlist')));
  // the (i) beside Detailed scoresheets: the TD hub's example
  ok('SET-40: Detailed scoresheets has an (i), its example hidden', await js(`!!document.querySelector('#sheetsinfo') && document.querySelector('#sheetsex').hidden`));
  await click('#sheetsinfo');
  await waitJs(`!document.querySelector('#sheetsex').hidden`, 'the scoresheet example');
  ok('SET-40: (i) shows what a scoresheet is, with the example', await js(`(() => { const x = document.querySelector('#sheetsex');
    return x.textContent.includes('A detailed scoresheet lists the tossups of a game in order.') && x.children.length > 1; })()`));
  await click('#sheetsinfo');
  await waitJs(`document.querySelector('#sheetsex').hidden`, 'the example put away');
  ok('SET-40: (i) again puts it away', true);
  await clearMsg();
  await click('[data-lock="catStats"][data-v="off"]');
  await waitMsg(/^Category stats: Off$/);
  let st = await settingsOf(A.secret);
  ok('SET-40: "Off" says "Category stats: Off" and saves it beside the other locks',
    JSON.stringify(st.locks) === JSON.stringify({ buzz: 'off', catStats: 'off' }) && await lockOn('Category stats') === 'Off', st.locks);
  await clearMsg();
  await click('[data-lock="catStats"][data-v=""]');
  await waitMsg(/^Category stats: TD picks$/);
  st = await settingsOf(A.secret);
  ok('SET-40: "TD picks" says "Category stats: TD picks" and drops that lock', JSON.stringify(st.locks) === JSON.stringify({ buzz: 'off' }), st.locks);
  // an older set's "lockMirrorBuzz" reads as Buzzpoints Off, and the next save turns it into a lock
  const { locks, ...rest } = st;
  await api('/s/' + A.secret, { method: 'POST', json: { settings: { ...rest, lockMirrorBuzz: true } } });
  await openSet(A.secret, 'settings');
  ok('SET-41: an older set that switched mirror buzzpoints off shows Buzzpoints "Off"', await lockOn('Buzzpoints') === 'Off');
  await clearMsg();
  await click('[data-lock="sheets"][data-v="on"]');
  await waitMsg(/^Detailed scoresheets: On$/);
  st = await settingsOf(A.secret);
  ok('SET-41: … and the next save keeps it as locks.buzz "off"', st.lockMirrorBuzz === undefined
    && JSON.stringify(st.locks) === JSON.stringify({ buzz: 'off', sheets: 'on' }), st);
  await clearMsg();
  await click('[data-lock="sheets"][data-v=""]');
  await waitMsg(/^Detailed scoresheets: TD picks$/);
  // Set is clear: No / Yes. Yes asks first, with the TD hub's warning; Cancel saves nothing
  const clearSeg = () => js(`(() => { const r = [...document.querySelectorAll('#setbody table.locktable tr')].find((tr) => tr.querySelector('td').textContent.trim() === 'Set is clear');
    return r ? { btns: [...r.querySelectorAll('[data-clear]')].map((b) => [b.textContent, b.classList.contains('on')]),
      warn: (r.querySelector('.warntext') || {}).textContent || null } : null; })()`);
  let cs = await clearSeg();
  ok('SET-40: "Set is clear" is a No / Yes switch, on No', !!cs && JSON.stringify(cs.btns) === JSON.stringify([['No', true], ['Yes', false]]) && !cs.warn, cs);
  let n = dialogs.length;
  dialogAccept = false;
  await click('[data-clear="1"]');
  await until(() => dialogs.length > n, 'the clear question');
  dialogAccept = true;
  await settle();
  ok('SET-40: Yes asks first, with the warning; Cancel changes nothing',
    dialogs[n] === 'Mark the set as clear on all sites?\n\n' + CLEAR_WARNING && (await settingsOf(A.secret)).clear === undefined, dialogs.slice(n));
  await clearMsg();
  await click('[data-clear="1"]');
  await waitMsg(/^Set is clear/);
  st = await settingsOf(A.secret);
  ok('SET-40: OK says "Set is clear: passwords are off on all sites" and saves settings.clear',
    (await msgText()) === 'Set is clear: passwords are off on all sites' && st.clear === true, st);
  cs = await clearSeg();
  ok('SET-40: on Yes it reads "Passwords are off on all sites."', JSON.stringify(cs.btns) === JSON.stringify([['No', false], ['Yes', true]])
    && cs.warn === 'Passwords are off on all sites.', cs);
  ok('SET-40: the locks are untouched by it', JSON.stringify(st.locks) === JSON.stringify({ buzz: 'off' }), st.locks);
  n = dialogs.length;
  await clearMsg();
  await click('[data-clear="0"]');
  await waitMsg(/^Set is not clear/);
  st = await settingsOf(A.secret);
  ok('SET-40: No asks nothing, says "Set is not clear: passwords are back on" and drops settings.clear',
    dialogs.length === n && st.clear === undefined && (await msgText()) === 'Set is not clear: passwords are back on', st);
});

await section('SET-42 MODAQ settings: the set\'s reader game format (and SET-41: the lock survives it)', async () => {
  await openSet(A.secret, 'settings');
  const menu = await js(`({ v: document.querySelector('#gformat').value, first: document.querySelector('#gformat').options[0].textContent,
    sel: document.querySelector('#gformat').selectedOptions[0].textContent })`);
  ok('SET-42: with no format of its own the menu reads "TD picks" (its first option)', menu.v === '' && menu.first === 'TD picks' && menu.sel === 'TD picks', menu);
  await clearMsg();
  await fill('#gformat', 'pace', ['change']);
  await waitMsg(/^Game format saved$/);
  let st = await settingsOf(A.secret);
  ok('SET-42: picking a preset says "Game format saved" and saves it', st.gameFormat === 'pace', st);
  ok(`SET-41: a format change keeps the lock and the packet count ${CH.lock}`, (st.locks || {}).buzz === 'off' && st.rounds === 4, st);
  ok('SET-42: the customize panel starts closed', await js(`document.querySelector('#fmtpanel').hidden`));
  await click('#fmtedit');
  ok('SET-42: "Customize MODAQ settings" opens it, with Tossups, Neg, Powers, Overtime tossups, Paired bonuses, Bouncebacks, Overtime bonuses, Pronunciation marks',
    await js(`!document.querySelector('#fmtpanel').hidden && ['fmttossups', 'fmtneg', 'fmtpowers', 'fmtot', 'fmtpaired', 'fmtbounce', 'fmtotbonus', 'fmtpron1', 'fmtpron2']
      .every((id) => !!document.getElementById(id))`));
  await toTab('sites');
  await toTab('settings');
  ok('SET-42: the panel stays open across a redraw', await js(`!document.querySelector('#fmtpanel').hidden`));
  await fill('#fmttossups', '21');
  await clearMsg();
  await click('#fmtsave');
  await waitMsg(/^Game format saved$/);
  await waitJs(`[...document.querySelectorAll('#setbody .pill')].some((p) => p.textContent === 'Custom')`, 'the Custom pill');
  st = await settingsOf(A.secret);
  ok('SET-42: "Save format" stores the change as an override and shows a "Custom" pill',
    st.formatOverrides && st.formatOverrides.regulationTossupCount === 21 && st.gameFormat === 'pace', st);
  ok(`SET-41: … and keeps the lock ${CH.lock}`, (st.locks || {}).buzz === 'off');
  await fill('#fmtpron1', '(');
  await fill('#fmtpron2', '');
  await clearMsg();
  await click('#fmtsave');
  await waitMsg(/./);
  ok('SET-42: one pronunciation mark alone says "Pronunciation marks: fill both or neither" in red',
    (await msgText()) === 'Pronunciation marks: fill both or neither' && await msgBad(), await msgText());
  await fill('#fmtpron1', '');
  await fill('#fmttossups', '0');
  await clearMsg();
  await click('#fmtsave');
  await waitMsg(/./);
  ok('SET-42: a value out of range says "Bad value: …" in red', /^Bad value: regulationTossupCount$/.test(await msgText()) && await msgBad(), await msgText());
  await clearMsg();
  await click('#fmtreset');
  await waitMsg(/^Game format reset$/);
  await waitJs(`![...document.querySelectorAll('#setbody .pill')].some((p) => p.textContent === 'Custom')`, 'the Custom pill gone');
  st = await settingsOf(A.secret);
  ok('SET-42: "Reset to preset" says "Game format reset" and drops the overrides', st.formatOverrides === undefined && st.gameFormat === 'pace', st);
  // Powers that cannot be read
  const errsBefore = pageErrors.length;
  await fill('#fmtpowers', 'garbage');
  await clearMsg();
  await click('#fmtsave');
  await settle();
  const said = await msgText();
  const threw = pageErrors.slice(errsBefore).some((e) => /powers: use marker=points/.test(e));
  const st2 = await settingsOf(A.secret);
  ok('SET-42: Powers that cannot be read ("garbage") say "powers: use marker=points, like (*)=15" in red, throw nothing and save nothing',
    !threw && said === 'powers: use marker=points, like (*)=15' && await msgBad() && JSON.stringify(st2) === JSON.stringify(st),
    { said, errors: pageErrors.slice(errsBefore), st2 });
  // back to "TD picks": the set hands out no format
  await openSet(A.secret, 'settings');
  await clearMsg();
  await fill('#gformat', '', ['change']);
  await waitMsg(/^Game format cleared$/);
  st = await settingsOf(A.secret);
  ok('SET-42: "TD picks" says "Game format cleared" and drops the format and its overrides',
    st.gameFormat === undefined && st.formatOverrides === undefined && (st.locks || {}).buzz === 'off', st);
  ok('SET-42: … and the menu reads "TD picks" again', (await js(`document.querySelector('#gformat').value`)) === '');
});

/* ---------- the set link: New set link, and a stale page ---------- */

await section('Settings: New set link (rotation); a page left on the old link', async () => {
  await openSet(A.secret, 'settings');
  ok('Rotation: Settings says "Open until <date>"', (await text('#setbody')).includes('Open until ' + await longDay(A.closes)));
  let n = dialogs.length;
  dialogAccept = false;
  const mark = netLog.length;
  await click('#rotate');
  await until(() => dialogs.length > n, 'the rotate question');
  dialogAccept = true;
  await settle();
  ok('Rotation: "New set link" asks first; Cancel changes nothing', dialogs[n] === 'Make a new set link? The current one stops working for everyone who has it. '
    + 'Invites and running mirrors are not affected.' && !workerReqs(mark).some((r) => r.url.endsWith('/rotate')), dialogs.slice(n));
  n = dialogs.length;
  await click('#rotate');
  await waitJs(`!document.querySelector('#linkmodal').hidden`, 'the new link\'s modal');
  const link = await js(`document.querySelector('#modallink').textContent`);
  const m = /\/set\.html\?a=([a-z0-9]+)$/.exec(link);
  ok('Rotation: OK shows the new link in "Save this link"', !!m && m[1] !== A.secret && link === `${PAGES}/set.html?a=${m[1]}`, link);
  const old = A.secret;
  A.secret = m[1];
  const early = await storedLinks();
  ok('Rotation: while "Save this link" is still open, this device already keeps the set under the new link (the old one no longer works)',
    early.filter((e) => e.slug === A.slug).length === 1 && early.find((e) => e.slug === A.slug).secret === A.secret,
    early.filter((e) => e.slug === A.slug).map((e) => e.secret === A.secret ? 'new' : 'old'));
  await click('#modalok');
  await waitJs(`location.search === '?a=${A.secret}' && !!document.querySelector('[data-settab]')`, 'the dashboard on the new link');
  ok('Rotation: "Saved it" opens the dashboard on the new link', true);
  const list = await storedLinks();
  ok('Rotation: this device keeps the set once, under the new link', list.filter((e) => e.slug === A.slug).length === 1
    && list.find((e) => e.slug === A.slug).secret === A.secret, list);
  await open('set.html', { a: old });
  await waitMsg(/./);
  ok('SET-04: the old link now says "bad link"', (await msgText()) === 'bad link' && await msgBad());
  // another editor makes a new link while this page is open: the preview can't load
  await openSet(A.secret);
  const again = await api(`/s/${A.secret}/rotate`, { method: 'POST' });
  await clearMsg();
  await click('[data-preview="2"]');
  await waitJs(`!!document.querySelector('.pkview .bad')`, 'the preview error');
  ok('SET-13: a preview that cannot load says why inside the dialog, and in red under the header',
    (await text('.pkview .bad')) === 'could not load the packet (404)' && (await msgText()) === 'could not load the packet (404)' && await msgBad(),
    [await text('.pkview .bad'), await msgText()]);
  await click('.pkview [data-close]');
  A.secret = again.admin_secret;
});

/* ---------- set B: a ledger and a category map that can't be read ---------- */

const B1 = cleanPacket(1001);
const B1v2 = { ...clone(B1), tossups: [reword(B1.tossups[0]), ...clone(B1.tossups.slice(1))] };
await section('SET-17/SET-18 a ledger or category map that cannot be read is left as it is', async () => {
  await openSet(B.secret);
  ok('SET-11: a first upload says "Packet 1 uploaded"',
    (await dropAndWait(fx('b/B1.json', B1), 1, /^Packet 1 uploaded/)) === 'Packet 1 uploaded', await msgText());
  // the ledger as a newer qb-td would leave it
  const putLedger = async (ledgerText) => {
    const etag = (await ledgerOf(B.secret)).split('\n')[0] || null;
    await api(`/s/${B.secret}/qmap`, { method: 'POST', body: JSON.stringify({ packet: 1, v: 1, q: { t: [], b: [] }, etag }) + '\n' + ledgerText });
    return ledgerOf(B.secret);
  };
  let stored = await putLedger(JSON.stringify({ v: 2, seq: 40, questions: { 7: { kind: 't' } } }));
  await openSet(B.secret);
  const up = await dropAndWait(fx('b2/B1 fix.json', B1v2), 1, /^Packet 1 uploaded/);
  ok(`SET-17: an upload over a ledger from a newer qb-td still goes up, and says in red that matching failed ${CH.ledger}`,
    up === 'Packet 1 uploaded; matching failed (The set\'s question ledger was saved by a newer version of this page, so nothing was changed. '
      + 'Please reload the page and try again.)' && await msgBad(), up);
  ok(`SET-17: … and the ledger is left byte for byte ${CH.ledger}`, (await ledgerOf(B.secret)) === stored);
  stored = await putLedger('{not json}');
  await openSet(B.secret);
  const un = await dropAndWait(fx('b4/B1 unread.json', B1v2), 1, /^Packet 1 uploaded/);
  ok(`SET-17: over a ledger that cannot be read, the upload says so in red and leaves it ${CH.ledger}`,
    un === 'Packet 1 uploaded; matching failed (The set\'s question ledger could not be read, so nothing was changed. '
      + 'Please report the problem, since reloading the page will not fix it.)' && await msgBad() && (await ledgerOf(B.secret)) === stored, un);
  // a good ledger again, and then a category map that can't be read
  await putLedger(JSON.stringify({ v: 1, seq: 0, questions: {} }));
  const key = `s/${B.id}/catmap.json`;
  r2put(key, '{"packets": not json');
  stored = await ledgerOf(B.secret);
  await openSet(B.secret);
  const cm = await dropAndWait(fx('b3/B1 again.json', B1v2), 1, /^Packet 1 uploaded/);
  ok(`SET-18: an upload over an unreadable category map goes up, and says the match was not saved ${CH.ledger}`,
    cm === 'Packet 1 uploaded; matching failed (the set category map could not be read, so nothing was saved)' && await msgBad(), cm);
  ok('SET-18: the version is there', (await packetsOf(B.secret)).filter((p) => p.packet === 1).length === 4);
  ok(`SET-18: the category map is left exactly as it was, and the ledger is not written ${CH.ledger}`,
    r2get(key).toString() === '{"packets": not json' && (await ledgerOf(B.secret)) === stored);
});

/* ---------- set C: sites ---------- */

const C1 = cleanPacket(2001);
const C2 = cleanPacket(2002);
const C3 = cleanPacket(2003);
const C2v2 = { ...clone(C2), tossups: [reword(C2.tossups[0]), ...clone(C2.tossups.slice(1))] };
const C2v3 = { ...clone(C2v2), tossups: [reword(C2v2.tossups[0]), ...clone(C2v2.tossups.slice(1))] };
C2v2.tossups[1].question = C2v2.tossups[1].question.replace(/^\S+/, 'Fixwording');
const C1v2 = { ...clone(C1), tossups: [reword(C1.tossups[0]), ...clone(C1.tossups.slice(1))] };
// a Sites row: Site, Date, Tournament (linked once it has a public page),
// Status (plain text, the running word green), and its buttons
const siteRows = () => js(`(() => { const t = document.querySelector('#setbody table.sitestable'); if (!t) return { none: true };
  const heads = [...t.querySelectorAll('tr th')].map((th) => th.textContent);
  return [...t.querySelectorAll('tr')].slice(1).map((tr) => { const td = tr.querySelectorAll('td'); const a = td[2].querySelector('a');
    return { heads, name: td[0].querySelector('b').textContent,
      date: td[1].textContent.trim(), tournament: td[2].textContent.replace(/\\s+/g, ' ').trim(),
      link: a ? [a.getAttribute('href'), a.target] : null, pending: !!td[2].querySelector('.muted'),
      status: td[3].textContent.replace(/\\s+/g, ' ').trim(), green: !!td[3].querySelector('.ok'),
      pills: td[3].querySelectorAll('.pill').length,
      buttons: [...td[4].querySelectorAll('button')].map((b) => b.textContent), muted: tr.classList.contains('muted'),
      copy: td[4].querySelector('[data-copy]') ? td[4].querySelector('[data-copy]').dataset.copy : null,
      id: td[4].querySelector('[data-del]') ? Number(td[4].querySelector('[data-del]').dataset.del) : null }; }); })()`);
const srow = async (name) => (await siteRows()).find((r) => r.name === name);
const rowFiles = (name) => `[...document.querySelectorAll('#setbody table.sitestable tr')].find((tr) => tr.querySelector('b') && tr.querySelector('b').textContent === ${q(name)}).querySelector('[data-files]')`;
let north = null;
let northRoom = null;
let east = null;

await section('SET-33/SET-34/SET-35/SET-36 the Sites tab: invites, New link, Delete', async () => {
  await openSet(C.secret, 'sites');
  ok('SET-34: with no sites there is no table, and no "Download all game files"', (await siteRows()).none && !(await exists('[data-files="all"]')));
  await uploadApi(C.secret, 1, 'C1.json', JSON.stringify(C1));
  await uploadApi(C.secret, 2, 'C2.json', JSON.stringify(C2));
  await openSet(C.secret, 'settings');
  // the set's MODAQ settings and a lock, for the site started below
  await clearMsg();
  await fill('#gformat', 'macf-powers', ['change']);
  await waitMsg(/^Game format saved$/);
  await click('#fmtedit');
  await fill('#fmttossups', '22');
  await clearMsg();
  await click('#fmtsave');
  await waitMsg(/^Game format saved$/);
  await clearMsg();
  await click('[data-lock="catStats"][data-v="off"]');
  await waitMsg(/^Category stats: Off$/);
  await toTab('sites');
  ok('SET-33: the fields are Site and a date, then Create invite (no name, host or URL name fields)', await js(`document.querySelector('#msite').placeholder === 'Site'
    && document.querySelector('#mdate').type === 'date' && document.querySelector('#madd').textContent === 'Create invite'
    && !document.querySelector('#mname') && !document.querySelector('#mhost') && !document.querySelector('#mslug')`));
  const tryInvite = async (fields) => {
    for (const [id, v] of Object.entries({ msite: '', mdate: '', ...fields })) await fill('#' + id, v);
    await clearMsg();
    await click('#madd');
    await waitMsg(/./);
    return { text: await msgText(), red: await msgBad() };
  };
  let mark = netLog.length;
  let r = await tryInvite({ mdate: '2026-11-07' });
  ok('SET-33: no site says "Enter a site" in red, and asks the Worker nothing', r.text === 'Enter a site' && r.red
    && !workerReqs(mark).some((x) => x.method === 'POST'), r);
  r = await tryInvite({ msite: 'North U', mdate: '2026-11-07' });
  ok('SET-33: Create invite says "Copied invite link for North U"', r.text === 'Copied invite link for North U' && !r.red, r);
  await waitJs(`document.querySelectorAll('#setbody table.sitestable tr').length === 2`, 'the North row');
  const n0 = await srow('North U');
  ok('SET-33: … and the clipboard holds its invite link, index.html?i=<secret>', (await clipboard()) === `${PAGES}/index.html?i=${n0.copy}`, await clipboard());
  ok('SET-34: the columns are Site, Date, Tournament, Status', n0.heads.join('|') === 'Site|Date|Tournament|Status|', n0.heads);
  ok('SET-34: the new row: the site, its date ("Nov 7"), the name its tournament will get, "Invite not used" in plain text, and Copy invite, New link, Delete',
    n0.name === 'North U' && n0.date === 'Nov 7' && n0.tournament === 'Sets UI Mirrors @ North U' && n0.pending && !n0.link
      && n0.status === 'Invite not used' && !n0.pills && !n0.green
      && n0.buttons.join('|') === 'Copy invite|New link|Delete' && !n0.muted, n0);
  const nd = (await setDetail(C.secret)).mirrors.find((m) => m.name === 'North U');
  ok('SET-33: the one Site field is both the site\'s name and its host', nd.host === 'North U' && nd.event_date === '2026-11-07' && nd.slug === null, nd);
  north = { invite: n0.copy, slug: 'sets-ui-north-' + RUN, name: 'North U' };
  // with the clipboard refused
  await send('Browser.setPermission', { permission: { name: 'clipboard-write' }, setting: 'denied', origin: ORIGIN });
  r = await tryInvite({ msite: 'South U' });
  await grantClipboard();
  ok('SET-33: with no clipboard it says "Invite created"', r.text === 'Invite created' && !r.red, r);
  await waitJs(`document.querySelectorAll('#setbody table.sitestable tr').length === 3`, 'the South row');
  const south = await srow('South U');
  ok('SET-34: a site with no date leaves the Date column empty', south.date === '', south);
  await clearMsg();
  await click(`[data-copy="${south.copy}"]`);
  await waitMsg(/^Copied invite link$/);
  ok('SET-35: "Copy invite" says "Copied invite link" and puts index.html?i=<secret> on the clipboard',
    (await clipboard()) === `${PAGES}/index.html?i=${south.copy}`);
  await tryInvite({ msite: 'Spare' });
  await waitJs(`document.querySelectorAll('#setbody table.sitestable tr').length === 4`, 'the Spare row');
  const spare = await srow('Spare');
  // New link on an unused invite: the old link stops working
  let n = dialogs.length;
  dialogAccept = false;
  await click(`[data-renew="${spare.id}"]`);
  await until(() => dialogs.length > n, 'the new-link question');
  dialogAccept = true;
  await settle();
  ok('SET-36: New link asks "Make a new invite link for Spare? The current link will stop working."; Cancel keeps the invite',
    dialogs[n] === 'Make a new invite link for Spare? The current link will stop working.' && (await srow('Spare')).copy === spare.copy, dialogs.slice(n));
  await clearMsg();
  await click(`[data-renew="${spare.id}"]`);
  await waitMsg(/^Copied invite link for Spare$/);
  await waitJs(`!document.querySelector('[data-copy="${spare.copy}"]')`, 'the new invite');
  const spare2 = await srow('Spare');
  ok('SET-36: OK says "Copied invite link for Spare": the same row, a new invite on the clipboard',
    spare2.id === spare.id && spare2.copy !== spare.copy && (await clipboard()) === `${PAGES}/index.html?i=${spare2.copy}`, spare2);
  n = dialogs.length;
  dialogAccept = false;
  await click(`[data-del="${spare.id}"]`);
  await until(() => dialogs.length > n, 'the delete question');
  dialogAccept = true;
  await settle();
  ok('SET-36: Delete asks "Delete the invite for Spare?"; Cancel keeps it', dialogs[n] === 'Delete the invite for Spare?' && !!(await srow('Spare')), dialogs.slice(n));
  await clearMsg();
  await click(`[data-del="${spare.id}"]`);
  await waitMsg(/^Spare deleted$/);
  await waitJs(`document.querySelectorAll('#setbody table.sitestable tr').length === 3`, 'Spare gone');
  ok('SET-36: OK says "Spare deleted" and the row goes', !(await srow('Spare')));
  ok('SET-34: the tab label counts started/total: "Sites 0/2"', (await text('[data-settab="sites"]')) === 'Sites 0/2');
  for (const [which, inv] of [['first', spare.copy], ['renewed', spare2.copy]]) {
    await open('index.html', { i: inv });
    await waitMsg(/./);
    ok(`SET-36: the deleted site's ${which} invite says "This invite link is not valid (it may have been revoked)"`,
      (await msgText()) === 'This invite link is not valid (it may have been revoked)' && await msgBad(), await msgText());
  }
  mark = null;
});

await section('Invite page: a site\'s director starts it (and SET-42: what a site starts with)', async () => {
  await open('index.html', { i: north.invite });
  await waitJs(`!!document.querySelector('#invstart')`, 'the invite page');
  const page = await js(`({ h: document.querySelector('.invbox h2').textContent,
    list: [...document.querySelectorAll('.invlist li')].map((li) => { const k = li.querySelector('span').textContent;
      return [k, li.textContent.slice(li.textContent.indexOf(k) + k.length).replace(/\\s+/g, ' ').trim(), !!li.querySelector('.locknote svg')]; }),
    inputs: document.querySelectorAll('.invbox input').length, pills: document.querySelectorAll('.invbox .pill, .invbox .lockpill').length,
    create: document.querySelector('#invstart').textContent, join: !!document.querySelector('#invjoinbtn') })`);
  ok('Invite: the page is headed with the set\'s name', page.h === 'Sets UI Mirrors', page.h);
  ok('Invite: it lists the tournament\'s name ("<set> @ <site>"), the site, its date, the packets, and what the set has locked (MODAQ settings, Category stats Off), each locked one with a lock icon, no pills',
    JSON.stringify(page.list) === JSON.stringify([['Tournament', 'Sets UI Mirrors @ North U', false], ['Site', 'North U', false],
      ['Date', await longDay(Date.UTC(2026, 10, 7, 12)), false], ['Packets', '2 packets', false],
      ['MODAQ settings', 'mACF with powers', true], ['Category stats', 'Off', true]]) && page.pills === 0, page.list);
  ok('Invite: the TD types no name or URL name, just "Create tournament"', page.inputs === 0 && page.create === 'Create tournament', page);
  await click('#invstart');
  await waitJs(`!document.querySelector('#linkmodal').hidden`, 'the admin link modal');
  const link = await js(`document.querySelector('#modallink').textContent`);
  const m = /index\.html\?a=([a-z0-9]+)$/.exec(link);
  ok('Invite: "Create tournament" makes the tournament and shows its admin link', !!m, link);
  north.admin = m[1];
  await click('#modalok');
  await waitJs(`!!document.querySelector('.hubtab')`, 'the site\'s hub');
  ok('Invite: "OK" opens the site\'s hub, which says "Mirror of Sets UI Mirrors"', (await text('#view')).includes('Mirror of Sets UI Mirrors'));
  const t = (await api('/a/' + north.admin)).tournament;
  north.tid = t.id;
  north.tname = t.name;
  ok('Invite: the tournament has the set\'s name for the site, and a URL name from it', t.name === 'Sets UI Mirrors @ North U'
    && t.slug === 'sets-ui-mirrors-north-u', [t.name, t.slug]);
  north.slug = t.slug;
  const st = JSON.parse(t.settings || '{}');
  ok('SET-42: the site starts with the set\'s game format and its customized settings', st.gameFormat === 'macf-powers'
    && st.formatOverrides && st.formatOverrides.regulationTossupCount === 22, st);
  ok('SET-42: … and no buzzpoints password', st.buzz === undefined, st);
  ok('SET-41: the hub is told what the set decides', t.set.format === true && JSON.stringify(t.set.locks) === JSON.stringify({ catStats: 'off', statsOpen: 'off' }), t.set);
  // the hub's Player page step: Category stats as the set has it, locked
  await click('[data-view="setup"]');
  await click('[data-step="stats"]');
  await waitJs(`!!document.querySelector('#catstats')`, 'the hub\'s Player page step');
  const cat = await js(`(() => { const sel = document.querySelector('#catstats'); const row = sel.closest('div.row');
    return { disabled: sel.disabled, v: sel.value, note: (row.querySelector('.locknote') || {}).textContent || null,
      icon: !!row.querySelector('.locknote svg'), pills: row.querySelectorAll('.pill, .lockpill').length }; })()`);
  ok('SET-41: the hub\'s Category stats reads "Off", disabled, with a lock and "Locked by Sets UI Mirrors"',
    cat.disabled && cat.v === 'off' && cat.note === 'Locked by Sets UI Mirrors' && cat.icon && !cat.pills, cat);
  ok('SET-41: the switches the set leaves to the TD are not locked', await js(`!document.querySelector('#buzzmode').disabled && !document.querySelector('#sheetsmode').disabled`));
  await click('[data-step="modaq"]');
  await waitJs(`!!document.querySelector('#setupsec fieldset.lockedset')`, 'the hub\'s MODAQ settings step');
  const mq = await js(`(() => { const f = document.querySelector('#setupsec fieldset.lockedset');
    return { disabled: f.disabled, v: f.querySelector('#gformat').value, pill: (document.querySelector('#setupsec .locknote') || {}).textContent || null,
      h: document.querySelector('#setupsec h2').textContent, tossups: f.querySelector('#fmttossups').value }; })()`);
  ok('SET-42: the hub\'s MODAQ settings are the set\'s, shown locked with the set\'s name', mq.disabled && mq.v === 'macf-powers' && mq.tossups === '22'
    && mq.pill === 'Locked by Sets UI Mirrors' && mq.h === 'MODAQ settings', mq);
});

await section('Invite page: no joining a tournament made earlier', async () => {
  const J = await createSetApi('Sets UI Join', 'sets-ui-j-' + RUN);
  await uploadApi(J.secret, 1, 'J1.json', JSON.stringify(cleanPacket(5001)));
  const made = await api('/api/tournaments', { method: 'POST', json: { name: 'Sets UI Earlier', slug: 'sets-ui-earlier-' + RUN } });
  // even with a tournament this device made, the page only creates one
  await js(`localStorage.setItem('qbtdAdminLinks', JSON.stringify([...JSON.parse(localStorage.getItem('qbtdAdminLinks') || '[]'),
    ${q({ secret: made.admin_secret, slug: made.slug, name: made.name, closes: made.closes, created: Date.now() })}])); true`);
  const inv = await api(`/s/${J.secret}/mirrors`, { method: 'POST', json: { name: 'Joiner', host: 'Joiner' } });
  await open('index.html', { i: inv.invite });
  await waitJs(`!!document.querySelector('#invstart')`, 'the invite page');
  ok('Invite: no "Join set" row, whatever this device holds', !(await exists('#invjoin')) && !(await exists('#invjoinbtn'))
    && !(await text('.invbox')).includes('tournament you made'));
});

await section('SET-34 a started site\'s row', async () => {
  await openSet(C.secret, 'sites');
  const n0 = await srow('North U');
  ok('SET-34: a site whose TD has not pressed Start reads "Setting up · 0 games" in plain text (not green)', n0.status === 'Setting up · 0 games'
    && !n0.green && !n0.pills, n0);
  ok('SET-34: its Tournament column is its tournament\'s name, linked (new tab) to its t.html?t= page',
    n0.tournament === north.tname && !n0.pending && n0.link && n0.link[0] === `${PAGES}/t.html?t=${north.slug}` && n0.link[1] === '_blank', n0);
  ok('SET-36: a started site has only Remove (no "Game files" with no games, no New link)', n0.buttons.join('|') === 'Remove', n0.buttons);
  const refused = await call(`/s/${C.secret}/mirrors/${n0.id}`, { method: 'POST', json: { revoked: true } });
  ok('SET-36: the Worker refuses to revoke a started site: "already started"', refused.status === 409 && refused.body.error === 'already started', refused);
  const renew = await call(`/s/${C.secret}/mirrors/${n0.id}/renew`, { method: 'POST' });
  ok('SET-36: … and to give it a new link: "already started"', renew.status === 409 && renew.body.error === 'already started', renew);
  ok('SET-34: the tab label reads "Sites 1/2"', (await text('[data-settab="sites"]')) === 'Sites 1/2');
});

const hubPackets = async (admin) => {
  await open('index.html', { a: admin });
  await waitJs(`!!document.querySelector('.hubtab')`, 'the hub');
  await click('[data-view="setup"]');
  await waitJs(`!!document.querySelector('[data-step="packets"]')`, 'setup');
  await click('[data-step="packets"]');
  await waitJs(`!!document.querySelector('.pktable')`, 'the hub packets');
};
// (the file names, without the drag handle a placed packet carries)
const hubRows = () => js(`[...document.querySelectorAll('.pktable tr.slot')].map((tr) => { const c = tr.querySelector('.pkfile').cloneNode(true); c.querySelectorAll('.grip').forEach((g) => g.remove()); return c.textContent.replace(/\\s+/g, ' ').trim(); })`);
const readsRows = () => js(`(() => { const d = [...document.querySelectorAll('details')].find((x) => /Which packet each round reads/.test(x.textContent));
  return d ? [...d.querySelectorAll('tr')].slice(1).map((tr) => tr.querySelectorAll('td')[1].textContent.replace(/\\s+/g, ' ').trim()) : null; })()`);

await section('SET-21 a new version reaches running mirrors', async () => {
  await openSet(C.secret);
  const fix = await dropAndWait(fx('c/C2 fix.json', C2v2), 2, /^Packet 2 uploaded/);
  ok('SET-21: the fix uploads ("Packet 2 uploaded")', fix === 'Packet 2 uploaded', fix);
  await click('#addslot');
  await waitJs(`document.querySelectorAll('.pktable tr.slot').length === 3`, 'slot 3');
  const add = await dropAndWait(fx('c/C3.json', C3), 3, /^Packet 3 uploaded/);
  ok('SET-21: a packet new to the set uploads', add === 'Packet 3 uploaded', add);
  // a site plays the set's packets: its director can't put one of their own on a round
  const own = await call(`/a/${north.admin}/packet?round=1&name=Own1.json`, { method: 'POST', body: JSON.stringify(cleanPacket(2999)) });
  ok('SET-21: a site\'s director cannot upload a packet of their own', own.status === 403, own);
  await dropAndWait(fx('c/C1 fix.json', C1v2), 1, /^Packet 1 uploaded/);
  await hubPackets(north.admin);
  const rows = await hubRows();
  ok('SET-21: the site\'s hub shows the new versions on rounds 1 and 2, and the new packet on round 3',
    rows[0] === 'C1 fix.json (from Sets UI Mirrors)' && rows[1] === 'C2 fix.json (from Sets UI Mirrors)' && rows[2] === 'C3.json (from Sets UI Mirrors)', rows);
  ok('SET-21: no "Which packet each round reads" table on the site', (await readsRows()) === null);
  // a room reads round 2: the new text; from then on the round stays on it
  northRoom = (await api(`/a/${north.admin}/buckets`, { method: 'POST', json: { room_name: 'Room 1' } })).secret;
  await api(`/a/${north.admin}/start`, { method: 'POST' });
  await api(`/a/${north.admin}`, { method: 'POST', json: { current_round: 2 } });
  const p2 = await call(`/b/${northRoom}/packet?round=2`);
  ok('SET-21: the mirror\'s room reads the new text', p2.status === 200 && JSON.stringify(p2.body).includes('Fixwording'), p2.status);
  await openSet(C.secret);
  await dropAndWait(fx('c/C2 again.json', C2v3), 2, /^Packet 2 uploaded/);
  const again = await call(`/b/${northRoom}/packet?round=2`);
  ok('SET-21: once a room has opened round 2, a further fix is not sent there: the room keeps reading the version it opened',
    JSON.stringify(again.body).includes('Fixwording'));
});

const tbC = fx('tbc/tbC.json', { tossups: [{ question: 'Set spare one.', answer: 'Set Spare One' }, { question: 'Set spare two.', answer: 'Set Spare Two' }] });
await section('SET-32 the set\'s pool reaches the mirror', async () => {
  await openSet(C.secret);
  await clearMsg();
  await pick('#picktb', [tbC]);
  await waitMsg(/split into/);
  await api(`/a/${north.admin}/tiebreakers?name=own-tb.json`, { method: 'POST', body: JSON.stringify({ tossups: [{ question: 'Own spare.', answer: 'Own Spare' }] }) });
  await hubPackets(north.admin);
  const pool = await tbRows();
  ok('SET-32: the mirror\'s hub lists the set\'s questions first as S-TU1, S-TU2, "(<file>, from the set)", then its own',
    JSON.stringify(pool.rows.map((r) => [r.id, r.cells[2]])) === JSON.stringify([['S-TU1', 'Set Spare One (tbC.json, from the set)'],
      ['S-TU2', 'Set Spare Two (tbC.json, from the set)'], ['TU1', 'Own Spare (own-tb.json)']]), pool.rows);
  ok('SET-32: the set\'s questions have no Remove link; the director\'s own do', !pool.rows[0].remove && !pool.rows[1].remove && pool.rows[2].remove, pool.rows);
  // the Extras note is the same as any tournament's: no set-only sentence
  ok('SET-32: the Extras note is any tournament\'s', !(await js(`[...document.querySelectorAll('.secnote')].some((p) => /backup questions are listed first/.test(p.textContent))`)));
  const n = dialogs.length;
  await click('#tbclear');
  await waitJs(`document.querySelectorAll('[data-tbremove]').length === 0 && !!document.querySelector('#tbclear')`, 'the own pool deleted');
  ok('SET-32: the mirror\'s Delete pool removes only its own questions', dialogs[n] === 'Delete the extras pool? The usage log goes with it.'
    && JSON.stringify((await tbRows()).rows.map((r) => r.id)) === JSON.stringify(['S-TU1', 'S-TU2']), (await tbRows()).rows);
  const roomPool = await call(`/b/${northRoom}/tiebreakers`);
  ok('SET-32: the rooms read the merged pool (what MODAQ offers under Actions → Add questions)',
    roomPool.status === 200 && roomPool.body.tossups.map((x) => x.id).join() === 'S-TU1,S-TU2', roomPool.body);
  // the Live Hub's own refresh: the pool is asked for only when it moved
  await click('[data-view="live"]');
  await waitJs(`!!document.querySelector('.biground')`, 'the Live Hub');
  const tbGets = (since) => workerReqs(since).filter((r) => r.method === 'GET' && r.url.startsWith(`${BASE}/a/${north.admin}/tiebreakers`)).length;
  const detailGets = (since) => workerReqs(since).filter((r) => r.method === 'GET' && r.url.startsWith(`${BASE}/a/${north.admin}?rev=`)).length;
  let mark = netLog.length;
  await api(`/a/${north.admin}/buckets`, { method: 'POST', json: { room_name: 'Room 2' } });
  await js(`document.dispatchEvent(new Event('visibilitychange')); true`);
  await until(() => detailGets(mark) >= 1, 'the hub\'s refresh');
  await waitJs(`document.body.textContent.includes('Room 2')`, 'the refreshed hub');
  await settle();
  ok(`SET-32: a hub refresh after a change that leaves the pool alone does not fetch the pool ${CH.tb}`, tbGets(mark) === 0, tbGets(mark));
  mark = netLog.length;
  await api(`/s/${C.secret}/tiebreakers?name=tbC2.json`, { method: 'POST', body: JSON.stringify({ tossups: [{ question: 'Set spare three.', answer: 'Set Spare Three' }] }) });
  await js(`document.dispatchEvent(new Event('visibilitychange')); true`);
  await until(() => tbGets(mark) >= 1, 'the pool fetched again');
  ok('SET-32: questions the editors add mid-season reach the running mirror\'s hub (fetched once)', tbGets(mark) === 1, tbGets(mark));
  await click('[data-view="setup"]');
  await click('[data-step="packets"]');
  await waitJs(`!!document.querySelector('.pktable')`, 'the hub packets');
  ok('SET-32: … listed as S-TU3', (await tbRows()).rows.map((r) => r.id).join() === 'S-TU1,S-TU2,S-TU3', (await tbRows()).rows);
});

/* ---------- games come in: the zip, Stats, s.html, hiding ---------- */

function matchQbj(round, a, b, scoreA) {
  return { tossups_read: 20, _round: round,
    match_teams: [
      { team: { name: a }, bonus_points: scoreA, match_players: [{ player: { name: a === 'Alpha' ? 'Ann' : a + ' P1' }, tossups_heard: 20,
        answer_counts: [{ number: 3, answer: { value: 10 } }] }] },
      { team: { name: b }, bonus_points: 0, match_players: [{ player: { name: b + ' P1' }, tossups_heard: 20,
        answer_counts: [{ number: 1, answer: { value: 10 } }] }] },
    ],
    match_questions: [] };
}
const gameState = (marker) => ({ game: { players: [], cycles: [], marker }, uiState: {} });
await section('SET-38 a mirror\'s game files (zip)', async () => {
  const up = (name, body) => api(`/b/${northRoom}/upload?round=1&name=${encodeURIComponent(name)}`, { method: 'POST', body });
  const reader = (qbj, marker) => JSON.stringify({ qbj, game: gameState(marker),
    modaq: { qbj: JSON.stringify(qbj, null, 4), game: JSON.stringify(gameState(marker).game, null, 2) } });
  await up('Round_1_Alpha_Beta.qbtd.json', reader(matchQbj(1, 'Alpha', 'Beta', 10), 'FIRST-UPLOAD'));
  await up('Round_1_Alpha_Beta.qbtd.json', reader(matchQbj(1, 'Alpha', 'Beta', 30), 'NEWEST-UPLOAD'));
  await up('Round_1_Gamma_Delta.qbj', JSON.stringify(matchQbj(1, 'Gamma', 'Delta', 20), null, 2));
  // the director renames Alpha's player afterwards
  await api(`/a/${north.admin}/roster?name=roster.qbj`, { method: 'POST', body: JSON.stringify({ objects: [{ type: 'Tournament', registrations: [
    { name: 'Alpha', teams: [{ name: 'Alpha', players: [{ name: 'Annie', _formerNames: ['Ann'] }] }] },
    { name: 'Beta', teams: [{ name: 'Beta', players: [{ name: 'Beta P1' }] }] },
    { name: 'Gamma', teams: [{ name: 'Gamma', players: [{ name: 'Gamma P1' }] }] },
    { name: 'Delta', teams: [{ name: 'Delta', players: [{ name: 'Delta P1' }] }] }] }] }) });
  await tick();
  await openSet(C.secret, 'sites');
  const n0 = await srow('North U');
  ok('SET-34: a started, running site reads "Running · round 2 · 3 games", "Running" green', n0.status === 'Running · round 2 · 3 games' && n0.green, n0.status);
  ok('SET-38: "Game files" appears once the site has games', n0.buttons.join('|') === 'Game files|Remove', n0.buttons);
  ok('SET-38: … and "Download all game files" above the table', (await text('[data-files="all"]')) === 'Download all game files');
  await observe(`() => document.querySelector('#msg').textContent`);
  await clearMsg();
  const got = await download(() => js(`${rowFiles('North U')}.click()`), 'the game files');
  await waitMsg(/^\d+ files/);
  ok('SET-38: it says "Collecting game files…", then downloads <mirror slug>-games.zip and says "3 files"',
    (await samples()).includes('Collecting game files…') && got.name === `${north.slug}-games.zip` && (await msgText()) === '3 files', [got.name, await msgText()]);
  const zip = await readZip(new Uint8Array(got.bytes));
  const names = zip.map((e) => e.name).sort();
  ok('SET-38: round-1/ holds each reader game as its .qbj and its _Game.json, and the file added by hand as itself',
    JSON.stringify(names) === JSON.stringify(['round-1/Round_1_Alpha_Beta.qbj', 'round-1/Round_1_Alpha_Beta_Game.json', 'round-1/Round_1_Gamma_Delta.qbj']), names);
  const entry = (n) => new TextDecoder().decode(zip.find((e) => e.name === n).data);
  const files = (await api('/a/' + north.admin)).files;
  const newest = files.filter((f) => f.filename === 'Round_1_Alpha_Beta.qbtd.json').sort((x, y) => y.id - x.id)[0];
  const hand = files.find((f) => f.filename === 'Round_1_Gamma_Delta.qbj');
  const own = async (f, part) => (await fetchRetry(`${BASE}/a/${north.admin}/file?key=${encodeURIComponent(f.r2_key)}&part=${part}`)).text();
  ok(`SET-38: the .qbj is the one the director downloads (MODAQ's own export), from the newest upload under that name ${CH.dl}`,
    entry('round-1/Round_1_Alpha_Beta.qbj') === await own(newest, 'qbj') && entry('round-1/Round_1_Alpha_Beta.qbj').includes('"bonus_points": 30'),
    entry('round-1/Round_1_Alpha_Beta.qbj').slice(0, 300));
  ok(`SET-38: the _Game.json is MODAQ's game backup from the same upload ${CH.dl}`,
    entry('round-1/Round_1_Alpha_Beta_Game.json') === await own(newest, 'game') && entry('round-1/Round_1_Alpha_Beta_Game.json').includes('NEWEST-UPLOAD'));
  ok('SET-38: both use the mirror\'s current roster names (Annie, not Ann)', entry('round-1/Round_1_Alpha_Beta.qbj').includes('"Annie"')
    && !entry('round-1/Round_1_Alpha_Beta.qbj').includes('"Ann"'));
  ok(`SET-38: the file added by hand comes out as the director downloads it ${CH.dl}`, entry('round-1/Round_1_Gamma_Delta.qbj') === await own(hand, 'qbj'));
  north.files = files;
  await clearMsg();
  const all = await download(() => click('[data-files="all"]'), 'all game files');
  await waitMsg(/^\d+ files/);
  const allNames = (await readZip(new Uint8Array(all.bytes))).map((e) => e.name).sort();
  ok('SET-38: "Download all game files" saves <set slug>-games.zip with a folder per site, and says "3 files"',
    all.name === `${C.slug}-games.zip` && (await msgText()) === '3 files' && JSON.stringify(allNames) === JSON.stringify(names.map((x) => 'North U/' + x)), [all.name, allNames]);
});

await section('Stats tab and s.html: the mirror\'s games; SET-37 hide from stats / show in stats', async () => {
  // the cron works in the background: tick until the set's state has
  // North with its round 1 games (or, hidden, without North at all)
  const northIn = async (want, label) => {
    const end = Date.now() + 40000;
    for (;;) {
      await tick();
      for (let i = 0; i < 10; i++) {
        const m = (await api(`/s/${C.secret}/state`)).mirrors.find((x) => x.id === north.tid);
        if (want ? m && m.rounds && m.rounds['1'] : !m) return true;
        await new Promise((r) => setTimeout(r, 200));
      }
      if (Date.now() > end) throw new Error('timed out: ' + label);
    }
  };
  await northIn(true, 'the set state with North\'s games');
  await openSet(C.secret, 'stats');
  await waitJs(`!!document.querySelector('#setstats .sitebar table') && !!document.querySelector('#setstats .setout table')`, 'the editor\'s stats');
  const sites = () => js(`document.querySelector('#setstats .sitebar table') ? [...document.querySelector('#setstats .sitebar table').querySelectorAll('tr')].slice(1)
    .map((tr) => [...tr.querySelectorAll('td')].map((td) => td.textContent.trim())) : []`);
  let s = await sites();
  ok('Stats: the editor\'s Stats tab lists the site and its date (no Host column: its host is its name)', s.length === 1 && s[0][0] === 'North U' && s[0][1] === '2026-11-07'
    && !(await js(`[...document.querySelectorAll('#setstats .sitebar th')].some((th) => th.textContent === 'Host')`)), s);
  const games = s.length ? Number(s[0][3]) : 0;
  ok('Stats: … with its games (the re-exported Alpha–Beta game once, and Gamma–Delta)', games === 2, s);
  ok('Stats: … and its teams ranked below, by their numbers, with no W–L', await js(`document.querySelectorAll('#setstats .newstats table').length === 1`)
    && (await text('#setstats .newstats')).includes('Alpha') && !/\bW\b/.test(await js(`document.querySelector('#setstats .newstats table').tHead.textContent`)));
  // the public page switch shows only on a set that is public already
  await api('/s/' + C.secret, { method: 'POST', json: { published: true } });
  await open('s.html', { s: C.slug });
  await waitJs(`document.querySelector('#sites').textContent === '1 site' && !!document.querySelector('#view .sitebar table')`, 'the public set page');
  ok('s.html: the public set page lists the site ("1 site")', (await text('#view .sitebar table')).includes('North U'), await text('#view'));
  // a site hidden from the set's stats (the Worker still offers it; the page shows it)
  const northRow = (await setDetail(C.secret)).mirrors.find((x) => x.name === 'North U');
  d1(`UPDATE tournaments SET pub_dirty = 0, pub_dirty_at = NULL WHERE id = ${north.tid}`);
  await api(`/s/${C.secret}/mirrors/${northRow.id}`, { method: 'POST', json: { hidden: true } });
  const queued = d1(`SELECT pub_dirty FROM tournaments WHERE id = ${north.tid}`)[0].pub_dirty;
  ok('SET-37: hiding a site queues its own public pages for the cron (the set no longer makes its games public)', queued === 1, queued);
  await openSet(C.secret, 'sites');
  const h = await srow('North U');
  ok('SET-37: a hidden site\'s row is muted, says "hidden from stats" and has "Show in stats"',
    h.muted && h.status.endsWith('· hidden from stats') && !h.pills && h.buttons.join('|') === 'Game files|Show in stats|Remove', h);
  await northIn(false, 'the set state without North');
  await toTab('stats');
  await waitJs(`/No mirrors have started yet/.test(document.querySelector('#setstats').textContent)`, 'the stats without North');
  ok('SET-37: after the next tick the mirror leaves the editor\'s Stats tab', true);
  await open('s.html', { s: C.slug });
  await waitJs(`document.querySelector('#sites').textContent === '0 sites' && /No mirrors have started yet/.test(document.querySelector('#view').textContent)`,
    'the public page without North');
  ok('SET-37: … and the public set page ("0 sites", "No mirrors have started yet")', !(await text('#view')).includes('North U'));
  const refused = await call(`/pubset/${C.slug}/rounds?m=${north.tid}&n=1`);
  ok('SET-37: … and its rounds are refused on set routes', refused.status === 404, refused.status);
  const own = await call(`/a/${north.admin}`);
  ok('SET-37: nothing in the mirror\'s own tournament changes', own.body.files.length === north.files.length && own.body.tournament.published === 1);
  await openSet(C.secret, 'sites');
  await click('[data-show]');
  await waitJs(`![...document.querySelectorAll('#setbody tr')].some((tr) => tr.textContent.includes('hidden from stats'))`, 'the row shown again');
  ok('SET-37: "Show in stats" takes the note off', !(await srow('North U')).muted);
  await northIn(true, 'North back in the set state');
  await toTab('stats');
  await waitJs(`!!document.querySelector('#setstats .setout table')`, 'the stats with North again');
  s = await sites();
  ok('SET-37: … and brings it back with its games', s.length === 1 && s[0][0] === 'North U' && Number(s[0][3]) === games, [s, games]);
});

await section('SET-34 statuses: setup week, Finished; SET-41 what the locks do to a site', async () => {
  east = await startMirrorApi(C.secret, 'East mirror', 'sets-ui-east-' + RUN);
  d1(`UPDATE tournaments SET published = 0 WHERE id = ${east.tid}`); // its director has not made its page public
  await openSet(C.secret, 'sites');
  let e = await srow('East mirror');
  ok('SET-34: a site still in its setup week (not yet Started) reads "Setting up"', /^Setting up · /.test(e.status) && !e.green, e);
  ok('SET-34: a started site whose own page is off names its tournament without a link', e.link === null && e.tournament === 'East mirror' && !e.pending, e);
  d1(`UPDATE tournaments SET created = ${Date.now() - 9 * DAY}, started = ${Date.now() - 74 * 3600 * 1000} WHERE id = ${east.tid}`);
  await openSet(C.secret, 'sites');
  e = await srow('East mirror');
  ok('SET-34: once its links have closed it reads "Finished" (not green)', /^Finished · /.test(e.status) && !e.green, e);
  ok('SET-34: the tab label reads "Sites 2/3"', (await text('[data-settab="sites"]')) === 'Sites 2/3');
  // the lock as the site's director sees it; changing it queues the
  // started sites' public state for the cron
  const dirty = () => d1(`SELECT id, pub_dirty FROM tournaments WHERE id IN (${north.tid}, ${east.tid}) ORDER BY id`).map((r) => r.pub_dirty);
  const clean = () => d1(`UPDATE tournaments SET pub_dirty = 0, pub_dirty_at = NULL WHERE id IN (${north.tid}, ${east.tid})`);
  clean();
  await toTab('settings');
  await clearMsg();
  await click('[data-lock="buzz"][data-v="off"]');
  await waitMsg(/^Buzzpoints: Off$/);
  let t = (await api('/a/' + north.admin)).tournament;
  ok('SET-41: the site is told the set has buzzpoints off', t.set.lock_buzz === true && t.set.locks.buzz === 'off', t.set);
  ok('SET-41: locking buzzpoints off queues each started site\'s public state', dirty().every((n) => n === 1), dirty());
  const hubStats = async () => {
    await open('index.html', { a: north.admin });
    await waitJs(`!!document.querySelector('.hubtab')`, 'the site\'s hub');
    await click('[data-view="setup"]');
    await click('[data-step="stats"]');
    await waitJs(`!!document.querySelector('#buzzmode')`, 'the hub\'s Player page step');
    return js(`(() => { const sel = document.querySelector('#buzzmode'); const row = sel.closest('div.row');
      return { disabled: sel.disabled, v: sel.value, note: (row.querySelector('.locknote') || {}).textContent || null,
        pw: document.querySelector('#pwrow').textContent.replace(/\\s+/g, ' ').trim(), pwNote: (document.querySelector('#pwrow .locknote') || {}).textContent || null,
        pills: document.querySelectorAll('#setupsec .pill, #setupsec .lockpill').length, want: !!document.querySelector('#statspw'),
        set: !!document.querySelector('#pwrow .ok'), off: !!document.querySelector('#pwrow .warntext'),
        change: !!document.querySelector('#pwchange'), open: !!document.querySelector('#pwopen'), need: !!document.querySelector('#pwneed') }; })()`);
  };
  let h = await hubStats();
  ok('SET-41: the site\'s hub shows Buzzpoints "Off", disabled, with a lock and "Locked by Sets UI Mirrors"', h.disabled && h.v === '' && h.note === 'Locked by Sets UI Mirrors' && !h.pills, h);
  ok('SET-41: … and no longer the old note about the set\'s editors', !(await text('#view')).includes('have switched buzzpoints off'));
  ok('SET-41: a set\'s site never offers the TD "Disable password"', !h.open && !h.need, h);
  // locked On: behind the TD's own password, which this site has none of yet: asked for once
  await openSet(C.secret, 'settings');
  clean();
  await clearMsg();
  await click('[data-lock="buzz"][data-v="on"]');
  await waitMsg(/^Buzzpoints: On$/);
  ok('SET-41: locking buzzpoints on queues each started site again', dirty().every((n) => n === 1), dirty());
  h = await hubStats();
  ok('SET-41: with buzzpoints locked On the hub shows "On", disabled, with the set\'s lock', h.disabled && h.v === 'on' && h.note === 'Locked by Sets UI Mirrors', h);
  ok('SET-41: … and, with no password of its own yet, asks the TD for one', h.want && /turn on buzzpoints/.test(h.pw), h);
  await fill('#statspw', 'north-td-pw');
  await clearMsg();
  await click('#pwset');
  await waitMsg(/^Password set/, 'the TD\'s password', 30000);
  h = await hubStats();
  ok('SET-41: once set, "Password set" in plain text, with Change password and no Disable password', h.set && !h.pills && h.pw.startsWith('Password set')
    && h.change && !h.open, h);
  // the player page as the cron rebuilds it: a tick or two behind the change
  const pubBuzz = async (want) => {
    let b = null;
    for (let i = 0; i < 4; i++) { await tick(); b = (await call('/pub/' + north.slug)).body.buzz; if (b === want) break; }
    return b;
  };
  ok('SET-41: the site\'s player page offers buzzpoints behind that password', (await pubBuzz('password')) === 'password');
  // Set is clear: the password goes on all sites; the TD can't take it back
  await openSet(C.secret, 'settings');
  dialogAccept = true;
  await clearMsg();
  await click('[data-clear="1"]');
  await waitMsg(/^Set is clear/);
  h = await hubStats();
  ok('SET-41: a cleared set\'s site reads "Password disabled" in plain text, with the set\'s lock, and no Enable password',
    h.off && h.pw.startsWith('Password disabled') && h.pwNote === 'Locked by Sets UI Mirrors' && !h.need && !h.change && !h.pills, h);
  ok('SET-41: … and its player page needs no password', (await pubBuzz('open')) === 'open');
  await openSet(C.secret, 'settings');
  await clearMsg();
  await click('[data-clear="0"]');
  await waitMsg(/^Set is not clear/);
  { const b = await pubBuzz('password'); ok('SET-41: turning passwords back on puts the site behind its TD\'s password again', b === 'password', b); }
  await openSet(C.secret, 'settings');
  clean();
  await clearMsg();
  await click('[data-lock="buzz"][data-v=""]');
  await waitMsg(/^Buzzpoints: TD picks$/);
  t = (await api('/a/' + north.admin)).tournament;
  ok('SET-41: "TD picks" says "Buzzpoints: TD picks" and the site is free again', t.set.lock_buzz === false && t.set.locks.buzz === undefined, t.set);
  ok('SET-41: … and queues each started site\'s public state again', dirty().every((n) => n === 1), dirty());
  h = await hubStats();
  ok('SET-41: the hub\'s Buzzpoints switch is the TD\'s again', !h.disabled && h.note === null, h);
  clean();
  await api('/s/' + C.secret, { method: 'POST', json: { settings: await settingsOf(C.secret) } });
  ok('SET-41: a settings save that leaves the locks alone queues no site', dirty().every((n) => n === 0), dirty());
});

await section('SET-38 game files that cannot be read', async () => {
  const hand = north.files.find((f) => f.filename === 'Round_1_Gamma_Delta.qbj');
  r2del(hand.r2_key);
  // a room's upload that is not a game file (kind "other") is no game file either
  await api(`/b/${northRoom}/upload?round=1&name=${encodeURIComponent('Round 1 notes.txt')}`, { method: 'POST', body: 'scorekeeper notes' });
  await openSet(C.secret, 'sites');
  await clearMsg();
  const got = await download(() => js(`${rowFiles('North U')}.click()`), 'the game files');
  await waitMsg(/^\d+ files/);
  const gotNames = (await readZip(new Uint8Array(got.bytes))).map((e) => e.name);
  ok('SET-38: a file that cannot be read is left out and counted: "2 files (1 could not be read)"',
    (await msgText()) === '2 files (1 could not be read)' && gotNames.length === 2, await msgText());
  ok('SET-38: a room upload that is not a game (a .txt) is not in the zip', !gotNames.some((n) => /notes/.test(n)), gotNames);
  for (const f of north.files.filter((x) => x.filename === 'Round_1_Alpha_Beta.qbtd.json')) r2del(f.r2_key);
  await clearMsg();
  await js(`${rowFiles('North U')}.click()`);
  await waitMsg(/^(No game files yet|\d+ files)/);
  ok('SET-38: with nothing to put in the zip it says "No game files yet" in red', (await msgText()) === 'No game files yet' && await msgBad(), await msgText());
});

/* ---------- set buzzpoints: a mirror with a Bye Room, a renamed room, the public gate ---------- */

const G1 = cleanPacket(4001);
await section('Set buzzpoints: the Stats tab\'s Buzzpoints, a Bye Room, a renamed room, the public page\'s password', async () => {
  const G = await createSetApi('Sets UI Buzz', 'sets-ui-g-' + RUN);
  await openSet(G.secret);
  ok('Buzz: the set\'s packet uploads', (await dropAndWait(fx('g/G1.json', G1), 1, /^Packet 1 uploaded/)) === 'Packet 1 uploaded');
  ok('Buzz: … and is matched on upload', !!(await qmapOf(G.secret, 1, 1)));
  const west = await startMirrorApi(G.secret, 'West mirror', 'sets-ui-west-' + RUN);
  const WA = '/a/' + west.admin;
  const room = await api(WA + '/buckets', { method: 'POST', json: { room_name: 'Room 1' } });
  const bye = await api(WA + '/buckets', { method: 'POST', json: { room_name: 'Bye Room' } });
  const before = JSON.parse((await api(WA)).tournament.settings || '{}');
  await api(WA, { method: 'POST', json: { settings: { ...before, byeRoom: bye.id } } });
  await api(WA + '/start', { method: 'POST' });
  const game = { ...matchQbj(1, 'Alpha', 'Beta', 10),
    match_questions: [
      { question_number: 1, tossup_question: { question_number: 1, type: 'tossup', parts: 1 },
        buzzes: [{ team: { name: 'Alpha' }, player: { name: 'Ann' }, buzz_position: { word_index: 7 }, result: { value: 10 } }] },
      { question_number: 2, tossup_question: { question_number: 2, type: 'tossup', parts: 1 }, buzzes: [] },
    ] };
  await api(`/b/${room.secret}/upload?round=1&name=Round_1_Alpha_Beta.qbj`, { method: 'POST', body: JSON.stringify(game) });
  // the cron, until the set's state has West's round 1 as finished
  const westState = async () => (await api(`/s/${G.secret}/state`)).mirrors.find((m) => m.id === west.tid);
  const tickUntil = async (pred, label) => {
    const end = Date.now() + 40000;
    for (;;) {
      await tick();
      for (let i = 0; i < 10; i++) {
        const m = await westState();
        if (m && pred(m)) return m;
        await new Promise((r) => setTimeout(r, 200));
      }
      if (Date.now() > end) throw new Error('timed out: ' + label + ' ' + JSON.stringify(await westState()));
    }
  };
  let m;
  try { m = await tickUntil((x) => x.rounds && x.rounds['1'] && (x.done || []).includes(1), 'round 1 finished at West'); } catch (e) { m = await westState(); }
  ok(`Buzz: with Room 1 in and only the Bye Room left, the set counts round 1 as finished ${CH.bye}`,
    !!m && (m.done || []).includes(1), m && m.done);
  const buzzLine = async () => {
    await openSet(G.secret, 'stats');
    await waitJs(`!!document.querySelector('#setstats [data-tab="buzz"]') && !document.querySelector('#setstats [data-tab="buzz"]').hidden`, 'the Buzzpoints tab');
    await click('#setstats [data-tab="buzz"]');
    // no question rows at all (no finished round): the checks below say so
    try { await waitJs(`!!document.querySelector('#setstats .buzzout details.qd')`, 'the buzzpoints', 15000); } catch (e) { return null; }
    return js(`(() => { const d = document.querySelector('#setstats .buzzout details.qd'); if (!d) return null; d.open = true;
      return { head: d.querySelector('summary').textContent.replace(/\\s+/g, ' ').trim(),
        buzzes: [...d.querySelectorAll('.buzzlist > div')].map((x) => x.textContent.replace(/\\s+/g, ' ').trim()) }; })()`);
  };
  let t1 = await buzzLine();
  ok(`Buzz: the editor's Buzzpoints tab shows packet 1's T1 with the buzz, its word and "site · room" ${CH.bye}`,
    !!t1 && t1.head.startsWith('T1 ' + labelOf(G1.tossups[0])) && t1.buzzes.length === 1
      && t1.buzzes[0] === '1 +10 Ann (Alpha) · word 8 · West mirror · Room 1', t1);
  // the director renames the room
  const stamp = m && m.rounds ? m.rounds['1'] : null;
  await api(`${WA}/buckets/${room.id}`, { method: 'POST', json: { room_name: 'Hall A' } });
  try { await tickUntil((x) => x.rounds && x.rounds['1'] && x.rounds['1'] !== stamp, 'round 1 rebuilt after the rename'); } catch (e) { /* checked below */ }
  t1 = await buzzLine();
  ok(`Buzz: after the room is renamed, the buzz reads "West mirror · Hall A" ${CH.room}`,
    !!t1 && t1.buzzes[0] === '1 +10 Ann (Alpha) · word 8 · West mirror · Hall A', t1);
  // the public page's Buzzpoints sit behind the set's own password (set
  // through the Worker: the editor's page no longer offers the public page)
  const cred = await buzzCredentials('pw-buzz');
  await api('/s/' + G.secret, { method: 'POST', json: { published: true, settings: { ...(await settingsOf(G.secret)), buzz: cred.settings }, buzz_token: cred.token } });
  await open('s.html', { s: G.slug });
  await waitJs(`document.querySelector('#sites').textContent === '1 site' && !document.querySelector('[data-tab="buzz"]').hidden`, 'the public page');
  await click('[data-tab="buzz"]');
  await waitJs(`!!document.querySelector('.buzzpw')`, 'the password box');
  ok('s.html: the public Buzzpoints tab asks for the set\'s password first', !(await exists('details.qd')));
  await fill('.buzzpw', 'wrong-password');
  await click('.buzzgo');
  try {
    await waitJs(`/bad password/.test(document.querySelector('.setmsg').textContent) || !document.querySelector('.buzzpw')`, 'an answer to the password', 30000);
  } catch (e) { /* the check says what happened */ }
  // (the password is tried on a version some site has finished: round 1,
  // finished with the Bye Room left out)
  ok(`s.html: a wrong password says "bad password" in red ${CH.bye}`, (await text('.setmsg')) === 'bad password'
    && await js(`document.querySelector('.setmsg').classList.contains('bad')`), await text('#view'));
  if (await exists('.buzzpw')) {
    await fill('.buzzpw', 'pw-buzz');
    await click('.buzzgo');
  }
  try { await waitJs(`!!document.querySelector('.buzzout details.qd')`, 'the public buzzpoints', 30000); } catch (e) { /* checked below */ }
  const pubT1 = await js(`(() => { const d = document.querySelector('.buzzout details.qd'); if (!d) return null; d.open = true;
    return { head: d.querySelector('summary').textContent.replace(/\\s+/g, ' ').trim(), text: d.querySelector('.qdbody').textContent }; })()`);
  ok(`s.html: the right password shows the question text with its buzzes ${CH.bye}`, !!pubT1 && pubT1.head.startsWith('T1 ' + labelOf(G1.tossups[0]))
    && pubT1.text.replace(/\s+/g, ' ').includes(G1.tossups[0].question.split(' ').slice(0, 4).join(' '))
    && pubT1.text.includes('Ann (Alpha) · word 8 · West mirror · Hall A'), pubT1);
});

/* ---------- set D: twenty mirrors, then two hundred ---------- */

await section(`SET-21 twenty mirrors ${CH.many}`, async () => {
  await uploadApi(D.secret, 1, 'D1.json', JSON.stringify(cleanPacket(3001)));
  d1("UPDATE tournaments SET creator_ip = 'earlier-run'");
  const mirrors = [];
  for (let i = 0; i < 20; i += 5) {
    mirrors.push(...await Promise.all(Array.from({ length: 5 }, (_, j) => startMirrorApi(D.secret, `Many ${i + j + 1}`, `sets-ui-many-${RUN}-${i + j + 1}`))));
  }
  d1("UPDATE tournaments SET creator_ip = 'earlier-run'");
  await openSet(D.secret);
  ok('SET-34: the tab label reads "Sites 20/20"', (await text('[data-settab="sites"]')) === 'Sites 20/20');
  const fix = await dropAndWait(fx('d/D1 fix.json', cleanPacket(3001, { tossups: 5 })), 1, /^Packet 1 uploaded/);
  // (five tossups to the usual bonuses: the parse check counts that)
  ok(`SET-21: a fix with 20 sites running uploads ${CH.many}`, /^Packet 1 uploaded( with \d+ parse warnings?)?$/.test(fix), fix);
  const roundsOf = async (m) => (await api('/a/' + m.admin)).rounds;
  const all = await Promise.all(mirrors.map(roundsOf));
  ok(`SET-21: each of the 20 mirrors reads the fix on round 1 ${CH.many}`, all.every((rs) => rs.find((r) => r.number === 1).packet_name === 'D1 fix.json'),
    all.map((rs) => (rs.find((r) => r.number === 1) || {}).packet_name));
  await click('#addslot');
  await waitJs(`document.querySelectorAll('.pktable tr.slot').length === 2`, 'slot 2');
  await dropAndWait(fx('d/D2.json', cleanPacket(3002)), 2, /^Packet 2 uploaded/);
  const added = await Promise.all(mirrors.map(roundsOf));
  ok(`SET-21: a new packet reaches each of the 20 on round 2 ${CH.many}`, added.every((rs) => (rs.find((r) => r.number === 2) || {}).packet_name === 'D2.json'));
  // removed (through the Worker: the page has no button, SET-20) and back
  await api(`/s/${D.secret}/packet?packet=2`, { method: 'DELETE' });
  const gone = await Promise.all(mirrors.map(roundsOf));
  ok(`SET-20/21: a removal takes it out of each of the 20 ${CH.many}`, gone.every((rs) => !rs.some((r) => r.number === 2)));
  await openSet(D.secret);
  await dropAndWait(fx('d2/D2 back.json', cleanPacket(3002)), 2, /^Packet 2 uploaded/);
  const back = await Promise.all(mirrors.map(roundsOf));
  ok(`SET-21: a packet back after removal is offered again to each of the 20 ${CH.many}`, back.every((rs) => (rs.find((r) => r.number === 2) || {}).packet_name === 'D2 back.json'));
});

await section('SET-33 the mirror cap', async () => {
  const have = (await setDetail(D.secret)).mirrors.length;
  for (let i = have; i < 200; i += 20) {
    await Promise.all(Array.from({ length: Math.min(20, 200 - i) }, (_, j) => api(`/s/${D.secret}/mirrors`, { method: 'POST', json: { name: `Invite ${i + j + 1}` } })));
  }
  await openSet(D.secret, 'sites');
  ok('SET-34: 200 sites are listed', (await siteRows()).length === 200);
  await fill('#msite', 'One too many');
  await clearMsg();
  await click('#madd');
  await waitMsg(/./);
  ok('SET-33: the 201st says "mirror cap reached" in red', (await msgText()) === 'mirror cap reached' && await msgBad(), await msgText());
});

/* ---------- whole run ---------- */

await section('A site places the set\'s packets: chips onto rounds, a move, Extras', async () => {
  // a set and a site of their own, so the other sections' counts stay as they were
  const P = await createSetApi('Sets UI Places', 'sets-ui-p-' + RUN);
  await uploadApi(P.secret, 1, 'P1.json', JSON.stringify(cleanPacket(6001)));
  await uploadApi(P.secret, 2, 'P2.json', JSON.stringify(cleanPacket(6002)));
  const inv = await api(`/s/${P.secret}/mirrors`, { method: 'POST', json: { name: 'Oak U', host: 'Oak U' } });
  const site = await api('/i/' + inv.invite, { method: 'POST', json: {} });
  const A = '/a/' + site.admin_secret;
  const keys = async () => Object.fromEntries((await api(A)).rounds.map((r) => [r.number, r.packet_r2_key]));
  await open('index.html', { a: site.admin_secret });
  await waitJs(`!!document.querySelector('[data-view="setup"]')`, 'the site\'s hub');
  await click('[data-view="setup"]');
  await click('[data-step="packets"]');
  await waitJs(`!!document.querySelector('.pklib')`, 'the set\'s packets as chips');
  const lib = await js(`({ head: document.querySelector('.pklib .pkstagedhead').textContent.trim(),
    chips: [...document.querySelectorAll('[data-lib]')].map((c) => c.textContent.trim()) })`);
  ok('Packets: the set\'s packets are chips under "From <set>"', lib.head === 'From Sets UI Places'
    && JSON.stringify(lib.chips) === JSON.stringify(['Packet 1', 'Packet 2']), lib);
  // Packet 2 onto round 1: the site now reads it twice
  const k2 = (await keys())[2];
  await dragOnto(`document.querySelector('[data-lib="1"]')`, `document.querySelector('.slot[data-round="1"]')`);
  await until(async () => (await keys())[1] === k2, 'round 1 on packet 2');
  ok('Packets: a chip dropped on a round puts that packet there, and stays a chip',
    (await keys())[2] === k2 && (await js(`document.querySelectorAll('[data-lib]').length`)) === 2);
  await waitMsg(/^Round 1 reads packet 2$/);
  ok('Packets: it says "Round 1 reads packet 2"', true);
  // a placed packet drags to another round, as on any tournament
  await click('#addslot');
  await waitJs(`!!document.querySelector('.slot[data-round="3"]') && !!document.querySelector('.pkitem[data-move="2"]')`, 'a third round, round 2 draggable');
  await dragOnto(`document.querySelector('.pkitem[data-move="2"]')`, `document.querySelector('.slot[data-round="3"]')`);
  await until(async () => { const k = await keys(); return !k[2] && Object.values(k).filter((x) => x === k2).length === 2; }, 'round 2 moved');
  ok('Packets: a set\'s site drags a placed packet to another round', !(await keys())[2]);
  // Extras: the chip's questions split into this site's pool
  const poolSize = async () => { const r = await call(A + '/tiebreakers'); return r.status === 200 ? r.body.tossups.length + r.body.bonuses.length : 0; };
  const before = await poolSize();
  await dragOnto(`document.querySelector('[data-lib="0"]')`, `document.querySelector('#tbdrop')`);
  await until(async () => (await poolSize()) > before, 'the extras pool grew');
  ok('Extras: a chip dropped there splits that packet into the site\'s own pool', true);
});

await section('Packet menus, halves and moves: ▾ or right-click; halves as chips; packets drag between rounds, tiebreakers and the chips', async () => {
  // a set site and a plain tournament, each with a schedule (halves live there)
  const H = await createSetApi('Sets UI Halves', 'sets-ui-h-' + RUN);
  await uploadApi(H.secret, 1, 'H1.json', JSON.stringify(cleanPacket(6101, { tossups: 6, bonuses: 6 })));
  await uploadApi(H.secret, 2, 'H2.json', JSON.stringify(cleanPacket(6102)));
  const inv = await api(`/s/${H.secret}/mirrors`, { method: 'POST', json: { name: 'Elm U', host: 'Elm U' } });
  const site = await api('/i/' + inv.invite, { method: 'POST', json: {} });
  const plain = await api('/api/tournaments', { method: 'POST', json: { name: 'Sets UI Halves Plain', slug: 'sets-ui-hp-' + RUN } });
  await api(`/a/${plain.admin_secret}/packet?round=1&name=Plain1.json`, { method: 'POST', body: JSON.stringify(cleanPacket(6103)) });
  for (const t of [site, plain]) {
    const A = '/a/' + t.admin_secret;
    const room = await api(A + '/buckets', { method: 'POST', json: { room_name: 'Room 1' } });
    // the hub reads a saved schedule once there is a roster
    await api(A + '/roster?name=roster.qbj', { method: 'POST', body: JSON.stringify({ objects: [{ type: 'Tournament', registrations: [
      { name: 'Ash', teams: [{ name: 'Ash', players: [{ name: 'Ash P1' }] }] },
      { name: 'Birch', teams: [{ name: 'Birch', players: [{ name: 'Birch P1' }] }] }] }] }) });
    await api(A + '/schedule', { method: 'POST', json: { v: 1, rooms: [{ name: 'Room 1', bucket: room.id }],
      phases: [{ name: 'Prelims', rounds: [1, 2, 3].map((round) => ({ round, games: [{ room: 0, a: { team: 'Ash' }, b: { team: 'Birch' } }], byes: [] })) }], updated: 0 } });
  }
  const A = '/a/' + site.admin_secret;
  const keys = async (a = A) => { const d = await api(a); return Object.fromEntries([...d.rounds, ...(d.tbRounds || [])].map((r) => [r.number, r.packet_r2_key])); };
  const half = (round) => js(`((document.querySelector('[data-half-of="${round}"]') || {}).textContent || 'whole').replace(/^[^A-Za-z]+/, '')`);
  const halves = () => js(`[...document.querySelectorAll('[data-half]')].map((c) => c.textContent.trim())`);
  // ▾ (or right-click on the row) and one of its items; answers the items it offered
  const menu = async (round, item, { right = false } = {}) => {
    await waitJs(`!!document.querySelector('[data-pkmenu="${round}"]')`, 'the ▾ of ' + round);
    if (right) {
      await js(`(() => { const tr = document.querySelector('[data-pkmenu="${round}"]').closest('tr'); const r = tr.getBoundingClientRect();
        tr.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 40, clientY: r.top + 8 })); return true; })()`);
    } else await click(`[data-pkmenu="${round}"]`);
    await waitJs(`!!document.querySelector('.pkmenu')`, 'the menu');
    const items = await js(`[...document.querySelectorAll('.pkmenu button')].map((b) => b.textContent)`);
    if (item) await js(`[...document.querySelectorAll('.pkmenu button')].find((b) => b.textContent === ${q(item)}).click(), true`);
    else await js(`document.querySelectorAll('.pkmenu').forEach((m) => m.remove()), true`);
    return items;
  };
  const toPackets = async (secret) => {
    await open('index.html', { a: secret });
    await waitJs(`!!document.querySelector('[data-view="setup"]')`, 'the hub');
    await click('[data-view="setup"]');
    await click('[data-step="packets"]');
    await waitJs(`!!document.querySelector('[data-pkmenu="1"]')`, 'the packet menus');
  };
  await toPackets(site.admin_secret);
  const k = await keys();
  ok('Menus: no half chips while each packet is read whole', (await halves()).length === 0);
  const items = await menu(1, null);
  ok('Menus: ▾ on a whole packet offers Split into first half, Split into second half and Remove from Round 1', JSON.stringify(items) === '["Split into first half","Split into second half","Remove from Round 1"]', items);
  const rItems = await menu(1, 'Split into first half', { right: true });
  ok('Menus: right-click on the row opens the same menu', JSON.stringify(rItems) === JSON.stringify(items), rItems);
  await waitJs(`document.querySelectorAll('[data-half]').length === 1`, 'the other half as a chip');
  ok('Halves: round 1 says First half; "Packet 1 · Second half" is a chip',
    (await half(1)) === 'First half' && JSON.stringify(await halves()) === '["Packet 1 · Second half"]', [await half(1), await halves()]);
  // onto the empty round 3: the same packet, its second half, and the chip is gone
  await dragOnto(`document.querySelector('[data-half="0"]')`, `document.querySelector('.slot[data-round="3"]')`);
  await until(async () => (await keys())[3] === k[1], 'round 3 on packet 1');
  await waitJs(`/Second half/.test((document.querySelector('[data-half-of="3"]') || {}).textContent || '')`, 'round 3 on the second half');
  ok('Halves: the chip on round 3 puts packet 1\'s second half there, and the chip goes', (await halves()).length === 0);
  await waitMsg(/^Round 3: Packet 1 · Second half$/);
  const hItems = await menu(3, 'Swap halves');
  ok('Menus: a half offers Whole packet, Swap halves and Remove', JSON.stringify(hItems) === '["Whole packet","Swap halves","Remove from Round 3"]', hItems);
  await waitJs(`/First half/.test((document.querySelector('[data-half-of="3"]') || {}).textContent || '') && /Second half/.test((document.querySelector('[data-half-of="1"]') || {}).textContent || '')`, 'the halves swapped');
  ok('Menus: Swap halves swaps both rounds', true);
  // a half taken off (dragged back up): its half is a chip again
  await dragOnto(`document.querySelector('.pkitem[data-move="3"]')`, `document.querySelector('.pklib')`);
  await until(async () => !(await keys())[3], 'round 3 empty');
  await waitJs(`JSON.stringify([...document.querySelectorAll('[data-half]')].map((c) => c.textContent.trim())) === '["Packet 1 · First half"]'`, 'the first half back as a chip');
  ok('Back up: a half dragged onto the chips comes off its round, and is a chip again', true);
  await waitMsg(/^Round 3 has no packet now$/);
  await menu(1, 'Whole packet');
  await waitJs(`!document.querySelector('[data-half-of="1"]') && !document.querySelector('[data-half]')`, 'round 1 whole');
  ok('Menus: Whole packet puts round 1 back on the whole packet, with no chip', true);
  // a tiebreaker slot takes a half
  await click('[data-tbpkadd="pre"]');
  await waitJs(`!!document.querySelector('tr[data-tbslot="1"]')`, 'a tiebreaker slot');
  await menu(2, 'Split into second half');
  await waitJs(`JSON.stringify([...document.querySelectorAll('[data-half]')].map((c) => c.textContent.trim())) === '["Packet 2 · First half"]'`, 'packet 2\'s first half as the chip');
  ok('Menus: Split into second half keeps the second half on the row; the first is the chip', (await half(2)) === 'Second half', await half(2));
  await menu(2, 'Swap halves');
  await waitJs(`document.querySelectorAll('[data-half]').length === 1 && /Second half/.test(document.querySelector('[data-half]').textContent)`, 'packet 2\'s second half');
  await dragOnto(`document.querySelector('[data-half="0"]')`, `document.querySelector('tr[data-tbslot="1"]')`);
  await until(async () => (await keys())[901] === k[2], 'tiebreaker 1 on packet 2');
  await waitJs(`/Second half/.test((document.querySelector('[data-half-of="901"]') || {}).textContent || '')`, 'tiebreaker 1 on the second half');
  ok('Halves: a half dropped on a tiebreaker slot reads that half there', (await halves()).length === 0);
  // Extras: a half's questions only
  const pool = async () => { const r = await call(A + '/tiebreakers'); return r.status === 200 ? r.body.tossups.length : 0; };
  const before = await pool();
  await menu(1, 'Split into first half');
  await waitJs(`JSON.stringify([...document.querySelectorAll('[data-half]')].map((c) => c.textContent.trim())) === '["Packet 1 · Second half"]'`, 'packet 1\'s second half');
  await dragOnto(`document.querySelector('[data-half="0"]')`, `document.querySelector('#tbdrop')`);
  await until(async () => (await pool()) > before, 'the extras pool grew');
  ok('Halves: a half dropped on Extras adds that half\'s questions only', (await pool()) - before === 3, (await pool()) - before);
  // a round's packet dragged onto a tiebreaker slot, and back, with Undo
  await click('[data-tbpkadd="pre"]');
  await waitJs(`!!document.querySelector('tr[data-tbslot="2"]')`, 'a second tiebreaker slot');
  const k1 = (await keys())[1];
  await dragOnto(`document.querySelector('.pkitem[data-move="1"]')`, `document.querySelector('tr[data-tbslot="2"]')`);
  await until(async () => { const x = await keys(); return x[902] === k1 && !x[1]; }, 'round 1\'s packet on tiebreaker 2');
  await waitJs(`/Moved Round 1.s packet to Tiebreaker 2/.test((document.querySelector('.pkundo') || {}).textContent || '')`, 'the undo bar');
  ok('Moves: a round\'s packet drags onto a tiebreaker slot, with an Undo naming both', true);
  // a drag that goes nowhere keeps a working Undo
  await js(`(() => { const dt = new DataTransfer(); const el = document.querySelector('.pkitem[data-move="2"]');
    el.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt })); el.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt })); return true; })()`);
  await click('#pkundo');
  await until(async () => { const x = await keys(); return x[1] === k1 && !x[902]; }, 'undone');
  ok('Moves: Undo still works after a drag dropped nowhere', true);
  // a tiebreaker's packet drags onto a round: swapped with the one there
  const k901 = (await keys())[901];
  await waitJs(`!!document.querySelector('.pkitem[data-tbmove="901"]')`, 'tiebreaker 1 draggable');
  await dragOnto(`document.querySelector('.pkitem[data-tbmove="901"]')`, `document.querySelector('.slot[data-round="3"]')`);
  await until(async () => { const x = await keys(); return x[3] === k901 && !x[901]; }, 'tiebreaker 1 onto the empty round 3');
  await waitJs(`/Moved Tiebreaker 1.s packet to Round 3/.test((document.querySelector('.pkundo') || {}).textContent || '')`, 'the move\'s undo bar');
  ok('Moves: a tiebreaker\'s packet drags onto a round', true);
  // Remove from…: a set's packet comes off; it was a chip all along
  await menu(3, 'Remove from Round 3');
  await until(async () => !(await keys())[3], 'round 3 cleared');
  ok('Menus: Remove from Round 3 takes the set\'s packet off', (await js(`document.querySelectorAll('[data-lib]').length`)) === 2);
  // a plain tournament: the same, by the packet's own name
  const PA = '/a/' + plain.admin_secret;
  await toPackets(plain.admin_secret);
  await menu(1, 'Split into first half');
  await waitJs(`document.querySelectorAll('[data-half]').length === 1`, 'the plain chip');
  ok('Halves: a plain tournament\'s chip carries the packet\'s name', JSON.stringify(await halves()) === '["Plain1.json · Second half"]', await halves());
  const pk = await keys(PA);
  await dragOnto(`document.querySelector('[data-half="0"]')`, `document.querySelector('.slot[data-round="2"]')`);
  await until(async () => (await keys(PA))[2] === pk[1], 'plain round 2 on round 1\'s packet');
  ok('Halves: a plain tournament puts the half on round 2', true);
  // its own file taken off both rounds: staged again on the last, nothing lost
  await menu(2, 'Remove from Round 2');
  await until(async () => !(await keys(PA))[2], 'plain round 2 cleared');
  ok('Back up: a file another round still reads is not staged', (await js(`document.querySelectorAll('[data-chip]').length`)) === 0);
  await menu(1, 'Whole packet');
  await waitJs(`!document.querySelector('[data-half-of="1"]')`, 'plain round 1 whole');
  await js(`(() => { const dt = new DataTransfer(); document.querySelector('.pkitem[data-move="1"]').dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt })); return true; })()`);
  ok('Back up: with no chips showing, a drop row appears while a packet is dragged', await js(`!!document.querySelector('.pkback') && !document.querySelector('.pkback').hidden`));
  await dragOnto(`document.querySelector('.pkitem[data-move="1"]')`, `document.querySelector('.pkback')`);
  await until(async () => !(await keys(PA))[1], 'plain round 1 cleared');
  await waitJs(`[...document.querySelectorAll('[data-chip]')].some((c) => c.textContent.includes('Plain1.json'))`, 'Plain1.json staged');
  ok('Back up: the TD\'s own file comes off its round as a staged chip', true);
  await dragOnto(`[...document.querySelectorAll('[data-chip]')].find((c) => c.textContent.includes('Plain1.json'))`, `document.querySelector('.slot[data-round="3"]')`);
  await until(async () => !!(await keys(PA))[3], 'plain round 3 on the staged file');
  ok('Back up: and goes back on any round from there', true);
  // no schedule: no tiebreaker slot to add
  const bare = await api('/api/tournaments', { method: 'POST', json: { name: 'Sets UI Bare', slug: 'sets-ui-bare-' + RUN } });
  await api(`/a/${bare.admin_secret}/packet?round=1&name=Bare1.json`, { method: 'POST', body: JSON.stringify(cleanPacket(6104)) });
  await toPackets(bare.admin_secret);
  ok('No schedule: no "Add a tiebreaker packet"', !(await js(`!!document.querySelector('[data-tbpkadd]')`)));
  ok('No schedule: the menu offers only Remove', JSON.stringify(await menu(1, null)) === '["Remove from Round 1"]');
});

await section('Packets that trade questions: the editor is told, and a site never hears one twice', async () => {
  d1("UPDATE sets SET creator_ip = 'earlier-run'"); // past the day's set limit
  const X = await createSetApi('Sets UI Swap', 'sets-ui-x-' + RUN);
  await api('/s/' + X.secret, { method: 'POST', json: { settings: { rounds: 7 } } });
  const P3 = cleanPacket(7001);
  const P7 = cleanPacket(7002);
  const up = async (n, name, data, want) => {
    await clearMsg();
    await pick(`[data-pickround="${n}"]`, [fx('swap/' + name, JSON.stringify(data))]);
    return waitMsg(want, 'the notice for ' + name);
  };
  await openSet(X.secret);
  await up(3, 'P3.json', P3, /^Packet 3 uploaded$/);
  await up(7, 'P7.json', P7, /^Packet 7 uploaded$/);
  const inv = await api(`/s/${X.secret}/mirrors`, { method: 'POST', json: { name: 'Ash U', host: 'Ash U' } });
  const site = await api('/i/' + inv.invite, { method: 'POST', json: {} });
  const SA = '/a/' + site.admin_secret;
  const tid = (await api(SA)).tournament.id;
  const keyOf = async (n) => ((await api(SA)).rounds.find((x) => x.number === n) || {}).packet_r2_key;
  const k7v1 = await keyOf(7);
  // Ash U's rooms have been handed round 3 (the old packet 3)
  d1(`UPDATE rounds SET served = 1 WHERE tournament_id = ${tid} AND number = 3`);
  // the editors swap tossup 1 of packets 3 and 7, and upload the new packet 3 first
  const P3b = { ...P3, tossups: [P7.tossups[0], ...P3.tossups.slice(1)] };
  const P7b = { ...P7, tossups: [P3.tossups[0], ...P7.tossups.slice(1)] };
  const m3 = await up(3, 'P3b.json', P3b, /^Packet 3 uploaded/);
  ok('Swap: half a swap uploaded says the other packet still has the question', m3 === `Packet 3 uploaded. Warning: ${labelOf(P7.tossups[0])} (History) is in packet 7`, m3);
  const m7 = await up(7, 'P7b.json', P7b, /^Packet 7 uploaded/);
  ok('Swap: the other half uploads with no message about the site kept on the old packet',
    m7 === 'Packet 7 uploaded', m7);
  ok('Swap: that site still reads the old packet 7', (await keyOf(7)) === k7v1);
  // the Packets tab's Changes: the newest version of each packet against the one before
  await openSet(X.secret);
  await waitJs(`!!document.querySelector('#pkchanges h2')`, 'the Changes grid', 15000);
  // set versions: v1, then one per upload; the newest (packet 7's) is shown
  ok('Changes: set versions v1, then one per upload, the newest picked',
    await js(`[...document.querySelectorAll('.chvers [data-chv]')].map((b) => b.textContent + (b.classList.contains('on') ? '*' : '')).join('|') === 'v1|v2 · P3|v3 · P7*'`),
    await js(`[...document.querySelectorAll('.chvers [data-chv]')].map((b) => b.textContent).join('|')`));
  ok('Changes: that version marks only packet 7\'s half of the swap', await js(`document.querySelectorAll('#pkchanges table.chgrid td.c-mov').length === 1`));
  ok('Changes: the picked packet lists only what changed: "moved from packet 3"', await js(`(() => { const t = [...document.querySelectorAll('#pkchanges table.chlist tr')].map((r) => r.textContent.replace(/\\s+/g, ' ').trim());
    return t.length === 1 && /moved from packet 3$/.test(t[0]); })()`), await js(`[...document.querySelectorAll('#pkchanges table.chlist tr')].map((r) => r.textContent.replace(/\\s+/g, ' ').trim())`));
  await click('.chvers [data-chv="2"]');
  await waitJs(`document.querySelector('.chvers [data-chv="2"]').classList.contains('on')`, 'version 2');
  ok('Changes: v2 shows packet 3\'s upload: its half of the swap, moved from packet 7',
    await js(`/moved from packet 7$/.test([...document.querySelectorAll('#pkchanges table.chlist tr')].map((r) => r.textContent.replace(/\\s+/g, ' ').trim()).join('|'))`));
  // to reconcile: packet 3's tossup 2 rewritten from scratch and put in another category
  const P3c = JSON.parse(JSON.stringify(P3b));
  P3c.tossups[1] = { ...P3c.tossups[1], question: 'Started over by another writer with no phrasing kept from before at all, a new set of placeholder clues. For 10 points, name this.',
    category: P3c.tossups[1].category === 'History' ? 'Science' : 'History' };
  await up(3, 'P3c.json', P3c, /^Packet 3 uploaded/);
  await openSet(X.secret);
  await waitJs(`!!document.querySelector('.chcheck')`, 'the To check line', 15000);
  ok('Changes: "To check" names the new question that may be one that left: P3 T2',
    await js(`document.querySelector('.chcheck').textContent.replace(/\\s+/g, ' ').trim() === 'To check: P3 T2'`), await js(`document.querySelector('.chcheck').textContent`));
  await click('.chcheck [data-chgo="3"]');
  await waitJs(`[...document.querySelectorAll('#pkchanges table.chlist tr')].some((r) => /maybe/.test(r.textContent))`, 'the maybe line');
  await clearMsg();
  await click('#pkchanges [data-same]');
  await waitMsg(/linked$/);
  await waitJs(`!!document.querySelector('#pkchanges h2') && !document.querySelector('.chcheck')`, 'nothing left to check', 15000);
  ok('Changes: Same question links it; nothing is left to check, and it reads as reworded',
    await js(`[...document.querySelectorAll('#pkchanges table.chlist tr')].some((r) => /^T2.*reworded$/.test(r.textContent.replace(/\\s+/g, ' ').trim()))`),
    await js(`[...document.querySelectorAll('#pkchanges table.chlist tr')].map((r) => r.textContent.replace(/\\s+/g, ' ').trim())`));
  // the matcher followed both questions across the swap
  const cats = await api(`/s/${X.secret}/cats`);
  const t1 = (p, v) => cats.packets[p][v].q.t[0][0];
  ok('Swap: each swapped question keeps its identity in its new packet', t1('3', '2') === t1('7', '1') && t1('7', '2') === t1('3', '1'),
    [t1('3', '1'), t1('3', '2'), t1('7', '1'), t1('7', '2')]);
});

await section('the whole run', async () => {
  ok('no uncaught errors in any page', pageErrors.length === 0, pageErrors);
  ok('no page asked for anything outside this machine', offHost.length === 0, [...new Set(offHost)]);
});

try { ws.close(); } catch (e) { /* closed */ }
// Chrome and the dev Worker write into the temporary folder as they shut
// down: it is removed once they have exited (or after 10 s)
const exited = kids.map((k) => new Promise((r) => { if (k.exitCode !== null || k.signalCode !== null) r(); else k.once('exit', r); }));
stopAll();
await Promise.race([Promise.all(exited), new Promise((r) => setTimeout(r, 10000))]);
if (!KEEP) { try { rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* leave it */ } } else console.log('kept', tmp);
console.log(`\n(${((Date.now() - startedAt) / 1000).toFixed(1)}s)`);
if (knownNotes.length) console.log('known bugs that no longer reproduce:', knownNotes.length);
console.log(`${passed} set ui checks passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
