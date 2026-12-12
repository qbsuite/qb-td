// e2e_share.mjs — shared games in Chrome: two and three "laptops" (fresh
// Chrome profiles, so each has its own storage) on one game, through the
// reader page, MODAQ and the live room (app/js/share.js, share_modaq.js,
// buzzer/worker.js LiveRoom). Against both dev Workers and the pages:
//   (cd buzzer && npx wrangler dev --local --port 8889)
//   (cd worker && npx wrangler dev --local --port 8887 --var ALLOWED_ORIGIN:http://localhost:8888)
//   (cd app && python3 -m http.server 8888)
//   QBTD_BASE=http://127.0.0.1:8887 QBTD_BUZZ=ws://127.0.0.1:8889 QBTD_PAGES=http://localhost:8888 [QBTD_PERSIST=<dir>] node tests/e2e_share.mjs
// Checks: the room page lists another laptop's game and Continue opens it;
// marks, an added question and an upload reach the other pages; who else
// is on the game shows (chips, their selected word) and pressing a chip
// goes to their question; a page that left and came back catches up; a
// laptop new to the game gets it from the room; a mark made from a menu
// opened before the other page's change still counts; the TD opens a room's
// game from the Live Hub, read-only or editing.
import { openChrome, until } from './cdp_lib.mjs';
import { call, d1exec } from './e2e_lib.js';

const PAGES = process.env.QBTD_PAGES || 'http://localhost:8888';
const BASE = process.env.QBTD_BASE || 'http://127.0.0.1:8887';
const BZ = process.env.QBTD_BUZZ || 'ws://127.0.0.1:8889';
const enc = encodeURIComponent;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const q = JSON.stringify;
let pass = 0, fail = 0;
const ok = (name, cond, extra) => { if (cond) pass++; else fail++; console.log((cond ? '  ok ' : '  FAIL ') + name + (cond || extra === undefined ? '' : '  ' + JSON.stringify(extra))); };

const TEAMS = ['Alpha', 'Beta', 'Gamma', 'Delta'];
const regOf = (n) => ({ name: n, teams: [{ name: n, players: [1, 2, 3, 4, 5].map((j) => ({ name: `${n} P${j}` })) }] });
const WORDS = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta', 'theta'];
const words = (n, s) => Array.from({ length: n }, (_, i) => WORDS[(i + s) % 8]).join(' ');
const packetOf = (r) => JSON.stringify({
  tossups: Array.from({ length: 22 }, (_, i) => ({ question: `R${r}T${i + 1} ${words(30, i)} (*) ${words(10, i)}. For 10 points, name this.`, answer: `answer ${r}-${i + 1}` })),
  bonuses: Array.from({ length: 22 }, (_, i) => ({ leadin: `R${r}B${i + 1} leadin. For 10 points each:`, parts: ['First part.', 'Second part.', 'Third part.'], answers: [`b${i + 1}a`, `b${i + 1}b`, `b${i + 1}c`], values: [10, 10, 10] })),
});
const POOL = JSON.stringify({
  tossups: [{ question: 'Tiebreaker one asks about a treaty.', answer: 'Treaty of Ghent' }, { question: 'Tiebreaker two asks about a peace.', answer: 'Peace of Utrecht' }],
  bonuses: [{ leadin: 'Tiebreaker bonus one leadin.', parts: ['TB one part one.', 'TB one part two.', 'TB one part three.'], answers: ['tbx', 'tby', 'tbz'], values: [10, 10, 10] }],
});
// (the local Worker's daily limit on new tournaments, as e2e_live.js clears it)
d1exec("UPDATE tournaments SET creator_ip = 'earlier-run'");
const slug = 'e2eshare-' + Math.random().toString(36).slice(2, 7);
let r = await call('/api/tournaments', { method: 'POST', json: { name: 'Shared Games Trial', slug } });
if (r.status !== 200) throw new Error(JSON.stringify(r.body));
const ADMIN = r.body.admin_secret;
const ADM = '/a/' + ADMIN;
const rooms_ = [];
for (const n of ['Room 1', 'Room 2']) rooms_.push((await call(ADM + '/buckets', { method: 'POST', json: { room_name: n } })).body);
await call(ADM + '/roster?name=roster.qbj', { method: 'POST', body: JSON.stringify({ version: '2.1.1', objects: [{ type: 'Tournament', name: 'T', registrations: TEAMS.map(regOf) }] }) });
for (const n of [1, 2]) await call(`${ADM}/packet?round=${n}&name=${enc('Round ' + n + '.json')}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: packetOf(n) });
await call(`${ADM}/tiebreakers?name=tb.json`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: POOL });
await call(ADM, { method: 'POST', json: { current_round: 1, settings: { autoAdvance: true } } });
await call(ADM + '/start', { method: 'POST' });
await call(ADM, { method: 'POST', json: { published: true } });
const rooms = rooms_;
const room = (i) => `${PAGES}/read.html?b=${rooms[i].secret}&server=${enc(BASE)}&buzzerws=${enc(BZ)}&live=off`;
const seed = { rooms };

function helpers(tab) {
  tab.mouseAt = async (x, y) => {
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await tab.S('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
  };
  tab.mouse = async (sel) => {
    const r = await tab.js(`(() => { const e = document.querySelector(${q(sel)}); if (!e) return null; e.scrollIntoView({block:'center'}); const b = e.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()`);
    if (!r) throw new Error('no ' + sel);
    await tab.mouseAt(r.x, r.y);
  };
  tab.menu = async (...path) => {
    for (const t of path) {
      const find = `[...document.querySelectorAll('.ms-ContextualMenu .ms-ContextualMenu-link')].filter((b) => (b.querySelector('.ms-ContextualMenu-itemText') || {}).textContent === ${q(t)}).pop()`;
      const it = await tab.waitJs(`(() => { const b = ${find}; if (!b) return null; const r = b.getBoundingClientRect();
        const x = r.x + Math.min(40, r.width / 2), y = r.y + r.height / 2; const top = r.width > 0 && document.elementFromPoint(x, y);
        if (!top || top.closest('.ms-ContextualMenu-link') !== b) return null; return { x, y, sub: b.getAttribute('aria-haspopup') === 'true', menus: document.querySelectorAll('.ms-ContextualMenu').length }; })()`, 'menu ' + t, 5000);
      if (it.sub) {
        await tab.S('Input.dispatchMouseEvent', { type: 'mouseMoved', x: it.x, y: it.y });
        const opened = await until(() => tab.js(`document.querySelectorAll('.ms-ContextualMenu').length > ${it.menus}`), 'sub', 1500).catch(() => false);
        if (!opened) { await tab.js(`(${find}).click(), true`); await until(() => tab.js(`document.querySelectorAll('.ms-ContextualMenu').length > ${it.menus}`), 'sub2', 3000); }
      } else await tab.mouseAt(it.x, it.y);
    }
  };
  tab.buzz = async (i, player, verdict) => {
    await tab.waitJs(`!!document.querySelector('#modaq span[data-index="${i}"]')`, 'word', 5000);
    await tab.mouse(`#modaq span[data-index="${i}"]`);
    await tab.waitJs(`!!document.querySelector('.ms-ContextualMenu')`, 'buzz menu', 5000);
    await tab.menu(player, verdict === 'correct' ? 'Correct ✓' : 'Wrong ✗');
    await sleep(300);
  };
  tab.cmd = (label) => tab.js(`(() => { const b = [...document.querySelectorAll('#modaq .ms-CommandBar button')].find((x) => (x.querySelector('.ms-Button-label') || {}).textContent === ${q(label)}); if (!b) throw new Error('no command ' + ${q(label)}); b.click(); return true; })()`);
  tab.dlgClick = async (label) => {
    const id = 'pick' + Math.random().toString(36).slice(2, 8);
    await tab.js(`(() => { const c = [...document.querySelectorAll('.ms-Dialog-main .ms-Checkbox')].find((x) => x.innerText.includes(${q(label)}));
      if (!c) throw new Error('no ' + ${q(label)} + ' in ' + [...document.querySelectorAll('.ms-Dialog-main .ms-Checkbox')].map((x) => x.innerText).join('|')); c.querySelector('label').id = ${q(id)}; return true; })()`);
    await tab.mouse('#' + id);
  };
  tab.dialogButton = async (text) => {
    await tab.waitJs(`[...document.querySelectorAll('.ms-Dialog-main button')].some((b) => b.textContent === ${q(text)})`, 'dialog button ' + text, 5000);
    await tab.js(`(() => { const b = [...document.querySelectorAll('.ms-Dialog-main button')].filter((x) => x.textContent === ${q(text)}).pop(); b.click(); return true; })()`);
  };
  tab.tossup = () => tab.js(`(() => { const w = document.querySelector('#modaq span[data-index="0"]'); if (!w) return ''; return w.closest('[class]').parentElement.innerText.split(String.fromCharCode(10)).join(' ').split('  ').join(' '); })()`);
  tab.ls = (k) => tab.js(`localStorage.getItem(${q(k)})`);
  tab.next = () => tab.js(`[...document.querySelectorAll('#modaq button')].find((b) => b.textContent.includes('Next')).click(), true`);
  tab.at = () => tab.js(`(() => { const m = /Question #(\\d+)/.exec(document.querySelector('#modaq').innerText); return m ? Number(m[1]) : 0; })()`);
  tab.score = () => tab.js(`(() => { const lines = document.querySelector('#modaq').innerText.split('\\n'); const l = lines.find((x) => /^.+: -?\\d+, .+: -?\\d+$/.test(x.trim())); return l ? l.trim() : null; })()`);
  tab.peers = () => tab.js(`document.querySelector('#peers').hidden ? '' : document.querySelector('#peers').innerText.replace(/\\s+/g,' ').trim()`);
  return tab;
}


// another tab in the same browser as `t` (so the same storage and browser id)
async function tabOf(t) {
  const { targetId } = await t.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await t.send('Target.attachToTarget', { targetId, flatten: true });
  const S = (method, params) => t.send(method, params, sessionId);
  await S('Page.enable'); await S('Runtime.enable');
  await S('Emulation.setDeviceMetricsOverride', { width: 1400, height: 1000, deviceScaleFactor: 1, mobile: false });
  const js = async (expression) => {
    const r = await S('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text);
    return r.result.value;
  };
  const waitJs = (expr, label, ms) => until(() => js(expr), label, ms);
  const goto = async (url) => { await S('Page.navigate', { url }); await until(() => js(`location.href === ${q(url)} && document.readyState === 'complete'`).catch(() => false), 'load of ' + url, 20000); };
  const click = (sel) => js(`(() => { const e = document.querySelector(${q(sel)}); e.click(); return true; })()`);
  return helpers({ S, js, goto, waitJs, click, errors: [], close: () => t.send('Target.closeTarget', { targetId }) });
}

const A = helpers(await openChrome()), B = helpers(await openChrome()), C = helpers(await openChrome());
const mod = (t) => t.waitJs(`document.body.classList.contains('reading') && !!document.querySelector('#modaq .ms-CommandBar')`, 'MODAQ', 20000);
const log = (...x) => console.log(...x);
try {
  // A and C have seen the first look (B's is checked below)
  for (const t of [A, C]) { await t.goto(`${PAGES}/read.html`); await t.js(`localStorage.setItem('qbtdShareIntro', '1'), true`); }

  await A.goto(room(1));
  await A.waitJs(`!document.querySelector('#teamrow').hidden && document.querySelector('#teama').options.length > 1`, 'A teams');
  await A.js(`(() => { const a = document.querySelector('#teama'), b = document.querySelector('#teamb'); a.value = 'Gamma'; a.onchange(); b.value = 'Delta'; b.onchange(); return true; })()`);
  await A.click('#start'); await mod(A);
  const gid = new URL(await A.js('location.href')).searchParams.get('g');
  const gameUrl = await A.js('location.href');
  await sleep(800);
  const round = JSON.parse(await A.ls(`qbtdMeta:${rooms[1].secret}:${gid}`)).round;
  await B.goto(room(1));
  // a moderator's first room page that can share games: the two clips, once
  await until(() => B.js(`!document.querySelector('#shareintro').hidden`), 'the first look', 8000).catch(() => {});
  ok('first look: "Real-time collaboration in MODAQ is now implemented.", the first clip playing, Next', await B.js(`!document.querySelector('#shareintro').hidden
    && document.querySelector('#shareintrohead').textContent === 'Real-time collaboration in MODAQ is now implemented.'
    && !document.querySelector('#shareintro figure[data-step="0"]').hidden && !document.querySelector('#shareintronext').hidden`));
  await B.click('#shareintronext'); await sleep(300);
  ok('Next: the second clip, Back and Got it', await B.js(`document.querySelector('#shareintro figure[data-step="0"]').hidden
    && !document.querySelector('#shareintro figure[data-step="1"]').hidden && !document.querySelector('#shareintrook').hidden && !document.querySelector('#shareintroback').hidden`));
  await B.click('#shareintrook'); await sleep(200);
  await B.goto(room(1)); await sleep(1500);
  ok('after Got it, not again on this browser', await B.js(`document.querySelector('#shareintro').hidden`));
  await B.waitJs(`!!document.querySelector('#roundrows [data-round="${round}"]')`, 'B rounds', 10000);
  await B.js(`document.querySelector('#roundrows [data-round="${round}"]').click(), true`);
  await B.waitJs(`document.querySelector('#savedgames').innerText.includes('Anonymous')`, 'B list', 10000);
  const row = await B.js(`(() => { const r = [...document.querySelectorAll('#savedgames .srow')].find((x) => x.querySelector('.src').textContent.trim() === 'Another laptop');
    return r ? { who: r.querySelector('.who').innerText.trim(), dot: !!r.querySelector('.who .person .livedot'), next: r.querySelector('.who').closest('.state').nextElementSibling.classList.contains('go') } : null; })()`);
  ok('B\'s room page: "Another laptop" Gamma vs Delta, and beside its Continue who is in it: "● Anonymous <Animal>"',
    row && /^Anonymous [A-Z][a-z]+$/.test(row.who) && row.dot && row.next, row);
  await B.js(`document.querySelector('#savedgames [data-cont]').click(), true`); await mod(B);
  await until(async () => (await A.peers()) && (await B.peers()), 'peers', 8000).catch(() => {});
  await until(async () => (await A.peers()).includes('Anonymous') && (await B.peers()).includes('Anonymous'), 'names', 4000).catch(() => {});
  ok('both see one other editor, by its made-up name, on Q1: "Anonymous <Animal> · Q1"', /^Anonymous [A-Z][a-z]+ · Q1$/.test(await A.peers()) && /^Anonymous [A-Z][a-z]+ · Q1$/.test(await B.peers()),
    [await A.peers(), await B.peers()]); // (two browsers share an animal 1 time in 84; their colours still differ)

  // A selects word 7 (the buzz menu opens on it); B marks it while it is selected
  await A.mouse(`#modaq span[data-index="7"]`);
  await until(() => B.js(`(document.querySelector('#peerwords') || {}).textContent || ''`).then((t) => t.includes('data-index="7"')), 'B marks word 7', 4000).catch(() => {});
  ok("B marks A's selected word", (await B.js(`(document.querySelector('#peerwords') || {}).textContent || ''`)).includes('data-index="7"'), await B.js(`(document.querySelector('#peerwords') || {}).textContent || ''`));
  await A.S('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await A.S('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  
  // B adds a pool tossup "Here" on question 1
  await B.cmd('Actions'); await B.menu('Add questions...');
  await B.waitJs(`[...document.querySelectorAll('.ms-Dialog-main')].some((d) => d.innerText.startsWith('Add Questions'))`, 'dialog', 8000);
  await B.dlgClick('TU1 ·');
  await B.dialogButton('Add selected (1)');
  await B.waitJs(`!document.querySelector('.ms-Dialog-main')`, 'dialog closes', 8000);
  ok('B reads the added tossup', (await B.tossup()).includes('treaty'), await B.tossup());
  await until(() => A.tossup().then((t) => t.includes('treaty')), 'A gets it', 5000).catch(() => {});
  ok("A's question 1 is the added tossup too", (await A.tossup()).includes('treaty'), await A.tossup());
  const tbA = JSON.parse(await A.ls(`qbtdMeta:${rooms[1].secret}:${gid}`)).tb;
  ok("A's game records where it went (TU1 at 0)", tbA && tbA.tuAt && tbA.tuAt['0'] === 'TU1', tbA);

  // A answers it; both agree
  await A.buzz(3, 'Gamma P1', 'correct');
  await until(async () => (await B.score()) === (await A.score()), 'B score', 4000).catch(() => {});
  ok('a mark on A shows on B', (await B.score()) === (await A.score()) && (await A.score()) === 'Gamma: 10, Delta: 0', [await A.score(), await B.score()]);

  // B leaves; A marks question 2; B comes back by its game link
  await B.goto('about:blank');
  await sleep(500);
  ok('A sees nobody once B leaves', (await A.peers()) === '', await A.peers());
  await A.next(); await sleep(300);
  await A.buzz(4, 'Delta P2', 'wrong');
  await sleep(500);
  await B.goto(gameUrl); await mod(B);
  await until(async () => (await B.score()) === (await A.score()), 'B catches up', 6000).catch(() => {});
  ok('B, back by its link, has what A did meanwhile', (await B.score()) === (await A.score()) && (await A.score()) === 'Gamma: 10, Delta: -5', [await A.score(), await B.score()]);

  // A presses B's chip: goes to B's question
  await until(async () => (await A.peers()).endsWith('Q1'), 'A sees B on Q1', 5000).catch(() => {});
  await A.click('#peers .peer'); await sleep(300);
  ok("pressing B's chip takes A to B's question", (await A.at()) === 1, await A.at());

  // a third laptop opens the game link straight away (not on that device)
  await C.goto(gameUrl); await mod(C);
  await until(async () => (await C.score()) === (await A.score()), 'C score', 6000).catch(() => {});
  ok('C, new to the game, gets it from the room', (await C.score()) === 'Gamma: 10, Delta: -5' && (await C.tossup()).includes('treaty'), [await C.score(), await C.tossup()]);
  const chips = (t) => t.js(`document.querySelectorAll('#peers .peer').length`);
  await until(async () => (await chips(A)) === 2, 'A sees two', 5000).catch(() => {});
  ok('A sees two other editors', (await chips(A)) === 2, await A.peers());
  
  // C uploads partway: everyone's game knows it was uploaded (upId)
  await C.cmd('Upload to qb-td');
  await C.waitJs(`[...document.querySelectorAll('.ms-Dialog-main')].some((d) => /Export/.test(d.innerText))`, 'export result', 15000).catch(() => {});
  await sleep(1500);
  const up = (t) => t.ls(`qbtdMeta:${rooms[1].secret}:${gid}`).then((x) => JSON.parse(x).upId);
  ok('the upload id reaches A and B', (await up(C)) && (await up(A)) === (await up(C)) && (await up(B)) === (await up(C)), [await up(A), await up(B), await up(C)]);
  log('errors', A.errors.slice(0, 3), B.errors.slice(0, 3), C.errors.slice(0, 3));

  // two tabs of one browser on a game: each says the other is "You";
  // another browser's room page names that browser once
  {
    for (const t of [A, B, C]) await t.goto('about:blank');
    await sleep(300);
    await A.goto(room(0));
    await A.waitJs(`!document.querySelector('#teamrow').hidden && document.querySelector('#teama').options.length > 1`, 'A teams');
    await A.js(`(() => { if (!document.querySelector('#savedgames').hidden) document.querySelector('#startnew').click(); const a = document.querySelector('#teama'), b = document.querySelector('#teamb'); a.value = 'Beta'; a.onchange(); b.value = 'Gamma'; b.onchange(); return true; })()`);
    await A.click('#start'); await mod(A);
    const link = await A.js('location.href');
    const A2 = await tabOf(A);
    await A2.goto(link); await mod(A2);
    await until(async () => (await A.peers()).startsWith('You') && (await A2.peers()).startsWith('You'), 'tabs', 6000).catch(() => {});
    ok('two tabs of one browser on a game: each shows the other as "You · Q1"', (await A.peers()) === 'You · Q1' && (await A2.peers()) === 'You · Q1', [await A.peers(), await A2.peers()]);
    const round = await A.js(`(() => { const k = Object.keys(localStorage).find((x) => x.startsWith('qbtdMeta:') && x.endsWith(${q(new URL(link).searchParams.get('g'))})); return JSON.parse(localStorage.getItem(k)).round; })()`);
    const listOn = async (t) => {
      await t.goto(room(0));
      await t.waitJs(`!!document.querySelector('#roundrows [data-round="${round}"]')`, 'rounds', 10000);
      await t.js(`document.querySelector('#roundrows [data-round="${round}"]').click(), true`);
      await t.waitJs(`[...document.querySelectorAll('#savedgames .srow')].some((r) => r.innerText.includes('Beta') && r.querySelector('.who .person'))`, 'the game listed', 10000);
      return t.js(`[...document.querySelectorAll('#savedgames .srow')].filter((r) => r.innerText.includes('Beta') && r.querySelector('.who .person')).map((r) => ({ src: r.querySelector('.src').textContent.trim(), who: [...r.querySelectorAll('.who .person')].map((p) => p.textContent.trim()) }))[0]`);
    };
    const there = await listOn(B);
    ok('another browser\'s room page names that browser once, though two of its tabs have the game', there && there.src === 'Another laptop' && there.who.length === 1 && /^Anonymous [A-Z][a-z]+$/.test(there.who[0]), there);
    const A3 = await tabOf(A);
    const here = await listOn(A3);
    ok('a room page in a third tab of that browser: "This laptop", and the game open by "You"', here && here.src === 'This laptop' && JSON.stringify(here.who) === '["You"]', here);
    await A2.close(); await A3.close();
  }

  // the TD looks in from the Live Hub: the room's line opens its live sheet
  // and who is on it; Follow in MODAQ watches (following the reader, nothing
  // changes) until Edit
  {
    for (const t of [A, B, C]) await t.goto('about:blank');
    await sleep(300);
    await A.goto(room(1));
    await A.waitJs(`!document.querySelector('#teamrow').hidden && document.querySelector('#teama').options.length > 1`, 'A teams');
    await A.js(`(() => { if (!document.querySelector('#savedgames').hidden) document.querySelector('#startnew').click(); const a = document.querySelector('#teama'), b = document.querySelector('#teamb'); a.value = 'Delta'; a.onchange(); b.value = 'Alpha'; b.onchange(); return true; })()`);
    await A.click('#start'); await mod(A);
    await A.buzz(4, 'Delta P1', 'correct');
    await A.next(); await sleep(200); await A.next(); await sleep(800);
    const T = C;
    await T.goto(`${PAGES}/index.html?a=${ADMIN}&server=${enc(BASE)}&buzzerws=${enc(BZ)}&live=off`);
    await T.waitJs(`!!document.querySelector('[data-view="live"]')`, 'hub', 20000);
    await T.click('[data-view="live"]');
    const line = `[data-peek="${rooms[1].id}"]`;
    await until(() => T.js(`!!document.querySelector('${line}.peekable')`), 'the room\'s line opens', 10000).catch(() => {});
    ok('the Live Hub: a room being read can be opened from its line', await T.js(`!!document.querySelector('${line}.peekable')`));
    await T.mouse(`${line} .lgame`);
    await until(() => T.js(`!!document.querySelector('#peekpanel .sx') && document.querySelector('#peekpanel').innerText.includes('Anonymous')`), 'the panel', 8000).catch(() => {});
    const panel = (await T.js(`(document.querySelector('#peekpanel') || {}).innerText || ''`)).replace(/\s+/g, ' ');
    ok('its panel: the live sheet by player, who is in the game, Follow in MODAQ', /DP1/.test(panel) && /Anonymous [A-Z][a-z]+/.test(panel) && panel.includes('Follow in MODAQ'), panel.slice(0, 200));
    await T.js(`window.open = (u) => { window.__opened = u; return null; }, true`);
    await T.js(`document.querySelector('[data-peekopen]').click(), true`);
    const url = await T.js('window.__opened');
    ok('Follow in MODAQ opens the room\'s game to watch', /read\.html\?b=/.test(url) && /&g=\w+/.test(url) && /&watch=1/.test(url), url && url.replace(/b=\w+/, 'b=…'));
    await T.goto(url); await mod(T);
    await until(async () => (await T.at()) === 3, 'TD on the reader\'s question', 8000).catch(() => {});
    ok('watching: the "Watching" bar, on the reader\'s question', !(await T.js(`document.querySelector('#watchbar').hidden`)) && (await T.at()) === 3, await T.at());
    await until(async () => (await A.peers()) === 'TD · Q3', 'the reader sees the TD', 6000).catch(() => {});
    ok('the moderator sees "TD · Q3"', (await A.peers()) === 'TD · Q3', await A.peers());
    await A.next();
    await until(async () => (await T.at()) === 4, 'follows', 6000).catch(() => {});
    ok('the TD follows the reader to the next question', (await T.at()) === 4, await T.at());
    const before = await A.score();
    await T.mouse(`#modaq span[data-index="6"]`); await sleep(500);
    ok('a click on a word while watching does nothing', !(await T.js(`!!document.querySelector('.ms-ContextualMenu')`)) && (await A.score()) === before);
    await T.js(`[...document.querySelectorAll('#modaq button')].find((b) => b.textContent.includes('Previous')).click(), true`); await sleep(400);
    ok('Previous still works, and stops following', (await T.at()) === 3 && (await T.js(`document.querySelector('#watchfollow').textContent`)) === 'Follow');
    const modeOf = () => T.js(`({ ro: document.querySelector('#modero').getAttribute('aria-pressed'), ed: document.querySelector('#modeed').getAttribute('aria-pressed'),
      bar: !document.querySelector('#watchbar').hidden, editing: document.querySelector('#watchbar').classList.contains('editing'), follow: !document.querySelector('#watchfollow').hidden })`);
    ok('the bar says Read-only, with Follow', JSON.stringify(await modeOf()) === JSON.stringify({ ro: 'true', ed: 'false', bar: true, editing: false, follow: true }), await modeOf());
    await T.click('#modeed'); await sleep(300);
    ok('Editing: the bar stays, in the editing colour, without Follow', JSON.stringify(await modeOf()) === JSON.stringify({ ro: 'false', ed: 'true', bar: true, editing: true, follow: false }), await modeOf());
    await T.buzz(7, 'Alpha P2', 'wrong');
    await until(async () => (await A.score()) !== before, 'the TD\'s mark', 6000).catch(() => {});
    ok('editing, the TD\'s mark reaches the moderator', (await A.score()) !== before && (await A.score()) === (await T.score()), [await A.score(), await T.score()]);
    await T.click('#modero'); await sleep(300);
    const after = await A.score();
    await T.mouse(`#modaq span[data-index="9"]`); await sleep(500);
    ok('Read-only again: clicks do nothing, and it follows again', !(await T.js(`!!document.querySelector('.ms-ContextualMenu')`)) && (await A.score()) === after
      && (await T.at()) === (await A.at()) && (await T.js(`document.querySelector('#watchfollow').textContent`)).startsWith('Following'), [await T.at(), await A.at()]);
  }

  // the same question marked on two laptops at once
  for (const t of [A, B, C]) await t.goto('about:blank');
  await sleep(300);
  {

  await A.goto(room(0));
  await A.waitJs(`!document.querySelector('#teamrow').hidden && document.querySelector('#teama').options.length > 1`, 'A teams');
  await A.js(`(() => { if (!document.querySelector('#savedgames').hidden) document.querySelector('#startnew').click(); const a = document.querySelector('#teama'), b = document.querySelector('#teamb'); a.value = 'Alpha'; a.onchange(); b.value = 'Delta'; b.onchange(); return true; })()`);
  await A.click('#start'); await mod(A);
  const url = await A.js('location.href');
  await B.goto(url); await mod(B);
  await until(async () => (await A.peers()) && (await B.peers()), 'peers', 8000);
  // B opens the buzz menu on word 20 and waits there
  await B.mouse(`#modaq span[data-index="20"]`);
  await B.waitJs(`!!document.querySelector('.ms-ContextualMenu')`, 'B menu', 5000);
  // A negs at word 5 meanwhile
  await A.buzz(5, 'Delta P1', 'wrong');
  await until(async () => (await B.score()) === 'Alpha: 0, Delta: -5', 'B gets the neg', 5000).catch(() => {});
  ok("B's open menu doesn't stop A's neg reaching B", (await B.score()) === 'Alpha: 0, Delta: -5', await B.score());
  // B now picks Alpha P2, Correct, from the menu it had open
  await B.menu('Alpha P2', 'Correct ✓');
  await sleep(1200);
  ok('B\'s mark from that menu counts, beside A\'s neg', (await B.score()) === 'Alpha: 15, Delta: -5', await B.score());
  ok('and A has both', (await A.score()) === 'Alpha: 15, Delta: -5', await A.score());
  log('errors', A.errors.slice(0, 3), B.errors.slice(0, 3));
  }
} catch (e) {
  fail++;
  console.log('  FAIL crashed: ' + e.message);
} finally {
  A.close(); B.close(); C.close();
  console.log(`e2e_share: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
