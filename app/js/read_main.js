// read_main.js — source for read.bundle.js (npm run build:read). The
// moderator reader page: an embedded MODAQ preloaded with a round's packet
// (the live round by default; played rounds stay selectable), the
// tournament roster, and the TO's game format, so the mod only picks the
// round and the two teams. The finished game uploads straight back to
// the bucket via MODAQ's customExport — no file downloads or uploads.
//
// Every started game gets its own URL (?b=<secret>&g=<id>) and its own
// localStorage keys (read_core.js). A game link resumes exactly that game
// from this device without asking the Worker; the bare room link always
// fetches fresh (state + packet + roster) and shows the team picker plus
// the games in progress on this device and on others. Uploads are the
// only other Worker traffic: two per export click, plus the game's protest
// list each time it changes (watchProtests), so the TD sees a protest when
// it's lodged. With live rooms, one socket to the tournament's live room
// carries the game's live score and shares the game with its other pages
// (share.js); a game link on a device without the game fetches it there.
// Nothing polls the network.
//
// docx packets come parsed: the Worker keeps YAPP's parse of each one
// (worker.js "YAPP's parse, kept"). Only when it couldn't reach YAPP does
// the browser send the .docx to YAPP itself (CORS *); JSON packets load
// directly.

import { roundLabel, isTbRound, withDeciderPhases } from '../engine/deciderphases.js';
import React from 'react';
import ReactDOM from 'react-dom';
import { ModaqControl, GameFormats, parseQbjRegistration } from 'modaq';
import { pub, esc, preload } from './api.js';
import {
  normalizePacket, groupTeams, pickTeams, orderPlayers, matchFilenames, readerUpload,
  resolveGameFormat, metaKey, gameKey, parseMeta, storeIntact, gameMetas,
  staleGameKeys, roundRows, normalizeTbPool, tbPanelRows,
  tbRecordAdd, tbAddedIds, tbProtests, PREFS_KEY, parsePrefs, storeWithPrefs,
  savedGames, roundMark, tbResume, shareSeenKey,
} from './read_core.js';
import { gameProgress, exportStatus, textHash } from './read_core.js';
import { tbBridge } from './tb_bridge.js';
import { scoreLive } from './live_client.js';
import { shareGame, shareKey, unseal, peerColor, colorsFor, pageId, deviceName, sealDevice, unsealDevice, browserTag } from './share.js';
import { deviceId } from './buzzer_client.js';
import { gameRows, applyRows, storeFromRows, mergeGameRow } from './share_modaq.js';
import { reaction, when, comparer, runInAction } from 'mobx';
import { liveRows, livePlayers } from '../engine/scoresheet.js';
import { protestReport } from './protests.js';
import { Tossup } from 'modaq/src/state/PacketState.js';
import { toQBJString } from 'modaq/src/qbj/QBJ.js';
import { gameForRoom, roomRounds, slotText } from '../engine/schedule.js';
import { slotLabel } from '../engine/brackets.js';
import { askWarning, andList } from './warnask.js';
import { mountBuzzer, rememberBuzzer, recallBuzzer, buzzerTeams } from './buzzer_read.js';

const YAPP = 'https://www.quizbowlreader.com/yapp/api/parse?modaq=true';
// worker.js NOT_STARTED: every room route answers this until the TD presses Start
const NOT_STARTED = "Tournament hasn't started";

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const secret = params.get('b') || '';
const gid = params.get('g') || '';
// The TD's Test link (admin.js): the room before Start, read with the
// tournament's test token (worker.js testAccess). A test game is this
// device's only: it sends nothing, and keeps its storage apart from the
// room's games.
const testKey = params.get('test') || '';
const store = testKey ? secret + '-test' : secret;
const tq = (path) => (testKey
  ? path + (path.includes('?') ? '&' : '?') + 'test=' + encodeURIComponent(testKey) : path);

let state = null;   // /b/:secret response (bare-link path only)
let teams = null;   // [{name, players}] from the roster
let packet = null;  // normalized IPacket
let sched = null;      // tournament schedule (when the TO made one)
let schedRoom = null;  // this bucket's room index in it
let schedBrackets = null; // [{key, name, phase, color}] when brackets keep their own rounds, else null
let schedGame = null;  // {a, b}: what the schedule has this room playing in the selected round
let byeGame = false;   // a bye room's schedGame: the round's two teams on a bye
let byePicked = null;  // {a, b}: the bye teams a bye room last put in the pickers
let locked = false;    // the scheduled matchup is showing, pickers hidden
const starterSel = new Map(); // team name -> Set of the player names starting
const orderSel = new Map();   // team name -> its player names in seating order
let tbPool = null;  // TO's tiebreaker pool (offered in Add Questions)

// Non-blocking pool fetch: fills the Add Questions dialog whenever it
// lands; a resumed game stays fully usable offline without it.
function fetchTbPool() {
  pub(tq('/b/' + secret + '/tiebreakers')).then((r) => {
    tbPool = normalizeTbPool(r instanceof Response ? null : r);
    tbBridge.pool = tbPool;
    renderTbPanel();
  }, () => { /* no pool: the dialog falls back to its file picker */ });
}

function say(text, bad = false) {
  $('msg').textContent = text || '';
  $('msg').className = bad ? 'bad' : '';
}

function roomLink() {
  // a page pointed at other backends (?server=, ?buzzerws=, local testing) stays there
  const server = new URLSearchParams(location.search).get('server');
  const buzzerws = new URLSearchParams(location.search).get('buzzerws');
  return tq(location.pathname + '?b=' + encodeURIComponent(secret)) + (server ? '&server=' + encodeURIComponent(server) : '')
    + (buzzerws ? '&buzzerws=' + encodeURIComponent(buzzerws) : '');
}
function gameLink(id) {
  return roomLink() + '&g=' + encodeURIComponent(id);
}
function randId() {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return [...bytes].map((b) => b.toString(36).slice(-1)).join('') + Date.now().toString(36).slice(-4);
}

/* ---------- data loading (bare-link path) ---------- */

const packetCache = {}; // round -> Promise<normalized IPacket>

function fetchPacket(round, name) {
  if (!packetCache[round]) {
    packetCache[round] = loadPacket(round, name)
      .catch((e) => { delete packetCache[round]; throw e; });
  }
  return packetCache[round];
}

async function loadPacket(round, name) {
  // warm=1: fetching isn't starting — the Worker counts a room as having
  // started a round (auto-advance) from the Start button's own signal.
  // parsed=1: a .docx comes as the parse the Worker keeps of it, so YAPP
  // isn't asked again; the .docx itself only when YAPP couldn't be reached
  const res = await pub(tq('/b/' + secret + '/packet?round=' + round + '&warm=1&parsed=1'));
  // pub() returns parsed JSON when the blob was stored with a JSON content
  // type, and the raw Response otherwise.
  let parsed;
  if (!(res instanceof Response)) parsed = normalizePacket(res, name);
  else if (/\.json$/i.test(name)) parsed = normalizePacket(JSON.parse(await res.text()), name);
  else if (/\.docx$/i.test(name)) {
    say('parsing packet...');
    const yapp = await fetch(YAPP, { method: 'POST', body: await res.arrayBuffer(), mode: 'cors' });
    if (!yapp.ok) throw new Error('packet parser failed (' + yapp.status + ')');
    parsed = normalizePacket(await yapp.json(), name);
  } else {
    throw new Error('packet is ' + (name.split('.').pop() || 'unknown') + '; the reader needs .json or .docx');
  }
  return parsed;
}

async function fetchTeams() {
  const roster = await pub(tq('/b/' + secret + '/roster'));
  const text = roster instanceof Response ? await roster.text() : JSON.stringify(roster);
  const parsed = parseQbjRegistration(text);
  if (!parsed.success) throw new Error('roster: ' + parsed.message);
  return groupTeams(parsed.value);
}

/* ---------- MODAQ mount ---------- */

// bracket: {name, color} on a schedule whose brackets keep their own
// rounds (the room's round is its bracket's)
function setHeader(t, room, round, game, bracket) {
  document.title = (testKey === 'bye' ? 'BYE - ' : testKey ? 'TEST - ' : '') + t + ' - ' + room;
  $('tname').textContent = t;
  $('room').textContent = room + ' · ' + roundLabel(round);
  if (bracket) {
    $('room').insertAdjacentHTML('beforeend',
      ` · <span class="bname"><i class="lane-${Number(bracket.color) || 0}"></i>${esc(bracket.name)}</span>`);
  }
  if (game) $('game').textContent = game;
  $('newgame').href = roomLink();
}

// The game's protests as the hub reads them (protests.js protestReport),
// numbered the way the upload numbers questions. null if the store won't
// parse.
function gameProtests(storeText, meta, format) {
  let protests;
  try { protests = protestReport(JSON.parse(storeText), format, Tossup); }
  catch (e) { return null; }
  return tbProtests(protests, meta.tb);
}

// MODAQ saves the game to localStorage as it changes; every few seconds
// this reads it back (local only) and, when the protest list differs from
// what the hub last got, sends it. A failed send is retried on the next
// change check, so a protest lodged offline arrives once the room is back.
const PROTEST_CHECK_MS = 5000;
function watchProtests(id, meta, format) {
  if (testKey) return;
  let lastText = null;
  let sent = JSON.stringify([]); // a game with none has nothing to say
  let busy = false;
  const check = async () => {
    const text = localStorage.getItem(gameKey(store, id));
    if (busy || !text || text === lastText) return;
    const protests = gameProtests(text, meta, format);
    if (!protests) return;
    const body = JSON.stringify(protests);
    if (body === sent) { lastText = text; return; }
    busy = true;
    try {
      const out = await pub(`/b/${secret}/protests?round=${meta.round}&g=${encodeURIComponent(id)}`,
        { method: 'POST', body: JSON.stringify({ teams: [meta.a, meta.b], protests }) });
      if (!(out && out.error)) sent = body;
      lastText = text;
    } catch (e) {
      // offline (fetch's TypeError) or a server fault (a 5xx): the next
      // check tries again; a refusal waits for the game to change
      if (!(e instanceof TypeError) && !(e.status >= 500)) lastText = text;
    } finally { busy = false; }
  };
  setInterval(check, PROTEST_CHECK_MS);
}

function mountMODAQ(id, meta, isNew) {
  document.body.classList.add('reading');
  $('shareintro').hidden = true; // (a game opening under the first look closes it)
  setHeader(meta.t, meta.room, meta.round, meta.a + ' vs ' + meta.b);

  // The Add Questions dialog (tb_add_dialog.js) reads the pool and reports
  // every question it adds and where; the meta keeps the positions so the
  // upload can number the packet's own questions as the TD's packet does
  // and say exactly which tiebreakers this game read.
  tbBridge.pool = tbPool;
  tbBridge.addedIds = () => tbAddedIds(meta.tb);
  // A correction (Edit in MODAQ) that adds or replaces questions reports
  // its tiebreakers again (meta.tbLogged, read_core readerUpload).
  tbBridge.onAdd = (sel, base, at) => {
    meta.tb = tbRecordAdd(meta.tb, base, at || base, sel);
    delete meta.tbLogged;
    localStorage.setItem(metaKey(store, id), JSON.stringify(meta));
  };
  // Replace tossup / Replace bonus record their own changes (read_core
  // replaceQuestion), held bonuses included
  // the furthest question reached (read_core gameProgress), kept with the
  // game. Only a game begun on this reader tracks it (meta.reached set at
  // the start): one already under way can't know how far it had got, so it
  // reports nothing and counts as finished, as every game did before.
  if (isNew && meta.reached === undefined) {
    meta.reached = 1;
    localStorage.setItem(metaKey(store, id), JSON.stringify(meta));
  }
  tbBridge.noteReached = (n) => {
    // (the TD looking in, read-only, browses: that isn't how far play has got)
    if (watching || typeof meta.reached !== 'number' || !Number.isInteger(n) || meta.reached >= n) return;
    meta.reached = n;
    localStorage.setItem(metaKey(store, id), JSON.stringify(meta));
  };
  tbBridge.first = meta.off || 0;
  tbBridge.getTb = () => meta.tb || null;
  tbBridge.setTb = (tb) => {
    meta.tb = tb;
    delete meta.tbLogged;
    localStorage.setItem(metaKey(store, id), JSON.stringify(meta));
  };

  let uploading = null;
  const props = {
    persistState: true,
    storeName: gameKey(store, id),
    hideNewGame: true,
    yappServiceUrl: YAPP,
    customExport: {
      label: 'Upload to qb-td',
      type: 'QBJ',
      onExport: (match, ctx) => {
        if (testKey) {
          // MODAQ words its own result dialog ("Export succeeded"), which a
          // test must not show: say it here and leave MODAQ waiting
          alert(testKey === 'bye' ? 'This is the Bye Room, so nothing was uploaded.' : 'This is a test game, so nothing was uploaded.');
          return new Promise(() => {});
        }
        // a click while an upload is running joins it instead of sending
        // another; clicks show "Uploading" until it lands (MODAQ's timed
        // export, if a TD turns it on, stays quiet)
        if (uploading) return uploading;
        const shown = !(ctx && ctx.source === 'Timer') && uploadingNote();
        uploading = uploadGame(match).finally(() => {
          uploading = null;
          if (shown) shown.remove();
        });
        return uploading;
      },
    },
  };
  async function uploadGame(match) {
    try {
      const name = matchFilenames(meta.round, meta.a, meta.b).combined;
      // logged protests go up structured, swing included, for the hub's
      // Protests drawer (the qbj's notes carry them as text only)
      // (null if the store won't parse: the Worker falls back to the
      // qbj's notes)
      const storeText = localStorage.getItem(gameKey(store, id));
      const protests = gameProtests(storeText, meta, props.gameFormat || null);
      const app = tbBridge.appState;
      // (as far as any page of this game has got)
      const progress = app && typeof meta.reached === 'number'
        ? gameProgress(Math.max(meta.reached, app.uiState.cycleIndex + 1, ...peerList.map((x) => Number(x.q) || 0)),
          app.game.gameFormat.regulationTossupCount) : null;
      // MODAQ's own export of this game, made the way its Backup to JSON
      // dialog makes it (engine/modaqfile.js): the hub hands these texts
      // back as they are, so a TD's download is MODAQ's file
      const modaq = app ? {
        qbj: toQBJString(app.game, app.game.packet.name ?? app.uiState.packetFilename, meta.round),
        game: JSON.stringify(app.game, null, 2),
      } : null;
      // questions added mid-packet shift MODAQ's numbering: the upload
      // numbers them as if appended, so stats keyed on packet numbers line
      // up, says which tiebreakers were read, so the TD's usage log stays
      // exact (worker logTbUses), and keeps the record for Edit in MODAQ
      let body = readerUpload(match, meta, storeText, protests, progress, modaq);
      // a decider on the second half of a packet: its questions keep the
      // packet's own numbers, so buzzpoints and categories find them
      if (meta.off) {
        try {
          const up = JSON.parse(body);
          const shift = (q) => { if (q && Number.isInteger(q.question_number) && q.question_number <= meta.reg && !q.qbtd_tiebreaker) q.question_number += meta.off; };
          for (const mq of (up.qbj && up.qbj.match_questions) || []) {
            const packetQ = Number.isInteger(mq.question_number) && mq.question_number <= meta.reg;
            shift(mq.tossup_question); if (mq.bonus) shift(mq.bonus.question);
            if (packetQ) mq.question_number += meta.off;
          }
          body = JSON.stringify(up);
        } catch (e) { /* sent as it was */ }
      }
      // a stalled connection gives up rather than leave "Uploading" up
      const stop = new AbortController();
      const timer = setTimeout(() => stop.abort(), UPLOAD_WAIT_MS);
      let out;
      try {
        out = await pub(
          `/b/${secret}/upload?round=${meta.round}&name=${encodeURIComponent(name)}`,
          { method: 'POST', body, signal: stop.signal });
      } finally {
        clearTimeout(timer);
      }
      if (out && out.error) return { isError: true, status: exportStatus(name + ': ' + out.error) };
      // what the stats now have; a game uploaded at or past its last
      // regulation question is finished: its live score ends, and later
      // changes wait for an export (watchUnsaved)
      const sent = gameExport(meta);
      if (sent !== null) { meta.upHash = textHash(sent); meta.clean = true; }
      if (out && Number.isInteger(out.id)) meta.upId = out.id;
      if (!(progress && progress.at < progress.of)) {
        meta.fin = true;
        showEndCue(false);
        // the live score ends; the socket stays for the game's other pages
        if (link) link.done(meta.round);
      }
      saveMeta(id, meta);
      $('unsaved').hidden = true;
      return { isError: false, status: 'uploaded ' + name };
    } catch (e) {
      if (e && e.name === 'AbortError') {
        return { isError: true, status: 'the upload took too long. Please check the connection and upload again' };
      }
      return { isError: true, status: exportStatus((e && e.message) || e) };
    }
  }
  if (isNew) {
    // Resume mounts restore everything from the persisted store instead;
    // these props would clobber it.
    props.packet = packet;
    props.packetName = meta.packet;
    // the moderator's starters and seating order; games from before they
    // were chosen keep the roster's (MODAQ starts the first four of each)
    const players = orderPlayers(pickTeams(teams, meta.a, meta.b), meta.order);
    props.players = meta.starters
      ? players.map((pl) => ({ name: pl.name, teamName: pl.teamName,
        isStarter: (meta.starters[pl.teamName] || []).includes(pl.name) }))
      : players;
    const format = resolveGameFormat(state.settings || {}, GameFormats);
    if (format) props.gameFormat = meta.reg ? { ...format, regulationTossupCount: meta.reg } : format;
  }
  // the moderator's View and Font choices from their last game on this
  // device, written into this game's store for MODAQ to load with it
  // (read_core storeWithPrefs); each change is kept for the next game
  const prefs = parsePrefs(localStorage.getItem(PREFS_KEY));
  if (prefs) {
    const withPrefs = storeWithPrefs(localStorage.getItem(gameKey(store, id)), prefs);
    if (withPrefs) {
      try { localStorage.setItem(gameKey(store, id), withPrefs); } catch (e) { /* storage full: MODAQ's defaults */ }
    }
  }
  tbBridge.savePrefs = (text) => {
    try { localStorage.setItem(PREFS_KEY, text); } catch (e) { /* storage full: not kept */ }
  };
  ReactDOM.render(React.createElement(ModaqControl, props), $('modaq'));
  watchProtests(id, meta, props.gameFormat || null);
  watchScore(id, meta);
  if (!testKey) watchUnsaved(id, meta);
  if (meta.rt && !testKey) startShare(id, meta);
}

// The game as it uploads (MODAQ's QBJ), and its fingerprint: what tells a
// change the stats don't have from moving about the game.
function gameExport(meta) {
  const app = tbBridge.appState;
  return app ? toQBJString(app.game, app.game.packet.name ?? app.uiState.packetFilename, meta.round) : null;
}
const saveMeta = (id, meta) => localStorage.setItem(metaKey(store, id), JSON.stringify(meta));

// A game is finished once an upload of it at or past its last regulation
// question has gone in (meta.fin), or when it is a correction opened from
// the hub. From then on nothing is live, so any change shows a strip until
// it is exported (meta.upHash: the export's fingerprint at the last
// upload, or as a correction opened).
// Leaving the page asks first while there is something to export: a
// finished game with changes, or a game that reached its last question and
// hasn't been exported as it stands. New game asks in the page's own words;
// closing or reloading the tab gets the browser's "Leave site?", whose
// words no page can set.
let exportOwed = false;
let checkUnsaved = () => {};
window.addEventListener('beforeunload', (ev) => {
  if (!exportOwed) return;
  ev.preventDefault();
  ev.returnValue = '';
});
function watchUnsaved(id, meta) {
  const strip = $('unsaved');
  $('unsavedbtn').onclick = () => {
    const app = tbBridge.appState;
    // MODAQ's own export, with its dialog: 0 is StatusDisplayType.MessageDialog
    if (app) app.handleCustomExport(0, 'Menu');
  };
  const check = () => {
    const app = tbBridge.appState;
    const text = gameExport(meta);
    if (text === null || !app) return;
    // the TD watching owes no export
    if (watching) { strip.hidden = true; exportOwed = false; return; }
    const h = textHash(text);
    // a correction, or a game continued from its upload: as it opened is
    // what the stats have
    if (!meta.upHash && (meta.fin || meta.fromUp)) { meta.upHash = h; saveMeta(id, meta); }
    // whether the stats have it as it stands, for the room page's list
    if (meta.clean !== (h === meta.upHash)) { meta.clean = h === meta.upHash; saveMeta(id, meta); }
    if (!meta.fin) {
      strip.hidden = true;
      exportOwed = (meta.reached || 0) >= app.game.playableCycles.length && h !== meta.upHash;
      return;
    }
    strip.hidden = h === meta.upHash;
    exportOwed = !strip.hidden;
  };
  setInterval(check, 2000);
  checkUnsaved = check;
  $('newgame').addEventListener('click', async (ev) => {
    check();
    if (!exportOwed) return;
    ev.preventDefault();
    const k = await askWarning({ title: 'Leave site?', lines: ['Game has not been exported yet.'], choices: [{ key: 'leave', label: 'Leave' }] });
    if (k === 'leave') { exportOwed = false; location.href = $('newgame').href; }
  });
}

// The game's running score to the tournament's live room, so the public
// page and the hub show it while the game is played: at each new question
// and each tossup or bonus part marked (tb_add_dialog.js onScore), marks
// made within LIVE_GATHER_MS going together. Teams and points, and the
// questions so far by team, the one being read included (scoresheet.js
// liveRows, no categories), for the public page's live scoresheet; beside
// them who played and who buzzed (livePlayers), for the buzzer's
// scoresheet by player. A game begun before live rooms, or without one,
// sends nothing.
const LIVE_GATHER_MS = 300;
// The room's socket (live_client scoreLive): the live score, and the game
// shared with its other pages (share.js). Made once per page; what it
// hears goes to whichever of these is set.
let link = null;
const linkOn = { frame: null, live: null };
function openLink(rt) {
  if (!link && rt && !testKey) {
    link = scoreLive({ slug: rt.slug, rt, on: (m) => { if (linkOn.frame) linkOn.frame(m); },
      live: () => { if (linkOn.live) linkOn.live(); }, down: () => { if (share) share.down(); } });
  }
  return link;
}
// Leaving the page leaves the game at once, for its other pages; a page
// the browser kept and brings back starts again
window.addEventListener('pagehide', () => {
  checkUnsaved(); // the room page lists it as exported or not
  if (share) share.leave();
  if (link) { link.stop(); link = null; }
});
window.addEventListener('pageshow', (e) => { if (e.persisted) location.reload(); });
// (localStorage qbtdAutoExportMs shortens it for tests/ui_full_reader.js)
// Games don't export by themselves, and moderators forget to: on the last
// question, until the game is exported, a strip says to press Export…
// and MODAQ's Export… button is ringed. on: that is now.
function showEndCue(on) {
  $('endcue').hidden = !on;
  // the ring is room.css's, on MODAQ's own Export… button (which MODAQ
  // marks aria-describedby="Export"), so MODAQ redrawing it keeps it
  document.body.classList.toggle('qbtd-exportnow', on);
}
// The game's live score as it stands: the question is the furthest the
// game has got (meta.reached, or any of its pages is on), not the one on
// the screen, so a moderator going back to fix an earlier question leaves
// the live sheet whole (feedback 12/12: it cut back to that question, its
// bonus shown as not judged yet)
function scoreFrame(meta) {
  const app = tbBridge.appState;
  if (!app) return null;
  const score = app.game.finalScore;
  const names = app.game.teamNames;
  if (!Array.isArray(score) || score.length < 2) return null;
  const n = Math.min(app.game.cycles.length, Math.max(typeof meta.reached === 'number' ? meta.reached : 0,
    watching ? 0 : app.uiState.cycleIndex + 1, ...peerList.filter((x) => !x.ro).map((x) => Number(x.q) || 0)));
  const of = app.game.gameFormat.regulationTossupCount;
  // MODAQ's teams are the game's two, in either order
  const ia = Array.isArray(names) && names[1] === meta.a ? 1 : 0;
  let sh = null;
  let pl = null;
  try {
    const qbj = JSON.parse(toQBJString(app.game, app.game.packet.name ?? app.uiState.packetFilename, meta.round));
    sh = liveRows(qbj, [meta.a, meta.b], n);
    // who buzzed, for the buzzer's scoresheet by player
    try { pl = livePlayers(qbj, [meta.a, meta.b], n); } catch (e) { pl = null; }
  } catch (e) { sh = null; } // the score still goes
  return { round: meta.round, a: meta.a, b: meta.b, sa: score[ia], sb: score[1 - ia], tu: n, of, ...(sh ? { sh } : {}), ...(sh && pl ? { pl } : {}) };
}
let sendScore = () => {};
// A score waiting for this page's copy of the game to be in step with the
// room's (share.js ready): after a load or a rejoin, until the room's
// newer rows are in; after a change, until the room has stamped it. A copy
// behind the others never sends its score (12/12: a laptop that fell
// behind showed 320-310 on the public page while the game stood 350-350).
let scoreOwed = false;
function watchScore(id, meta) {
  openLink(meta.rt);
  let wait = null;
  sendScore = () => {
    clearTimeout(wait);
    wait = null;
    if (!link || meta.fin || testKey || watching) return;
    if (!share || !share.ready()) { scoreOwed = true; return; }
    scoreOwed = false;
    const f = scoreFrame(meta);
    if (f) link.score({ ...f, s: share.stamp() });
  };
  // (re)joined: the score goes again once the page has caught up
  linkOn.live = () => { scoreOwed = true; if (share) share.live(); };
  tbBridge.onScore = (x) => {
    // the score and the question reached, kept with the game for the room
    // page's list of saved games (renderSaved), in the game's a/b order
    if (Array.isArray(x.score) && x.score.length >= 2) {
      const ib = Array.isArray(x.names) && x.names[1] === meta.a ? 1 : 0;
      const sc = [x.score[ib], x.score[1 - ib]];
      if (String(meta.sc) !== String(sc) || meta.at !== x.n || meta.of !== x.of) {
        meta.sc = sc; meta.at = x.n; meta.of = x.of;
        meta.upd = Date.now(); // for the room page: when it last changed
        saveMeta(id, meta);
      }
    }
    if (meta.fin || testKey || watching) return;
    // on the last question (MODAQ's Next reads Export…), and until the
    // game is exported, the reader says to export it
    const app = tbBridge.appState;
    showEndCue(Boolean(app && app.uiState.cycleIndex + 1 >= app.game.playableCycles.length));
    // a change from another page of the game: that page sends the score
    if (!link || tbBridge.remote) return;
    if (!wait) wait = setTimeout(sendScore, LIVE_GATHER_MS);
  };
}

/* ---------- shared games (share.js) ---------- */

let share = null;
let peerList = []; // the game's other pages: [{id, q, w, d}]
let shareKeyNow = null;
const deviceNames = new Map(); // a sealed device name -> its name ('' until opened)
let myBrowser = ''; // this browser's tag on the game (share.js browserTag)
// The TD looking in from the Live Hub (hubpeek.js opens ?watch=1): the
// others see "TD", and a bar switches the page between Read-only (it only
// watches, following one moderator from question to question; Previous and
// Next still work, and pause following until Follow) and Editing
const WATCH = params.get('watch') === '1' && !testKey;
let watching = WATCH;
let following = WATCH;
// whom: one moderator, wherever they go (back to an earlier question
// too): the one the TD picked by pressing their chip, else whoever has been
// on the game the longest (in the order this page saw them come)
let followId = null;
const arrivals = [];
const myName = () => (WATCH ? 'TD' : deviceName(deviceId()));
// this browser's other tab on the game is this person, not someone else
const ANOTHER_TAB = 'You';
const peerName = (p) => (myBrowser && p.v === myBrowser ? ANOTHER_TAB : (p.d && deviceNames.get(p.d)) || '');
// a peer's colour: by its device's name once known, apart from the others
// on the game (this page's own name among them, as the room page counts it)
const peerHue = (p) => {
  const n = peerName(p) === ANOTHER_TAB ? myName() : peerName(p);
  return n ? colorsFor([myName(), ...peerList.map(peerName).filter((x) => x !== ANOTHER_TAB)]).get(n) : peerColor(p.id);
};

// MODAQ's state once its saved game (or the new game's packet) is in
function appReady() {
  return new Promise((resolve) => {
    const look = () => {
      const app = tbBridge.appState;
      if (!app) { setTimeout(look, 100); return; }
      when(() => app.game.isLoaded && app.game.cycles.length > 0, () => resolve(app));
    };
    look();
  });
}

// what a change to the game touches, for the reaction that sends it
const gameTouch = (app) => [app.game.cycles.map((c) => JSON.stringify(c)).join('\n'),
  app.game.packet, app.game.players.map((p) => p.name + '\t' + p.teamName + '\t' + p.isStarter).join('\n'), app.game.gameFormat];

async function startShare(id, meta) {
  const app = await appReady();
  const key = await shareKey(secret, id);
  shareKeyNow = key;
  const device = await sealDevice(key, myName()).catch(() => '');
  myBrowser = await browserTag(deviceId(), id).catch(() => '');
  let seen = {};
  try { seen = JSON.parse(localStorage.getItem(shareSeenKey(store, id))) || {}; } catch (e) { seen = {}; }
  share = shareGame({
    gid: id, key, seen, device, browser: myBrowser, readOnly: () => watching, merge: mergeGameRow,
    onReady: () => { if (scoreOwed && tbBridge.appState) sendScore(); },
    onOwed: () => { scoreOwed = true; },
    send: (obj) => (link ? link.send(obj) : false),
    read: () => gameRows(app, meta),
    apply: (rows) => {
      tbBridge.remote = true;
      try {
        const out = applyRows(app, meta, rows);
        if (out.meta) {
          saveMeta(id, meta);
          if (meta.fin) showEndCue(false);
          setHeader(meta.t, meta.room, meta.round, meta.a + ' vs ' + meta.b);
        }
      } finally { tbBridge.remote = false; }
    },
    here: () => ({ q: app.uiState.cycleIndex + 1, w: Number.isInteger(app.uiState.selectedWordIndex) ? app.uiState.selectedWordIndex : -1 }),
    save: (s) => { try { localStorage.setItem(shareSeenKey(store, id), JSON.stringify(s)); } catch (e) { /* storage full */ } },
    onPeers: (list) => {
      peerList = list;
      for (const p of list) if (!arrivals.includes(p.id)) arrivals.push(p.id);
      for (const p of list) if (!p.ro && tbBridge.noteReached && Number.isInteger(p.q)) tbBridge.noteReached(p.q);
      renderPeers();
      follow();
      // their devices' names, opened once each
      for (const p of list) {
        if (p.d && !deviceNames.has(p.d)) {
          deviceNames.set(p.d, '');
          unsealDevice(key, p.d).then((n) => { deviceNames.set(p.d, n || ''); renderPeers(); });
        }
      }
    },
  });
  linkOn.frame = (m) => share.frame(m);
  reaction(() => gameTouch(app), () => share.check(), { equals: comparer.shallow });
  setInterval(() => share.check(), 1000); // the meta, which MobX doesn't see
  reaction(() => app.uiState.cycleIndex, () => { share.moved(); renderPeers(); });
  reaction(() => app.uiState.selectedWordIndex, () => share.here());
  share.live(); // (again when the socket opens)
  if (WATCH) startWatching(app);
}

// the reader's question: the furthest any other page (not this browser's) is on
function follow() {
  const app = tbBridge.appState;
  showFollow();
  if (!watching || !following || !app) return;
  const who = followed();
  const q = who ? Number(who.q) || 0 : 0;
  if (q >= 1 && q <= app.game.cycles.length && q !== app.uiState.cycleIndex + 1) goToQuestion(app, q);
}
// the moderator being followed: the one picked while they are here, else
// the longest on the game (not this browser's own other tab)
function followed() {
  const others = peerList.filter((p) => peerName(p) !== ANOTHER_TAB);
  const picked = followId && others.find((p) => p.id === followId);
  if (picked) return picked;
  for (const id of arrivals) { const p = others.find((x) => x.id === id); if (p) return p; }
  return others[0] || null;
}
// the bar's Follow button: whom it follows
function showFollow() {
  const btn = $('watchfollow');
  if (!btn || !WATCH) return;
  const who = followed();
  btn.setAttribute('aria-pressed', String(following));
  btn.textContent = following ? (who && peerName(who) ? 'Following ' + peerName(who) : 'Following') : 'Follow';
}
function startWatching(app) {
  const bar = $('watchbar');
  bar.hidden = false;
  const show = showFollow;
  show();
  $('watchfollow').onclick = () => { following = !following; show(); follow(); };
  // Read-only or Editing, back and forth: editing, this page is an ordinary
  // page of the game and stops following (the page doesn't move under the
  // TD's clicks); read-only again, it follows the same moderator again
  const mode = (edit) => {
    // (back to read-only: what the TD changed is kept first, as read-only keeps nothing)
    if (!edit && !watching && share) share.keep();
    watching = !edit;
    following = !edit;
    $('modero').setAttribute('aria-pressed', String(!edit));
    $('modeed').setAttribute('aria-pressed', String(edit));
    $('watchfollow').hidden = edit;
    bar.classList.toggle('editing', edit);
    document.body.classList.toggle('watching', !edit);
    show();
    if (share) share.here(true); // (the room counts an editor, not the TD looking in)
    if (edit) { if (share) share.check(); } else follow();
  };
  $('modero').onclick = () => mode(false);
  $('modeed').onclick = () => mode(true);
  document.body.classList.add('watching');
  // nothing in MODAQ changes the game while watching: only Previous and
  // Next go through (and stop following)
  const modaq = $('modaq');
  const allowed = (t) => {
    const b = t.closest && t.closest('button');
    return b && /^\s*(\u2190\s*)?Previous|Next(\s*\u2192)?\s*$/.test(b.textContent);
  };
  for (const type of ['pointerdown', 'mousedown', 'mouseup', 'click', 'dblclick', 'contextmenu', 'input', 'change']) {
    modaq.addEventListener(type, (e) => {
      if (!watching) return;
      if (allowed(e.target)) { if (type === 'click' && following) { following = false; show(); } return; }
      e.preventDefault(); e.stopPropagation();
    }, true);
  }
  window.addEventListener('keydown', (e) => {
    if (!watching || e.metaKey || e.ctrlKey || e.target.closest && e.target.closest('#watchbar')) return;
    if (['Tab', 'PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
    e.preventDefault(); e.stopImmediatePropagation();
  }, true);
  follow();
}

// The game's other pages, beside the game's name: one dot each, in its
// colour, with the question it is on (ringed when it is this page's, and
// its selected word marked in the tossup); pressing one goes there
function renderPeers() {
  const el = $('peers');
  if (!el) return;
  const app = tbBridge.appState;
  const mine = app ? app.uiState.cycleIndex + 1 : 0;
  el.hidden = !peerList.length;
  el.innerHTML = peerList.map((p) => {
    const q = Number(p.q) || 0;
    const name = peerName(p);
    return `<button type="button" class="peer c${peerHue(p)}${q === mine ? ' here' : ''}" data-q="${q}" data-id="${esc(p.id)}" title="${q ? 'On question ' + q : 'Joining'}"><span class="dot" aria-hidden="true"></span>${
      name ? `<span class="pname">${esc(name)}</span>${q ? ' \u00b7 ' : ''}` : ''}${q ? 'Q' + q : ''}</button>`;
  }).join('');
  let css = $('peerwords');
  if (!css) { css = document.createElement('style'); css.id = 'peerwords'; document.head.appendChild(css); }
  css.textContent = peerList.filter((p) => Number(p.q) === mine && Number.isInteger(p.w) && p.w >= 0)
    .map((p) => `#modaq span[data-index="${p.w}"] { box-shadow: inset 0 -3px 0 var(--peer${peerHue(p)}); }`).join('\n');
}
// Pressing another page's chip takes this page to its question, and shows
// the way: (TRIAL ?jump=) a, a dot in its colour flies from the chip to the
// word it has selected (else the question's number); b, the question
// slides in from the side it lies; c, the question number runs through to
// it. Each ends with a pulse on that word or number. Without motion
// (prefers-reduced-motion), it goes there and the spot is ringed.
const JUMP = params.get('jump') || 'a';
const calm = () => window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const goToQuestion = (app, q) => runInAction(() => app.uiState.setCycleIndex(q - 1));
// where on the page a page is: its selected word on its question, else the question's number
function spotOf(p, q) {
  const w = Number(p.w);
  const word = Number.isInteger(w) && w >= 0 && document.querySelector(`#modaq span[data-index="${w}"]`);
  if (word) return word;
  return [...document.querySelectorAll('#modaq label')].find((x) => /^Question #\d+$/.test(x.textContent.trim())) || null;
}
function ring(el, color, { still = false } = {}) {
  if (!el) return;
  const r = el.getBoundingClientRect();
  const pad = 4;
  for (const [i, delay] of (still ? [[0, 0]] : [[0, 0], [1, 180]])) {
    const o = document.createElement('div');
    o.className = 'jumpring';
    Object.assign(o.style, { left: r.left - pad + 'px', top: r.top - pad + 'px', width: r.width + pad * 2 + 'px', height: r.height + pad * 2 + 'px', borderColor: color });
    document.body.appendChild(o);
    const a = still
      ? o.animate([{ opacity: 1 }, { opacity: 1, offset: 0.7 }, { opacity: 0 }], { duration: 1400 })
      : o.animate([{ opacity: 0.9, transform: 'scale(1)' }, { opacity: 0, transform: `scale(${i ? 1.9 : 1.5})` }], { duration: 650, delay, easing: 'cubic-bezier(.2,.7,.3,1)', fill: 'backwards' });
    a.onfinish = () => o.remove();
  }
}
async function intoView(el) {
  if (!el) return;
  const r = el.getBoundingClientRect();
  if (r.top >= 60 && r.bottom <= innerHeight - 20) return;
  el.scrollIntoView({ block: 'center', behavior: calm() ? 'auto' : 'smooth' });
  await wait(calm() ? 0 : 350);
}
let jumping = false;
$('peers').onclick = async (e) => {
  const b = e.target.closest('[data-q]');
  const app = tbBridge.appState;
  const q = b && Number(b.dataset.q);
  if (!app || !q || q > app.game.cycles.length || jumping) return;
  const p = peerList.find((x) => x.id === b.dataset.id) || { q, w: -1 };
  const color = getComputedStyle(b).getPropertyValue('--pc').trim() || 'currentColor';
  const from = app.uiState.cycleIndex + 1;
  // watching, a chip pressed is whom to follow from now on
  if (watching && p.id) { followId = p.id; following = true; showFollow(); }
  jumping = true;
  try {
    if (calm()) {
      goToQuestion(app, q);
      await frame();
      const spot = spotOf(p, q);
      await intoView(spot);
      ring(spot, color, { still: true });
      return;
    }
    if (JUMP === 'c' && q !== from) {
      // the number runs through to it: quickly, a few steps at most
      const steps = Math.abs(q - from);
      const each = Math.max(1, Math.ceil(steps / 10));
      for (let n = from; n !== q;) {
        n = q > from ? Math.min(q, n + each) : Math.max(q, n - each);
        goToQuestion(app, n);
        await wait(Math.max(30, Math.min(70, 420 / Math.ceil(steps / each))));
      }
    } else goToQuestion(app, q);
    await frame();
    if (JUMP === 'b' && q !== from) {
      const box = document.querySelector('#modaq [class*="questionViewerContainer"]');
      if (box) await box.animate([{ transform: `translateX(${q > from ? 56 : -56}px)`, opacity: 0.15 }, { transform: 'none', opacity: 1 }],
        { duration: 280, easing: 'cubic-bezier(.2,.7,.3,1)' }).finished.catch(() => {});
    }
    const spot = spotOf(p, q);
    await intoView(spot);
    if (JUMP === 'a' && spot) {
      // a dot in its colour, from the chip's own dot to the spot (the chips
      // are drawn again on moving, so the chip is found again here; one
      // scrolled out of view sends it from the top of the screen)
      const chip = document.querySelector(`#peers [data-id="${CSS.escape(b.dataset.id)}"] .dot`) || b.querySelector('.dot') || b;
      const cr = chip.getBoundingClientRect();
      const f = cr.width ? { left: cr.left, width: cr.width, top: Math.max(cr.top, -cr.height / 2), height: cr.height } : { left: innerWidth / 2, width: 0, top: 0, height: 0 };
      const t = spot.getBoundingClientRect();
      const d = document.createElement('div');
      d.className = 'jumpdot';
      d.style.background = color;
      d.style.left = f.left + f.width / 2 - 7 + 'px';
      d.style.top = f.top + f.height / 2 - 7 + 'px';
      document.body.appendChild(d);
      const dx = t.left + t.width / 2 - (f.left + f.width / 2), dy = t.top + t.height / 2 - (f.top + f.height / 2);
      await d.animate([{ transform: 'translate(0,0) scale(1)' }, { transform: `translate(${dx * 0.55}px, ${dy * 0.55 - 40}px) scale(1.25)`, offset: 0.55 },
        { transform: `translate(${dx}px, ${dy}px) scale(.6)`, opacity: 0.9 }], { duration: 520, easing: 'cubic-bezier(.45,.05,.35,1)' }).finished.catch(() => {});
      d.remove();
    }
    ring(spot, color);
  } finally { jumping = false; }
};

// A game this device doesn't have, from the room: { meta, store } once its
// rows are in, or null (no live room, not this room's game, no answer).
// Joining leaves the socket open for the game's own sharing.
// the question after the last one with anything marked (a buzz or a bonus), from a game's rows
function lastMarked(rows) {
  let last = 0;
  for (const r of rows) {
    const mm = /^c(\d+)$/.exec(r.k);
    if (!mm || !r.text) continue;
    try { const c = JSON.parse(r.text); if (c.correctBuzz || (c.wrongBuzzes && c.wrongBuzzes.length) || c.bonusAnswer) last = Math.max(last, Number(mm[1]) + 1); } catch (e) { /* skip */ }
  }
  return last;
}
async function fetchShared(id) {
  if (!state || !state.rt) return null;
  const key = await shareKey(secret, id);
  const device = await sealDevice(key, myName()).catch(() => '');
  const v = await browserTag(deviceId(), id).catch(() => '');
  openLink(state.rt);
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (done) return; done = true; clearTimeout(give); linkOn.frame = null; linkOn.live = null; resolve(v); };
    const give = setTimeout(() => finish(null), 15000);
    linkOn.live = () => link.send({ t: 'g.join', g: id, p: pageId, ...(device ? { d: device } : {}), ...(v ? { v } : {}), since: 0, q: 0, w: -1 });
    linkOn.frame = async (m) => {
      if (m.t === 'g.no' && m.g === id) { finish(null); return; }
      if (m.t !== 'g.doc' || m.g !== id) return;
      const rows = await Promise.all((m.rows || []).map(async (r) => ({ k: r.k, text: await unseal(key, r.k, r.v) })));
      // how far the game has got: its other pages (not the TD looking in),
      // the room's last score (tu), its last question with anything marked;
      // it opens where the others are, else (taking it over) that far
      const others = (m.peers || []).filter((x) => !x.ro).map((x) => Number(x.q) || 0).filter((x) => x > 0);
      const reached = Math.max(1, Number(m.tu) || 0, lastMarked(rows), ...others);
      const q = others.length ? Math.max(...others) : reached;
      const got = storeFromRows(rows.filter((r) => r.text !== null), q);
      finish(got && { ...got, q, reached });
    };
    linkOn.live();
  });
}

// A moderator's first look at a room page that can share games: what
// pressing a name and a second laptop do, in two short clips shown one at
// a time, once a browser (localStorage qbtdShareIntro). The clips load
// only then.
const INTRO_KEY = 'qbtdShareIntro';
function shareIntro() {
  if (!state || !state.rt || testKey) return;
  // (?intro=1 shows it again, seen or not)
  try { if (localStorage.getItem(INTRO_KEY) && params.get('intro') !== '1') return; } catch (e) { return; }
  const box = $('shareintro');
  for (const v of box.querySelectorAll('video[data-src]')) v.src = v.dataset.src;
  // one clip at a time, each from its start
  const figs = [...box.querySelectorAll('figure[data-step]')];
  const go = (n) => {
    figs.forEach((f, i) => {
      f.hidden = i !== n;
      const v = f.querySelector('video');
      if (i === n) { v.currentTime = 0; v.play().catch(() => {}); } else v.pause();
    });
    box.querySelectorAll('.introdots i').forEach((d, i) => d.classList.toggle('on', i === n));
    $('shareintroback').hidden = n === 0;
    $('shareintronext').hidden = n === figs.length - 1;
    $('shareintrook').hidden = n !== figs.length - 1;
    ($('shareintrook').hidden ? $('shareintronext') : $('shareintrook')).focus({ preventScroll: true });
  };
  $('shareintronext').onclick = () => go(1);
  $('shareintroback').onclick = () => go(0);
  box.hidden = false;
  go(0);
  const close = () => {
    box.hidden = true;
    for (const v of box.querySelectorAll('video')) v.pause();
    try { localStorage.setItem(INTRO_KEY, '1'); } catch (e) { /* private: shown again next time */ }
    document.removeEventListener('keydown', onKey);
  };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  $('shareintrook').onclick = close;
  box.onclick = (e) => { if (e.target === box) close(); };
  document.addEventListener('keydown', onKey);
}

// The room's games kept in its live room, for the saved games list:
// [{id, teams, score, at, of, final, eds, upId}], [] without a live room.
let sharedGames = [];
function listShared() {
  if (!state || !state.rt || testKey) return;
  openLink(state.rt);
  linkOn.frame = async (m) => {
    if (m.t !== 'g.games') return;
    const out = [];
    for (const x of m.games || []) {
      try {
        const text = await unseal(await shareKey(secret, x.g), 'm', x.v);
        const meta = text && JSON.parse(text);
        if (!meta || !meta.a || !Number.isInteger(meta.round)) continue;
        const sc = x.sc && x.sc.round === meta.round ? x.sc : null;
        const ia = sc && sc.a === meta.a ? 0 : 1;
        const key = await shareKey(secret, x.g);
        // this browser's own tabs read as that; the others by their names
        const mine = await browserTag(deviceId(), x.g).catch(() => '');
        const who = (await Promise.all((x.who || []).map((w) => (w && mine && w.v === mine ? ANOTHER_TAB
          : w && w.d ? unsealDevice(key, w.d) : null)))).filter(Boolean);
        out.push({ id: x.g, round: meta.round, teams: [meta.a, meta.b], eds: x.eds || 0, who, updated: x.up || null, final: meta.fin === true, upId: meta.upId || null,
          clean: typeof meta.clean === 'boolean' ? meta.clean : null,
          score: sc ? (ia === 0 ? [sc.sa, sc.sb] : [sc.sb, sc.sa]) : null, at: sc ? sc.tu : null, of: sc ? sc.of : null, started: meta.started });
      } catch (e) { /* not this room's key */ }
    }
    sharedGames = out;
    renderRounds();
  };
  const ask = () => { if (link) link.send({ t: 'g.list' }); };
  linkOn.live = ask;
  ask();
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && !gid) ask(); });
  // asked again now and then while shown: who is in a game changes without
  // anything happening in the room (a laptop's lid shut, a tab gone quiet)
  setInterval(() => { if (document.visibilityState === 'visible' && !gid) ask(); }, LIST_EVERY_MS);
}
const LIST_EVERY_MS = 20000;

/* ---------- schedule defaults (bare-link path) ---------- */

// Tiebreaker pool in the side panel: every question, and who has already
// heard it — the mod checks with the TD which one to read, and this shows
// at a glance which are burned for which teams. During a game the pool is
// under MODAQ's Actions -> Add questions, which puts the picked question at
// the reader's place or at the end of the packet.
function renderTbPanel() {
  const rows = tbPanelRows(tbPool);
  if (!rows.length) return;
  $('tbpanel').hidden = false;
  $('tbbase').textContent =
    'During a game, you can add these from Actions → Add questions, either in place of a thrown-out question or at the end of the packet.';
  $('tbrows').innerHTML = rows.map((r) => `
    <tr>
      <td class="roundcell">${esc(r.id)}</td>
      <td class="muted">${esc(r.kind)}</td>
      <td>${r.heard.length
        ? r.heard.map((u) => `<span class="bad">heard</span> ${esc((u.teams || []).join(' & '))}
            <span class="muted">(R${esc(String(u.round))}, ${esc(u.room || '')})</span>`).join('<br>')
        : '<span class="ok">unused</span>'}</td>
    </tr>`).join('');
}

// This room's schedule in the side panel: one row per round, round
// number leading, current round highlighted.
// With brackets, the rows split under a heading per phase and bracket
// ("Prelims · Pool A"), and playoff slots read "Pool A 1st" until filled.
function renderSchedPanel() {
  if (!sched || schedRoom === null) return;
  const rows = roomRounds(sched, schedRoom);
  if (!rows.length) return;
  $('schedpanel').hidden = false;
  const row = (r) => `
    <tr${r.round === nowRound() ? ' class="now"' : ' class="muted"'}>
      <td class="roundcell">${isTbRound(r.round) ? 'T' + (r.round - 900) : r.round}</td>
      <td class="name">${schedBrackets
        ? `${esc(slotLabel(r.a) || '—')} v ${esc(slotLabel(r.b) || '—')}`
        : `${esc(slotText(r.a) || '—')} v ${esc(slotText(r.b) || '—')}`}</td>
    </tr>`;
  if (!schedBrackets) { $('schedrows').innerHTML = rows.map(row).join(''); return; }
  let last = null;
  $('schedrows').innerHTML = rows.map((r) => {
    const ph = sched.phases.find((p) => p.rounds.some((x) => x.round === r.round));
    const g = ph.rounds.find((x) => x.round === r.round).games.find((x) => x.room === schedRoom);
    const b = schedBrackets.find((x) => x.key === (g && g.bracket));
    const key = (ph.name || '') + '|' + (b ? b.key : '');
    const head = key === last ? '' : `<tr class="bhrow"><td colspan="2">${b ? `<i class="lane-${Number(b.color) || 0}"></i>` : ''}${
      esc([ph.name, b && b.name].filter(Boolean).join(' \u00b7 '))}</td></tr>`;
    last = key;
    return head + row(r);
  }).join('');
}

// The bracket this room's game in round n belongs to, or null.
function bracketAt(n) {
  if (!schedBrackets || !sched || schedRoom === null) return null;
  for (const ph of sched.phases) for (const r of ph.rounds) {
    if (r.round !== n) continue;
    const g = r.games.find((x) => x.room === schedRoom);
    return (g && schedBrackets.find((x) => x.key === g.bracket)) || null;
  }
  return null;
}

// The scheduled matchup for the selected round, locked in: the teams show
// as the matchup rather than as two dropdowns, and changing them takes a
// click (Change teams) and a warning at Start. It locks in again whenever
// the round changes. Rooms the schedule has nothing for keep the pickers,
// and a moderator's pick there is never clobbered.
// A bye room: the teams the schedule has on a bye in the selected round.
// Two of them are the matchup, as a room's scheduled game is; any other
// number fills the pickers, for the reader to settle.
function byeTeamsAt(round) {
  for (const ph of (sched && sched.phases) || []) {
    for (const r of ph.rounds || []) {
      if (r.round === round) return (r.byes || []).map((x) => x && x.team).filter(Boolean);
    }
  }
  return [];
}

function applySchedDefault() {
  schedGame = null;
  byeGame = false;
  const known = (n) => teams && teams.some((t) => t.name === n);
  if (sched && schedRoom !== null && teams && !$('teamrow').hidden) {
    const g = gameForRoom(sched, schedRoom, selectedRound);
    if (g && known(g.a) && known(g.b)) schedGame = { a: g.a, b: g.b };
  } else if (sched && testKey === 'bye' && teams && !$('teamrow').hidden) {
    const on = byeTeamsAt(selectedRound).filter(known);
    // the last round's bye teams don't stay picked in a round without them
    // (a reader's own pick does)
    if (byePicked && $('teama').value === byePicked.a && $('teamb').value === byePicked.b) {
      $('teama').value = ''; $('teamb').value = '';
    }
    byePicked = null;
    if (on.length === 2) { schedGame = { a: on[0], b: on[1] }; byeGame = true; byePicked = { ...schedGame }; }
    else if (on.length) {
      $('teama').value = on[0]; if (on[1]) $('teamb').value = on[1];
      byePicked = { a: $('teama').value, b: $('teamb').value };
    }
    const list = on.length < 2 ? on.join('') : on.slice(0, -1).join(', ') + ' and ' + on[on.length - 1];
    // a schedule with no byes at all says nothing about them
    const anyByes = (sched.phases || []).some((ph) => (ph.rounds || []).some((r) => (r.byes || []).length));
    $('byelist').textContent = !on.length ? (anyByes ? `No team is on a bye in round ${selectedRound}.` : '')
      : on.length === 1 ? `${list} is on a bye in round ${selectedRound}.`
      : on.length > 2 ? `On a bye in round ${selectedRound}: ${list}.` : '';
    $('byelist').hidden = on.length === 2 || !$('byelist').textContent;
  }
  if (schedGame) {
    $('teama').value = schedGame.a;
    $('teamb').value = schedGame.b;
  }
  locked = !!schedGame;
  renderTeamPick();
}

// The rounds before `round` the schedule has this room playing a game in
// that nothing says it played: no upload, no Start pressed on any device,
// no game on this one. [{ round, a, b }]
function unplayedBefore(round) {
  if (!sched || schedRoom === null || testKey) return [];
  const done = new Set([
    ...(state.uploads || []).filter((u) => !u.error).map((u) => u.round),
    ...(state.started_rounds || []),
    ...deviceMetas().map((m) => m.round),
  ]);
  const out = [];
  for (let r = 1; r < round; r++) {
    const g = gameForRoom(sched, schedRoom, r);
    if (g && !done.has(r)) out.push({ round: r, ...g });
  }
  return out;
}
const hasPacket = (n) => (state.packets || []).some((p) => p.number === n);
// the round this room's schedule has these two teams in, other than `round`
function roundOfTeams(a, b, round) {
  if (!sched || schedRoom === null || testKey) return null;
  const key = [a, b].sort().join('\n');
  // the round picked is theirs too (a rematch in the same room): nothing to say
  const here = gameForRoom(sched, schedRoom, round);
  if (here && [here.a, here.b].sort().join('\n') === key) return null;
  for (const { round: r } of roomRounds(sched, schedRoom)) {
    const g = gameForRoom(sched, schedRoom, r);
    if (r !== round && g && [g.a, g.b].sort().join('\n') === key) return r;
  }
  return null;
}
function goToRound(n) {
  selectedRound = n;
  startingNew = false;
  renderRounds();
  applySchedDefault();
}

// Above the teams: earlier rounds of this room's schedule not played yet
function renderRoundWarn() {
  const el = $('roundwarn');
  const left = isTbRound(selectedRound) ? [] : unplayedBefore(selectedRound);
  el.hidden = !left.length;
  if (!left.length) return;
  const first = left[0];
  el.innerHTML = `<span>${left.length === 1
    ? esc(`Round ${first.round} hasn't been played in this room yet: ${first.a} vs ${first.b}.`)
    : esc(`Rounds ${andList(left.map((x) => String(x.round)))} haven't been played in this room yet.`)}</span>
    ${hasPacket(first.round) ? `<button class="linkbtn" data-goround="${first.round}">Go to round ${first.round}</button>` : ''}`;
  const go = el.querySelector('[data-goround]');
  if (go) go.onclick = () => goToRound(first.round);
}

// The selected round's saved games, each with Continue: this device's
// (newest first), then the room's upload unless a game here is that upload
// unchanged (read_core savedGames). While there are any they stand in for
// the team pick; Start a new game brings it back, Back returns. While a
// laptop (or another tab) has one of the round's unfinished games open,
// that is the round's game, first: no Start a new game, and no other
// unfinished copy (an upload partway, a game left on this laptop) to go on
// with, so a room never has two games of a round at once (12/12: two copies
// sent the public page two scores). Finished games stay (reopened, they are
// corrections, not live). The room page's list follows along, so the
// choice comes back once they leave.
let startingNew = false;
const BUSY_GRACE_MS = 45000;
function renderSaved() {
  const all = savedGames(deviceMetas(), state.games, selectedRound, { uploads: !testKey, shared: sharedGames });
  // (or another laptop's, changed within BUSY_GRACE_MS: that laptop may be
  // reconnecting; this laptop's own the moderator has just left, by choice)
  const open = (r) => !r.final && (r.eds > 0 || (r.src === 'shared' && r.updated && Date.now() - r.updated < BUSY_GRACE_MS));
  const busy = all.some(open);
  const rows = busy ? [...all.filter(open), ...all.filter((r) => r.final)] : all;
  if (busy) startingNew = false;
  const show = rows.length > 0 && !startingNew;
  $('savedgames').hidden = !show;
  $('starters').hidden = show;
  $('start').hidden = show;
  $('backsaved').hidden = !(rows.length && startingNew);
  if (show) {
    $('teampickers').hidden = true;
    $('changeteams').hidden = true;
    $('useschedteams').hidden = true;
  }
  if (!show) { $('savedgames').innerHTML = ''; return; }
  // the score in the matchup's order when it is these two teams; any
  // other game says whose score it is
  const shown = locked && schedGame ? [schedGame.a, schedGame.b] : null;
  const scoreHtml = (r) => {
    // no score kept (another laptop's game nobody has open, an older game): its teams
    if (!r.score) return `${esc(r.teams[0])} <span class="muted">vs</span> ${esc(r.teams[1])}`;
    const same = shown && [...r.teams].sort().join('\n') === [...shown].sort().join('\n');
    const [x, y] = same && r.teams[0] !== shown[0] ? [r.score[1], r.score[0]] : r.score;
    const pts = `<b>${esc(String(x))}</b> <span class="muted">\u2013</span> <b>${esc(String(y))}</b>`;
    return same ? pts : `${esc(r.teams[0])} ${pts} ${esc(r.teams[1])}`;
  };
  const many = rows.filter((r) => r.src === 'device').length > 1;
  const time = (t) => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  // beside Continue, under whether it is exported: who has the game open
  // now, else when it last changed
  // (one line a person, with a dot in the colour their chip has in the game)
  const me = deviceName(deviceId());
  const whoHtml = (r) => (r.eds
    ? (r.who && r.who.length ? r.who : ['Another laptop']).map((n, i, all) => {
      const named = all.map((x) => (x === ANOTHER_TAB ? me : x));
      return `<span class="person"><span class="livedot c${colorsFor(named).get(n === ANOTHER_TAB ? me : n)}" aria-hidden="true"></span>${esc(n)}</span>`;
    }).join('')
    : r.updated ? `<span class="muted">Updated ${esc(time(r.updated))}</span>` : '');
  $('savedgames').innerHTML = `<div class="saved">${rows.map((r, i) => `<div class="srow">
      <span class="src">${r.src === 'device' ? 'This laptop' : r.src === 'shared' ? 'Another laptop' : 'Uploaded'}${many && r.src === 'device' ? ` <span class="muted">\u00b7 started ${esc(time(r.started))}</span>` : ''}</span>
      <span class="sc">${scoreHtml(r)}</span>
      <span class="muted">${r.final ? 'Final' : r.at ? `Question ${r.at}${r.of ? ' of ' + r.of : ''}` : ''}</span>
      <span class="state">${r.src === 'device' || (r.src === 'shared' && typeof r.clean === 'boolean') ? `<span class="${r.clean ? 'muted' : 'notout'}">${r.clean ? 'Exported' : 'Not exported'}</span>` : ''}${
        whoHtml(r) ? `<span class="who">${whoHtml(r)}</span>` : ''}</span>
      <span class="go"><button class="${i ? '' : 'primary'}" data-cont="${i}">Continue</button></span></div>`).join('')}</div>
    ${busy ? '' : '<div class="row"><button class="linkbtn" id="startnew">Start a new game</button></div>'}`;
  $('savedgames').querySelectorAll('[data-cont]').forEach((b) => {
    b.onclick = () => continueGame(rows[Number(b.dataset.cont)], b);
  });
  if (!busy) $('startnew').onclick = () => { startingNew = true; applySchedDefault(); };
}
$('backsaved').onclick = () => { startingNew = false; applySchedDefault(); };

// Continue: this device's game opens by its game link; the room's upload
// is put on this device first, the way the hub's Edit in MODAQ does (its
// game half is MODAQ's saved state), under a new game id. A finished
// upload opens as a correction (nothing live, export when changed); one
// uploaded partway goes on live from where it got.
async function continueGame(r, btn) {
  if (r.src === 'device' || r.src === 'shared') { location.href = gameLink(r.id); return; }
  btn.disabled = true;
  try {
    say('Loading the game\u2026');
    const root = await pub(tq(`/b/${secret}/game?id=${r.id}`));
    const saved = root && root.game;
    const storeText = saved && typeof saved === 'object' ? JSON.stringify(saved) : '';
    if (!storeIntact(storeText)) throw new Error('this upload has no MODAQ game in it');
    const gid = 'up' + Date.now().toString(36);
    const tb = tbResume(root);
    const info = (state.packets || []).find((p) => p.number === selectedRound);
    localStorage.setItem(gameKey(store, gid), storeText);
    localStorage.setItem(metaKey(store, gid), JSON.stringify({
      a: r.teams[0], b: r.teams[1], round: selectedRound, ...(info ? { packet: info.packet_name } : {}),
      t: state.tournament, room: state.room, started: Date.now(),
      ...(r.final ? { fin: true } : state.rt && !testKey ? { rt: state.rt } : {}),
      ...(r.at ? { reached: r.at, at: r.at } : {}), ...(r.of ? { of: r.of } : {}), ...(r.score ? { sc: r.score } : {}),
      ...(tb ? { tb, tbLogged: true } : {}),
      // the upload it came from, unchanged until a mark is made
      upId: r.id, clean: true, fromUp: true,
    }));
    location.href = gameLink(gid);
  } catch (e) { say(e.message, true); btn.disabled = false; }
}

function renderTeamPick() {
  renderRoundWarn();
  $('schedmatch').hidden = !locked;
  $('teampickers').hidden = locked;
  $('changeteams').hidden = !locked;
  $('useschedteams').hidden = locked || !schedGame;
  if (schedGame) {
    const br = bracketAt(selectedRound);
    $('schedfrom').innerHTML = byeGame ? esc(`On a bye in round ${selectedRound}`) : br
      ? `From the schedule \u00b7 <i class="lane-${Number(br.color) || 0}"></i>${esc(br.name)} \u00b7 ${roundLabel(selectedRound)} in ${esc(state.room)}`
      : esc(`From the schedule \u00b7 ${roundLabel(selectedRound)} in ${state.room}`);
    $('mteama').textContent = schedGame.a;
    $('mteamb').textContent = schedGame.b;
    // long names: smaller, and each team keeps to its own lines (room.css)
    $('mteama').parentElement.classList.toggle('long', (schedGame.a + schedGame.b).length > 44);
  }
  renderStarters();
  renderSaved();
}

// Starters for the two picked teams: every player, the roster's first
// four ticked (MODAQ's own default), and the moderator ticks as many or as
// few as are actually playing — at least one a team, checked at Start.
// Players are dragged by their grip (or moved with Alt+↑/↓) into seating
// order, which is the order MODAQ lists them in. A team's column is
// dragged onto the other's (or its grip pressed) to swap sides: the left
// column is the left team in MODAQ.
function renderStarters() {
  buzzerTeams($('teama').value, $('teamb').value); // the buzzer card names its two sounds for them
  const names = [$('teama').value, $('teamb').value].filter((n, i, all) => n && all.indexOf(n) === i);
  const picked = names.map((n) => teams.find((t) => t.name === n)).filter(Boolean);
  for (const t of picked) {
    if (!starterSel.has(t.name)) {
      starterSel.set(t.name, new Set(t.players.filter((pl) => pl.isStarter).map((pl) => pl.name)));
    }
    if (!orderSel.has(t.name)) orderSel.set(t.name, t.players.map((pl) => pl.name));
  }
  $('starters').innerHTML = picked.length ? `
    <div class="lineups">${picked.map((t) => {
      const on = starterSel.get(t.name);
      return `<div class="lineup" draggable="true" data-side="${esc(t.name)}">
        <h4><span class="lname"><button type="button" class="grip tgrip" data-swap="1" title="Drag to the other side, or press to swap sides"
          aria-label="Swap sides">\u22EE\u22EE</button>${esc(t.name)}</span><span class="count${on.size ? '' : ' none'}">${on.size} starting</span></h4>
        <div class="plist" data-team="${esc(t.name)}">${orderSel.get(t.name).map((name) => `<div class="prow" draggable="true"
          data-name="${esc(name)}"><span class="grip" title="Drag to reorder" aria-hidden="true">\u22EE\u22EE</span><button type="button"
          class="p${on.has(name) ? ' on' : ''}" data-team="${esc(t.name)}" data-player="${esc(name)}" aria-pressed="${on.has(name)}"><span class="box">${
          on.has(name) ? '\u2713' : ''}</span>${esc(name)}${on.has(name) ? '' : '<span class="bench">bench</span>'}</button></div>`).join('')}</div>
      </div>`;
    }).join('')}</div>` : '';
}

// Dragging moves the row itself while the pointer is over its team's
// list; the new order is read back from the rows on drop. Alt+↑/↓ on a
// player does the same from the keyboard.
function wireReorder(box) {
  let dragged = null;
  let side = null; // a team's column being dragged
  const finish = () => {
    if (side) {
      const target = box.querySelector('.lineup.target');
      side = null;
      if (target) swapSides(); else renderStarters();
      return;
    }
    if (!dragged) return;
    const list = dragged.parentNode;
    orderSel.set(list.dataset.team, [...list.children].map((r) => r.dataset.name));
    dragged = null;
    renderStarters();
  };
  box.ondragstart = (e) => {
    dragged = e.target.closest && e.target.closest('.prow');
    if (!dragged) {
      side = e.target.closest && e.target.closest('.lineup');
      if (!side) return;
      side.classList.add('lift');
      e.dataTransfer.effectAllowed = 'move';
      try { e.dataTransfer.setData('text/plain', side.dataset.side); } catch (err) { /* older browsers */ }
      return;
    }
    dragged.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
    try { e.dataTransfer.setData('text/plain', dragged.dataset.name); } catch (err) { /* older browsers */ }
  };
  box.ondragover = (e) => {
    if (side && e.target.closest) {
      const over = e.target.closest('.lineup');
      box.querySelectorAll('.lineup.target').forEach((x) => { if (x !== over) x.classList.remove('target'); });
      if (!over || over === side) return;
      e.preventDefault();
      over.classList.add('target');
      return;
    }
    if (!dragged || !e.target.closest) return;
    const list = e.target.closest('.plist');
    if (list !== dragged.parentNode) return;
    e.preventDefault();
    const over = e.target.closest('.prow');
    if (!over || over === dragged) return;
    const r = over.getBoundingClientRect();
    list.insertBefore(dragged, e.clientY > r.top + r.height / 2 ? over.nextSibling : over);
  };
  box.ondrop = (e) => { e.preventDefault(); finish(); };
  box.ondragend = finish;
  box.onkeydown = (e) => {
    if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
    const btn = e.target.closest && e.target.closest('[data-player]');
    if (!btn) return;
    e.preventDefault();
    const names = orderSel.get(btn.dataset.team);
    const i = names.indexOf(btn.dataset.player);
    const j = i + (e.key === 'ArrowUp' ? -1 : 1);
    if (j < 0 || j >= names.length) return;
    [names[i], names[j]] = [names[j], names[i]];
    renderStarters();
    const again = [...box.querySelectorAll('[data-player]')].find((x) =>
      x.dataset.team === btn.dataset.team && x.dataset.player === btn.dataset.player);
    if (again) again.focus();
  };
}

// The other team on the left. The scheduled matchup turns with it, so
// Start doesn't read the swap as a change of teams.
function swapSides() {
  const a = $('teama').value;
  $('teama').value = $('teamb').value;
  $('teamb').value = a;
  if (schedGame) schedGame = { a: schedGame.b, b: schedGame.a };
  renderTeamPick();
}

/* ---------- round + team picker (bare-link path) ---------- */

let selectedRound = 0;
// Where this room is in the day: a tiebreaker it has yet to play comes
// before the round the hub has open.
function nowRound() {
  const dec = (state.packets || []).find((p) => p.tb && !p.done);
  return dec ? dec.number : state.current_round;
}

function deviceMetas() {
  return gameMetas(Object.keys(localStorage), (k) => localStorage.getItem(k), store)
    .filter((m) => storeIntact(localStorage.getItem(gameKey(store, m.id))));
}

// One small button per round (dot = the live round the TD set, outlined =
// selected, ✓ its game is in, a ring its game was played partway); a round
// with no packet is shown but can't be picked, unless this device has a
// game of it. A round's saved games are under the matchup (renderSaved).
function renderRounds() {
  // a tiebreaker's place is after the round it follows, T1 before T2
  const place = (n) => { const p = (state.packets || []).find((x) => x.number === n); return p && p.tb ? (p.after || 0) + p.tb / 100 : isTbRound(n) ? 899 + n / 1000 : n; };
  const metas = deviceMetas();
  const rows = roundRows(state.packets || [], metas, nowRound()).sort((x, y) => place(x.number) - place(y.number));
  const roomGames = testKey ? [] : state.games;
  $('roundrows').innerHTML = `<div class="rounds">${rows.map((r) => {
    const mark = roundMark([...metas, ...sharedGames], roomGames, r.number);
    // a round whose packet is gone stays grey, but its game here can still be continued
    return r.packet || r.game
      ? `<a href="#" class="rnd${r.live ? ' live' : ''}${r.number === selectedRound ? ' sel' : ''}${r.packet ? '' : ' off'}${mark ? ' ' + mark : ''}"
        data-round="${r.number}" title="${!r.packet ? `No packet for round ${r.number}` : r.live ? 'The live round' : roundLabel(r.number)}">${isTbRound(r.number) ? 'T' + (r.number - 900) : r.number}</a>`
      : `<span class="rnd off" title="No packet for round ${r.number}">${r.number}</span>`;
  }).join('')}</div>`;
  renderSaved();
  const sel = rows.find((r) => r.number === selectedRound);
  // a packet read as a half (a tiebreaker's, or a round's) says which
  const info = (state.packets || []).find((p) => p.number === selectedRound);
  const half = info && info.part === 'first' ? ' \u00b7 first half' : info && info.part === 'second' ? ' \u00b7 second half' : '';
  $('packetname').textContent = sel && sel.packet ? 'Packet: ' + sel.packet + half : '';
}

function showTeams() {
  const options = teams.map((t) => `<option>${esc(t.name)}</option>`).join('');
  $('teamrow').hidden = false;
  // team fields start empty
  $('teama').innerHTML = '<option value=""></option>' + options;
  $('teamb').innerHTML = '<option value=""></option>' + options;
  $('teama').onchange = renderStarters;
  $('teamb').onchange = renderStarters;
  $('changeteams').onclick = () => { locked = false; renderTeamPick(); };
  $('useschedteams').onclick = () => { applySchedDefault(); };
  $('starters').onclick = (e) => {
    if (e.target.closest('[data-swap]')) { swapSides(); return; }
    const btn = e.target.closest('[data-player]');
    if (!btn) return;
    const on = starterSel.get(btn.dataset.team);
    if (on.has(btn.dataset.player)) on.delete(btn.dataset.player);
    else on.add(btn.dataset.player);
    renderStarters();
  };
  wireReorder($('starters'));
  renderTeamPick();
  $('start').onclick = async () => {
    const a = $('teama').value, b = $('teamb').value;
    const round = selectedRound;
    const info = (state.packets || []).find((p) => p.number === round);
    try { pickTeams(teams, a, b); } catch (e) { say(e.message, true); return; }
    if (!info) { say('no packet for round ' + round, true); return; }
    // Another round's teams, or a round of this room's schedule not played
    // yet: say so, with the way to that round
    // (a decider follows the rounds: nothing earlier waits on it)
    const other = isTbRound(round) ? null : roundOfTeams(a, b, round);
    const left = isTbRound(round) ? [] : unplayedBefore(round);
    const back = other || (left.length ? left[0].round : null);
    let asked = false;
    if (back) {
      const lines = other ? [`${a} vs ${b} play round ${other} in this room, not round ${round}.`] : [];
      if (left.length) {
        lines.push(left.length === 1 ? `Round ${left[0].round} hasn't been played in this room yet.`
          : `Rounds ${andList(left.map((x) => String(x.round)))} haven't been played in this room yet.`);
      }
      const k = await askWarning({ title: `Start round ${round}?`, lines,
        choices: [...(hasPacket(back) ? [{ key: 'back', label: `Go to round ${back}`, primary: true }] : []),
          { key: 'go', label: `Start round ${round}` }] });
      if (k === 'back') { goToRound(back); return; }
      if (k !== 'go') return;
      asked = true;
    }
    // the same two teams on swapped sides is not a switch
    const same = schedGame && [a, b].sort().join('\n') === [schedGame.a, schedGame.b].sort().join('\n');
    if (schedGame && !same && !asked && !confirm(`WARNING: The schedule indicates that "${schedGame.a}" vs "${
      schedGame.b}" are playing in the room ${state.room}. Are you sure you want to switch?`)) return;
    const noStarters = [a, b].filter((n) => !(starterSel.get(n) || new Set()).size);
    if (noStarters.length) { say('Pick at least one starter for ' + noStarters.join(' and '), true); return; }
    $('start').disabled = true;
    try { packet = await fetchPacket(round, info.packet_name); }
    catch (e) { say(e.message, true); $('start').disabled = false; return; }
    let off = 0;
    // a decider, or a round the TD set to half its packet
    const partial = info.tb || info.part === 'first' || info.part === 'second';
    if (partial) {
      const n = packet.tossups.length, half = Math.floor(n / 2);
      const [from, to] = info.part === 'first' ? [0, half] : info.part === 'second' ? [half, n] : [0, n];
      off = from;
      packet = { ...packet, tossups: packet.tossups.slice(from, to), bonuses: (packet.bonuses || []).slice(from, to) };
    }
    $('start').disabled = false;
    say('');
    const metas = gameMetas(Object.keys(localStorage), (k) => localStorage.getItem(k), store);
    for (const k of staleGameKeys(metas, store, 7)) localStorage.removeItem(k);
    const id = randId();
    const meta = {
      a, b, round, packet: info.packet_name,
      // a decider: its game is as long as its part of the packet, whose questions keep their numbers
      ...(partial ? { reg: packet.tossups.length, off, ...(info.tb ? { decider: info.decider } : {}) } : {}),
      t: state.tournament, room: state.room, started: Date.now(),
      // tiebreakers enter via MODAQ's Add Questions dialog; the mapping
      // starts at the packet's own size and grows as the mod adds them
      tb: { t: packet.tossups.length, b: (packet.bonuses || []).length, tu: [], bo: [] },
      starters: { [a]: [...starterSel.get(a)], [b]: [...starterSel.get(b)] },
      order: { [a]: orderSel.get(a), [b]: orderSel.get(b) },
      // the live room's scorer token (worker.js bucketState rt): kept with
      // the game, since a game link resumes without asking the Worker
      ...(state.rt && !testKey ? { rt: state.rt } : {}),
    };
    // the room has started this round (auto-advance); nothing waits on it
    if (!testKey) pub('/b/' + secret + '/start?round=' + round, { method: 'POST' }).catch(() => {});
    localStorage.setItem(metaKey(store, id), JSON.stringify(meta));
    history.replaceState(null, '', gameLink(id));
    $('picker').hidden = true;
    mountMODAQ(id, meta, true);
    buzzerTeams(meta.a, meta.b);
  };
}

/* ---------- boot ---------- */

async function boot() {
  if (!secret) { say('bad link', true); return; }
  if (testKey) {
    $('testtag').hidden = false;
    $('teststrip').hidden = false;
    $('start').textContent = 'Start test game';
    // a bye room: the TD's room for reading to teams on a bye
    if (testKey === 'bye') {
      $('testtag').textContent = 'Bye Room';
      $('teststrip').innerHTML = '<b>This is the Bye Room.</b> Games read here are NOT saved.';
      $('start').textContent = 'Start bye-round game';
    }
  }

  // Game link: resume that exact game from this device. No fetches — the
  // meta + MODAQ's persisted store hold everything.
  if (gid) {
    let meta = parseMeta(localStorage.getItem(metaKey(store, gid)));
    if ((!meta || !storeIntact(localStorage.getItem(gameKey(store, gid)))) && !testKey) {
      // another page's game: from the room's live room, onto this device
      try { state = await pub('/b/' + secret); } catch (e) { state = null; }
      if (state && state.rt) say('Loading the game\u2026');
      const got = await fetchShared(gid).catch(() => null);
      if (got) {
        // how far it has got: where its other pages are
        meta = { ...got.meta, rt: state.rt, ...(got.meta.fin ? {} : { reached: got.reached }) };
        localStorage.setItem(gameKey(store, gid), got.store);
        localStorage.setItem(metaKey(store, gid), JSON.stringify(meta));
        say('');
      }
    }
    if (!meta || !storeIntact(localStorage.getItem(gameKey(store, gid)))) {
      say('game not on this device', true);
      $('notfound').hidden = false;
      $('roomlink').href = roomLink();
      $('newgame').href = roomLink();
      return;
    }
    fetchTbPool(); // refresh the Add Questions pool; the game itself is offline
    mountMODAQ(gid, meta, false);
    buzzerTeams(meta.a, meta.b);
    // the room's buzzer, as its room link left it on this device
    // (buzzer_read.js); the roster's names, else this game's players
    const bz = recallBuzzer(store);
    if (bz) mountBuzzer(bz, bz.names.length ? bz.names : Object.values(meta.order || {}).flat().filter(Boolean));
    return;
  }

  // Room link: always a fresh game against the live current round.
  // The four answers this page asks for first come in one request
  // (worker.js bucketLoad), each kept for the call below that would have
  // fetched it; without it (an older Worker, a failure) each goes out alone.
  try {
    const got = await pub(tq('/b/' + secret + '/load'));
    preload(Object.fromEntries(['', '/schedule', '/roster', '/tiebreakers']
      .filter((sub) => got && got[sub] && Number.isInteger(got[sub].s))
      .map((sub) => [tq('/b/' + secret + sub), got[sub]])));
  } catch (e) { /* fetched one by one below */ }
  try {
    state = await pub(tq('/b/' + secret));
  } catch (e) {
    say(e.message === NOT_STARTED ? NOT_STARTED + '. Reload this page once the TD starts it.'
      : e.message === 'room closed' ? 'room closed' : e.message, true);
    return;
  }
  setHeader(state.tournament, state.room, state.current_round, '', state.bracket);
  // a room with a buzzer (state.buzzer: {slug, room, token}) gets the
  // moderator's card, and its game links find the buzzer on this device
  rememberBuzzer(store, state.buzzer);
  if (state.buzzer) mountBuzzer(state.buzzer, (recallBuzzer(store) || {}).names);
  // schedule-less tournaments: this quietly 404s and nothing changes
  const schedP = pub(tq('/b/' + secret + '/schedule')).then((r) => r, () => null);
  // likewise tournaments without a tiebreaker pool
  fetchTbPool();

  // rounds + this device's games render even if the roster fails to load
  const packets = state.packets || [];
  listShared();
  shareIntro();
  selectedRound = packets.some((p) => p.number === state.current_round)
    ? state.current_round
    : (packets.length ? packets[packets.length - 1].number : 0);
  const dec = packets.find((p) => p.tb && !p.done && !deviceMetas().some((m) => m.round === p.number));
  if (dec) selectedRound = dec.number;
  if (nowRound() !== state.current_round) setHeader(state.tournament, state.room, nowRound(), '');
  $('picker').hidden = false;
  $('roundrows').onclick = (e) => {
    const round = Number(e.target.dataset && e.target.dataset.round);
    if (!round) return;
    e.preventDefault();
    goToRound(round);
  };
  renderRounds();

  // The roster, asked for now: the buzzer card's short names come from it
  // (all players, by first name), and a room reading its packets from
  // somewhere else (none uploaded) still has a buzzer to name.
  const teamsP = fetchTeams();
  teamsP.then((ts) => {
    if (!state.buzzer) return;
    const names = ts.flatMap((t) => t.players.map((p) => p.name));
    rememberBuzzer(store, state.buzzer, names);
    mountBuzzer(state.buzzer, names);
  }, () => {});
  if (!packets.length && !deviceMetas().length) {
    say('no packets yet', true);
    return;
  }
  try {
    teams = await teamsP;
  } catch (e) {
    say(e.message, true);
    return;
  }
  say('');
  showTeams();
  const sr = await schedP;
  if (sr && sr.room !== null && sr.schedule) {
    sched = withDeciderPhases(sr.schedule); // tiebreaker deciders as rounds of their own
    schedRoom = sr.room;
    schedBrackets = sr.multi && Array.isArray(sr.brackets) ? sr.brackets : null;
    renderSchedPanel();
    applySchedDefault();
  } else if (sr && sr.schedule && testKey === 'bye') {
    // a bye room: the schedule only for its teams on a bye
    sched = sr.schedule;
    applySchedDefault();
  }
  // warm the cache for the common case (start on the default round)
  const sel = packets.find((p) => p.number === selectedRound);
  if (sel) fetchPacket(sel.number, sel.packet_name).then(() => say('')).catch(() => {});
}

boot();

// how long an upload may take before the reader gives up on it
const UPLOAD_WAIT_MS = 45000;

// "Uploading the game…" over the reader while an upload runs; it takes
// the clicks, so a moderator can't send the game again meanwhile
function uploadingNote() {
  const el = document.createElement('div');
  el.className = 'uploading';
  el.setAttribute('role', 'status');
  el.innerHTML = '<div class="uploadingcard"><span class="spin" aria-hidden="true"></span>Uploading the game. Please wait.</div>';
  document.body.appendChild(el);
  return el;
}
