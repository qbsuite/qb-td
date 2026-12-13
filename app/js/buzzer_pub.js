// buzzer_pub.js — joining a buzzer room from the public page (t.html): a
// Buzzer button in the corner that opens over the page, holding three
// steps: password, who you are (found in the tournament's roster with the
// page's own player search), the room.
// pubview.js loads this only when the tournament has buzzer rooms
// (state.buzzer) and hands it the page's own data through mountBuzzer.
import { pub, CODE_FIELD } from './api.js';
import { pickerHtml, wirePicker } from './newstats.js';
import { demoRoom } from './buzzer_demo.js';
import { joinRoom, beep, esc, shortNames, sound, orderHtml, soundHtml, wireSound, teamsHtml } from './buzzer_client.js';
import { liveSheet, liveDetail, teamInitials } from '../engine/scoresheet.js';
import { sheetHtml } from './sheetview.js';
import { ICON, named } from './icons.js';

// a token lasts up to 12 hours: ask for a new one once it is 10 hours old
const TOKEN_FRESH_MS = 10 * 60 * 60 * 1000;
const TOKEN_LIFE_MS = 12 * 60 * 60 * 1000;

// Buzz when the button goes down, or when it comes back up: the player's
// choice, remembered on this device, and made apart for the two ways of
// buzzing. A click or tap buzzes on release unless changed (a finger that
// lands on the button by accident can slide off); Space buzzes on press
// (a key has no sliding off, and the way down is the faster half).
// qbtdBuzzerOn is the single choice of before: it stands for the click.
const whenOf = (key, dflt, old) => ({
  get v() {
    try {
      const x = localStorage.getItem(key) || (old && localStorage.getItem(old));
      return x === 'press' || x === 'release' ? x : dflt;
    } catch (e) { return dflt; }
  },
  set v(x) { try { localStorage.setItem(key, x); } catch (e) { /* private */ } },
});
const when = { click: whenOf('qbtdBuzzerOnClick', 'release', 'qbtdBuzzerOn'), space: whenOf('qbtdBuzzerOnSpace', 'press') };

// What pubview.js gives (see mountBuzzer); replaced on each of its loads.
let page = null;
let KEY = '';
// players are named in full here (the moderator's card shortens them)
const label = (n) => n;

// what this device remembers, so coming back to the page goes straight in:
// {pw, tk, rooms, at} the password and the token it last got (the room ids
// that have a buzzer, and when), {team, name, room} who and where
let me = {};
const keep = () => { try { localStorage.setItem(KEY, JSON.stringify(me)); } catch (e) { /* private */ } };

const panel = document.createElement('div');
panel.className = 'bzp';
let fab = null;
let conn = null;
let gen = 0; // counts enter(): a token asked for an earlier room is dropped
let st = { live: false, players: [], buzz: null, list: [], pending: false };
let wrong = false;
let denied = null;  // the name the moderator didn't let this device in as
// the name is in the room from another device and this page's buzzer is
// closed (a background tab, a laptop left open): it stays out, asking the
// moderator nothing, until its buzzer is opened
let parked = false;
const panelOpen = () => panel.isConnected && !panel.closest('[hidden]');
let pressed = false; // this player pressed since the last Clear
let been = false;    // this page has been in its room
let tab = 'Room';     // what shows under the button: Room, Scoresheet, Schedule or Settings
// Where each tab was left, so going back to one finds it as it was:
// {page, sheet}, each {top, end}: the page's scroll and the Scoresheet's
// own, and whether it was at the bottom. `game`: which game the
// Scoresheet's place belongs to.
let spots = {};

/** A room is its schedule room's bucket id; it has a buzzer when the
    token's reply listed it. */
const hasBuzzer = (id) => id != null && Array.isArray(me.rooms) && me.rooms.includes(id);
const buzzerRooms = () => page.rooms().filter((r) => hasBuzzer(r.id));

/** Trade the password for a token: 'ok' (kept in `me`), 'wrong' (403), or
    'fail' for anything else. */
async function ask(pw) {
  try {
    const r = await pub('/pub/' + page.slug + '/buzzer', { method: 'POST', json: { pw } });
    if (!r || typeof r.token !== 'string' || !r.token) return 'fail';
    me.pw = pw;
    me.tk = r.token;
    me.rooms = Array.isArray(r.rooms) ? r.rooms : [];
    me.region = typeof r.region === 'string' ? r.region : 'enam';
    me.at = Date.now();
    keep();
    return 'ok';
  } catch (e) {
    return e && e.status === 403 ? 'wrong' : 'fail';
  }
}

/** The token a room connection opens with: the one held while it is
    fresh, else a new one for the remembered password. A password the
    tournament no longer takes gives none (the room refuses, and the page
    goes back to the password step); a request that only failed keeps
    trying, on the old token while that still has life in it. */
const tokenFor = (g) => async () => {
  if (me.tk && Date.now() - me.at < TOKEN_FRESH_MS) return me.tk;
  for (let wait = 2000; g === gen; wait = Math.min(wait * 2, 15000)) {
    const r = await ask(me.pw);
    if (g !== gen) break;
    if (r === 'ok') { draw(); return me.tk; }
    if (r === 'wrong') return null;
    if (me.tk && Date.now() - me.at < TOKEN_LIFE_MS) return me.tk;
    await new Promise((done) => { setTimeout(done, wait); });
  }
  return null;
};

/** The room the schedule has this team in for the live round. */
function scheduledRoom(team) {
  const g = page.games(team).find((r) => !r.bye && r.round === page.liveRound());
  return g ? g.room : null;
}

/** This team's games, a row per round: who they play and where. */
const teamRounds = (team) => page.games(team).slice().sort((a, b) => a.round - b.round);
/** Where this team probably plays next: its first game with no score yet. */
const nextGame = (rows) => rows.find((r) => !r.bye && !r.score) || null;

/** The schedule under the buzzer's settings: a row per round, with the
    score once that game is exported — so the next room is the first row
    without one. */
function schedHtml() {
  const rows = teamRounds(me.team);
  const next = nextGame(rows);
  return `<table class="bzsched"><tr><th>Round</th><th>${esc(me.team)} vs</th><th>Room</th><th class="res">Score</th></tr>${rows.map((r) => {
    const go = !r.bye && hasBuzzer(r.room);
    let score = '';
    // the next game's score isn't in yet: its place holds the way there
    if (r === next && go && r.room !== me.room) score = `<button class="bznext" data-goroom="${r.room}">Go to room</button>`;
    // and when it's the room the player is in, it says so
    else if (r === next && go) score = '<span class="bzhere">This room</span>';
    if (r.score) {
      const s = r.score;
      const pts = s.forfeit ? '(forfeit)' : `${s.us}–${s.them}`;
      score = s.res === 'W' ? `<b>W ${pts}</b>` : `${s.res === 'T' ? 'T' : 'L'} ${pts}`;
    }
    // a row goes to its room
    return `<tr class="${r.score ? 'played' : ''}"${go ? ` data-goroom="${r.room}" tabindex="0" role="button"` : ''}><td class="num">${r.round}</td><td>${r.bye ? 'Bye' : esc(r.vs)}</td>
      <td>${r.bye ? '' : esc(r.roomName)}</td><td class="res">${score}</td></tr>`;
  }).join('')}</table>`;
}

// The game in this player's room, as the public page hears it (pubview.js
// liveScores): one line over the button, in the room's own team order,
// with the cycle the room is on under it,
// whichever teams those are. Nothing when the room has no game running,
// the page has no live scores, or the player hid it (Settings: Score).
const showScore = {
  get v() { try { return localStorage.getItem('qbtdBuzzerScore') !== 'hide'; } catch (e) { return true; } },
  set v(x) { try { if (x) localStorage.removeItem('qbtdBuzzerScore'); else localStorage.setItem('qbtdBuzzerScore', 'hide'); } catch (e) { /* private */ } },
};
function scoreHtml() {
  // the demo's room keeps its own game (buzzer_demo.js); a real one's is the page's
  const s = !showScore.v || me.room == null ? null : st.score || (page.score ? page.score(me.room) : null);
  if (!s || !s.a || !s.b) return '';
  const team = (name, k) => `<span class="t ${k}${name === me.team ? ' me' : ''}" title="${esc(name)}">${esc(name)}</span>`;
  const pts = (n, k) => `<span class="n ${k}">${Number(n) || 0}</span>`;
  // the question the room is on (the reader's cycle; past the last one in
  // overtime, "Cycle 21 of 20"), and the bar filling to the last
  const at = Number.isInteger(s.tu) && s.tu > 0 && Number.isInteger(s.of) && s.of > 0;
  const bar = at ? `<span class="gbar"><i style="width:${Math.round(100 * Math.min(1, s.tu / s.of))}%"></i></span><span class="cyc">Cycle ${s.tu} of ${s.of}</span>` : '';
  const inner = `${team(s.a, 'a')}${pts(s.sa, 'a')}<span class="sep">–</span>${pts(s.sb, 'b')}${team(s.b, 'b')}${bar}`;
  // it opens the Scoresheet tab, when there is one
  return roomSheet() ? `<button class="bzscore" data-bzsheet title="Scoresheet">${inner}</button>` : `<div class="bzscore">${inner}</div>`;
}
/** pubview.js calls this when its live scores change: only the score line
    (and the Scoresheet, when it is showing) is redrawn, so a select or a
    press in progress is left alone. */
export function scoresChanged() {
  if (!panel.querySelector('.bzroom')) return;
  put('score', scoreHtml());
  put('tabs', tabsHtml());
  if (tab === 'Scoresheet' && !roomSheet()) { tab = 'Room'; draw(); return; }
  if (tab === 'Scoresheet') putPane(roomSheet());
}

/** The game in the player's room as a scoresheet by team (the public
    page's live sheet, scoresheet.js liveRows), whether or not the score
    line is hidden: {key, html}, or null when the room has no game being read. */
// How the Scoresheet tab shows who buzzed (Settings: Scoresheet),
// remembered on the device: a column for each team with the player's first
// name beside the points (the default) or under them, or their initials, or
// no one; or a column for each player (the detailed scoresheet's way),
// headed by initials or by names on a slant.
const SHEET_LOOKS = [['players', 'Player columns'], ['slant', 'Player columns (slanted names)'], ['after', 'Names beside points'], ['under', 'Names under points'],
  ['initials', 'Initials beside points'], ['teams', 'Teams only']];
const SHEET_DEFAULT = 'after';
const sheetBy = {
  get v() { try { const x = localStorage.getItem('qbtdBuzzerSheet'); return SHEET_LOOKS.some(([k]) => k === x) ? x : SHEET_DEFAULT; } catch (e) { return SHEET_DEFAULT; } },
  set v(x) { try { if (x === SHEET_DEFAULT) localStorage.removeItem('qbtdBuzzerSheet'); else localStorage.setItem('qbtdBuzzerSheet', x); } catch (e) { /* private */ } },
};
/** Who buzzed, for the sheet by team: per row [a, b], each {text, title}.
    First names are told apart within their own team only (each column is
    one team's), as the buzzer's own short names are; initials are the
    detailed scoresheet's. */
function whoLabels(pl, look) {
  const names = pl.p.map((team) => (look === 'initials' ? teamInitials(team) : shortNames(team)));
  return pl.w.map((r) => r.map((k, ti) => (k === null || pl.p[ti][k] === undefined ? null
    : { text: names[ti].get(pl.p[ti][k]) || pl.p[ti][k], title: pl.p[ti][k] })));
}

function roomSheet() {
  const s = me.room == null ? null : st.score || (page.score ? page.score(me.room) : null);
  if (!s || !s.a || !s.b || !Array.isArray(s.sh) || !s.sh.length) return null;
  const of = s.of || 20;
  // by player when the reader sent who played (an older reader page
  // doesn't); by team otherwise
  const look = sheetBy.v;
  const byPlayer = look === 'players' || look === 'slant';
  const detail = byPlayer ? liveDetail(s.sh, s.pl, [s.a, s.b], of) : null;
  // slanted: each column headed by the player's first name (told apart
  // within the team, as the buzzer does) rather than initials
  if (detail && look === 'slant') for (const t of detail.teams) { const m = shortNames(t.players.map((p) => p.name)); for (const p of t.players) p.initials = m.get(p.name) || p.name; }
  const named = !detail && !byPlayer && look !== 'teams' && s.pl && Array.isArray(s.pl.w) && s.pl.w.length === s.sh.length;
  const sheet = detail || liveSheet(s.sh, [s.a, s.b], of, named ? whoLabels(s.pl, look) : null);
  return { key: [me.room, s.round, s.a, s.b].join('|'),
    html: `<div class="livesheet bzss${detail ? ' byplayer' : named ? ' nm-' + look : ''}">${sheetHtml(sheet, of, { bonusHead: 'Bonuses', slant: !!detail && look === 'slant' })}</div>` };
}
/** Put a tab's view under the button, at the place that tab was left.
    The Scoresheet scrolls in the space under the tabs, so the button
    stays where it is; it opens on its newest row, and a new game in the
    room starts it there again. A place at the bottom stays at the bottom
    as more comes in. */
function putPane(view) {
  // where the tab showing until now is, read before its view changes
  note();
  shown = tab;
  let html = view;
  if (tab === 'Scoresheet') {
    html = view.html;
    if (spots.game !== view.key) { spots.game = view.key; if (spots.Scoresheet) delete spots.Scoresheet.sheet; }
  }
  put('pane', `<div class="bzpane${tab === 'Scoresheet' ? ' ss' : ''}" role="tabpanel">${html}</div>`);
  place();
}
/** Keep where the tab showing is scrolled to (also on closing the buzzer,
    since a hidden page forgets it). */
function note() {
  if (!shown || !visible()) return;
  const was = spots[shown] = spots[shown] || {};
  const box = panel.querySelector('.bzpane.ss');
  const pg = scroller();
  if (box) was.sheet = { top: box.scrollTop, end: atEnd(box) };
  // the page counts as at its bottom only when it scrolls at all: one
  // that fits on the screen and then grows stays at its top
  was.page = { top: pg.scrollTop, end: pg.scrollHeight > pg.clientHeight + 4 && atEnd(pg) };
}
/** Scroll the tab showing to where it was left (a tab not seen yet leaves
    the page where it is). Also on opening the buzzer: a hidden page
    forgets its scrolling. */
function place() {
  if (!visible()) return;
  const at = spots[tab] || {};
  const box = panel.querySelector('.bzpane.ss');
  if (box) { fit(box); to(box, at.sheet || { end: true }); }
  if (at.page) to(scroller(), at.page);
}
/** A scoresheet wider than the room it has (a phone, or a team of many)
    is made smaller to fit, rather than scrolling sideways. */
function fit(box) {
  const t = box.querySelector('table.sx');
  if (!t) return;
  t.style.zoom = '';
  const room = box.clientWidth;
  if (!room) return;
  // text and borders don't shrink in exact proportion: measure again
  let z = 1;
  for (let i = 0; i < 6 && t.getBoundingClientRect().width > room; i++) {
    z = Math.floor(z * (room / t.getBoundingClientRect().width) * 1000 - 5) / 1000;
    t.style.zoom = String(z);
  }
}
let shown = null; // the tab putPane last showed
const scroller = () => panel.closest('.bzsheet');
const visible = () => { const pg = scroller(); return !!pg && !pg.hidden; };
const atEnd = (el) => el.scrollHeight - el.scrollTop - el.clientHeight < 4;
const to = (el, at) => { el.scrollTop = at.end ? el.scrollHeight : at.top; };

// The room's view is in parts, each redrawn only when what it shows
// changed: a room event or a score then leaves an open menu, a colour
// being picked or the room picker alone. The button is always redrawn
// (its press animation is put back on it each time, see animate).
const PARTS = ['top', 'score', 'well', 'down', 'order', 'tabs', 'pane'];
function put(part, html, always = false) {
  const el = panel.querySelector(`.bzroom > [data-part="${part}"]`);
  if (!el || (!always && el.bzHtml === html)) return;
  // a colour picker open in it stays open
  if (el.contains(document.activeElement) && document.activeElement.matches('input[type="color"]')) return;
  el.innerHTML = html;
  el.bzHtml = html;
}

const isDemo = () => page.slug === 'demo';
// the demo's stand-ins buzz only when asked (Room: Simulate other buzzes)
const simulated = {
  get v() { try { return localStorage.getItem('qbtdBuzzerDemoOthers') === '1'; } catch (e) { return false; } },
  set v(x) { try { if (x) localStorage.setItem('qbtdBuzzerDemoOthers', '1'); else localStorage.removeItem('qbtdBuzzerDemoOthers'); } catch (e) { /* private */ } },
};
/** The teams the schedule has in this room for the round being played. */
function roomTeams(id) {
  const round = page.liveRound();
  return page.teams().filter((t) => page.games(t.name).some((r) => !r.bye && r.round === round && r.room === id));
}

// One tab of a browser holds a tournament's buzzer at a time (Web Locks).
// The room lets each player in once, the newest page winning, so a second
// tab of the tournament (its Stats, opened beside the buzzer) joining by
// itself would cut the first one off. A tab that finds the buzzer held
// stays out and says so, and a press there takes it over. When the holder
// closes, a tab with its buzzer open takes it on; one with the buzzer
// closed leaves it for the next to open theirs, so a reload of the tab
// that had it gets it back.
const LOCKS = typeof navigator !== 'undefined' && navigator.locks && typeof navigator.locks.request === 'function' ? navigator.locks : null;
const locking = () => Boolean(LOCKS) && !isDemo();
let lock = 'idle';  // idle, asking (to take it if free), held, away (another tab has it)
let lockGen = 0;
let lockWait = null;
let away = false;   // in use in another tab, or the room let this page go for another
const sheetOpen = () => panel.isConnected && !panel.closest('[hidden]') && document.visibilityState === 'visible';
// how: 'first' (only if free), 'wait' (for the tab that has it), 'steal'
function claim(how) {
  const n = ++lockGen;
  if (lockWait) { lockWait.abort(); lockWait = null; }
  let opts = { steal: true };
  if (how === 'first') { opts = { ifAvailable: true }; lock = 'asking'; }
  if (how === 'wait') { lockWait = new AbortController(); opts = { signal: lockWait.signal }; }
  LOCKS.request('qbtd-buzzer:' + page.slug, opts, (l) => {
    if (n !== lockGen) return null;
    lockWait = null;
    if (!l) { lock = 'away'; away = true; draw(); claim('wait'); return null; }
    // freed by the tab that had it: taken on only with the buzzer open
    if (how === 'wait' && !sheetOpen()) { lock = 'idle'; away = false; draw(); return null; }
    lock = 'held';
    away = false;
    enter();
    return new Promise(() => {}); // held while the page is open
  }).catch(() => {
    // taken by another tab (a request this tab replaced says nothing)
    if (n !== lockGen) return;
    lock = 'away';
    away = true;
    if (conn) { conn.close(); conn = null; }
    st = { ...st, live: false };
    draw();
    claim('wait');
  });
}
// a press while it's in use elsewhere: the buzzer comes here
function takeHere() {
  away = false;
  if (locking() && lock !== 'held') { claim('steal'); draw(); return; }
  enter();
}

// Another room picked (the Schedule tab's Go to room or a row, or the room
// picker): the player lands in it ready to buzz, on the Room tab with the
// button in view, not left on the schedule they picked it from
function toRoom(r) {
  if (r === me.room) return;
  me.room = r;
  keep();
  tab = 'Room';
  enter();
  const pg = scroller();
  if (pg) pg.scrollTop = 0;
}

function enter() {
  parked = false;
  if (conn) conn.close();
  conn = null;
  gen++;
  st = { live: false, players: [], buzz: null, list: [], pending: false };
  been = false;
  spots = {};
  shown = null;
  if (me.pw && me.team && me.name) {
    if (me.room == null) me.room = scheduledRoom(me.team);
    if (!hasBuzzer(me.room)) { const first = buzzerRooms()[0]; me.room = first ? first.id : null; }
    // another tab has the buzzer, or this one is still asking
    if (me.room != null && locking() && lock !== 'held') {
      if (lock === 'idle') claim('first');
      draw();
      return;
    }
    if (me.room != null) {
      away = false;
      const on = (s, why) => {
        st = s;
        if (s.live) been = true;
        // the presser heard it on pressing
        if (why === 'pending' && sound.on && !pressed) beep();
        if (why === 'clear' || (why === 'hello' && !s.buzz)) { pressed = false; if (fx && !fx.preview) fx = null; }
        if (why === 'buzz' && pressed && navigator.vibrate) {
          navigator.vibrate(s.buzz.name === me.name && s.buzz.team === me.team ? 200 : [40, 60, 40]);
        }
        if (why === 'refused') { me = {}; keep(); wrong = true; conn = null; }
        // the room let this page go: the player joined again in another
        // tab (one without Web Locks) or on another device
        if (why === 'elsewhere') { away = true; conn = null; }
        // sent away by the moderator: back to picking a name
        if (why === 'denied') { denied = me.name; delete me.name; keep(); conn = null; }
        if (why === 'taken' && !panelOpen()) { parked = true; if (conn) conn.close(); conn = null; st = { ...st, waiting: false, live: false }; }
        if (why === 'hello') denied = null;
        draw();
      };
      // the demo tournament's rooms are played in the page by stand-ins
      conn = isDemo() ? demoRoom({ room: me.room, round: page.liveRound(), name: me.name, team: me.team, teams: roomTeams(me.room), on, others: () => simulated.v })
        : joinRoom({ slug: page.slug, room: me.room, name: me.name, team: me.team, token: tokenFor(gen), on });
    }
  }
  draw();
}

/** The tabs under the button. Scoresheet is there while the room has a
    game being read; Schedule is marked when the next game is in another
    room, since that is where the way there is. */
function tabsHtml() {
  const next = nextGame(teamRounds(me.team));
  const elsewhere = !!(next && hasBuzzer(next.room) && next.room !== me.room);
  const tabs = ['Room', ...(roomSheet() ? ['Scoresheet'] : []), 'Schedule', 'Settings'];
  return `<div class="bztabs" role="tablist">${tabs.map((t) => `<button role="tab" data-tab="${t}" aria-selected="${tab === t}"${
    t === 'Schedule' && elsewhere && tab !== t ? ' class="mark"' : ''}>${t}</button>`).join('')}</div>`;
}

function draw() {
  markFocus();
  if (!me.pw) {
    panel.innerHTML = `<form class="bzjoin">
      <p class="bzhelp">Enter the buzzer password from your tournament director.</p>
      <label for="bzpw">Password</label>
      <div class="bzrow"><input id="bzpw" ${CODE_FIELD}><button class="primary">Join</button></div>
      ${wrong ? '<div class="bad">Wrong password.</div>' : ''}</form>`;
    return;
  }
  // who you are: the roster's players under their teams, with a search box
  if (!me.team || !me.name) {
    const items = page.teams().flatMap((t) => t.players.map((name) => ({ name, team: t.name })))
      .sort((x, y) => x.team.localeCompare(y.team) || x.name.localeCompare(y.name));
    panel.innerHTML = `<div class="bzstep bzwhostep">${denied ? `<div class="bad">The moderator didn't let you in as ${esc(denied)}.</div>` : ''}<p class="bzhelp">Select your name.</p>${pickerHtml('bzwho', items, -1)}</div>`;
    const btn = panel.querySelector('#bzwho');
    btn.textContent = 'Search players';
    btn.classList.add('empty');
    wirePicker('bzwho', items, -1, (p) => { me.team = p.team; me.name = p.name; delete me.room; keep(); }, enter);
    return;
  }
  const b = st.buzz;
  const mine = b && b.name === me.name && b.team === me.team;
  // Shown ahead of the room's answer, so nothing waits on the network: a
  // press reads Buzzed at once, and the first word that anyone has buzzed
  // locks everyone else. The named winner then settles it either way.
  const look = b ? (mine ? 'mine' : 'locked') : pressed ? 'mine' : st.pending ? 'locked' : '';
  // the button comes back up when the buzzers reopen
  if (wasLook && !look) rose = Date.now();
  wasLook = look;
  if (tab === 'Scoresheet' && !roomSheet()) tab = 'Room';
  const pane = tab === 'Scoresheet' ? roomSheet() : tab === 'Schedule' ? schedHtml()
    : tab === 'Settings' ? `<div class="bzopts">
      ${[['click', 'Click buzzes on'], ['space', 'Space buzzes on']].map(([k, text]) => `<span class="bzwhen" role="group" aria-label="${text}">${text}
        <button data-when="press" data-how="${k}" aria-pressed="${when[k].v === 'press'}">Press</button><button data-when="release" data-how="${k}" aria-pressed="${when[k].v === 'release'}">Release</button></span>`).join('')}
      <span class="bzwhen" role="group" aria-label="Score">Score
        <button data-score="show" aria-pressed="${showScore.v}">Show</button><button data-score="hide" aria-pressed="${!showScore.v}">Hide</button></span>
      <label class="bzanim">Scoresheet <select data-sheetby>${SHEET_LOOKS.map(([k, n]) => `<option value="${k}"${k === sheetBy.v ? ' selected' : ''}>${n}</option>`).join('')}</select></label>
      ${soundHtml()}
      <label class="bzanim">Animation <select data-bzanim>${ANIMS.map((n) => `<option${n === anim.v ? ' selected' : ''}>${n}</option>`).join('')}</select></label>
      <label class="bzanim">Button <select data-bzshape>${SHAPES.map((n) => `<option${n === shape.v ? ' selected' : ''}>${n}</option>`).join('')}</select></label>
      <span class="bzcolors"><label class="bzanim">Colors <select data-bzcolors>${COLORS.map(([n]) => `<option${n === colors.v ? ' selected' : ''}>${n}</option>`).join('')}</select></label>
        <span class="bzdots" aria-hidden="true"><i class="d-open"></i><i class="d-mine"></i><i class="d-lock"></i></span></span>
      ${colors.v === 'Custom' ? `<span class="bzcustom">${CUSTOM_PARTS.map(([k, n]) => `<label class="bzanim">${n} <input type="color" data-bzc="${k}" value="${custom.v[k]}"></label>`).join('')}</span>` : ''}
    </div>`
    : teamsHtml(st.players, label, true);
  if (!panel.querySelector('.bzroom')) panel.innerHTML = `<div class="bzroom">${PARTS.map((x) => `<div data-part="${x}"></div>`).join('')}</div>`;
  // the demo's one switch, small, over the room's own top line
  put('top', `${isDemo() ? `<label class="bzsim"><input type="checkbox" data-bzsim${simulated.v ? ' checked' : ''}> Simulate other buzzes</label>` : ''}<div class="bztop">
      <select id="bzroomsel" aria-label="Room">${buzzerRooms().map((r) => `<option value="${r.id}"${r.id === me.room ? ' selected' : ''}>${esc(r.name)}</option>`).join('')}</select>
      <span class="bzme" title="${esc(me.name)} · ${esc(me.team)}">${esc(me.name)} · ${esc(me.team)}</span>
      <button class="linkbtn" data-leave>Leave</button>
    </div>`);
  put('score', scoreHtml());
  const out = away || st.waiting || !st.live;
  const removed = st.removed && !st.live && !st.waiting;
  put('well', `<div class="bzwell s-${shape.v.toLowerCase()}"><button class="bzbtn${out ? ' off' : look === 'mine' ? ' mine' : look === 'locked' ? ' locked' : ''}">
      <span>${away ? 'Buzzer in use' : st.waiting ? 'Waiting' : removed ? 'Removed' : !st.live ? (been ? 'Reconnecting' : 'Connecting') : look === 'mine' ? 'Buzzed' : look === 'locked' ? 'Locked' : 'Buzz'}</span>
      ${look || out ? '' : '<kbd>Space</kbd>'}
    </button></div>`, true);
  put('down', away ? '<div class="bzdown" role="status">Open in another tab or device. Press to use it here.</div>'
    : st.waiting ? '<div class="bzdown" role="status">Your name is in use on another device. Waiting for the moderator to let you in.</div>'
    : removed ? '<div class="bzdown" role="status">The moderator removed you from this room. Press to join again.</div>'
    : !st.live && been ? '<div class="bzdown" role="status">Disconnected. Press to retry.</div>' : '');
  put('order', orderHtml(st.list, label));
  put('tabs', tabsHtml());
  putPane(pane);
  animate(look);
}

function press(at = null) {
  if (away) { takeHere(); return; }
  // taken out by the moderator: a press joins again
  if (st.removed && !st.live && !st.waiting) { enter(); return; }
  // the name is in the room from another device: a press asks the room
  // again (the other device may have gone quiet); the moderator can let it in
  if (st.waiting) { if (conn && conn.rejoin) conn.rejoin(); return; }
  // disconnected: a press tries the connection again at once
  if (conn && !st.live) { conn.retry(); return; }
  // a press behind someone else's buzz still joins the order, once
  if (!conn || !st.live || pressed) return;
  // the first press sounds at once; one behind someone else's buzz is silent
  if (sound.on && !st.buzz && !st.pending) beep();
  pressed = true;
  if (!st.buzz && !st.pending) fx = { name: anim.v, at: Date.now(), x: at ? at.x : null, y: at ? at.y : null };
  conn.buzz();
  draw();
}

// ---- how the button answers a press. The panel is redrawn whenever the
// room says something, which is within milliseconds of a press, so the
// animation is put back on each redraw from where it had got to.
const ANIMS = ['Ripple', 'Ring', 'Pop', 'Pulse', 'Flash', 'None'];
const FX_MS = { Ripple: 550, Ring: 600, Pop: 380, Pulse: 1100, Flash: 450 };
// the button's shape
const SHAPES = ['Flat', 'Raised', 'Dome'];
const shape = {
  get v() { try { const n = localStorage.getItem('qbtdBuzzerShape'); return SHAPES.includes(n) ? n : 'Flat'; } catch (e) { return 'Flat'; } },
  set v(x) { try { localStorage.setItem('qbtdBuzzerShape', x); } catch (e) { /* private */ } },
};
// the button's colours: open, Buzzed, Locked. The first is the default, as
// on buzzin.live; Orange, green, yellow is qb-td's first look and adds no
// class. The class goes on <html> so the corner button matches.
const COLORS = [['Green, red, grey', 'grg'], ['Orange, green, yellow', ''], ['Blue, orange, grey', 'bog'], ['Custom', 'custom']];
// Custom: the player's own three, starting from the default's
const CUSTOM_PARTS = [['open', 'Buzz', '--bz'], ['mine', 'Buzzed', '--bz-mine'], ['lock', 'Locked', '--bz-lock']];
const custom = {
  get v() {
    const d = { open: '#16a34a', mine: '#d0263b', lock: '#4b5170' };
    try { const x = JSON.parse(localStorage.getItem('qbtdBuzzerCustom')) || {}; for (const k in d) if (/^#[0-9a-f]{6}$/i.test(x[k] || '')) d[k] = x[k]; } catch (e) { /* none */ }
    return d;
  },
  set v(x) { try { localStorage.setItem('qbtdBuzzerCustom', JSON.stringify(x)); } catch (e) { /* private */ } },
};
// the words on a colour: dark on a light one, white on a dark one
function inkOn(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.4 ? '#1a1a1a' : '#fff';
}
const colors = {
  get v() { try { const n = localStorage.getItem('qbtdBuzzerColors'); return COLORS.some(([x]) => x === n) ? n : COLORS[0][0]; } catch (e) { return COLORS[0][0]; } },
  set v(x) { try { localStorage.setItem('qbtdBuzzerColors', x); } catch (e) { /* private */ } },
};
function paint() {
  const on = COLORS.find(([n]) => n === colors.v)[1];
  const root = document.documentElement;
  for (const [, k] of COLORS) if (k) root.classList.toggle('bzc-' + k, k === on);
  const c = custom.v;
  for (const [k, , v] of CUSTOM_PARTS) {
    if (on === 'custom') { root.style.setProperty(v, c[k]); root.style.setProperty(v + '-fg', inkOn(c[k])); }
    else { root.style.removeProperty(v); root.style.removeProperty(v + '-fg'); }
  }
}
let wasLook = '', rose = 0; // when the button last came back up
const anim = {
  get v() { try { const n = localStorage.getItem('qbtdBuzzerAnim'); return ANIMS.includes(n) ? n : 'Ripple'; } catch (e) { return 'Ripple'; } },
  set v(x) { try { localStorage.setItem('qbtdBuzzerAnim', x); } catch (e) { /* private */ } },
};
let fx = null; // { name, at, x, y, preview }: the press being animated
function animate(look) {
  const btn = panel.querySelector('.bzbtn');
  if (btn && Date.now() - rose < 320) { btn.style.setProperty('--upd', `-${Date.now() - rose}ms`); btn.classList.add('up'); }
  if (!btn || !fx || !FX_MS[fx.name]) return;
  // a press that turned out locked has nothing to celebrate
  if (!fx.preview && look !== 'mine') { fx = null; return; }
  const ms = FX_MS[fx.name];
  let gone = Date.now() - fx.at;
  // Pulse keeps going while the buzz is held (a preview shows two rounds)
  if (fx.name === 'Pulse' && (!fx.preview || gone < ms * 2)) gone %= ms;
  else if (gone >= ms) { fx = null; return; }
  btn.style.setProperty('--fxd', `-${gone}ms`);
  btn.classList.add('fx-' + fx.name.toLowerCase());
  if (fx.name === 'Ripple') {
    const r = btn.getBoundingClientRect();
    const i = document.createElement('i');
    i.className = 'rip';
    i.style.left = (fx.x == null ? r.width / 2 : fx.x - r.left) + 'px';
    i.style.top = (fx.y == null ? r.height / 2 : fx.y - r.top) + 'px';
    btn.append(i);
  }
}

function wirePanel() {
  wireSound(panel);
  panel.addEventListener('submit', async (e) => {
    e.preventDefault();
    const pw = panel.querySelector('#bzpw').value;
    const ok = (await ask(pw)) === 'ok';
    wrong = !ok;
    draw();
  });
  const goRoom = (el) => toRoom(Number(el.dataset.goroom));
  panel.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.matches('tr[data-goroom]')) goRoom(e.target);
  });
  panel.addEventListener('click', (e) => {
    const row = e.target.closest('tr[data-goroom], .bznext');
    if (row) { goRoom(row); return; }
    const t = e.target.closest('button');
    if (!t) return;
    if (t.dataset.leave != null) { me = { pw: me.pw, tk: me.tk, rooms: me.rooms, at: me.at, region: me.region }; keep(); enter(); }
    else if (t.dataset.when) { when[t.dataset.how].v = t.dataset.when; draw(); }
    else if (t.dataset.score) { showScore.v = t.dataset.score === 'show'; draw(); }
    // the score line opens the Scoresheet tab
    else if (t.dataset.bzsheet != null) { tab = 'Scoresheet'; draw(); }
    else if (t.dataset.tab) { tab = t.dataset.tab; draw(); }
    // release: the click. press: only a keyboard's click (Enter on the button)
    else if (t.classList.contains('bzbtn') && (when.click.v === 'release' || e.detail === 0)) press(e.detail ? { x: e.clientX, y: e.clientY } : null);
  });
  // press: the moment a finger or the mouse goes down
  panel.addEventListener('pointerdown', (e) => {
    if (when.click.v === 'press' && e.button === 0 && e.target.closest('.bzbtn')) press({ x: e.clientX, y: e.clientY });
  });
  // a colour being picked shows on the button as it moves
  panel.addEventListener('input', (e) => {
    if (!e.target.matches('[data-bzc]')) return;
    custom.v = { ...custom.v, [e.target.dataset.bzc]: e.target.value };
    paint();
  });
  panel.addEventListener('change', (e) => {
    if (e.target.matches('[data-bzc]')) return; // the input event's
    if (e.target.matches('[data-bzsim]')) { simulated.v = e.target.checked; if (conn && conn.simulate) conn.simulate(); draw(); return; }
    if (e.target.matches('[data-bzsound]')) return; // wireSound's
    // choosing an animation shows it on the button
    if (e.target.matches('[data-bzanim]')) { anim.v = e.target.value; fx = { name: anim.v, at: Date.now(), x: null, y: null, preview: true }; draw(); return; }
    if (e.target.matches('[data-bzshape]')) { shape.v = e.target.value; draw(); return; }
    if (e.target.matches('[data-sheetby]')) { sheetBy.v = e.target.value; draw(); return; }
    if (e.target.matches('[data-bzcolors]')) { colors.v = e.target.value; paint(); draw(); return; }
    if (e.target.id !== 'bzroomsel') return;
    toRoom(Number(e.target.value));
  });
  // Space buzzes on a laptop, on the way down or the way up as chosen,
  // unless a field being typed in has the keyboard or the buzzer isn't
  // showing. A setting just picked (a select, the volume, a checkbox) keeps
  // the keyboard, and Space still buzzes there rather than opening it.
  const typing = (el) => !!el && (el.isContentEditable || el.tagName === 'TEXTAREA'
    || (el.tagName === 'INPUT' && /^(text|search|password|email|number|url|tel)$/.test(el.type)));
  const spaceBuzz = (e) => {
    if (e.code !== 'Space' || e.repeat || typing(document.activeElement)) return;
    if (!panel.isConnected || panel.closest('[hidden]') || !conn) return;
    e.preventDefault();
    if (e.type === (when.space.v === 'press' ? 'keydown' : 'keyup')) press();
  };
  addEventListener('keydown', spaceBuzz);
  addEventListener('keyup', spaceBuzz);
  // Space reaches the buzzer only while its window has the keyboard; with
  // a call or a chat clicked into, it doesn't, and the button shows it
  addEventListener('focus', markFocus);
  addEventListener('blur', markFocus);
  document.addEventListener('visibilitychange', markFocus);
}
function markFocus() { panel.classList.toggle('bznofocus', !document.hasFocus()); }

/**
 * Put the buzzer on the public page, or bring it up to date: pubview.js
 * calls this after each of its loads (the first, and each Refresh).
 * `p`, all read from the page's own data when asked:
 *   slug          the tournament
 *   on()          true while the tournament has buzzer rooms (state.buzzer)
 *   teams()       [{name, players: [name]}] from the roster ([] without one)
 *   rooms()       [{id, name}] the schedule's rooms; id = its bucket id, or null
 *   games(team)   that team's schedule rows, [{round, bye}] or
 *                 [{round, vs, room, roomName, score}]: room = the bucket id
 *                 (or null), score = null until the game is in, then
 *                 {res: 'W'|'L'|'T'|'', us, them, forfeit}
 *   liveRound()   the round being played
 *   region()      where the tournament's rooms are made (state.bzg)
 *   score(room)   the room's game being read, {a, b, sa, sb, tu, of, ...},
 *                 from the page's live scores; null when there is none
 * The first call builds the button and joins the remembered room; a later
 * one only redraws from the new data, and leaves a live connection alone.
 */
// The roster changed under a remembered player (renamed, moved, removed):
// a team or a name the roster no longer has is picked again. Without a
// roster to check against, the remembered one stands.
function outdated() {
  const roster = page.teams();
  if (!roster.length || !me.team) return false;
  const t = roster.find((x) => x.name === me.team);
  if (t && (!me.name || t.players.includes(me.name))) return false;
  if (!t) delete me.team;
  delete me.name;
  delete me.room;
  keep();
  return true;
}

// The TD moved the rooms to another region: the token held opens the old
// ones, so the next connection asks for a new one.
function moved() {
  if (!me.tk || !page.region || (me.region || 'enam') === page.region()) return false;
  me.at = 0;
  keep();
  return true;
}

// The demo's rooms need no password, and every room has a buzzer (its
// schedule may arrive after the first call).
function demoPass() {
  if (isDemo()) Object.assign(me, { pw: 'demo', tk: 'demo', at: Date.now(), region: 'enam', rooms: page.rooms().map((r) => r.id).filter((id) => id != null) });
}

export function mountBuzzer(p) {
  page = p;
  if (!fab) {
    // the demo's own slot: its room link's secret is also "demo", and the
    // reader keeps its buzzer under qbtdBuzzer:<secret> (buzzer_read.js)
    KEY = p.slug === 'demo' ? 'qbtdBuzzerDemo' : 'qbtdBuzzer:' + p.slug;
    try { me = JSON.parse(localStorage.getItem(KEY)) || {}; } catch (e) { me = {}; }
    demoPass();
    wirePanel();
    // a turned phone or a resized window: the sheet fits again, in place
    addEventListener('resize', () => { if (tab === 'Scoresheet') { note(); place(); } });
    paint();
    outdated();
    // a Buzzer button in the corner: the room opens over the page
    fab = document.createElement('button');
    fab.className = 'bzfab';
    fab.textContent = 'Buzzer';
    const sheet = document.createElement('div');
    sheet.className = 'bzsheet';
    sheet.hidden = true;
    sheet.innerHTML = `<button class="bzclose" ${named('Close')}>${ICON.close}</button>`;
    sheet.append(panel);
    document.body.append(fab, sheet);
    // opened in a tab without the room (the buzzer was in another, since
    // closed): it joins now
    fab.onclick = () => { sheet.hidden = false; place(); if (!conn && !away && me.pw && me.team && me.name) { parked = false; enter(); } };
    // a link with ?buzzer opens on the buzzer (the Tutorials page's demo link)
    if (new URLSearchParams(location.search).has('buzzer') && p.on()) sheet.hidden = false;
    sheet.querySelector('.bzclose').onclick = () => { note(); sheet.hidden = true; };
    fab.hidden = !p.on();
    moved();
    enter();
    return;
  }
  // the tournament has no buzzer rooms: the public page is as it is without one
  fab.hidden = !p.on();
  demoPass();
  if (outdated() || moved()) { enter(); return; }
  // a name being looked for is left alone
  if (panel.querySelector('.pickpanel:not([hidden])')) return;
  // remembered, but the schedule wasn't there to find the room in: join now
  if (!conn && !parked && me.pw && me.team && me.name) enter();
  // a password being typed is left alone
  else if (me.pw) draw();
}
