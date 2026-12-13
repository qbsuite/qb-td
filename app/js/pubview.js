// pubview.js — the public tournament page (t.html?t=<slug>): schedule +
// stats tabs. Data comes from one small state on load or refresh (the
// tournament's file on qb-td-live, free to read; the Worker's /pub/:slug
// when that fails — see loadState), then a blob per round of games, plus
// the schedule / category map, only when their stamps move. A round that
// has finished never moves again, so refreshing late in a long day
// fetches the round in progress and nothing else.
//
// Nothing polls. A viewer reads a snapshot of the tournament as of the
// moment they loaded the page, and refreshes for a newer one — so an
// idle tab costs nothing at all, and a refresh shows results as soon as
// the cron has published them and the file has deployed (a minute or
// so behind a moderator's upload).

import { pub, esc, usingStaticData, usingArchive, LIVE, download, API, CODE_FIELD } from './api.js';
import { parseRoster, rosterNameMap, resultOf, rosterTracking } from '../engine/qbj.js';
import { readGames } from '../engine/games.js';
import { dedupeMatches } from '../engine/stats.js';
import { buildReport, reportData } from '../engine/report.js';
import { mountReport, reportPlace, reportEntry } from './reportframe.js';
import { comfortScroll } from './place.js';
import { viewsHtml, chipsHtml, pickerHtml, wirePicker, catChipsHtml, fx, newIds, goLink, rk, markTags,
  newIndividuals, secHead, newTeams, newPlayers, newRounds, fitTables, catHead, lineCells,
  questionsHtml, sortTables } from './newstats.js';
import { slotText } from '../engine/schedule.js';
import { withDeciderPhases, roundLabel, isTbRound, TB_ROUND } from '../engine/deciderphases.js';
import { scheduleFinished } from '../engine/finals.js';
import { roundTossupBuzzes, roundBonuses, buzzSummary, dedupeEntries, tiebreakerBuzzes, sideRounds } from '../engine/buzz.js';
import { roundHtml, replacementsHtml, tossupHtml, bonusHtml, buzzSummaryHtml, readPacket, setWordFormat } from './buzzview.js';
import { categoryStats, categoryTeamStats, catPlayerLines, catTeamLines, catBreakdown, catCompare,
  categoryQuestionStats, categoryQuestions } from '../engine/cats.js';
import { buzzToken } from './buzzkey.js';
import { buildScoresheet, liveSheet, liveRows } from '../engine/scoresheet.js';
import { sheetHtml } from './sheetview.js';
import { effectiveFormat, rankFormat } from './read_core.js';
import { watchLive } from './live_client.js';
import { ICON, named } from './icons.js';

const $ = (id) => document.getElementById(id);
const slug = new URLSearchParams(location.search).get('t') || '';

let state = null;
// The live room (live_client.js): each room's running score, room id
// (bucket) -> {round, a, b, sa, sb, tu, of}; empty without a live room
let liveScores = new Map();
// A game whose room said it ended (its upload landed): the last score seen,
// room id -> {s, at}. The result reaches this page only with the next stats
// publish, a minute or so after the upload, so until then the game shows
// this score as a finished game instead of none (endedScoreOf).
const endedScores = new Map();
const ENDED_KEEP_MS = 10 * 60 * 1000;
let seenScores = new Map(); // the scores as last drawn: what an end frame ended
let lastVersion = null;    // stats bundle stamp
let lastSched = undefined; // schedule stamp (null = none)
let matches = [];
let statsErrors = [];
let roster = null;
let schedule = null;
let tab = null;            // 'schedule' | 'stats' | 'buzz'
let teamFilter = '';
let rawEntries = [];       // {id, round, room, qbj}, deduped — buzz + category extraction read these
const roundCache = new Map(); // round number (as a string) -> {v, entries} already fetched
let loadedIds = new Set();    // file ids the fetched rounds actually contained
let roundsComplete = true;    // false when a round failed to fetch this pass
let buzzMode = 'round';    // 'round' | 'category' | 'player' | 'team' | 'replacements' | 'summary'
let buzzView = null;       // the round By Round shows
let buzzCat = '';          // the category By Category shows
let buzzSub = '';
let buzzSub2 = '';
let buzzTeam = '';         // the team By Player and By Team show
let buzzPlayer = '';       // the player By Player shows
let catmap = null;         // text-free per-tossup categories from /pub/:slug/cats
let lastCats;              // its stamp
let catView = 'cat';       // 'cat' (players) | 'team' | 'player' | 'questions'
let catSel = '';
let catSubSel = '';
let catSub2Sel = '';       // the third level: a split under an RMPSS category
let catPlayerSel = null;   // {team, player}
const buzzPackets = {};    // round -> Promise<normalized packet>
const BUZZ_KEY = 'qbtdBuzzKey:' + slug;
// The buzzpoints key /pub/:slug/unlock hands out (worker.js "buzzpoints
// packets as static files"), kept on this device until the password moves
// (buzz_v): it opens finished rounds' packets on qb-td-live, so browsing
// them costs the Worker nothing.
const BUZZ_READ_KEY = 'qbtdBuzzRead:' + slug;

function say(text, bad = false) {
  $('msg').textContent = text || '';
  $('msg').className = bad ? 'bad' : '';
}

const asJson = async (res) => (res instanceof Response ? JSON.parse(await res.text()) : res);

/* ---------- GitHub snapshot fetches ----------
   When /pub/:slug advertises a published snapshot (state.pub — the
   Worker's "public snapshots on GitHub"), the heavy blobs are fetched
   SHA-pinned from raw.githubusercontent.com: immutable (no CDN
   staleness) and off the Worker's request budget, so viewer count stops
   costing anything. Every fetch falls back to the /pub route, so a
   missing repo, failed publish, or disabled feature just means Worker
   serving — exactly the pre-snapshot behavior. Never used when pub()
   answers from local data (demo / archive captures). */

let snap = null; // state.pub when usable on this page; set by load()

// A snapshot fetch that hangs must fall back to the Worker like one that
// fails: the fallback only fires on an error, and a degraded GitHub is
// more common than a down one.
const SNAP_TIMEOUT_MS = 8000;

async function fetchSnap(name) {
  const res = await fetch(
    'https://raw.githubusercontent.com/' + snap.repo + '/' + snap.sha + '/' + slug + '/' + name,
    { signal: AbortSignal.timeout(SNAP_TIMEOUT_MS) });
  if (!res.ok) throw new Error('snapshot HTTP ' + res.status);
  return res.json();
}

// One stamped blob: the snapshot when it contains it, else the Worker
// route when the live state says it exists, else null.
async function fetchStamped(present, snapHas, name, route) {
  if (snapHas) {
    try { return await fetchSnap(name); } catch (e) { /* fall back */ }
  }
  if (!present) return null;
  // only fetched when its stamp moved, so a copy the browser holds (served
  // max-age=60) may be the old one: a renamed team would show its old name
  try { return await asJson(await pub('/pub/' + slug + route, { cache: 'no-cache' })); } catch (e) { return null; }
}

async function fetchRoster() {
  const qbj = await fetchStamped(state.roster, snap && snap.roster, 'roster.json', '/roster');
  if (!qbj) return null;
  try { return parseRoster(qbj); } catch (e) { return null; } // both tabs still render without it
}

// The games, one request per round whose stamp moved. Rounds already
// held are reused, and a finished round's stamp never moves again — so
// the first load of a finished tournament costs one request per round
// and every refresh after it costs whatever is still being played.
//
// The raw qbj rows are kept too — the buzzpoints tab reads
// match_questions, which parseMatch drops.
async function fetchRounds(errors) {
  const wanted = state.rounds || {};
  roundsComplete = true;
  const hold = (n, shard) => {
    // Stamp the copy with what the shard says it is, not with what the
    // state said to expect: the cron may have rebuilt it since, and
    // holding the newer stamp saves the next refresh a round trip.
    roundCache.set(n, {
      v: shard.v || wanted[n],
      entries: Array.isArray(shard.entries) ? shard.entries : [],
    });
  };
  const stale = Object.keys(wanted).filter((n) => (roundCache.get(n) || {}).v !== wanted[n]);

  // The snapshot is only worth asking when it holds the round at the
  // stamp we're after — one SHA-pinned file per round, off the Worker
  // entirely. Anything it can't answer falls to the Worker below.
  const fromWorker = [];
  await Promise.all(stale.map(async (n) => {
    if (snap && snap.rounds && snap.rounds[n] === wanted[n]) {
      try { hold(n, await fetchSnap('r' + n + '.json')); return; } catch (e) { /* fall back */ }
    }
    fromWorker.push(n);
  }));

  // Whatever is left goes in ONE request, so a first load of a long
  // tournament costs two requests rather than one per round. Each round
  // rides with the stamp we're after (n=5@<stamp>): the Worker ignores
  // it, but it keeps the URL — and so the browser's cache key — from
  // ever matching a copy fetched before the round moved. The state
  // itself is fetched cache-busted; this is the same guarantee for the
  // shards it points at.
  if (fromWorker.length) {
    let got = null;
    const q = fromWorker.sort((a, b) => a - b).map((n) => n + '@' + wanted[n]).join(',');
    try {
      got = await asJson(await pub('/pub/' + slug + '/rounds?n=' + q));
    } catch (e) {
      errors.push('games: ' + e.message);
      roundsComplete = false;
    }
    const byRound = new Map(((got && got.rounds) || []).map((s) => [String(s.round), s]));
    for (const n of fromWorker) {
      const shard = byRound.get(n);
      // Leaving a round unheld (and unstamped) is deliberate: it keeps
      // last refresh's games on screen and retries on the next one,
      // rather than emptying the table or pinning a stamp we never got.
      if (shard) hold(n, shard);
      else if (got) roundsComplete = false;
      // Held, but not at the stamp the state advertised (older: a shard
      // still being rebuilt; newer: fine, but the state should confirm
      // it): don't pin this pass as done, so the next refresh checks.
      if (shard && (roundCache.get(n) || {}).v !== wanted[n]) roundsComplete = false;
    }
  }

  for (const n of [...roundCache.keys()]) {
    if (wanted[n] === undefined) roundCache.delete(n);
  }
  return [...roundCache.values()].flatMap((r) => r.entries);
}

// Frozen data (the demo fixture, archive captures) predates the round
// shards and carries every game in one bundle instead.
async function fetchWholeBundle(errors) {
  try {
    const bundle = await asJson(await pub('/pub/' + slug + '/bundle'));
    return Array.isArray(bundle.entries) ? bundle.entries : [];
  } catch (e) { /* no bundle: fall back to one request per file */ }
  const entries = [];
  await Promise.all((state.files || []).map(async (f) => {
    try {
      entries.push({ id: f.id, round: f.round, room: f.room, filename: f.filename,
        qbj: await asJson(await pub('/pub/' + slug + '/qbj/' + f.id)) });
    } catch (e) { errors.push(f.filename + ': ' + e.message); }
  }));
  return entries;
}

// rosterP: the roster's fetch, whose former names rename the games
async function fetchMatches(errors, rosterP) {
  const entries = state.rounds ? await fetchRounds(errors) : await fetchWholeBundle(errors);
  const names = rosterNameMap(await rosterP);
  loadedIds = new Set(entries.map((e) => e.id));
  // A shard keeps the room a game had when it was built; the state's file
  // list is read live, so a TD's room reassignment (or rename) shows here
  // without the shard having to move.
  const liveRoom = new Map((state.files || []).map((f) => [f.id, f.room]));
  for (const entry of entries) if (liveRoom.get(entry.id)) entry.room = liveRoom.get(entry.id);
  const { matches: out, raw } = readGames(entries, names, errors);
  rawEntries = dedupeEntries(raw);
  return out;
}

/* ---------- schedule tab ---------- */

// Two views: Now (the round being read and the one after it, grouped by
// group, a card per group) and All rounds (the grid). Chips for the
// groups (pools, then the playoff brackets) filter either when the
// rounds shown have more than one. The view is a
// per-viewer convenience, so it lives in localStorage and nothing breaks
// when that's unavailable.
const SCHED_VIEW_KEY = 'qbtdSchedView';
let schedView = null;      // 'now' | 'all'
let poolSel = '';          // '' = every pool
function readPref(key) { try { return localStorage.getItem(key); } catch (e) { return null; } }
function savePref(key, v) { try { localStorage.setItem(key, v); } catch (e) { /* private window */ } }

// Played results, keyed by round + the two team names (order-free).
function resultMap() {
  const map = new Map();
  for (const m of dedupeMatches(matches)) {
    const [a, b] = m.teams;
    if (!a || !b) continue;
    const key = m.round + '|' + [a.name, b.name].sort().join('|');
    map.set(key, m);
  }
  return map;
}
function resultFor(results, round, aName, bName) {
  return results.get(round.round + '|' + [aName, bName].sort().join('|'));
}

function findRound(n) {
  for (const phase of schedule.phases) {
    for (const r of phase.rounds) if (r.round === n) return r;
  }
  return null;
}

// The group a game belongs to: its bracket as the schedule names it
// ("Pool A", "1st–6th place", "Championship"), so playoffs filter as the
// prelims do. A schedule from before brackets were recorded falls back
// to its pools: both teams seeded into the same one (schedule.pools).
function bracketName(g) {
  const b = g.bracket && (schedule.brackets || []).find((x) => x.key === g.bracket);
  return b ? b.name : '';
}
function poolOf(g) {
  if ((schedule.brackets || []).length) return bracketName(g);
  const pools = schedule.pools || {};
  const a = g.a && g.a.team;
  const b = g.b && g.b.team;
  if (!a || !b) return '';
  for (const [k, members] of Object.entries(pools)) {
    if (members.includes(a) && members.includes(b)) return 'Pool ' + k;
  }
  return '';
}
// groups in the schedule's own order (pools, then each playoff bracket)
function groupOrder(x, y) {
  const at = (k) => {
    const i = (schedule.brackets || []).findIndex((b) => b.name === k);
    return i < 0 ? Infinity : i;
  };
  return (x === '') - (y === '') || at(x) - at(y) || x.localeCompare(y);
}
function poolsIn(rounds) {
  return [...new Set(rounds.flatMap((r) => r.games.map(poolOf)).filter(Boolean))].sort(groupOrder);
}
const keepGame = (g) => !poolSel || poolOf(g) === poolSel;
const roomName = (g) => (schedule.rooms[g.room] ? schedule.rooms[g.room].name : '');

// All rounds keeps a name on one line: one longer than NAME_CAP is cut in
// the middle and keeps its team letter ("University of Illin… D"), and
// the full name shows on hover or tap (wireNameTips)
const NAME_CAP = 22;
function shortName(n) {
  if (n.length <= NAME_CAP) return n;
  const sp = n.lastIndexOf(' ');
  const last = sp > 0 && n.length - sp <= 3 ? n.slice(sp + 1) : '';
  return n.slice(0, NAME_CAP - (last ? last.length + 2 : 1)).trimEnd() + '…' + (last ? ' ' + last : '');
}
function nameHtml(name, short) {
  const s = short ? shortName(name) : name;
  return s === name ? esc(name) : `<span class="cut" tabindex="0" data-full="${esc(name)}">${esc(s)}</span>`;
}

// One team's line of a game: the winner's line is bold, the loser's
// muted, a playoff placeholder italic. A played game's scores (`game`
// set) open its box score in Stats.
// A played game's lines open its box score, the whole game and not only
// its score; a game still to come opens its teams' rosters (`roster`).
// The first line is the one a keyboard stops on (`lead`).
function lineHtml(slot, name, pts, won, lost, { short = false, game = null, roster = null, lead = false } = {}) {
  const score = pts === null ? '' : `<span class="s">${pts}</span>`;
  const [attr, key, title] = game ? ['data-game', game, 'Box score'] : roster ? ['data-roster', roster, 'Rosters'] : [];
  const open = attr ? ` ${attr}="${esc(key)}"${lead ? ` tabindex="0" role="button" title="${title}"` : ''}` : '';
  return `<div class="gl${won ? ' won' : ''}${lost ? ' lost' : ''}${slot && slot.label ? ' ph' : ''}"${open}>`
    + `<span class="t">${name ? nameHtml(name, short) : '—'}</span>${score}</div>`;
}

// A game still being played: its room's live score, as [points of a,
// points of b, the score], when the room is reading this round with these
// two teams. null once the game is finished (its result shows instead),
// or when there is no live room. An upload made partway through (Upload
// pressed mid-game, MODAQ's timed export) leaves the room's score running,
// and the score ends only with the finished game's upload, so a running
// score wins over a result that is already in.
function liveScoreOf(g, round, a, b) {
  if (!liveScores.size || !a || !b || !schedule) return null;
  const room = schedule.rooms[g.room];
  const s = room && room.bucket != null ? liveScores.get(room.bucket) : null;
  if (!s || s.round !== round.round) return null;
  if (s.a === a && s.b === b) return [s.sa, s.sb, s];
  if (s.a === b && s.b === a) return [s.sb, s.sa, s];
  // a team renamed mid-game (the game keeps the names it began with): the
  // other team's name says which side is which (only when the unmatched
  // name is no team now, so a room reading another matchup by mistake
  // isn't shown on this one)
  const renamed = (x) => roster && !rosterTeam(x);
  if ((s.a === a && renamed(s.b)) || (s.b === b && renamed(s.a))) return [s.sa, s.sb, s];
  if ((s.a === b && renamed(s.b)) || (s.b === a && renamed(s.a))) return [s.sb, s.sa, s];
  return null;
}

// A game that ended before its result reached this page: its last live
// score, as [points of a, points of b], or null.
// It stands over a result already in (an upload made partway through: its
// halftime score) until a state published after the game ended arrives.
function endedScoreOf(g, round, a, b) {
  if (!endedScores.size || !a || !b || !schedule) return null;
  const room = schedule.rooms[g.room];
  const e = room && room.bucket != null ? endedScores.get(room.bucket) : null;
  if (!e || Date.now() - e.at > ENDED_KEEP_MS || e.s.round !== round.round || heldAt > e.at) return null;
  if (e.s.a === a && e.s.b === b) return [e.s.sa, e.s.sb];
  if (e.s.a === b && e.s.b === a) return [e.s.sb, e.s.sa];
  const renamed = (x) => roster && !rosterTeam(x); // (one team renamed meanwhile)
  if ((e.s.a === a && renamed(e.s.b)) || (e.s.b === b && renamed(e.s.a))) return [e.s.sa, e.s.sb];
  if ((e.s.a === b && renamed(e.s.b)) || (e.s.b === a && renamed(e.s.a))) return [e.s.sb, e.s.sa];
  return null;
}

// A game's two team lines, as [first, second]; `short` cuts long names.
function gameLines(g, round, results, short = false) {
  const a = slotText(g.a);
  const b = slotText(g.b);
  const m = a && b && g.a.team && g.b.team ? resultFor(results, round, a, b) : null;
  const lv = liveScoreOf(g, round, a, b);
  if (lv) return liveLines(g, a, b, lv, short);
  const ended = endedScoreOf(g, round, a, b);
  if (ended) {
    const [pa, pb] = ended;
    return [lineHtml(g.a, a, pa, pa > pb, pa < pb, { short }), lineHtml(g.b, b, pb, pb > pa, pb < pa, { short })];
  }
  if (!m) {
    const roster = rosterKey(g, round);
    return [lineHtml(g.a, a, null, false, false, { short, roster, lead: true }), lineHtml(g.b, b, null, false, false, { short, roster })];
  }
  const ma = m.teams.find((t) => t.name === a);
  const mb = m.teams.find((t) => t.name === b);
  // a forfeit: W for the winner, FF for the team that forfeited
  const shown = (x, y) => (m.forfeit ? (resultOf(x, y) === 'W' ? 'W' : 'FF') : x.points);
  const game = [round.round, a, b].map((x) => encodeURIComponent(x)).join('|');
  return [lineHtml(g.a, a, shown(ma, mb), resultOf(ma, mb) === 'W', resultOf(ma, mb) === 'L', { short, game, lead: true }),
    lineHtml(g.b, b, shown(mb, ma), resultOf(mb, ma) === 'W', resultOf(mb, ma) === 'L', { short, game })];
}
const gameCell = (g, round, results) => gameLines(g, round, results).join('');

// A game still to come opens its two teams' rosters (openRosters), once
// either team is known and on the roster: its key is round|room|a|b, or
// null for a game with nothing to show.
const rosterTeam = (name) => (name && roster && roster.find((t) => t.name === name)) || null;
function rosterKey(g, round) {
  const names = [g.a, g.b].map((s) => (s && s.team ? slotText(s) : ''));
  if (!names.some((n) => rosterTeam(n))) return null;
  return [round.round, g.room, slotText(g.a) || '', slotText(g.b) || ''].map((x) => encodeURIComponent(x)).join('|');
}

// A game in play: the running score where the final one goes, marked
// live, and a bar under it that fills as the questions go by.
function liveLines(g, a, b, [pa, pb, s], short) {
  // the whole game opens its live scoresheet (openLive)
  const line = (slot, name, pts, lead = false) => `<div class="gl live${lead ? ' lead' : ''}${slot && slot.label ? ' ph' : ''}" data-live="${s.room}"${
    lead ? ' tabindex="0" role="button" title="Scoresheet"' : ''}>`
    + `<span class="t">${name ? nameHtml(name, short) : '—'}</span><span class="s">${pts}</span></div>`;
  const bar = s.tu && s.of ? `<div class="gbar" data-live="${s.room}"><i style="width:${Math.round(100 * Math.min(1, s.tu / s.of))}%"></i></div>` : '';
  return [line(g.a, a, pa, true), line(g.b, b, pb) + bar];
}

function renderScheduleGrid(box) {
  const results = resultMap();
  const cur = liveShown();
  box.innerHTML = schedule.phases.map((phase) => {
    if (!phase.rounds.some((r) => r.games.some(keepGame))) return '';
    // byes aren't in any pool: shown only when the whole schedule is
    const hasByes = !poolSel && phase.rounds.some((r) => r.byes.length);
    // only rooms this phase actually uses get columns
    const used = schedule.rooms.map((_, i) =>
      phase.rounds.some((r) => r.games.some((g) => g.room === i && keepGame(g))));
    return `
    <div class="rhead">${esc(phase.name)}</div>
    <div class="tablewrap">
    <table class="sched">
      <tr><th></th>${schedule.rooms.map((r, i) => used[i] ? `<th>${esc(r.name)}</th>` : '').join('')}${hasByes ? '<th>Bye</th>' : ''}</tr>
      ${phase.rounds.map((round) => {
        // two table rows a round, one per team, so a name that wraps
        // grows its whole line and the lines stay level across the rooms
        const now = round.round === cur ? ' now' : '';
        // the byes split between the two lines too, side by side on each
        const half = Math.ceil(round.byes.length / 2);
        const byeLine = (list) => (list.length ? `<div class="gl${list.every((s) => s && s.label) ? ' ph' : ''}"><span class="t">${
          list.map((s) => (slotText(s) ? nameHtml(slotText(s), true) : '—')).join(', ')}</span></div>` : '');
        const lines = schedule.rooms.map((_, roomI) => {
          if (!used[roomI]) return null;
          const g = round.games.find((x) => x.room === roomI && keepGame(x));
          return g ? gameLines(g, round, results, true) : ['', ''];
        }).filter(Boolean);
        return `
      <tr>
        <td class="roundcell${now}" rowspan="2">${isTbRound(round.round) ? 'T' + (round.round - TB_ROUND) : round.round}</td>
        ${lines.map(([a]) => `<td class="la${now}">${a}</td>`).join('')}
        ${hasByes ? `<td class="la bye${now}">${byeLine(round.byes.slice(0, half))}</td>` : ''}
      </tr>
      <tr>${lines.map(([, b]) => `<td class="lb${now}">${b}</td>`).join('')}${
        hasByes ? `<td class="lb bye${now}">${byeLine(round.byes.slice(half))}</td>` : ''}</tr>`;
      }).join('')}
    </table>
    </div>`;
  }).join('') || '<div class="muted">No games</div>';
}

// What is being played and what comes after it: the current round and the next, unless
// tiebreaker deciders (deciderphases.js) are due. Those are played one after the other between
// the round they follow and the next, so the first of them not yet played is live and what
// follows it is up next, also once the next round's packet is out (its slots wait on them).
// [{n, r, tag, cls}]
function nowBlocks(results = resultMap()) {
  const cur = liveRound();
  let blocks = [[cur, 'Live now', 'live'], [cur + 1, 'Up next', '']]
    .map(([n, tag, cls]) => ({ n, tag, cls, r: findRound(n) })).filter((b) => b.r);
  const played = (r) => r.games.length > 0 && r.games.every((g) => g.a && g.a.team && g.b && g.b.team && resultFor(results, r, g.a.team, g.b.team));
  const tbsAfter = (n) => schedule.phases.filter((x) => x.deciders && x.after === n).flatMap((ph) => ph.rounds);
  const base = tbsAfter(cur - 1).some((r) => !played(r)) ? cur - 1 : cur;
  const tbs = tbsAfter(base);
  if (tbs.length) {
    const order = [findRound(base), ...tbs, findRound(base + 1)].filter(Boolean);
    const at = order.findIndex((r) => !played(r));
    if (at >= 0 && isTbRound(order[at].round)) {
      blocks = [{ n: order[at].round, r: order[at], tag: 'Live now', cls: 'live' },
        ...(order[at + 1] ? [{ n: order[at + 1].round, r: order[at + 1], tag: 'Up next', cls: '' }] : [])];
    } else if (at === 0) {
      // the round itself is still being played: its first tiebreaker is next
      blocks = [blocks[0], { n: tbs[0].round, r: tbs[0], tag: 'Up next', cls: '' }];
    }
  }
  return blocks;
}
// the round (or tiebreaker) shown as being played, or none once the tournament is over
function liveShown() {
  if (finished() || !schedule) return null;
  const live = nowBlocks().find((b) => b.cls === 'live');
  return live ? live.n : liveRound();
}

// Now: what is live (Live now) and what follows (Up next), side by side
// on a wide screen, stacked on a phone.
function renderNow(box) {
  const results = resultMap();
  const blocks = nowBlocks(results);
  const named = poolsIn(blocks.map((b) => b.r)).length > 1;
  const section = (b) => {
    const groups = new Map();
    for (const g of b.r.games.filter(keepGame)) {
      const k = poolOf(g);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(g);
    }
    const order = [...groups.keys()].sort(groupOrder);
    return `<section class="nowblock">
      <div class="nowhead"><h3>${roundLabel(b.n)}</h3><span class="nowtag ${b.cls}">${b.tag}</span></div>
      ${order.map((k) => `${named && !isTbRound(b.n) ? `<div class="poolname">${esc(k || 'Other games')}</div>` : ''}
        <div class="gcard">${groups.get(k).map((g) => {
          // a game that opens (box score, or live scoresheet) says so at
          // rest, with an arrow: a phone has no hover to tell it
          const cell = gameCell(g, b.r, results);
          const open = /data-(game|live|roster)=/.test(cell);
          return `<div class="gg${open ? ' open' : ''}">
          ${roomName(g) ? `<div class="groom">${esc(roomName(g))}</div>` : ''}
          ${cell}${open ? '<span class="gopen" aria-hidden="true">\u203a</span>' : ''}</div>`;
        }).join('')}</div>`).join('') || '<div class="muted">No games</div>'}
      ${!poolSel && b.r.byes.length ? `<div class="byes muted">Bye: ${b.r.byes.map((s) => esc(slotText(s))).join(', ')}</div>` : ''}
    </section>`;
  };
  box.innerHTML = `<div class="nowgrid">${blocks.map(section).join('')}</div>`;
}

function renderTeamView(box, team) {
  const results = resultMap();
  const live = liveShown();
  const rows = [];
  for (const phase of schedule.phases) {
    for (const round of phase.rounds) {
      const g = round.games.find((x) => slotText(x.a) === team || slotText(x.b) === team);
      if (g) {
        const oppSlot = slotText(g.a) === team ? g.b : g.a;
        const opp = slotText(oppSlot);
        const room = roomName(g);
        const lv = liveScoreOf(g, round, slotText(g.a), slotText(g.b));
        const ended = !lv ? endedScoreOf(g, round, slotText(g.a), slotText(g.b)) : null;
        const m = !lv && !ended && g.a && g.a.team && g.b && g.b.team ? resultFor(results, round, g.a.team, g.b.team) : null;
        let result = '<span class="muted">–</span>';
        if (lv) {
          const [pa, pb] = slotText(g.a) === team ? lv : [lv[1], lv[0]];
          result = `<span class="livescore">${pa}–${pb}</span>`;
        }
        if (ended) {
          const [pa, pb] = slotText(g.a) === team ? ended : [ended[1], ended[0]];
          result = pa > pb ? `<span class="wtag">W ${pa}–${pb}</span>` : `<span class="muted">${pa < pb ? 'L ' : ''}${pa}–${pb}</span>`;
        }
        if (m) {
          const mine = m.teams.find((t) => t.name === team);
          const theirs = m.teams.find((t) => t.name === opp);
          if (mine && theirs) {
            const won = resultOf(mine, theirs) === 'W';
            const score = m.forfeit ? '(forfeit)' : `${mine.points}–${theirs.points}`;
            result = won ? `<span class="wtag">W ${score}</span>` : `<span class="muted">L ${score}</span>`;
          }
        }
        // the whole row opens the game, as in the other views: a played
        // one its box score, a live one its scoresheet, one still to come
        // both rosters
        const rk = !lv && !m && !ended ? rosterKey(g, round) : null;
        const [attr, key, title] = lv ? ['data-live', lv[2].room, 'Scoresheet']
          : m ? ['data-game', [round.round, slotText(g.a), slotText(g.b)].map((x) => encodeURIComponent(x)).join('|'), 'Box score']
            : rk ? ['data-roster', rk, 'Rosters'] : [];
        const open = attr ? ` ${attr}="${esc(key)}" tabindex="0" role="button" title="${title}"` : '';
        rows.push(`<tr${round.round === live ? ' class="nowrow"' : ''}${open}><td class="roundcell">${isTbRound(round.round) ? 'T' + (round.round - TB_ROUND) : round.round}</td>
          <td class="name${oppSlot && oppSlot.label ? ' ph' : ''}">${esc(opp) || '—'}</td>
          <td class="muted">${esc(room)}</td><td class="num">${result}</td><td class="go">${attr ? '\u203a' : ''}</td></tr>`);
      } else if (round.byes.some((s) => slotText(s) === team)) {
        rows.push(`<tr><td class="roundcell">${isTbRound(round.round) ? 'T' + (round.round - TB_ROUND) : round.round}</td>
          <td class="muted">Bye</td><td></td><td></td><td class="go"></td></tr>`);
      }
    }
  }
  box.innerHTML = `<div class="tablewrap"><table>
    <tr><th>Round</th><th>Opponent</th><th>Room</th><th class="num">Result</th><th class="go"></th></tr>
    ${rows.join('')}</table></div>`;
}

function scheduleTeams() {
  if (roster) return roster.map((t) => t.name);
  const names = new Set();
  for (const phase of schedule.phases) {
    for (const round of phase.rounds) {
      for (const g of round.games) for (const s of [g.a, g.b]) if (s && s.team) names.add(s.team);
      for (const s of round.byes) if (s && s.team) names.add(s.team);
    }
  }
  return [...names].sort();
}

// A team's schedule as data, for the buzzer (buzzer_pub.js): the rows
// renderTeamView shows. A game's room is its bucket id (null: none), and
// its score is null until the game is in.
function teamGames(team) {
  if (!schedule) return [];
  const results = resultMap();
  const rows = [];
  for (const phase of schedule.phases) {
    for (const round of phase.rounds) {
      const g = round.games.find((x) => slotText(x.a) === team || slotText(x.b) === team);
      if (g) {
        const opp = slotText(slotText(g.a) === team ? g.b : g.a);
        const m = g.a && g.a.team && g.b && g.b.team ? resultFor(results, round, g.a.team, g.b.team) : null;
        const mine = m && m.teams.find((t) => t.name === team);
        const theirs = m && m.teams.find((t) => t.name === opp);
        rows.push({ round: round.round, vs: opp, room: schedule.rooms[g.room] ? schedule.rooms[g.room].bucket ?? null : null,
          roomName: roomName(g),
          score: mine && theirs
            ? { res: resultOf(mine, theirs), us: mine.points, them: theirs.points, forfeit: Boolean(m.forfeit) } : null });
      } else if (round.byes.some((s) => slotText(s) === team)) rows.push({ round: round.round, bye: true });
    }
  }
  return rows;
}

// The players' buzzer (buzzer_pub.js): fetched only once the tournament
// has buzzer rooms (state.buzzer), then brought up to date by each load.
// An archived tournament has no rooms to buzz in, so never there.
let buzzerPub = null;
function mountBuzzer() {
  if (usingArchive()) return;
  if (state.buzzer !== 1 && !buzzerPub) return;
  buzzerPub = buzzerPub || import('./buzzer_pub.js');
  buzzerPub.then((m) => m.mountBuzzer({
    slug,
    on: () => state.buzzer === 1,
    region: () => state.bzg || 'enam',
    teams: () => (roster || []).map((t) => ({ name: t.name, players: t.players })),
    rooms: () => (schedule ? schedule.rooms.map((r) => ({ id: r.bucket ?? null, name: r.name })) : []),
    games: teamGames,
    liveRound,
    score: (room) => liveScores.get(room) || null,
  })).catch(() => { buzzerPub = null; }); // the page works without it; the next load tries again
}

// the buzzer's score line follows the live scores
const buzzerScores = () => { if (buzzerPub) buzzerPub.then((m) => m.scoresChanged()).catch(() => {}); };

// The round on the floor (worker.js liveRound): rooms may already have
// the next one, but it's live here once a room starts it. Older states
// and frozen copies carry only current_round.
function liveRound() {
  return Number.isInteger(state.live_round) ? state.live_round : state.current_round;
}
// The tournament is over: every scheduled game is in (finals.js
// scheduleFinished). Then nothing is live: no Now view, no Live now.
let finishedFor = null;
function finished() {
  if (!schedule || !matches.length) return false;
  if (!finishedFor || finishedFor.schedule !== schedule || finishedFor.matches !== matches) {
    finishedFor = { schedule, matches, value: scheduleFinished(schedule, dedupeMatches(matches)) };
  }
  return finishedFor.value;
}

// The games under the schedule's controls; a live score redraws only
// these, so an open team picker isn't closed under the viewer.
function renderSchedOut() {
  const out = $('schedout');
  if (!out || !schedule) return;
  if (teamFilter && scheduleTeams().includes(teamFilter)) renderTeamView(out, teamFilter);
  else if (schedView === 'now') renderNow(out);
  else renderScheduleGrid(out);
  wireNameTips(out);
}

function renderSchedule(box) {
  if (!schedule) {
    box.innerHTML = '<div class="muted">No schedule</div>';
    return;
  }
  const cur = liveRound();
  // an archived or finished tournament is over: no Now view, no "Live now"
  const hasNow = !usingArchive() && !finished() && Boolean(findRound(cur));
  if (!schedView) {
    const kept = readPref(SCHED_VIEW_KEY);
    schedView = kept === 'all' || (kept === 'now' && hasNow) ? kept : hasNow ? 'now' : 'all';
  }
  if (schedView === 'now' && !hasNow) schedView = 'all';
  const teams = scheduleTeams();
  const shown = schedView === 'now'
    ? [findRound(cur), findRound(cur + 1)].filter(Boolean)
    : schedule.phases.flatMap((p) => p.rounds);
  const pools = teamFilter ? [] : poolsIn(shown);
  if (poolSel && !pools.includes(poolSel)) poolSel = '';
  const view = (v, label) => `<a href="#" class="view${schedView === v ? ' on' : ''}" data-schedview="${v}"${
    schedView === v ? ' aria-current="true"' : ''}>${label}</a>`;
  box.innerHTML = `
    <div class="views schedviews">
      ${hasNow ? view('now', 'Now') : ''}${view('all', 'All rounds')}
      <span class="grow"></span>
      <select id="teamsel" aria-label="Follow a team">
        <option value="">All teams</option>
        ${teams.map((n) => `<option ${n === teamFilter ? 'selected' : ''}>${esc(n)}</option>`).join('')}
      </select>
    </div>
    ${pools.length > 1 ? `<div class="chipstack">${chipsHtml([{ v: '', label: 'All' },
      ...pools.map((p) => ({ v: p, label: p }))], poolSel, 'pool')}</div>` : ''}
    <div id="schedout"></div>`;
  wire(box, 'schedview', (v) => { schedView = v; savePref(SCHED_VIEW_KEY, v); });
  wire(box, 'pool', (v) => { poolSel = v; });
  $('teamsel').onchange = () => {
    teamFilter = $('teamsel').value;
    render();
  };
  renderSchedOut();
  // a game opened from the keyboard, as a click would
  $('schedout').addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('[data-live][tabindex], [data-game][tabindex], [data-roster][tabindex]')) {
      e.preventDefault();
      e.target.click();
    }
  });
  $('schedout').addEventListener('click', (e) => {
    // anywhere on a game that opens: its room name and arrow too
    const gg = e.target.closest('.gg.open');
    const opens = '[data-live], [data-game], [data-roster]';
    const t = e.target.closest(opens) || (gg && gg.querySelector(opens));
    if (t && !t.contains(e.target)) { e.preventDefault(); t.click(); return; }
    const lv = e.target.closest('[data-live]');
    if (lv) { e.preventDefault(); openLive(Number(lv.dataset.live), lv); return; }
    const rs = e.target.closest('[data-roster]');
    if (rs) { e.preventDefault(); openRosters(rs.dataset.roster, rs); return; }
    const a = e.target.closest('[data-game]');
    if (!a) return;
    e.preventDefault();
    openDone(a.dataset.game, a);
  });
  // All rounds puts a game's two lines on two table rows: either one, or
  // a live game's bar, lights the whole game up as one
  let lit = [];
  const light = (el) => {
    for (const x of lit) x.classList.remove('hov');
    lit = [];
    const g = el && el.closest('.sched [data-game], .sched [data-live], .sched [data-roster]');
    if (!g) return;
    const attr = ['data-game', 'data-live', 'data-roster'].find((x) => g.hasAttribute(x));
    const tr = g.closest('tr');
    const rows = g.closest('td.la') ? [tr, tr.nextElementSibling] : [tr.previousElementSibling, tr];
    const sel = `.gl[${attr}="${CSS.escape(g.getAttribute(attr))}"]`;
    lit = rows.filter(Boolean).flatMap((r) => [...r.querySelectorAll(sel)]);
    for (const x of lit) x.classList.add('hov');
  };
  $('schedout').addEventListener('mouseover', (e) => light(e.target));
  $('schedout').addEventListener('mouseleave', () => light(null));
}

// A cut name's full name, in one label laid over the page (a table's
// scroll box would clip one inside it): on hover or focus, and on tap
// for a phone; scrolling or tapping elsewhere closes it.
let nameTip = null;
function wireNameTips(box) {
  if (!nameTip) {
    nameTip = document.createElement('div');
    nameTip.className = 'nametip';
    nameTip.hidden = true;
    document.body.appendChild(nameTip);
    const hide = () => { nameTip.hidden = true; };
    window.addEventListener('scroll', hide, true);
    document.addEventListener('click', (e) => { if (!e.target.closest('.cut')) hide(); });
  }
  const show = (el) => {
    nameTip.textContent = el.dataset.full;
    nameTip.hidden = false;
    const r = el.getBoundingClientRect();
    const w = nameTip.offsetWidth;
    nameTip.style.left = Math.max(8, Math.min(r.left, window.innerWidth - w - 8)) + 'px';
    nameTip.style.top = Math.max(8, r.top - nameTip.offsetHeight - 6) + 'px';
  };
  const hide = (e) => { if (e.target.closest('.cut')) nameTip.hidden = true; };
  box.addEventListener('mouseover', (e) => { const c = e.target.closest('.cut'); if (c) show(c); });
  box.addEventListener('mouseout', hide);
  box.addEventListener('focusin', (e) => { const c = e.target.closest('.cut'); if (c) show(c); });
  box.addEventListener('focusout', hide);
  box.addEventListener('click', (e) => { const c = e.target.closest('.cut'); if (c) show(c); });
}

// A played game's score opens its box score in Stats, in the layout the
// reader last picked, marked, with a link back to the schedule: the
// browser's Back, which returns it as it was left (scroll, and how far
// each table was scrolled sideways).
let pendingGame = null; // New layout: {round, a, b} to open at
function openGame(key) {
  const [round, a, b] = key.split('|').map((x) => decodeURIComponent(x));
  if (!statsLayout) statsLayout = readPref(STATS_LAYOUT_KEY) === 'new' ? 'new' : 'classic';
  const game = { round: Number(round), a, b };
  navigate(() => {
    if (statsLayout === 'new') {
      statsSec = 'games';
      pendingGame = game;
      newFrom = 'schedule';
    } else {
      const rd = reportData(statsOpts());
      const g = rd.games.find((x) => sameGame(x, game));
      pendingPlace = g ? { page: 'games', anchor: g.anchor, marked: true, from: 'schedule' }
        : { page: 'games', anchor: 'games-Round-' + round, from: 'schedule' };
    }
    tab = 'stats';
    render();
  });
}
const sameGame = (x, { round, a, b }) => x.round === round
  && x.teams.length === 2 && x.teams.some((t) => t.name === a) && x.teams.some((t) => t.name === b);

/* ---------- buzzpoints tab ---------- */

// What's kept is the derived key, not the password (buzzkey.js): the
// stretching happens once, on unlock, rather than on every packet fetch.
// It carries the server's buzz_v stamp, so when the TD sets a new password
// the stamp moves, the stale entry is dropped, and viewers re-enter.
// With the TD's "No password: the set is clear" (buzz_v 'open') there is
// nothing to enter: everything reads as unlocked, and no key is sent.
function buzzStored() {
  if (state && state.buzz_v === 'open') return { tok: '', v: 'open', open: true };
  try {
    const s = JSON.parse(sessionStorage.getItem(BUZZ_KEY));
    return s && typeof s.tok === 'string' ? s : null;
  } catch (e) { return null; }
}

function buzzAuthHeaders() {
  const s = buzzStored();
  return (state.buzz || state.scoresheets) && s && !s.open ? { Authorization: 'Buzz ' + s.tok } : {};
}

// Text of every tiebreaker the tournament read, for the Replacements view:
// {text} once the tournament has closed, {closed: false} before, or
// {text: null} when it can't be had (none stored, older games).
let buzzTiebreakers = null;
function fetchBuzzTiebreakers() {
  if (!buzzTiebreakers) {
    buzzTiebreakers = (async () => {
      let res = await pub('/pub/' + slug + '/qtiebreakers', { headers: buzzAuthHeaders() });
      if (res instanceof Response) res = await res.json();
      return { text: res && Array.isArray(res.tossups) ? res : null };
    })().catch((e) => {
      buzzTiebreakers = null;
      return String(e.message).includes('not closed') ? { closed: false } : { text: null };
    });
  }
  return buzzTiebreakers;
}

function fetchBuzzPacket(round) {
  if (!buzzPackets[round]) {
    buzzPackets[round] = (async () => {
      return (await staticBuzzPacket(round)) || readPacket(await pub('/pub/' + slug + '/qpacket?round=' + round,
        { headers: buzzAuthHeaders() }), 'round ' + round);
    })().catch((e) => { delete buzzPackets[round]; throw e; });
  }
  return buzzPackets[round];
}

// The buzzpoints key: in the state with No password, else this device's
// copy for the current password, else (unlocked before there was one) one
// /unlock to get it.
function storedReadKey() {
  if (state.buzz_key) return state.buzz_key;
  try {
    const x = JSON.parse(localStorage.getItem(BUZZ_READ_KEY));
    return x && x.v === state.buzz_v && typeof x.k === 'string' ? x.k : null;
  } catch (e) { return null; }
}
function keepReadKey(k) {
  try { localStorage.setItem(BUZZ_READ_KEY, JSON.stringify({ v: state.buzz_v, k })); } catch (e) { /* private window */ }
}
let readKeyAsked = null;
async function buzzReadKey() {
  const k = storedReadKey();
  if (k || !buzzStored() || usingStaticData()) return k;
  if (!readKeyAsked) {
    readKeyAsked = pub('/pub/' + slug + '/unlock', { headers: buzzAuthHeaders() })
      .then((out) => { if (out && out.key) keepReadKey(out.key); return storedReadKey(); }, () => null);
  }
  return readKeyAsked;
}
// A finished round's packet from its file on qb-td-live, or null to read
// it through the Worker (no file yet, no key, or a file that won't open).
async function staticBuzzPacket(round) {
  const h = state.buzz_files && state.buzz_files[round];
  if (!h || !LIVE || usingStaticData()) return null;
  try {
    const k = await buzzReadKey();
    if (!k) return null;
    const res = await fetch(`${LIVE}/q/${encodeURIComponent(slug)}/${round}-${h}.bin`);
    if (!res.ok) return null;
    const bytes = new Uint8Array(await res.arrayBuffer());
    const key = await crypto.subtle.importKey('raw', Uint8Array.from(atob(k), (c) => c.charCodeAt(0)), 'AES-GCM', false, ['decrypt']);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.subarray(0, 12) }, key, bytes.subarray(12));
    return await readPacket(new Response(plain), 'round ' + round);
  } catch (e) { return null; }
}

async function tryBuzzKey(pw) {
  if (!pw) return;
  // On a current tournament this runs PBKDF2 — a second or so on a phone,
  // so it gets a message; older ones send the password itself and return
  // immediately.
  let tok;
  try {
    if (state.buzz_kdf) say('Checking password');
    tok = await buzzToken(pw, state.buzz_kdf);
  } catch (e) { say('Could not check the password', true); return; }
  sessionStorage.setItem(BUZZ_KEY, JSON.stringify({ tok, v: state.buzz_v }));
  // The unlock route proves the password and, with buzzpoints on, hands
  // out the key that opens finished rounds on qb-td-live. A frozen
  // archive has no Worker: a finished round's packet proves it there.
  const probe = (state.buzz_done || []).filter((n) =>
    (state.packet_rounds || []).includes(n))[0];
  const check = !usingStaticData()
    ? () => pub('/pub/' + slug + '/unlock', { headers: buzzAuthHeaders() }).then((out) => { if (out && out.key) keepReadKey(out.key); })
    : probe !== undefined ? () => fetchBuzzPacket(probe) : null;
  if (check) {
    try { await check(); }
    catch (e) {
      const m = String(e.message);
      // a rejected key and a hit attempt cap both mean "not unlocked", so
      // neither should leave a stored key behind
      if (m.includes('bad password') || m.includes('too many attempts')) {
        sessionStorage.removeItem(BUZZ_KEY);
        say(m.includes('too many') ? m : 'Bad password', true);
        return;
      } // other failures (no packet etc.): let the tab render what it can
    }
  }
  say('');
  render();
}

const buzzDoneSet = () => new Set(state.buzz_done || []);
const buzzEntries = () => {
  const done = buzzDoneSet();
  return rawEntries.filter((e) => done.has(e.round));
};

function wire(box, attr, pick) {
  box.querySelectorAll(`[data-${attr}]`).forEach((el) => {
    el.onclick = (e) => { e.preventDefault(); pick(el.dataset[attr]); render(); };
  });
}
/* ---------- buzzpoints tab ---------- */

function renderBuzzSummary(box) {
  box.innerHTML = buzzSummaryHtml(buzzSummary(buzzEntries()));
}

// A packet, or null when it can't be read (the numbers still render);
// false when the stored key was rejected, which re-asks for it.
async function buzzPacketOrNull(round) {
  try { return await fetchBuzzPacket(round); }
  catch (e) {
    if (String(e.message).includes('bad password')) {
      sessionStorage.removeItem(BUZZ_KEY);
      render();
      return false;
    }
    return null;
  }
}

async function renderBuzzRound(box, round) {
  if (!buzzDoneSet().has(round)) {
    box.innerHTML = '<div class="muted">Round in progress</div>';
    return;
  }
  const tossups = roundTossupBuzzes(rawEntries, round);
  const bonuses = roundBonuses(rawEntries, round);
  if (!tossups.length && !bonuses.length) {
    box.innerHTML = '<div class="muted">No games this round</div>';
    return;
  }
  box.innerHTML = '<div class="muted">Loading packet</div>';
  const packet = await buzzPacketOrNull(round);
  if (packet === false) return;
  if (tab !== 'buzz' || buzzMode !== 'round' || buzzView !== round) return; // user moved on mid-fetch
  box.innerHTML = roundHtml(tossups, bonuses, packet);
}

// Every finished round's tossups and bonuses in one category, each row
// expanding exactly as it does in its round.
function buzzCategoryIndex(rounds) {
  return categoryQuestions(catmap, rounds, '', '',
    (n) => roundTossupBuzzes(rawEntries, n), (n) => roundBonuses(rawEntries, n));
}

async function renderBuzzCategory(box, rounds) {
  const all = buzzCategoryIndex(rounds);
  const items = all.tossups.map((t) => ({ cat: t.cat, sub: t.sub, sub2: t.sub2, n: 1 }))
    .concat(all.bonuses.map((b) => ({ cat: b.cat, sub: b.sub, sub2: b.sub2, n: 0 })));
  if (!items.length) { box.innerHTML = '<div class="muted">No categorized questions yet</div>'; return; }
  const cats = [...new Set(items.map((i) => i.cat))].sort(catCompare);
  if (!cats.includes(buzzCat)) { buzzCat = cats[0]; buzzSub = ''; buzzSub2 = ''; }
  const pick = (q) => q.cat === buzzCat && (!buzzSub || q.sub === buzzSub) && (!buzzSub2 || q.sub2 === buzzSub2);
  const tossups = all.tossups.filter(pick);
  const bonuses = all.bonuses.filter(pick);
  // no All here: every category at once is just every round again
  const filter = catChipsHtml(items, [buzzCat, buzzSub, buzzSub2], ['buzzcat', 'buzzsub', 'buzzsub2'], false);
  box.innerHTML = `${filter}<div id="buzzcatout"><div class="muted">Loading packets</div></div>`;
  wire(box, 'buzzcat', (v) => { buzzCat = v; buzzSub = ''; buzzSub2 = ''; });
  wire(box, 'buzzsub', (v) => { buzzSub = v; buzzSub2 = ''; });
  wire(box, 'buzzsub2', (v) => { buzzSub2 = v; });
  const at = { cat: buzzCat, sub: buzzSub, sub2: buzzSub2 };
  const want = [...new Set([...tossups, ...bonuses].map((q) => q.round))];
  const packets = new Map();
  for (const [n, p] of await Promise.all(want.map(async (n) => [n, await buzzPacketOrNull(n)]))) {
    if (p === false) return;
    packets.set(n, p);
  }
  if (tab !== 'buzz' || buzzMode !== 'category' || buzzCat !== at.cat || buzzSub !== at.sub
    || buzzSub2 !== at.sub2) return;
  const out = box.querySelector('#buzzcatout');
  if (!out) return;
  out.innerHTML = `
    <div class="rhead">Tossups <span class="muted">${tossups.length}</span></div>
    ${tossups.map((t) => tossupHtml(t.tossup, t.buzzes, packets.get(t.round), undefined,
      `R${t.round} T${t.tossup}`)).join('') || '<div class="muted">None</div>'}
    <div class="rhead" style="margin-top:18px">Bonuses <span class="muted">${bonuses.length}</span></div>
    ${bonuses.map((b) => bonusHtml(b.bonus, b.results, packets.get(b.round),
      { label: `R${b.round} B${b.bonus}`, nest: false })).join('') || '<div class="muted">None</div>'}`;
}

// By Player (one player's buzzes) and By Team (the team's buzzes and the
// bonuses it heard): each finished round they played, laid out as in By
// Round with only their side kept.
async function renderBuzzSide(box, rounds, byPlayer) {
  const rows = buzzSummary(buzzEntries());
  const teams = [...new Set(rows.map((p) => p.team))].sort((a, b) => a.localeCompare(b));
  if (!teams.length) { box.innerHTML = '<div class="muted">No buzzes yet</div>'; return; }
  if (!teams.includes(buzzTeam)) { buzzTeam = teams[0]; buzzPlayer = ''; }
  // every player who buzzed, by team; By Player picks one of them
  const players = rows.map((p) => ({ name: p.player, team: p.team }))
    .sort((a, b) => a.team.localeCompare(b.team) || a.name.localeCompare(b.name));
  let cur = players.findIndex((p) => p.team === buzzTeam && p.name === buzzPlayer);
  if (byPlayer && cur < 0) {
    cur = Math.max(0, players.findIndex((p) => p.team === buzzTeam));
    buzzPlayer = players[cur].name;
  }
  const at = { mode: buzzMode, team: buzzTeam, player: byPlayer ? buzzPlayer : '' };
  const side = sideRounds(rawEntries, rounds, at.team, at.player);
  // a dropdown, not chips: a big field's teams would wrap to rows of them
  box.innerHTML = `
    <div style="margin-bottom:10px">${byPlayer ? pickerHtml('buzzplayersel', players, cur) : `
      <select id="buzzteamsel" aria-label="Team">
        ${teams.map((t, i) => `<option value="${i}" ${t === buzzTeam ? 'selected' : ''}>${esc(t)}</option>`).join('')}
      </select>`}
    </div>
    <div id="buzzsideout"><div class="muted">Loading packets</div></div>`;
  if (byPlayer) {
    wirePicker('buzzplayersel', players, cur, (p) => { buzzTeam = p.team; buzzPlayer = p.name; }, render);
  } else {
    $('buzzteamsel').onchange = () => {
      buzzTeam = teams[Number($('buzzteamsel').value)];
      buzzPlayer = '';
      render();
    };
  }
  const packets = new Map();
  for (const [n, p] of await Promise.all(side.map(async ({ round: n }) => [n, await buzzPacketOrNull(n)]))) {
    if (p === false) return;
    packets.set(n, p);
  }
  if (tab !== 'buzz' || buzzMode !== at.mode || buzzTeam !== at.team
    || (byPlayer && buzzPlayer !== at.player)) return; // user moved on mid-fetch
  const out = box.querySelector('#buzzsideout');
  if (!out) return;
  out.innerHTML = side.map((r, i) => `
    <div class="rhead"${i ? ' style="margin-top:18px"' : ''}>${roundLabel(r.round)}</div>
    ${roundHtml(r.tossups, r.bonuses, packets.get(r.round))}`).join('')
    || '<div class="muted">No buzzes yet</div>';
}

async function renderBuzzReplacements(box, read) {
  box.innerHTML = '<div class="muted">Loading replacements</div>';
  const got = await fetchBuzzTiebreakers();
  if (tab !== 'buzz' || buzzMode !== 'replacements') return; // user moved on mid-fetch
  if (got.closed === false) {
    box.innerHTML = '<div class="muted">Replacement questions are not available yet.</div>';
    return;
  }
  box.innerHTML = replacementsHtml(read, got.text);
}

function renderBuzz(box) {
  if (!state.buzz) { box.innerHTML = '<div class="muted">Not enabled</div>'; return; }
  if (!buzzStored()) {
    box.innerHTML = `<div class="row">
      <input id="buzzpw" ${CODE_FIELD} placeholder="Password">
      <button id="buzzgo" class="primary">View</button>
    </div>`;
    $('buzzgo').onclick = () => tryBuzzKey($('buzzpw').value);
    $('buzzpw').onkeydown = (e) => { if (e.key === 'Enter') tryBuzzKey($('buzzpw').value); };
    return;
  }
  const done = buzzDoneSet();
  const rounds = (state.packet_rounds || []).filter((n) => done.has(n));
  const pending = (state.packet_rounds || []).filter((n) => !done.has(n));
  // By Category needs the category map, which docx packets don't give
  const byCat = Boolean(catmap);
  if (buzzMode === 'category' && !byCat) buzzMode = 'round';
  if (buzzMode === 'round' && !rounds.includes(buzzView)) {
    if (rounds.length) buzzView = rounds[rounds.length - 1];
    else buzzMode = 'summary';
  }
  // tiebreakers read anywhere: their own view, opened once the tournament closes
  const replacements = tiebreakerBuzzes(rawEntries);
  const anyReplacements = replacements.tossups.length + replacements.bonuses.length > 0;
  if (buzzMode === 'replacements' && !anyReplacements) buzzMode = 'round';
  box.innerHTML = `
    ${viewsHtml([{ v: 'round', label: 'By Round' },
      ...(byCat ? [{ v: 'category', label: 'By Category' }] : []),
      { v: 'player', label: 'By Player' }, { v: 'team', label: 'By Team' },
      ...(anyReplacements ? [{ v: 'replacements', label: 'Replacements' }] : []),
      { grow: true }, { v: 'summary', label: 'Summary' }], buzzMode, 'buzzmode')}
    ${buzzMode === 'round' ? `<div class="chipstack">${chipsHtml([
      ...rounds.map((n) => ({ v: String(n), label: roundLabel(n) })),
      ...pending.map((n) => ({ off: true, label: `${roundLabel(n)} in progress` })),
    ], String(buzzView), 'buzzround')}</div>` : ''}
    <div id="buzzout"></div>`;
  wire(box, 'buzzmode', (v) => { buzzMode = v; });
  wire(box, 'buzzround', (v) => { buzzView = Number(v); });
  if (buzzMode === 'summary') renderBuzzSummary($('buzzout'));
  else if (buzzMode === 'replacements') renderBuzzReplacements($('buzzout'), replacements);
  else if (buzzMode === 'category') renderBuzzCategory($('buzzout'), rounds);
  else if (buzzMode === 'player' || buzzMode === 'team') renderBuzzSide($('buzzout'), rounds, buzzMode === 'player');
  else renderBuzzRound($('buzzout'), buzzView);
}

/* ---------- categories tab ---------- */

// The 15 column only when there are powers to count: the format has them,
// or (an older game, a changed format) someone got one anyway.
function showPowers(lines) {
  // a state without a format (the demo fixture, older data) goes by the lines
  if (!state.format || !Object.keys(state.format).length) return lines.some((l) => l.powers);
  const f = effectiveFormat(state.format);
  return Boolean((f.powers || []).length) || lines.some((l) => l.powers);
}
// The category filter every view shares: categories as read, with how
// many tossups each had (distinct questions, not readings: with two rooms
// every tossup is read twice).
function catFilterHtml(q) {
  const items = q.tossups.map((r) => ({ cat: r.cat, sub: r.sub, sub2: r.sub2, n: r.questions }))
    .concat(q.bonuses.map((r) => ({ cat: r.cat, sub: r.sub, sub2: r.sub2, n: 0 })));
  const cats = new Set(items.map((i) => i.cat));
  if (catSel && !cats.has(catSel)) { catSel = ''; catSubSel = ''; catSub2Sel = ''; }
  return catChipsHtml(items, [catSel, catSubSel, catSub2Sel], ['cat', 'catsub', 'catsub2']);
}
function wireCatFilter(box) {
  wire(box, 'cat', (v) => { catSel = v; catSubSel = ''; catSub2Sel = ''; });
  wire(box, 'catsub', (v) => { catSubSel = v; catSub2Sel = ''; });
  wire(box, 'catsub2', (v) => { catSub2Sel = v; });
}
const noneHere = '<div class="muted">No buzzes in this category</div>';

function renderByCategory(box, rows, q) {
  const lines = catPlayerLines(rows, catSel, catSubSel, catSub2Sel);
  const pw = showPowers(lines);
  // on a phone the team rides under the player's name (pub.css)
  box.innerHTML = `${catFilterHtml(q)}
    ${lines.length ? `<div class="tablewrap"><table class="cattable" data-sort="catplayers" data-sort-by="Pts">
      <tr><th class="name">Player</th><th class="name teamcol">Team</th>${catHead(pw)}</tr>
      ${lines.map((l) =>
        `<tr><td class="name">${esc(l.player)}<span class="subteam">${esc(l.team)}</span></td>`
        + `<td class="name muted teamcol">${esc(l.team)}</td>${lineCells(l, pw)}</tr>`).join('')}
    </table></div>` : noneHere}`;
  wireCatFilter(box);
  sortTables(box, statSorts);
}

function renderByTeam(box, teamRows, q) {
  const lines = catTeamLines(teamRows, catSel, catSubSel, catSub2Sel);
  const pw = showPowers(lines);
  box.innerHTML = `${catFilterHtml(q)}
    ${lines.length ? `<div class="tablewrap"><table data-sort="catteams">
      <tr><th class="name">Team</th>${catHead(pw)}<th class="num">Bonuses</th><th class="num">Bpts</th><th class="num">PPB</th></tr>
      ${lines.map((l) =>
        `<tr><td class="name">${esc(l.team)}</td>${lineCells(l, pw)}<td class="num">${l.bh}</td>`
        + `<td class="num">${l.bpts}</td><td class="num">${l.ppb === null ? '–' : l.ppb.toFixed(2)}</td></tr>`).join('')}
    </table></div>` : noneHere}`;
  wireCatFilter(box);
  sortTables(box, statSorts);
}

function renderByPlayer(box, rows) {
  const players = [...new Map(rows.map((r) =>
    [JSON.stringify([r.team, r.player]), { team: r.team, player: r.player }])).values()]
    .sort((a, b) => a.team < b.team ? -1 : a.team > b.team ? 1 : a.player < b.player ? -1 : 1);
  if (!catPlayerSel
    || !players.some((p) => p.team === catPlayerSel.team && p.player === catPlayerSel.player)) {
    catPlayerSel = players[0];
  }
  const items = players.map((p) => ({ name: p.player, team: p.team }));
  const cur = players.findIndex((p) => p.team === catPlayerSel.team && p.player === catPlayerSel.player);
  const bd = catBreakdown(rows, catPlayerSel.team, catPlayerSel.player);
  const pw = showPowers(bd.map((b) => b.line));
  box.innerHTML = `
    <div style="margin-bottom:10px">${pickerHtml('catplayersel', items, cur)}</div>
    <div class="tablewrap"><table>
      <tr><th>Category</th>${catHead(pw)}</tr>
      ${bd.map(({ cat, line, subs }) =>
        `<tr><td><b>${esc(cat)}</b></td>${lineCells(line, pw)}</tr>`
        + subs.map(({ sub, line: sl, subs: s2 }) =>
          `<tr class="muted"><td style="padding-left:28px">${esc(sub)}</td>${lineCells(sl, pw)}</tr>`
          + s2.map(({ sub: x, line: l2 }) =>
            `<tr class="muted"><td style="padding-left:48px">${esc(x)}</td>${lineCells(l2, pw)}</tr>`).join('')).join('')
      ).join('')}
    </table></div>`;
  wirePicker('catplayersel', items, cur, (p) => { catPlayerSel = players[items.indexOf(p)]; }, render);
}

// How each category's questions played (newstats.js questionsHtml)
function renderQuestions(box, q) {
  box.innerHTML = questionsHtml(q, [catSel, catSubSel, catSub2Sel], catFilterHtml(q));
  wireCatFilter(box);
}

function renderCats(box) {
  if (!catmap) { box.innerHTML = '<div class="muted">No categories</div>'; return; }
  const q = categoryQuestionStats(rawEntries, catmap);
  if (!q.tossups.length && !q.bonuses.length) { box.innerHTML = '<div class="muted">No games yet</div>'; return; }
  box.innerHTML = `
    ${viewsHtml([{ v: 'cat', label: 'Players' }, { v: 'team', label: 'Teams' },
      { v: 'player', label: 'By Player' }, { v: 'questions', label: 'Questions' }], catView, 'catview')}
    <div id="catbody"></div>`;
  wire(box, 'catview', (v) => { catView = v; });
  const rows = categoryStats(rawEntries, catmap);
  if (catView === 'questions') renderQuestions($('catbody'), q);
  else if (catView === 'team') renderByTeam($('catbody'), categoryTeamStats(rawEntries, catmap), q);
  else if (catView === 'player') {
    if (rows.length) renderByPlayer($('catbody'), rows);
    else $('catbody').innerHTML = '<div class="muted">No buzzes yet</div>';
  } else renderByCategory($('catbody'), rows, q);
}

/* ---------- stats tab ---------- */

// Games the Worker has accepted that the stats below don't include yet.
// Normally this is the minute between a room uploading and the cron
// folding that game into its round; a count that sticks around means a
// game's public copy is missing, which the TO's rebuild button fixes.
// Either way it beats silently showing fewer games than were played.
function pendingNote() {
  const n = (state.files || []).filter((f) => !loadedIds.has(f.id)).length;
  if (!n) return '';
  return `<div class="muted">${n} game${n === 1 ? '' : 's'} just in. `
    + 'Please wait for a minute before refreshing.</div>';
}

// The stats tab has two layouts, picked per viewer. Classic, the default,
// is the YellowFruit-style report (engine/report.js): the same six pages
// the TO can download, shown in place. New draws the same six in the
// page's own style (standings per pool when there are pools) from
// report.js reportData, so the two layouts always show the same numbers.
// Its links work like Classic's: a team, player, game or round opens on
// its own page, marked with a bar and a link back to where you were.
const STATS_LAYOUT_KEY = 'qbtdStatsLayout';
const STAND_VIEW_KEY = 'qbtdStandView';
// Scoresheets toggle: a viewer's show/hide, kept once unlocked (on by
// default); sheetAsk: the password field beside it is open
const SHEETS_KEY = 'qbtdSheets';
let sheetAsk = false;
const sheetsShown = () => readPref(SHEETS_KEY) !== 'off';
let standView = null;      // New layout, pools: 'table' | 'grid', for every pool at once
let statsLayout = null;    // 'classic' | 'new'
let statsSec = 'standings'; // New layout: a NEW_SECS key
let report = null;      // the Classic report mounted (reportframe.js mountReport)
let reportStart = null; // the place it opened at, its history entry until it says where it is
let pendingGo = null;   // {place, y}: a history entry to show in the report
const NEW_SECS = [['standings', 'Standings'], ['individuals', 'Individuals'], ['games', 'Scoreboard'],
  ['teams', 'Teams'], ['players', 'Players'], ['rounds', 'Rounds']];
// What a followed link landed on, marked: its data-at, the id it shares
// with the Classic layout (so a history entry opens in either), and the
// page it was followed from when that was another (a Classic page key, or
// schedule), for the link back. goId: the New id just followed to, read
// for its data-at once drawn.
let newAt = null;
let newFrom = null;
let goId = null;
// the number column each sortable table is ordered by (newstats.js sortTables)
const statSorts = new Map();

// The New layout's stage pick: a stage's name, or 'combined'; null until
// the viewer picks (pickStage then opens the stage being played)
let statStage = null;
// the stages offered in the order they're played (Prelims, then
// Playoffs; Combined after them), each with its own rounds (Combined
// needs the final places, so no stages without them)
function statStages(all) {
  if (!all.stageStandings || !all.combined) return [];
  const out = [];
  for (const sec of all.stageStandings) if (!out.some((x) => x.name === sec.stage)) out.push({ name: sec.stage, own: sec.own });
  return out.reverse(); // stageStandings run latest first
}
// the viewer's pick while it's offered; else Combined once the tournament
// is over, or the stage of the round being played, or the latest. A grid
// is one stage's games: never Combined
function pickStage(stages, grid) {
  if (!stages.length) return null;
  const offered = (v) => (v === 'combined' ? !grid : stages.some((x) => x.name === v));
  if (statStage && offered(statStage)) return statStage;
  if (finished() && !grid) return 'combined';
  const cur = liveRound();
  return (stages.find((x) => x.own && x.own.includes(cur)) || stages[stages.length - 1]).name;
}

function newStandings(rd, ids, vals, pp, { chips = '', stage = null } = {}) {
  const table = (teams, ranked) => `<div class="tablewrap"><table class="nstats" data-sort="standings">
    <thead><tr><th class="nrkcol"></th><th class="name nstick">Team</th><th class="num g0">W</th><th class="num">L</th>${rd.anyTies ? '<th class="num">T</th>' : ''}
      <th class="num g0" title="Points scored in regulation per ${rd.regTossups} regulation tossups heard">${pp}</th>
      ${vals.map((v, i) => `<th class="num${i ? '' : ' g0'}">${v}</th>`).join('')}
      <th class="num" title="Tossups heard in regulation">TUH</th><th class="num g0" title="Points per bonus">PPB</th></tr></thead>
    <tbody>${teams.map((tm, i) => `<tr>
      <td class="muted nrkcol">${ranked ? esc(tm.rank) : i + 1}</td>
      <td class="name nstick">${rk(ranked ? tm.rank : i + 1)}${goLink('teams', ids.team(tm.name), esc(tm.name))}${markTags(tm)}</td>
      <td class="num g0">${tm.w}</td><td class="num">${tm.l}</td>${rd.anyTies ? `<td class="num">${tm.t}</td>` : ''}
      <td class="num g0">${fx(tm.pp, 1)}</td>
      ${vals.map((v, j) => `<td class="num${j ? '' : ' g0'}">${tm.counts[v] || 0}</td>`).join('')}
      <td class="num">${tm.regTuh}</td><td class="num g0">${fx(tm.ppb, 2)}</td></tr>`).join('')}</tbody>
  </table></div>`;
  // by stage and pool, as the Classic report heads them: the latest stage
  // first, a table per pool counting its stage's games (and the games
  // carried into it), ranked as YF ranks them
  if (stage === 'combined') {
    const views = rd.stageStandings.some((sec) => sec.pools.length > 1)
      ? `<span class="poolsep"></span>${chipsHtml([{ v: 'table', label: 'Table' }, { v: 'grid', label: 'Grid' }], 'table', 'standview')}` : '';
    return `<div class="poolbar">${chips}${views}</div>${table(rd.combined, true)}`;
  }
  if (rd.stageStandings) return stagedStandings(rd, ids, table, { chips, stage });
  // a schedule the stages can't be read from: per prelim pool, as before;
  // teams in none go last
  const pools = (schedule && schedule.pools) || {};
  const keys = Object.keys(pools).sort();
  if (keys.length < 2) return table(rd.teams, true);
  const inPool = new Set(keys.flatMap((k) => pools[k]));
  // one switch for every pool: all tables, or all grids of who has played whom
  if (!standView) standView = readPref(STAND_VIEW_KEY) === 'grid' ? 'grid' : 'table';
  const grid = standView === 'grid';
  return `<div class="poolbar">${chipsHtml([{ v: 'table', label: 'Table' }, { v: 'grid', label: 'Grid' }], standView, 'standview')}</div>`
    + (grid ? poolGrids(rd, ids, keys.map((k) => ['Pool ' + k, rd.teams.filter((t) => pools[k].includes(t.name))])
      .filter(([, teams]) => teams.length)) : '')
    + (grid ? [] : keys.map((k) => ['Pool ' + k, rd.teams.filter((t) => pools[k].includes(t.name))]))
      .concat([['Other teams', rd.teams.filter((t) => !inPool.has(t.name))]])
      .filter(([, teams]) => teams.length)
      .map(([name, teams]) => `<h3 class="poolhead">${esc(name)}</h3>${table(teams, false)}`).join('');
}

// "Illinois A" -> "Ill A", "Notre Dame B" -> "ND B", "University of Iowa A"
// -> "Iowa A": a team's name short enough to head a grid column.
function shortTeam(name) {
  const words = String(name).trim().split(/\s+/);
  const tail = words.length > 1 && /^[A-Z0-9]{1,2}$/.test(words[words.length - 1]) ? ' ' + words.pop() : '';
  const base = words.filter((w, i) => !(/^(of|the|at)$/i.test(w) || (i === 0 && /^(university|college)$/i.test(w) && words.length > 1)));
  const use = base.length ? base : words;
  const core = use.length > 1 ? use.map((w) => w[0].toUpperCase()).join('')
    : use[0].length > 5 ? use[0].slice(0, 3) : use[0];
  return core + tail;
}

// The standings by stage: a heading per stage when there are several, a
// table (or grid) per pool. One switch, Table or Grid, for every pool.
function stagedStandings(rd, ids, table, { chips = '', stage = null } = {}) {
  const secs = stage ? rd.stageStandings.filter((sec) => sec.stage === stage) : rd.stageStandings;
  const anyPools = secs.some((sec) => sec.pools.length > 1);
  if (!standView) standView = readPref(STAND_VIEW_KEY) === 'grid' ? 'grid' : 'table';
  const grid = standView === 'grid' && anyPools;
  const row = new Map(rd.teams.map((t) => [t.name, t]));
  const views = anyPools ? chipsHtml([{ v: 'table', label: 'Table' }, { v: 'grid', label: 'Grid' }], standView, 'standview') : '';
  return (chips || views ? `<div class="poolbar">${chips}${chips && views ? '<span class="poolsep"></span>' : ''}${views}</div>` : '')
    + secs.map((sec) => `${secs.length > 1 ? `<h2 class="stagehead">${esc(sec.name)}</h2>` : ''}${grid
      ? poolGrids(rd, ids, sec.pools.map((pl) => [pl.name, pl.teams.map((t) => row.get(t.name)).filter(Boolean), pl.rounds]))
      : sec.pools.map((pl) => `${sec.pools.length > 1 ? `<h3 class="poolhead">${esc(pl.name)}</h3>` : ''}${table(pl.teams, true)}`).join('')}`).join('');
}

// Every pool's grid, in one table so the squares line up from pool to
// pool whatever the length of each pool's team names.
function poolGrids(rd, ids, pools) {
  const span = 2 + Math.max(...pools.map(([, teams]) => teams.length));
  return `<div class="tablewrap pgridwrap"><table class="pgrid">${pools.map(([name, teams, rounds]) => `<tbody>
    <tr><td class="pghead" colspan="${span}"><h3 class="poolhead">${esc(name)}</h3></td></tr>
    ${poolGrid(rd, ids, teams, rounds)}</tbody>`).join('')}
  </table></div>`;
}

// One pool as a square grid, teams in standings order down the side and
// across the top. A square is the row team's game against the column
// team in the pool's rounds (`rounds`; the first phase's when not given):
// both scores once played (a link to the game), else the round it is
// scheduled for. The record at the end counts the grid's own games.
function poolGrid(rd, ids, teams, rounds = null) {
  const allRounds = schedule.phases.flatMap((ph) => ph.rounds);
  const poolRounds = new Set(rounds || schedule.phases[0].rounds.map((r) => r.round));
  const shownRounds = allRounds.filter((r) => poolRounds.has(r.round));
  const names = new Set(teams.map((t) => t.name));
  const key = (x, y) => (x < y ? x + '\n' + y : y + '\n' + x);
  const played = new Map(); // pair -> the game (the first, should a pair meet twice)
  for (const g of rd.games) {
    const [a, b] = g.teams;
    if (!poolRounds.has(g.round) || !names.has(a.name) || !names.has(b.name)) continue;
    if (!played.has(key(a.name, b.name))) played.set(key(a.name, b.name), g);
  }
  const due = new Map(); // pair -> round
  for (const r of shownRounds) {
    for (const g of r.games) {
      const a = g.a && g.a.team;
      const b = g.b && g.b.team;
      if (a && b && names.has(a) && names.has(b) && !due.has(key(a, b))) due.set(key(a, b), r.round);
    }
  }
  const cell = (tm, o) => {
    if (tm === o) return '<td class="self"></td>';
    const g = played.get(key(tm.name, o.name));
    if (!g) {
      const r = due.get(key(tm.name, o.name));
      return r ? `<td class="todo" title="Round ${r}">R${r}</td>` : '<td class="todo"></td>';
    }
    const me = g.teams.find((x) => x.name === tm.name);
    const them = g.teams.find((x) => x.name === o.name);
    const res = resultOf(me, them);
    const cls = res === 'W' ? 'won' : res === 'L' ? 'lost' : '';
    if (g.forfeit) {
      const tip = res === 'W' ? `${tm.name} wins by forfeit` : `${tm.name} forfeits to ${o.name}`;
      return `<td class="${cls}" title="${esc(tip)}">${goLink('games', ids.game(g.id), res === 'W' ? 'W' : 'FF')}</td>`;
    }
    const tip = `${tm.name} ${me.points}, ${o.name} ${them.points}`;
    return `<td class="${cls}" title="${esc(tip)}">${
      goLink('games', ids.game(g.id), `${me.points}<span class="opp">${them.points}</span>`)}</td>`;
  };
  const rec = (tm) => {
    let w = 0;
    let l = 0;
    for (const o of teams) {
      const g = o === tm ? null : played.get(key(tm.name, o.name));
      if (!g) continue;
      const res = resultOf(g.teams.find((x) => x.name === tm.name), g.teams.find((x) => x.name === o.name));
      if (res === 'W') w++; else if (res === 'L') l++;
    }
    return `${w}\u2013${l}`;
  };
  return `<tr><th></th>${teams.map((t) => `<th class="colh" title="${esc(t.name)}">${esc(shortTeam(t.name))}</th>`).join('')}<th class="colh">W\u2013L</th></tr>
    ${teams.map((tm) => `<tr><th class="rowh">${goLink('teams', ids.team(tm.name), esc(tm.name))}</th>${
      teams.map((o) => cell(tm, o)).join('')}<td class="rec">${rec(tm)}</td></tr>`).join('')}`;
}

// the Scoresheets switch: on/off once unlocked; locked, it is off with a
// closed padlock, and pressing it opens the password field
const LOCK_SVG = '<svg class="swlock" viewBox="0 0 12 14" width="11" height="13" aria-hidden="true">'
  + '<path d="M3 6V4a3 3 0 0 1 6 0v2" fill="none" stroke="currentColor" stroke-width="1.6"/>'
  + '<rect x="1" y="6" width="10" height="7.5" rx="1.5" fill="currentColor"/></svg>';
const sheetSwitch = (on, locked) => `<button id="sheetchip" class="sw${on ? ' on' : ''}${locked ? ' locked' : ''}" role="switch"
  aria-checked="${on}" title="${locked ? 'Locked: enter the password to see detailed scoresheets' : on ? 'Hide detailed scoresheets' : 'Show detailed scoresheets'}">${
  locked ? LOCK_SVG : ''}<span>Detailed scoresheets</span><span class="swtrack"><span class="swknob"></span></span><span class="swstate">${
  locked ? 'Locked' : on ? 'On' : 'Off'}</span></button>`;

// Scoresheets are behind the stats password, a viewer can switch them
// off, and a round's appear only once all its games are in (buzz_done,
// the buzzpoints rule). For one reportData game: null (none), 'wait' (its
// round is still being played) or the scoresheet.
function sheetOf(g, regTossups) {
  if (!state.scoresheets || !buzzStored() || !sheetsShown()) return null;
  if (!buzzDoneSet().has(g.round)) return 'wait';
  const e = rawEntries.find((x) => x.id === g.fileId);
  const cr = catmap && catmap.rounds && catmap.rounds[String(g.round)];
  return (e && buildScoresheet(e.qbj, cr ? cr.t : null, regTossups)) || null;
}
const sheetWait = (g) => `<p class="muted sxwait">The detailed scoresheet will appear when all ${isTbRound(g.round) ? roundLabel(g.round) : 'round ' + g.round} games finish.</p>`;
// the switch and, while locked and asked, the password field beside it
function sheetToggle() {
  if (!state.scoresheets) return '';
  const open = Boolean(buzzStored());
  return `<span class="sxtoggle">${!open && sheetAsk
    ? `<input id="sheetpw" ${CODE_FIELD} placeholder="Password" size="12" aria-label="Detailed scoresheet password">
       <button id="sheetgo" class="small primary">View</button>` : ''}${sheetSwitch(open && sheetsShown(), !open)}</span>`;
}
// The switch's handlers, for whichever layout drew it. A redraw remounts
// the Classic report, so its place (page and scroll) is kept first.
function wireSheetToggle() {
  const keep = () => { const rb = $('reporthost'); if (rb && !rb.hidden) pendingPlace = reportPlace(rb); };
  if ($('sheetchip')) {
    $('sheetchip').onclick = () => {
      keep();
      if (buzzStored()) { savePref(SHEETS_KEY, sheetsShown() ? 'off' : 'on'); render(); return; }
      sheetAsk = !sheetAsk;
      render();
      if ($('sheetpw')) $('sheetpw').focus();
    };
  }
  if ($('sheetgo')) {
    // a right password redraws (tryBuzzKey), at the place kept here; once
    // unlocked the field is gone, so sheetAsk can simply reset
    const go = async () => {
      keep();
      await tryBuzzKey($('sheetpw') ? $('sheetpw').value : '');
      if (buzzStored()) sheetAsk = false;
    };
    $('sheetgo').onclick = go;
    $('sheetpw').onkeydown = (e) => { if (e.key === 'Enter') go(); };
  }
}

// The Classic report is YellowFruit's, and the files a TD downloads must
// stay byte-identical to YF's own (engine/report.js), so scoresheets are
// added to the in-page copy only, on the Scoreboard page laid out as New
// lays it out: the game's tables stacked on the left (the two team tables
// one above the other, then bonuses), the scoresheet on the right, which
// drops below them on a narrow screen. The report is its own document (reportframe.js), so
// they carry their styles in: the page's own scoresheet rules, with the
// theme's colours.
function sheetFrameCss() {
  const rules = [];
  for (const sheet of document.styleSheets) {
    let list;
    try { list = sheet.cssRules; } catch (e) { continue; }
    for (const r of list) if (/\.(sx|cf)\b|\.sxsubs|\.sxwait/.test(r.cssText)) rules.push(r.cssText);
  }
  const cs = getComputedStyle(document.documentElement);
  const vars = ['--fg', '--muted', '--line', '--hover-bg', '--c-sci', '--c-lit', '--c-hist', '--c-fa', '--c-rmp', '--c-oth']
    .map((v) => `${v}:${cs.getPropertyValue(v).trim()}`).join(';');
  return `<style>:root{${vars};--bg:transparent}
    .cslay{display:flex;flex-wrap:wrap;gap:12px 28px;align-items:flex-start}
    .csleft{flex:0 1 auto;min-width:0}
    .csleft .boxScoreTable{flex-direction:column;gap:12px}
    .csleft table{width:auto!important;min-width:18em}
    .cslay>.sxwrap{flex:none;width:min-content;max-width:100%}
    .sxwrap .tablewrap{overflow-x:auto}${rules.join('\n')}</style>`;
}
function withSheets(pages, rd) {
  const at = pages.findIndex((p) => /games\.html$/.test(p.name));
  if (at < 0 || !state.scoresheets || !buzzStored() || !sheetsShown()) return pages;
  let text = pages[at].text;
  let css = sheetFrameCss();
  for (const g of rd.games) {
    const sheet = sheetOf(g, rd.regTossups);
    if (!sheet) continue;
    // a game's box score: its team tables (.boxScoreTable), then its
    // bonus table, the last table before the next game
    const start = text.indexOf(`id=${g.anchor.replace(/^games-/, '')} `);
    const from = start < 0 ? -1 : text.indexOf('<div class="boxScoreTable">', start);
    const bonus = from < 0 ? -1 : text.indexOf('Bonuses', from);
    const end = bonus < 0 ? -1 : text.indexOf('</table>', bonus) + 8;
    if (end < 8) continue;
    if (sheet === 'wait') {
      text = text.slice(0, end) + css + sheetWait(g) + text.slice(end);
    } else {
      text = text.slice(0, from) + css + '<div class="cslay"><div class="csleft">' + text.slice(from, end)
        + '</div>' + sheetHtml(sheet, rd.regTossups) + '</div>' + text.slice(end);
    }
    css = '';
  }
  return pages.map((p, i) => (i === at ? { ...p, text } : p));
}

// A game with its scoresheet is laid out only as it nears the screen
// (.slay, content-visibility in pub.css): every scoresheet at once was
// tens of thousands of cells, and slow to show. Until then it holds the
// space it is expected to take, its rows' worth at the height a few games
// laid out here measure, so the page's length and a link's landing place
// come out as they will be; once drawn it keeps its real height.
function sizeSheetGames(box) {
  const games = [...box.querySelectorAll('.slay')];
  if (!games.length) return;
  // two columns: the tables (.sleft) and the scoresheet, each its rows
  // times a row's height; a game is its taller column, or both stacked
  const rowsIn = (el) => (el ? el.querySelectorAll('tr, .sxsubs > div').length : 0);
  const parts = (el) => [el.querySelector('.sleft'), el.querySelector('.sxwrap')];
  const per = [0, 0];
  const cnt = [0, 0];
  let beside = true;
  for (const el of games.slice(0, 6)) {
    el.style.contentVisibility = 'visible';
    const p = parts(el);
    p.forEach((x, k) => {
      if (!rowsIn(x)) return;
      per[k] += x.getBoundingClientRect().height;
      cnt[k] += rowsIn(x);
    });
    if (p[0] && p[1]) beside = p[1].getBoundingClientRect().top - p[0].getBoundingClientRect().top < 4;
    el.style.contentVisibility = '';
  }
  const rowH = per.map((h, k) => (cnt[k] ? h / cnt[k] : 0));
  if (!rowH[0] || !rowH[1]) return;
  for (const el of games) {
    const [a, b] = parts(el).map((x, k) => rowsIn(x) * rowH[k]);
    el.style.setProperty('--sheetH', Math.round(beside ? Math.max(a, b) : a + b + 12) + 'px');
  }
}

function newGames(rd, ids, vals) {
  const rounds = [...new Set(rd.games.map((g) => g.round))];
  const box = (g) => {
    // a forfeit is its result: no box score, no scoresheet
    if (g.forfeit) return `${secHead(ids.game(g.id), `${esc(g.winner)} defeats ${esc(g.loser)} by forfeit`, roundLabel(g.round), g.anchor)}</div>`;
    const head = `${roundLabel(g.round)} · Tossups read: ${g.tossupsRead}${g.otTossups ? ` (${g.otTossups} in OT)` : ''}`;
    const w = g.teams.find((t) => t.name === g.winner);
    const l = g.teams.find((t) => t.name === g.loser);
    const title = `${esc(w.name)} ${w.points}, ${esc(l.name)} ${l.points}${g.otTossups ? ' (OT)' : ''}`;
    const sheet = sheetOf(g, rd.regTossups);
    const tables = `<div class="nbox">${g.teams.map((t) => `<div class="tablewrap"><table class="nstats">
        <thead><tr><th class="name nstick">${goLink('teams', ids.team(t.name), esc(t.name))}</th><th class="num">TUH</th>
          ${vals.map((v) => `<th class="num">${v}</th>`).join('')}<th class="num">Pts</th></tr></thead>
        <tbody>${t.players.map((p) => `<tr><td class="name nstick">${goLink('players', ids.player(t.name, p.name), esc(p.name))}</td>
          <td class="num">${p.tuh}</td>${vals.map((v) => `<td class="num">${p.counts[v] || 0}</td>`).join('')}
          <td class="num">${p.points}</td></tr>`).join('')}
        <tr class="ntot"><td class="name nstick">Total</td><td></td>${vals.map((v) => `<td class="num">${t.counts[v] || 0}</td>`).join('')}
          <td class="num">${t.tossupPoints}</td></tr></tbody>
      </table></div>`).join('')}</div>
      <div class="tablewrap"><table class="nstats nbonus">
        <thead><tr><th class="name nstick">Bonuses</th><th class="num">Heard</th><th class="num">Pts</th><th class="num">PPB</th></tr></thead>
        <tbody>${g.teams.map((t) => `<tr><td class="name nstick">${esc(t.name)}</td><td class="num">${t.bonusesHeard}</td>
          <td class="num">${t.bonusPoints}</td><td class="num">${fx(t.ppb, 2)}</td></tr>`).join('')}</tbody>
      </table></div>`;
    return `${secHead(ids.game(g.id), title, head, g.anchor)}${
      sheet && sheet !== 'wait' ? `<div class="slay"><div class="sleft">${tables}</div>${sheetHtml(sheet, rd.regTossups)}</div>`
        : tables + (sheet === 'wait' ? sheetWait(g) : '')}</div>`;
  };
  // the Scoresheets toggle, at the end of the round links: locked, it
  // opens a password field beside it; unlocked, it shows or hides them
  return `<div class="chips njump">${rounds.map((r) => `<a href="#" class="chip" data-go="games|${ids.round(r)}">${roundLabel(r)}</a>`).join('')}${sheetToggle()}</div>`
    + rounds.map((r) => `<h3 class="poolhead" id="${ids.round(r)}" data-at="games-Round-${r}">${roundLabel(r)}</h3>${
      rd.games.filter((g) => g.round === r).map(box).join('')}`).join('');
}

// Switching layouts keeps the place: the same page, at the same team,
// player, game or round. Classic's pages map onto New's sections one to
// one, and New's sections carry Classic's ids (data-at).
const PAGE_SEC = { standings: 'standings', individuals: 'individuals', games: 'games',
  teamdetail: 'teams', playerdetail: 'players', rounds: 'rounds' };
const SEC_PAGE = Object.fromEntries(Object.entries(PAGE_SEC).map(([k, v]) => [v, k]));
// {page, anchor, marked, from}: where to open the report, or New's section
// (a layout switch, a game from the schedule, a redraw, a history entry)
let pendingPlace = null;

function newPlace(box) {
  const page = SEC_PAGE[statsSec] || 'standings';
  const from = newFrom ? { from: newFrom } : {};
  if (newAt) return { page, anchor: newAt, marked: true, ...from };
  let anchor = null;
  for (const el of (box ? box.querySelectorAll('[data-at]') : [])) {
    if (el.getBoundingClientRect().top > 80) break;
    anchor = el.dataset.at;
  }
  return { page, anchor, ...from };
}
// the link back's words: the page a link was followed from
const fromLabel = (f) => (f === 'schedule' ? 'Schedule' : (NEW_SECS.find(([k]) => k === PAGE_SEC[f]) || [])[1]);

let refitTimer = null;
window.addEventListener('resize', () => {
  clearTimeout(refitTimer);
  refitTimer = setTimeout(() => { const b = $('newstats'); if (b) fitTables(b); }, 150);
});

function renderNewStats(box) {
  // the schedule too, so standings go by stage and pool as Classic's do
  const settings = rankFormat(state.format);
  const all = reportData({ name: state.name, matches: dedupeMatches(matches), roster, settings, schedule });
  // Prelims / Playoffs / Combined: a stage's pages count its own games
  // (its standings, as Classic's, also those carried into it); Combined is
  // the whole day, its standings every team in its final place
  const stages = statStages(all);
  if (!standView) standView = readPref(STAND_VIEW_KEY) === 'grid' ? 'grid' : 'table';
  if (pendingGame && stages.length) {
    const st = pickStage(stages, false);
    // (a stage with no rounds of its own, the pools alone, has every game)
    const stOwn = st !== 'combined' && stages.find((x) => x.name === st).own;
    if (stOwn && !stOwn.includes(pendingGame.round)) {
      statStage = (stages.find((x) => x.own && x.own.includes(pendingGame.round)) || { name: 'combined' }).name;
    }
  }
  const stage = pickStage(stages, statsSec === 'standings' && standView === 'grid');
  const own = stage && stage !== 'combined' ? stages.find((x) => x.name === stage).own : null;
  const rd = own ? reportData({ name: state.name, matches: dedupeMatches(matches).filter((m) => own.includes(m.round)),
    roster, settings, schedule }) : all;
  const ids = newIds(rd);
  let opened = false;
  if (pendingGame) {
    const g = rd.games.find((x) => sameGame(x, pendingGame));
    goId = g ? ids.game(g.id) : ids.round(pendingGame.round);
    opened = true;
    pendingGame = null;
  }
  const vals = rd.vals.filter((v) => v !== 0);
  const pp = `PP${rd.regTossups}TUH`;
  const grid = statsSec === 'standings' && standView === 'grid';
  const chips = stages.length ? chipsHtml([...stages.map((x) => ({ v: x.name, label: x.name })),
    { v: 'combined', label: 'Combined', off: grid }], stage, 'statstage') : '';
  const top = (html) => (chips ? `<div class="poolbar">${chips}</div>` : '') + html;
  const draw = { standings: () => newStandings(stage ? all : rd, ids, vals, pp, { chips, stage }), individuals: () => top(newIndividuals(rd, ids, vals, pp)),
    games: () => top(newGames(rd, ids, vals)), teams: () => top(newTeams(rd, ids, vals, pp)),
    players: () => top(newPlayers(rd, ids, vals)), rounds: () => top(newRounds(rd, ids)) };
  box.innerHTML = (draw[statsSec] || draw.standings)();
  sortTables(box, statSorts);
  wire(box, 'standview', (v) => { standView = v; savePref(STAND_VIEW_KEY, v); });
  wire(box, 'statstage', (v) => { statStage = v; });
  wireSheetToggle();
  fitTables(box);
  sizeSheetGames(box);
  // a followed link: mark where it landed, with the way back to the page
  // it came from (a round's heading gets only the way back)
  if (goId) {
    const to = document.getElementById(goId);
    newAt = (to && to.dataset.at) || null;
    goId = null;
  }
  const el = newAt && [...box.querySelectorAll('[data-at]')].find((x) => x.dataset.at === newAt);
  if (el) {
    const sec = el.classList.contains('nsec');
    if (sec) el.classList.add('nmark');
    if (newFrom) {
      (sec ? el.querySelector('.nhead') : el).insertAdjacentHTML('beforeend',
        ` <a href="#" class="nback" data-back="1">← Back to ${esc(fromLabel(newFrom) || 'the last page')}</a>`);
    }
  }
  if (opened && el) comfortScroll(el);
  if (pendingPlace) {
    const at = pendingPlace.anchor && [...box.querySelectorAll('[data-at]')].find((x) => x.dataset.at === pendingPlace.anchor);
    pendingPlace = null;
    if (at) window.scrollTo(0, Math.max(0, at.getBoundingClientRect().top + window.scrollY - 8));
  }
  // each link followed is a history entry; the link back is the browser's
  // Back. A link within the page shown has no link back, just Back.
  box.onclick = (e) => {
    const a = e.target.closest('[data-go], [data-back]');
    if (!a) return;
    e.preventDefault();
    if (a.dataset.back) { history.back(); return; }
    const [sec, id] = a.dataset.go.split('|');
    navigate(() => {
      newFrom = sec === statsSec ? null : SEC_PAGE[statsSec];
      statsSec = sec;
      newAt = null;
      goId = id;
      render();
      comfortScroll(document.getElementById(id));
    });
  };
}

const statsOpts = () => ({ name: state.name, matches: dedupeMatches(matches), roster, settings: rankFormat(state.format), schedule });

// The archived strip's "download report" (archive.js): the zip the hub's
// "HTML report .zip" gives (hubgames.js reportZipFile), its six pages
// named <slug>_standings.html etc., as the hsquizbowl.org database wants.
async function downloadReport() {
  try {
    const { reportZipFile } = await import('./hubgames.js');
    const z = reportZipFile(slug, statsOpts());
    download(z.name, z.data, z.type);
  } catch (e) { say(e.message, true); }
}
document.addEventListener('click', (ev) => {
  if (!usingArchive() || !ev.target.closest('[data-dlreport]')) return;
  ev.preventDefault();
  if (matches.length) downloadReport();
});

// The Classic report is built once and kept: its frame sits beside #out
// rather than in it, so drawing another tab or layout only hides it, and
// coming back shows it as it was, without building it again. It is built
// again when what it shows has changed (reportKey): new games, the
// roster, the schedule, the scoresheets, the theme.
let reportKept = null;
function reportHost() {
  let host = $('reporthost');
  if (!host) {
    host = document.createElement('div');
    host.id = 'reporthost';
    host.className = 'reportbox';
    host.hidden = true;
    $('out').after(host);
  }
  return host;
}
function reportKey() {
  const sheets = Boolean(state.scoresheets && buzzStored() && sheetsShown());
  return [matches, roster, schedule, sheets ? catmap : null, sheets ? rawEntries : null,
    JSON.stringify([state.name, state.format, sheets, sheets ? [...buzzDoneSet()].sort((x, y) => x - y) : null,
      getComputedStyle(document.documentElement).getPropertyValue('--fg')])];
}
const sameKey = (a, b) => Boolean(a && b) && a.length === b.length && a.every((x, i) => x === b[i]);

function renderStatsTab(box) {
  const host = reportHost();
  if (!matches.length) {
    host.hidden = true;
    box.innerHTML = statsErrors.length
      ? statsErrors.map((e) => `<div class="bad">${esc(e)}</div>`).join('')
      : pendingNote() || '<div class="muted">No games yet</div>';
    return;
  }
  if (!statsLayout) statsLayout = readPref(STATS_LAYOUT_KEY) === 'new' ? 'new' : 'classic';
  const isNew = statsLayout === 'new';
  const sec = (v, label) => `<a href="#" class="view${statsSec === v ? ' on' : ''}" data-statssec="${v}">${label}</a>`;
  box.innerHTML = statsErrors.map((e) => `<div class="bad">${esc(e)}</div>`).join('') + pendingNote()
    + `<div class="views statsbar">
        ${isNew ? NEW_SECS.map(([k, label]) => sec(k, label)).join('') : sheetToggle()}
        <span class="grow"></span>
        <span class="layoutpick"><span class="muted">Layout</span>${chipsHtml([{ v: 'classic', label: 'Classic' },
          { v: 'new', label: 'New' }], statsLayout, 'layout')}</span>
      </div>`
    + (isNew ? '<div id="newstats"></div>'
      : '<div class="reportbox"></div>');
  // a layout switch keeps the page, its mark and its link back, in the same
  // history entry
  wire(box, 'layout', (v) => {
    if (v === statsLayout) return;
    pendingPlace = statsLayout === 'new' ? newPlace($('newstats')) : reportPlace(host);
    newAt = null; newFrom = null;
    if (v === 'new' && pendingPlace) {
      statsSec = PAGE_SEC[pendingPlace.page] || 'standings';
      if (pendingPlace.marked) newAt = pendingPlace.anchor;
      newFrom = pendingPlace.from || null;
    }
    statsLayout = v; savePref(STATS_LAYOUT_KEY, v);
  });
  // another section is a history entry; the one shown again just drops its mark
  box.querySelectorAll('[data-statssec]').forEach((el) => {
    el.onclick = (e) => {
      e.preventDefault();
      const v = el.dataset.statssec;
      const go = () => { statsSec = v; newAt = null; newFrom = null; render(); };
      if (v === statsSec) go();
      else navigate(go);
    };
  });
  if (isNew) { host.hidden = true; renderNewStats($('newstats')); return; }
  wireSheetToggle();
  const key = reportKey();
  // Back or Forward to a place in the report: shown in the frame already
  // there, when it's the same report and ready; else a frame opened at it
  let startY = null;
  if (pendingGo) {
    const go = pendingGo;
    pendingGo = null;
    if (!pendingPlace && report && sameKey(reportKept, key) && report.go(go.place, go.y)) { host.hidden = false; return; }
    pendingPlace = go.place;
    startY = go.y;
  }
  // the report as it was: nothing it shows has changed, and no place to open at
  if (!pendingPlace && sameKey(reportKept, key)) { host.hidden = false; return; }
  // a redraw (new games on Refresh, a new password) keeps the report
  // where the reader was, as a layout switch does
  if (!pendingPlace && !host.hidden) pendingPlace = reportPlace(host);
  if (report) { report.unmount(); report = null; }
  // same rules the TO's own download uses: the report is scaled and its
  // overtime split by the tournament's regulation tossup count, and the
  // schedule's stages and pools head its standings
  const opts = statsOpts();
  let pages = buildReport(opts);
  if (state.scoresheets && buzzStored() && sheetsShown()) pages = withSheets(pages, reportData(opts));
  host.hidden = false;
  report = mountReport(host, pages, { start: pendingPlace, y: startY, sorts: statSorts,
    onBack: () => history.back(), onNav: reportNav });
  reportStart = pendingPlace;
  reportKept = key;
  pendingPlace = null;
}

/* ---------- shell ---------- */

function render() {
  document.querySelectorAll('.tab').forEach((b) =>
    b.classList.toggle('active', b.dataset.tab === tab));
  const box = $('out');
  // a tab picked before the first load lands: load() renders it then
  if (!state) return;
  $('round').textContent = finished() ? 'Finished' : 'Round ' + liveRound();
  if (tab !== 'stats' && $('reporthost')) $('reporthost').hidden = true;
  if (tab === 'schedule') renderSchedule(box);
  else if (tab === 'buzz') renderBuzz(box);
  else if (tab === 'cats') renderCats(box);
  else renderStatsTab(box);
}

// push: a reader's pick, a history entry of its own
function setTab(next, push = true) {
  if (!push || next === tab) { tab = next; render(); return; }
  navigate(() => { tab = next; render(); });
}

/* ---------- Back and Forward ---------- */
// Each move a reader makes is an entry in the browser's history: a tab, a
// game opened from the schedule, a stats section, a link followed in the
// stats (in either layout; the Classic frame tells the page, reportNav).
// Back and Forward return the entry as it was: its tab, its stats page
// with its mark and link back, its scroll, the schedule's tables scrolled
// sideways. Views and filters (layout, pool, stage, sort) are no entries
// of their own: they're kept in the one they were picked in.
// An entry's history state is just an id. What it shows is written down
// as it is left (a move, or Back and Forward: the browser fires popstate
// before anything is redrawn, so the page still shows the entry left) and
// kept in sessionStorage as the page is hidden, so a reload, or Back from
// another site, opens where the reader was. Each: { tab, y, x: [schedule
// tables' scrollLeft], st: { page (a Classic page key), at (the marked
// anchor, an id both layouts share), from (the page a link came from, or
// schedule), stage (New's) } }.
history.scrollRestoration = 'manual';
const TABS = ['schedule', 'stats', 'cats', 'buzz'];
const ENTRIES_KEY = 'qbtdPlaces';
const ENTRIES_MAX = 100;
const catTabShown = () => Boolean(state.cats) && state.cat_tab !== false;
const tabShown = (t) => t === 'stats' || t === 'schedule' || (t === 'buzz' && Boolean(state.buzz)) || (t === 'cats' && catTabShown());

const entries = new Map(); // id -> what the entry showed when it was left
try {
  const kept = JSON.parse(sessionStorage.getItem(ENTRIES_KEY) || '[]');
  if (Array.isArray(kept)) for (const e of kept) if (Array.isArray(e) && typeof e[0] === 'string' && e[1]) entries.set(e[0], e[1]);
} catch (e) { /* private mode, or not ours: start afresh */ }
const idOf = (st) => (st && st.qbtd && typeof st.id === 'string' ? st.id : null);
let entryId = idOf(history.state);
const newEntryId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

function statsEntry() {
  if (statsLayout === 'new') return { page: SEC_PAGE[statsSec] || 'standings', at: newAt, from: newFrom, stage: statStage };
  const host = $('reporthost');
  const r = host && !host.hidden ? reportEntry(host) : null;
  if (r) return { page: r.page, at: r.marked, from: r.from };
  const p = reportStart;
  return p ? { page: p.page, at: p.marked ? p.anchor : null, from: p.from || null } : null;
}
function entryNow() {
  const e = { tab, y: Math.round(window.scrollY) };
  if (tab === 'schedule') e.x = [...document.querySelectorAll('#schedout .tablewrap')].map((w) => w.scrollLeft);
  const st = tab === 'stats' ? statsEntry() : null;
  if (st) e.st = st;
  return e;
}
// the entry shown, written down as it is now
function keepEntry() {
  if (!state || tab === null || !entryId) return;
  entries.delete(entryId);
  entries.set(entryId, entryNow());
  while (entries.size > ENTRIES_MAX) entries.delete(entries.keys().next().value);
}
function storeEntries() {
  keepEntry();
  try { sessionStorage.setItem(ENTRIES_KEY, JSON.stringify([...entries])); } catch (e) { /* private mode */ }
}
window.addEventListener('pagehide', storeEntries);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') storeEntries(); });
function pushEntry() {
  entryId = newEntryId();
  try { history.pushState({ qbtd: 1, id: entryId }, '', '#' + tab); } catch (e) { /* too many in a row */ }
}

// A move: the entry left is written down, `change` makes the move, and
// the new view is the next entry.
function navigate(change) {
  keepEntry();
  change();
  pushEntry();
}

// a link followed in the Classic frame (reportframe.js onNav): the frame
// says so before it shows the link's page, so the entry left is still on
// screen to write down
function reportNav() {
  keepEntry();
  pushEntry();
}

// Back, Forward, or a reload onto an entry
function restore(s) {
  if (liveOpen) closeLive(false);
  if (tabShown(s.tab)) tab = s.tab;
  else if (tab === null) tab = 'stats';
  let frameScrolls = false;
  if (tab === 'stats' && s.st && PAGE_SEC[s.st.page]) {
    const st = s.st;
    if (!statsLayout) statsLayout = readPref(STATS_LAYOUT_KEY) === 'new' ? 'new' : 'classic';
    pendingGame = null;
    goId = null;
    if (statsLayout === 'new') {
      statsSec = PAGE_SEC[st.page];
      newAt = typeof st.at === 'string' ? st.at : null;
      newFrom = typeof st.from === 'string' ? st.from : null;
      if ('stage' in st) statStage = st.stage;
    } else {
      const at = typeof st.at === 'string' ? st.at : null;
      pendingGo = { place: { page: st.page, anchor: at, marked: Boolean(at), from: typeof st.from === 'string' ? st.from : null }, y: s.y };
      frameScrolls = true;
    }
  }
  render();
  // the report scrolls the page once its place is shown (mountReport)
  const host = $('reporthost');
  if (frameScrolls && host && !host.hidden) return;
  if (tab === 'schedule' && Array.isArray(s.x)) {
    document.querySelectorAll('#schedout .tablewrap').forEach((w, i) => { if (s.x[i]) w.scrollLeft = s.x[i]; });
  }
  window.scrollTo(0, Number(s.y) || 0);
}
window.addEventListener('popstate', (e) => {
  keepEntry();
  const h = (location.hash || '').replace('#', '');
  entryId = idOf(e.state);
  // a hash typed in, or an entry from before these were kept: one of ours now
  if (!entryId) {
    entryId = newEntryId();
    try { history.replaceState({ qbtd: 1, id: entryId }, ''); } catch (err) { /* too many in a row */ }
  }
  // before the first load, load() opens the entry
  if (!state) return;
  const to = entries.get(entryId) || (TABS.includes(h) ? { tab: h } : null);
  if (to) restore(to);
});

/* The state: the tournament's file on qb-td-live (worker.js "public state
   on qb-td-live"), which costs the Worker nothing, else the Worker's
   /pub/:slug — at most ONE Worker request per load or refresh, never a
   retry, still no polling.
   - 200: use it. It's served max-age=0 with an ETag, so cache:
     'no-cache' revalidates (usually a 304) and the refresh button always
     sees the newest file. An `at` older than what's on screen is the
     edge briefly serving the previous deploy: nothing new, keep what we
     have.
   - 404: not published there (yet, or any more): ask the Worker, which
     knows. No latch — the next refresh looks at the file again.
   - network error, 5xx, bad JSON, or a file overdue for its heartbeat
     (deploys are failing, so it's frozen): ask the Worker, and skip the
     file for LIVE_LATCH_MS in this tab so each refresh doesn't pay for
     the failure again.
   ?fb= tells the Worker why, for its logs. With no LIVE (dev, a
   self-hosted backend, ?live=off) or frozen data, it's /pub/:slug as
   always. cache: 'no-cache' there too: /pub/:slug is served max-age=60,
   and refreshing is the ONLY way a viewer gets newer data. */
const LIVE_LATCH_MS = 10 * 60 * 1000;
const LIVE_LATCH_KEY = 'qbtd-live-off';
const LIVE_TIMEOUT_MS = 5000;
// how far past its heartbeat a file may be before it counts as frozen
const LIVE_GRACE_MS = 5 * 60 * 1000;
let heldAt = 0;
function liveLatched() {
  try { return Date.now() < Number(sessionStorage.getItem(LIVE_LATCH_KEY) || 0); } catch (e) { return false; }
}
function latchLive() {
  try { sessionStorage.setItem(LIVE_LATCH_KEY, String(Date.now() + LIVE_LATCH_MS)); } catch (e) { /* private mode */ }
}
async function loadState() {
  const worker = async (why) =>
    asJson(await pub('/pub/' + slug + (why ? '?fb=' + why : ''), { cache: 'no-cache' }));
  if (!LIVE || usingStaticData()) return worker(null);
  if (liveLatched()) return worker('latched');
  let body;
  try {
    const res = await fetch(LIVE + '/t/' + encodeURIComponent(slug) + '.json',
      { cache: 'no-cache', signal: AbortSignal.timeout(LIVE_TIMEOUT_MS) });
    if (res.status === 404) return worker('404');
    if (!res.ok) throw new Error('live ' + res.status);
    body = await res.json();
    if (!body || typeof body.at !== 'number' || typeof body.name !== 'string') throw new Error('live body');
  } catch (e) {
    latchLive();
    return worker('err');
  }
  const now = Date.now();
  if (body.hb_until && now < body.hb_until && now - body.at > (body.hb_ms || 0) + LIVE_GRACE_MS) {
    latchLive();
    return worker('old');
  }
  if (state && body.at < heldAt) return state;
  heldAt = body.at;
  return body;
}

async function load() {
  try {
    // Only the state comes from here; the heavy blobs below are served
    // off GitHub (and the Worker as their fallback).
    state = await loadState();
    // buzzes land on words as the rooms' MODAQ numbered them
    setWordFormat(effectiveFormat(state.format));
    // Track the snapshot's stamps when one is advertised — its blobs are
    // what we'll fetch, so refetch decisions must follow what IT holds
    // (it can trail the Worker by up to a cron tick; the next refresh
    // converges). Frozen data (demo/archive) never uses snapshots.
    snap = !usingStaticData() && state.pub && state.pub.sha ? state.pub : null;
    const storedKey = buzzStored();
    // a new password moves buzz_v: the old key is dropped, and the page
    // redraws locked even when nothing else moved
    const dropped = Boolean(storedKey && storedKey.v !== state.buzz_v);
    if (dropped) sessionStorage.removeItem(BUZZ_KEY);
    document.title = state.name;
    $('tname').textContent = state.name;
    $('round').textContent = 'Round ' + liveRound();
    $('tab-buzz').hidden = !state.buzz;
    // the Categories tab: there are categories, and the TD's Category
    // stats switch is on (cat_tab false; absent from an older Worker)
    const catTab = catTabShown();
    $('tab-cats').hidden = !catTab;
    if (tab === 'buzz' && !state.buzz) setTab('stats', false);
    if (tab === 'cats' && !catTab) setTab('stats', false);

    // Stats follow the live per-round stamps: fetchRounds picks the
    // snapshot or the Worker per round, so unlike the single-blob stamps
    // below there is nothing to gain from trailing the snapshot here.
    // (Frozen data has no `rounds` and keeps the old whole-bundle stamp.)
    // …and the roster's, so a rename reaches the games already shown
    const statsStamp = (state.rounds ? JSON.stringify(state.rounds) : state.version)
      + '|' + ((snap && snap.roster_at) || '');
    const schedStamp = snap ? snap.schedule : state.schedule;
    const catsStamp = snap ? snap.cats : state.cats;
    // Stamps alone decide what to refetch, for the first load and for the
    // refresh button alike. The first load compares against the null /
    // undefined initial values, so everything fetches; a refresh that
    // finds nothing moved skips the heavy blobs entirely — the round
    // number above has already been updated either way.
    const statsMoved = statsStamp !== lastVersion;
    const schedMoved = schedStamp !== lastSched;
    const catsMoved = catsStamp !== lastCats;
    if (!statsMoved && !schedMoved && !catsMoved) {
      say('');
      if (dropped && tab !== null) { sheetAsk = false; render(); }
      mountBuzzer();
      ensureLive();
      return;
    }
    say('Loading');

    const jobs = [];
    if (statsMoved) {
      const errors = [];
      jobs.push((async () => {
        const rosterP = fetchRoster();
        const [r, m] = await Promise.all([rosterP, fetchMatches(errors, rosterP)]);
        roster = r;
        matches = m;
        statsErrors = errors;
        // an empty load that raced an upload — or a round that failed to
        // fetch — must retry on the next check, not stick on this version
        if (matches.length && roundsComplete) lastVersion = statsStamp;
      })());
    }
    if (schedMoved) {
      jobs.push((async () => {
        // (tiebreaker deciders show as a phase of their own: deciderphases.js)
        schedule = withDeciderPhases(await fetchStamped(
          state.schedule !== null, snap && snap.schedule !== null, 'schedule.json', '/schedule'));
        lastSched = schedStamp;
      })());
    }
    if (catsMoved) {
      jobs.push((async () => {
        catmap = await fetchStamped(
          Boolean(state.cats), snap && snap.cats !== null, 'cats.json', '/cats');
        lastCats = catsStamp;
      })());
    }
    await Promise.all(jobs);

    if (tab === null) {
      // a reload, or Back from another site: the entry as it was left
      const kept = entryId && entries.get(entryId);
      if (!entryId) {
        entryId = newEntryId();
        try { history.replaceState({ qbtd: 1, id: entryId }, ''); } catch (e) { /* too many in a row */ }
      }
      const wanted = (location.hash || '').replace('#', '');
      if (kept && tabShown(kept.tab)) restore(kept);
      else {
        setTab(tabShown(wanted) ? wanted
          // an archived tournament opens on how it ended
          : schedule && !usingArchive() ? 'schedule' : 'stats', false);
      }
    } else render();
    say('');
    mountBuzzer();
    ensureLive();
  } catch (e) { say(e.message, true); }
}

/* ---------- live room ---------- */
// With a live room (state.rt: worker.js "live rooms") the page needs no
// refresh: the room says when a deploy carrying this tournament went out,
// and the page reads the new file then. That file is the free static one
// on qb-td-live, so an automatic read costs nothing; when the page is
// reading the Worker instead (no qb-td-live, or it failed), it never reads
// on its own and the refresh button stays the way. Scores redraw just the
// games. When the room can't be joined (full for the day, or down), the
// static file is read every minute while the tab is visible.
const LIVE_POLL_MS = 60 * 1000;
const LOCAL_API = /^(localhost|127\.0\.0\.1)$/.test(new URL(API).hostname);
let liveStop = null;
let livePoll = null;
let loading = null;
let loadAgain = false;
// (a local dev Worker costs nothing either: it reads like the file there)
const freeReads = () => !usingStaticData() && ((Boolean(LIVE) && !liveLatched()) || LOCAL_API);
function autoLoad() {
  if (!freeReads()) return;
  if (loading) { loadAgain = true; return; }
  loading = load().finally(() => { loading = null; if (loadAgain) { loadAgain = false; autoLoad(); } });
}
// A deploy's notice can arrive before its file reaches the edge (measured
// on production 12/4/2026: a read on the notice got the previous file 3
// times in 4, the new one 0.5-1 s later; in a three-tournament rehearsal,
// once still the old one 16 s on), and the page would then sit a deploy
// behind until the next one. So it reads after a short random wait, which
// also spreads the viewers' reads, and again until it holds the file the
// notice names (at: that file's stamp), for up to two minutes. "Newer than
// held" alone isn't enough: other tournaments' deploys restamp this file
// without a notice, so the edge's old copy can still be newer than the
// page's. The file is static: a read costs the Worker nothing.
const PUB_WAIT_MS = [1000, 3000];
const PUB_RETRY_MS = [2000, 4000, 8000, 15000, 30000, 60000];
let pubTimer = null;
function pubLoad(at) {
  clearTimeout(pubTimer);
  const was = heldAt;
  const got = () => (Number.isFinite(at) ? heldAt >= at : heldAt > was);
  let tries = 0;
  const go = async () => {
    pubTimer = null;
    if (!freeReads()) return;
    autoLoad();
    await loading;
    if (!got() && tries < PUB_RETRY_MS.length && !pubTimer) pubTimer = setTimeout(go, PUB_RETRY_MS[tries++]);
  };
  pubTimer = setTimeout(go, PUB_WAIT_MS[0] + Math.random() * (PUB_WAIT_MS[1] - PUB_WAIT_MS[0]));
}
function onLive(why, scores, msg) {
  if (why === 'scores') {
    if (msg && msg.t === 'end') {
      const s = seenScores.get(msg.room);
      if (s && (!msg.round || s.round === msg.round)) endedScores.set(msg.room, { s, at: Date.now() });
    }
    // a room scoring again is playing its next game
    for (const room of scores.keys()) endedScores.delete(room);
    seenScores = new Map(scores);
    liveScores = scores;
    if (tab === 'schedule') renderSchedOut();
    if (liveOpen) drawLive();
    buzzerScores();
    return;
  }
  if (why === 'pub') pubLoad(msg && msg.at);
  if (why === 'back') autoLoad();
  if (why === 'fallback' && !livePoll) {
    livePoll = setInterval(() => { if (document.visibilityState === 'visible') autoLoad(); }, LIVE_POLL_MS);
  }
  if ((why === 'live' || why === 'back' || why === 'over') && livePoll) { clearInterval(livePoll); livePoll = null; }
  if (why === 'over') { liveScores = new Map(); endedScores.clear(); if (tab === 'schedule') renderSchedOut(); buzzerScores(); }
}
// A game's scoresheet by team (scoresheet.js liveRows: no players, no
// categories), over the page. A game in play fills in as the room moves
// on, and when it ends with the sheet open the last one seen stays; a
// finished game's comes from its upload, with the way to its box score.
let liveOpen = null; // { room, s: the last score seen } | { key: a finished game }, and back: where focus returns
function openLive(room, from) {
  const s = liveScores.get(room);
  if (!s) return;
  liveOpen = { room, s, back: from || null };
  drawLive();
}
function openDone(key, from) {
  liveOpen = { key, back: from || null };
  drawLive();
}
// a finished game, by its schedule key (round|a|b): its sheet's
// {round, room, a, b, sh, of}, or null when its file isn't loaded
function doneSheet(key) {
  const [round, a, b] = key.split('|').map((x) => decodeURIComponent(x));
  const m = resultMap().get(round + '|' + [a, b].sort().join('|'));
  const e = m && rawEntries.find((x) => x.id === m.fileId);
  if (!e) return null;
  const of = (effectiveFormat(state.format) || {}).regulationTossupCount || 20;
  // the upload's own team order; the roster may have renamed its teams since
  let sh = liveRows(e.qbj, [], 999);
  if (m.teams[0] && m.teams[0].name === b) sh = sh.map(([n, x, y, bx, by, sx, sy]) => [n, y, x, by, bx, sy, sx]);
  const g = findRound(Number(round));
  const sg = g && g.games.find((x) => slotText(x.a) === a && slotText(x.b) === b);
  return { round: Number(round), room: sg && schedule.rooms[sg.room] ? schedule.rooms[sg.room].bucket : null, a, b, sh, of };
}
function closeLive(refocus = true) {
  const back = refocus && liveOpen && liveOpen.back;
  liveOpen = null;
  const el = $('livesheet');
  if (el) el.remove();
  document.removeEventListener('keydown', liveKey);
  if (back && back.isConnected) back.focus({ preventScroll: true });
}
const liveKey = (e) => { if (e.key === 'Escape') closeLive(); };
function drawLive() {
  if (!liveOpen.key) {
    const now = liveScores.get(liveOpen.room);
    // the same game only: another game the room starts (a rematch) isn't this one
    if (now && now.round === liveOpen.s.round && now.a === liveOpen.s.a && now.b === liveOpen.s.b) liveOpen.s = now;
  }
  const s = liveOpen.key ? doneSheet(liveOpen.key) : liveOpen.s;
  if (!s) { closeLive(); return; }
  const room = schedule && schedule.rooms.find((r) => r.bucket === (liveOpen.key ? s.room : liveOpen.room));
  let back = $('livesheet');
  const first = !back;
  if (first) {
    back = document.createElement('div');
    back.id = 'livesheet';
    back.className = 'modalback livesheet';
    back.addEventListener('click', (e) => {
      if (e.target.closest('[data-boxscore]')) { const { key } = liveOpen; closeLive(false); openGame(key); return; }
      const v = e.target.closest('[data-lsview]');
      if (v) {
        e.preventDefault();
        // Rosters keeps the window the size the sheet gave it
        const m = back.querySelector('.modal');
        if (liveOpen.view !== 'rosters') liveOpen.size = m ? [m.offsetWidth, m.offsetHeight] : null;
        liveOpen.view = v.dataset.lsview;
        drawLive();
        const on = back.querySelector('[data-lsview].on');
        if (on) on.focus({ preventScroll: true });
        return;
      }
      if (e.target === back || e.target.closest('[data-close]')) closeLive();
    });
    document.body.appendChild(back);
    document.addEventListener('keydown', liveKey);
  }
  const of = s.of || 20;
  // the two teams' rosters, a view beside the sheet once either team has one
  const rosters = Boolean(rosterTeam(s.a) || rosterTeam(s.b));
  const view = rosters && liveOpen.view === 'rosters' ? 'rosters' : 'sheet';
  const body = view === 'rosters' ? rosterColsHtml(s.a, s.b)
    : sheetHtml(liveSheet(s.sh || [], [s.a, s.b], of), of, { bonusHead: 'Bonuses' });
  const tabs = rosters ? `<div class="views lsviews">${[['sheet', 'Scoresheet'], ['rosters', 'Rosters']].map(([v, l]) =>
    `<a href="#" class="view${view === v ? ' on' : ''}" data-lsview="${v}"${view === v ? ' aria-current="true"' : ''}>${l}</a>`).join('')}</div>` : '';
  const size = view === 'rosters' && liveOpen.size ? ` style="min-width:${liveOpen.size[0]}px;min-height:${liveOpen.size[1]}px"` : '';
  back.innerHTML = `<div class="modal" role="dialog" aria-modal="true" aria-labelledby="livesheethead"${size}>
    <div class="lshead"><h2 id="livesheethead">${roundLabel(s.round)}${room ? ' · ' + esc(room.name) : ''}</h2>
      <button class="icon" data-close ${named('Close')}>${ICON.close}</button></div>
    ${tabs}${body}
    ${liveOpen.key ? '<div class="lsfoot"><button class="linkbtn" data-boxscore>Box score</button></div>' : ''}
  </div>`;
  if (first) back.querySelector('[data-close]').focus({ preventScroll: true });
}

// A game still to come: both teams' rosters, with their Undergraduate and
// Division II marks when the tournament tracks them (as Stats does). The
// scoresheet's Rosters view shows the same two columns.
let rosterOpen = null; // { key, back: where focus returns }
function rosterColsHtml(a, b) {
  const rules = rankFormat(state.format) || {};
  const tracked = rosterTracking(roster || []);
  const ug = Boolean(rules.trackUG ?? tracked.trackUG);
  const d2 = Boolean(rules.trackDiv2 ?? tracked.trackDiv2);
  const marks = (x) => markTags({ ug: ug && Boolean(x && x.ug), d2: d2 && Boolean(x && x.d2) });
  const side = (name) => {
    const t = rosterTeam(name);
    if (!t) return `<div class="rteam"><div class="rname ph">${esc(name) || '—'}</div></div>`;
    return `<div class="rteam"><div class="rname">${esc(t.name)}${marks(t)}</div>
      <ul>${t.players.map((p) => `<li>${esc(p)}${marks((t.marks || {})[p])}</li>`).join('')}</ul></div>`;
  };
  return `<div class="rosters">${side(a)}${side(b)}</div>`;
}
// A card under the game (over it when there's no room below), which
// scrolls with the page; a click anywhere else, or Escape, closes it.
function openRosters(key, from) {
  closeRosters(false);
  rosterOpen = { key, back: from || null };
  const [round, room, a, b] = key.split('|').map((x) => decodeURIComponent(x));
  const rm = schedule && schedule.rooms[Number(room)];
  const el = document.createElement('div');
  el.id = 'rostersheet';
  el.className = 'rosterpop livesheet';
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-labelledby', 'rostershead');
  el.innerHTML = `<div class="lshead"><h2 id="rostershead">${roundLabel(Number(round))}${rm ? ' · ' + esc(rm.name) : ''}</h2>
      <button class="icon" data-close ${named('Close')}>${ICON.close}</button></div>
    ${rosterColsHtml(a, b)}`;
  el.addEventListener('click', (e) => { if (e.target.closest('[data-close]')) closeRosters(); });
  document.body.appendChild(el);
  placePop(el, key, from);
  document.addEventListener('keydown', rosterKeyDown);
  document.addEventListener('click', rosterOutside, true);
  window.addEventListener('scroll', rosterScroll, true);
  el.querySelector('[data-close]').focus({ preventScroll: true });
}
// the whole game: both its lines (two table cells in All rounds), its card in Now
function placePop(el, key, from) {
  const parts = [...document.querySelectorAll('#schedout [data-roster]')].filter((x) => x.dataset.roster === key);
  const gg = from && from.closest('.gg');
  if (gg) parts.push(gg);
  if (!parts.length && from) parts.push(from);
  if (!parts.length) return;
  const rs = parts.map((x) => x.getBoundingClientRect());
  const r = { left: Math.min(...rs.map((x) => x.left)), top: Math.min(...rs.map((x) => x.top)), bottom: Math.max(...rs.map((x) => x.bottom)) };
  const w = el.offsetWidth;
  const h = el.offsetHeight;
  const below = r.bottom + 6 + h <= window.innerHeight - 8 || r.top - 6 - h < 8;
  el.style.left = (window.scrollX + Math.max(8, Math.min(r.left, document.documentElement.clientWidth - w - 8))) + 'px';
  el.style.top = (window.scrollY + (below ? r.bottom + 6 : r.top - 6 - h)) + 'px';
}
function closeRosters(refocus = true) {
  const back = refocus && rosterOpen && rosterOpen.back;
  rosterOpen = null;
  const el = $('rostersheet');
  if (el) el.remove();
  document.removeEventListener('keydown', rosterKeyDown);
  document.removeEventListener('click', rosterOutside, true);
  window.removeEventListener('scroll', rosterScroll, true);
  if (back && back.isConnected) back.focus({ preventScroll: true });
}
const rosterKeyDown = (e) => { if (e.key === 'Escape') closeRosters(); };
// a click outside closes the card; on the same game, it only closes it
function rosterOutside(e) {
  const el = $('rostersheet');
  if (!el || el.contains(e.target)) return;
  const gg = e.target.closest('.gg.open');
  const o = e.target.closest('[data-roster]') || (gg && gg.querySelector('[data-roster]'));
  const same = o && rosterOpen && o.dataset.roster === rosterOpen.key;
  closeRosters(false);
  if (same) { e.preventDefault(); e.stopPropagation(); }
}
// a table scrolled sideways moves the game out from under the card
function rosterScroll(e) {
  const el = $('rostersheet');
  if (el && e.target !== document && !el.contains(e.target)) closeRosters(false);
}

// (a new token in the state, as when the tournament starts and its close
// moves: the room is joined again with it, not left on the old one)
let liveToken = null;
function ensureLive() {
  if (!state || !state.rt || usingStaticData() || usingArchive()) return;
  if (liveStop && liveToken === state.rt.token) return;
  if (liveStop) liveStop();
  liveToken = state.rt.token;
  liveStop = watchLive({ slug, rt: state.rt, role: 'viewer', on: onLive });
}

document.querySelectorAll('.tab').forEach((b) => { b.onclick = () => setTab(b.dataset.tab); });
$('refresh').onclick = () => load();
if (!slug) say('Bad link', true);
else load();
