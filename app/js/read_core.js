// read_core.js — pure helpers behind read.html (the embedded-MODAQ reader
// page). No DOM, no network, no MODAQ imports: everything here runs under
// tests/run_tests.js. read_main.js wires these to the page and to MODAQ.

import { withRound } from '../engine/qbj.js';

/** Validate a parsed packet JSON into MODAQ's IPacket shape
    ({tossups: [{question, answer}], bonuses?}). Throws a user-facing
    Error on a packet MODAQ would reject for its tossups. Bonuses are not
    checked here: what MODAQ refuses in them (a bonus with no values,
    say) is a warning in the set's parse review (engine/packetcheck.js). */
export function normalizePacket(json, name, opts = {}) {
  // opts.bonusOnly: a tiebreaker pool packet may be bonuses alone
  if (opts.bonusOnly && json && typeof json === 'object' && !(json.tossups || []).length
    && Array.isArray(json.bonuses) && json.bonuses.length) {
    return { tossups: [], bonuses: json.bonuses, name: json.name || name };
  }
  if (!json || typeof json !== 'object' || !Array.isArray(json.tossups)) {
    throw new Error('packet JSON has no tossups array');
  }
  if (!json.tossups.length) throw new Error('packet has no tossups');
  json.tossups.forEach((t, i) => {
    if (!t || typeof t.question !== 'string' || typeof t.answer !== 'string') {
      throw new Error('tossup ' + (i + 1) + ' is missing question or answer text');
    }
  });
  if (json.bonuses !== undefined && !Array.isArray(json.bonuses)) {
    throw new Error('packet bonuses is not an array');
  }
  return { tossups: json.tossups, bonuses: json.bonuses, name: json.name || name };
}

/** Group MODAQ IPlayer[] (from parseQbjRegistration) into
    [{name, players}] per team, roster order preserved. */
export function groupTeams(players) {
  const byTeam = new Map();
  for (const p of players || []) {
    if (!p || !p.name || !p.teamName) continue;
    if (!byTeam.has(p.teamName)) byTeam.set(p.teamName, []);
    byTeam.get(p.teamName).push(p);
  }
  if (!byTeam.size) throw new Error('no teams in roster');
  return [...byTeam.entries()].map(([name, players]) => ({ name, players }));
}

/** The two picked teams' players, first team's players first.
    Throws if the pick is invalid. */
export function pickTeams(teams, nameA, nameB) {
  if (!nameA || !nameB) throw new Error('pick both teams');
  if (nameA === nameB) throw new Error('pick two different teams');
  const a = teams.find((t) => t.name === nameA);
  const b = teams.find((t) => t.name === nameB);
  if (!a || !b) throw new Error('team not in roster');
  return [...a.players, ...b.players];
}

/** Players in the moderator's seating order: `order` maps a team name to
    its players' names as arranged on the start card. A team without an
    order, and any player missing from it, keeps the roster's order (after
    the ordered ones). */
export function orderPlayers(players, order) {
  if (!order) return players;
  const rank = (pl) => {
    const i = (order[pl.teamName] || []).indexOf(pl.name);
    return i === -1 ? Infinity : i;
  };
  const teams = [...new Set(players.map((pl) => pl.teamName))];
  return teams.flatMap((t) => players.filter((pl) => pl.teamName === t)
    .map((pl, i) => ({ pl, i })).sort((x, y) => (rank(x.pl) - rank(y.pl)) || (x.i - y.i))
    .map((x) => x.pl));
}

/** qb-td's upload filenames, in MODAQ's Round_<n>_<team>_<team> shape
    but with each name kept to ASCII letters, digits and underscores, at
    most 40 (MODAQ's own export keeps the names as they are:
    modaqfile.js). The reader uploads only `combined` (one `.qbtd.json` =
    {qbj, game} per game); `qbj`/`game` are the names consumers derive
    when splitting it back apart. */
export function matchFilenames(round, nameA, nameB) {
  const clean = (s) => String(s).replace(/[^\w]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'Team';
  // (a decider's round is its tiebreaker packet's: deciderphases.js)
  const base = `${round > 900 ? 'Tiebreaker_' + (round - 900) : 'Round_' + round}_${clean(nameA)}_${clean(nameB)}`;
  return { combined: base + '.qbtd.json', qbj: base + '.qbj', game: base + '_Game.json' };
}

/** The single per-game upload: MODAQ's qbj (round stamped) + the persisted
    game state (may be null if persistence hasn't flushed yet). Games with
    a question record (meta.tb) also send `tb`: {used, map} (readerUpload),
    the pool questions read — always, even when the list is empty, so a
    re-export that no longer reaches the tiebreakers clears its old log —
    and the record itself (a correction may send the record alone). */
export function combinedUpload(match, round, storeText, tb = null, protests = null, progress = null, modaq = null) {
  let game = null;
  try { game = JSON.parse(storeText); } catch (e) { /* upload the qbj anyway */ }
  return JSON.stringify({
    qbj: withRound(match, round),
    game,
    ...(tb ? { tb } : {}),
    // the game's protests, structured (protests.js protestReport); the
    // Worker falls back to the qbj's notes when absent
    ...(Array.isArray(protests) && protests.length ? { protests } : {}),
    // how far the game got (gameProgress): MODAQ's tossups_read is always
    // the full regulation count, so the hub can't tell an early upload
    // from the file itself
    ...(progress ? { progress } : {}),
    // MODAQ's own QBJ and game texts (engine/modaqfile.js), for downloads
    ...(modaq ? { modaq } : {}),
  });
}

/** A reader's upload of its game (read_main uploadGame): MODAQ's match
    numbered by the game's question record (tbRemapMatch), with the pool
    questions it read and the record, so Edit in MODAQ can number a
    correction the same way (tbResume). The record stays in the upload's
    root: the qbj and MODAQ's texts are as they would be without it. A
    correction that keeps the game's record (meta.tbLogged, admin.js
    editGame) sends the record alone, so the tiebreaker log keeps what the
    game's own upload logged (worker logTbUses). */
export function readerUpload(match, meta, storeText, protests = null, progress = null, modaq = null) {
  const qbj = meta.tb ? tbRemapMatch(match, meta.tb) : match;
  const tb = meta.tb
    ? { ...(meta.tbLogged ? {} : { used: tbUsedIds(qbj, meta.tb) }), map: tbRecord(meta.tb) } : null;
  return combinedUpload(qbj, meta.round, storeText, tb, protests, progress, modaq);
}

/** How far a game got, for its upload: {at, of}, the furthest question
    the moderator reached (dead tossups at the end count, as it is where
    they were, not who buzzed) and the regulation count the TD set. At or
    past the last regulation question, the game is finished. null when
    either is unknown. */
export function gameProgress(reached, regulation) {
  const at = Number(reached);
  const of = Number(regulation);
  return Number.isInteger(at) && at >= 1 && Number.isInteger(of) && of >= 1 ? { at: Math.min(at, 999), of: Math.min(of, 999) } : null;
}

/** The status of a failed upload as MODAQ's Export Error shows it:
    MODAQ writes "Export failed: <status>." itself, so a status that already
    ends a sentence (the Worker's own messages do) loses its closing period
    here rather than show two. */
export function exportStatus(text) {
  return String(text == null ? '' : text).replace(/[\s.]+$/, '');
}

/* ---------- tiebreakers ----------
   The TO's tiebreaker pool (Worker blob, GET /b/:secret/tiebreakers) is
   offered inside MODAQ's Actions -> Add questions dialog (tb_add_dialog.js,
   swapped in at bundle time): the mod checks with the TD which question to
   read and adds exactly that one, either at the reader's place (to replace
   a thrown-out question) or at the end of the current packet. The game
   meta (meta.tb) records the base packet size and where in the game's
   packet every added question sits, keyed by 0-based game index, with
   its pool id ('' for questions from a packet file). The upload numbers
   questions as if every added one had been appended (tbRemapMatch), so
   stats keyed on packet question numbers stay right and "question 21 was
   read" maps back to "TU1 was used". */

/** Validate a fetched pool; null when there is nothing usable in it. */
export function normalizeTbPool(json) {
  if (!json || typeof json !== 'object') return null;
  const tossups = (Array.isArray(json.tossups) ? json.tossups : []).filter((q) =>
    q && typeof q.id === 'string' && typeof q.question === 'string' && typeof q.answer === 'string');
  const bonuses = (Array.isArray(json.bonuses) ? json.bonuses : []).filter((b) =>
    b && typeof b.id === 'string' && Array.isArray(b.parts) && Array.isArray(b.answers));
  if (!tossups.length && !bonuses.length) return null;
  return { tossups, bonuses, uses: Array.isArray(json.uses) ? json.uses : [] };
}

/** The dialog's pick, in pool order: MODAQ-ready questions (pool
    bookkeeping stripped) plus the ids in the same order, so the meta's
    appended-id lists line up with the packet exactly. */
export function tbSelection(pool, ids) {
  const want = ids instanceof Set ? ids : new Set(ids || []);
  const strip = ({ id, from, ...q }) => q;
  const tossups = (pool ? pool.tossups : []).filter((q) => want.has(q.id));
  const bonuses = (pool ? pool.bonuses : []).filter((b) => want.has(b.id));
  return {
    tossups: tossups.map(strip),
    bonuses: bonuses.map(strip),
    tu: tossups.map((q) => q.id),
    bo: bonuses.map((b) => b.id),
  };
}

/** meta.tb in its current shape, {t, b, tuAt, boAt}. Games from before
    mid-packet inserts stored {t, b, tu, bo}: ids appended in order after
    the base packet, which is the same thing with the positions implied. */
export function tbState(tb) {
  if (!tb) return null;
  if (tb.tuAt || tb.boAt) {
    return { t: tb.t, b: tb.b, tuAt: { ...tb.tuAt }, boAt: { ...tb.boAt }, ...(tb.reserve ? { reserve: { ...tb.reserve } } : {}),
      ...(tb.undo ? { undo: [...tb.undo] } : {}) };
  }
  const at = (base, ids) => Object.fromEntries((ids || []).map((id, i) => [base + i, id]));
  return { t: tb.t, b: tb.b, tuAt: at(tb.t, tb.tu), boAt: at(tb.b, tb.bo) };
}

/** Record questions added to a game. base = the game packet's sizes
    before this add; at = the game indices they were inserted at (base.t /
    base.b for an append); sel = {tu, bo} pool ids, '' for packet-file
    questions. Added questions already at or past an insert point move
    down with it, as do bonuses held for a replacement (reserve). */
export function tbRecordAdd(tb, base, at, sel) {
  const st = tbState(tb) || { t: base.t, b: base.b, tuAt: {}, boAt: {} };
  const place = (map, from, ids) => {
    const out = {};
    for (const [k, id] of Object.entries(map)) {
      const i = Number(k);
      out[i >= from ? i + ids.length : i] = id;
    }
    ids.forEach((id, j) => { out[from + j] = id || ''; });
    return out;
  };
  const nb = (sel.bo || []).length;
  const reserve = st.reserve && Object.fromEntries(Object.entries(st.reserve)
    .map(([ci, k]) => [ci, k >= at.b ? k + nb : k]));
  return {
    t: st.t, b: st.b,
    tuAt: place(st.tuAt, at.t, sel.tu || []),
    boAt: place(st.boAt, at.b, sel.bo || []),
    ...(reserve && Object.keys(reserve).length ? { reserve } : {}),
  };
}

/** Pool ids already added to the game, in game order. */
export function tbAddedIds(tb) {
  const st = tbState(tb);
  if (!st) return [];
  const ids = (map) => Object.keys(map).map(Number).sort((x, y) => x - y).map((k) => map[k]);
  return [...ids(st.tuAt), ...ids(st.boAt)].filter(Boolean);
}

/** 1-based game question number -> the number it would have had with
    every added question appended after the packet: packet questions keep
    the TD's packet numbers, added ones follow the packet in game order. */
export function tbNumbering(tb) {
  const st = tbState(tb);
  const fn = (base, map) => {
    const added = Object.keys(map || {}).map(Number).sort((x, y) => x - y);
    return (n) => {
      if (!st || !Number.isInteger(n) || n < 1) return n;
      const g = n - 1;
      const rank = added.indexOf(g);
      if (rank >= 0) return base + rank + 1;
      return n - added.filter((k) => k < g).length;
    };
  };
  return { tu: fn(st && st.t, st && st.tuAt), bo: fn(st && st.b, st && st.boAt) };
}

/** The number shown before a question's text, for the question at 0-based
    game index `index`. MODAQ shows index + 1, which counts every question
    put into the packet: after Replace tossup on tossup 1, the replacement
    read "2." and packet tossup 2 read "3.". Here a packet question keeps
    its packet number, a replacement (an added question right after a
    thrown-out one) has the number of the question it replaced, and any
    other added question (a tiebreaker after the packet) follows on from
    the packet questions before it. added: the game indices of added
    questions (tb.tuAt / tb.boAt keys); thrown: the game indices thrown
    out, in any cycle. */
export function shownNumber(index, added, thrown) {
  const add = new Set((added || []).map(Number));
  if (!add.size || !Number.isInteger(index) || index < 0) return index + 1;
  const out = new Set((thrown || []).map(Number));
  const before = (i) => { let n = 0; for (const k of add) if (k < i) n++; return i - n; }; // packet questions before i
  const replaces = (i) => add.has(i) && i > 0 && out.has(i - 1);
  const number = (i) => {
    if (!add.has(i)) return before(i) + 1;
    if (replaces(i)) return number(i - 1);
    const p = before(i);
    let n = p + 1;
    for (const k of add) if (k < i && !replaces(k) && before(k) === p) n++;
    return n;
  };
  return number(index);
}

/** A copy of MODAQ's match qbj with every tossup and bonus numbered by
    tbNumbering, for the upload. Pool tiebreakers also carry their pool id
    (qbtd_tiebreaker), so buzzpoints list each one under its own id even
    when rooms read different tiebreakers. */
export function tbRemapMatch(match, tb) {
  if (!tb || !match) return match;
  const st = tbState(tb);
  const num = tbNumbering(tb);
  const out = JSON.parse(JSON.stringify(match));
  const fix = (qq, map, renumber) => {
    if (!qq || !Number.isInteger(qq.question_number)) return;
    const id = map[qq.question_number - 1];
    if (id) qq.qbtd_tiebreaker = id;
    qq.question_number = renumber(qq.question_number);
  };
  for (const q of out.match_questions || []) {
    if (!q) continue;
    fix(q.tossup_question, st.tuAt, num.tu);
    fix(q.replacement_tossup_question, st.tuAt, num.tu);
    fix(q.bonus && q.bonus.question, st.boAt, num.bo);
  }
  return out;
}

/** Pool question ids a finished game actually read, from a match qbj
    already numbered by tbRemapMatch: every tossup (and thrown-out
    replacement) past the base packet, and every awarded bonus past the
    base bonuses. (A tiebreaker bonus thrown out before award is the one
    case with no qbj record — it lands in the match notes only.) */
export function tbUsedIds(match, tb) {
  const st = tbState(tb);
  if (!st) return [];
  const inOrder = (map) => Object.keys(map).map(Number).sort((x, y) => x - y).map((k) => map[k]);
  const tu = inOrder(st.tuAt);
  const bo = inOrder(st.boAt);
  const used = [];
  const seen = new Set();
  const hit = (id) => { if (id && !seen.has(id)) { seen.add(id); used.push(id); } };
  const tuAt = (num) => hit(tu[num - 1 - st.t]);
  const boAt = (num) => hit(bo[num - 1 - st.b]);
  for (const q of (match && match.match_questions) || []) {
    if (!q) continue;
    const t = q.tossup_question;
    if (t && Number.isInteger(t.question_number)) tuAt(t.question_number);
    const r = q.replacement_tossup_question;
    if (r && Number.isInteger(r.question_number)) tuAt(r.question_number);
    const bq = q.bonus && q.bonus.question;
    if (bq && Number.isInteger(bq.question_number)) boAt(bq.question_number);
  }
  return used;
}

/** The question record as an upload keeps it (root.tb.map): where added
    and replaced questions sit, and the bonuses held for replacements.
    Undo stays with the reader that made the replacement. */
export function tbRecord(tb) {
  const st = tbState(tb);
  if (!st) return null;
  const { undo, ...rec } = st;
  return rec;
}

/** Protests (protests.js protestReport) numbered the way the upload
    numbers questions. */
export function tbProtests(protests, tb) {
  if (!tb) return protests;
  const num = tbNumbering(tb);
  return protests.map((p) => ({ ...p, q: p.kind === 'b' ? num.bo(p.q) : num.tu(p.q) }));
}

/** The question record to resume an uploaded game with (Edit in MODAQ),
    so its correction is numbered as the game was: the upload's own
    (root.tb.map), or for an upload from before it carried one, tbRebuild's.
    null for a game the reader kept no record for, or one that can't be
    rebuilt: that game resumes without one, as before. */
export function tbResume(root) {
  if (!root || typeof root !== 'object' || !root.tb || typeof root.tb !== 'object') return null;
  // a stored file can hold anything: whatever trips this resumes without one
  try {
    const rec = cleanTbRecord(root.tb.map);
    return rec && fitsPacket(rec, root) ? rec : tbRebuild(root);
  } catch (e) { return null; }
}

// Whether a record describes the saved game's packet: the packet's own
// questions and the added ones. The reader saves its record at once and
// MODAQ its game a moment later, so an upload sent in between has a record
// the saved game doesn't have yet, which would number it wrongly.
function fitsPacket(rec, root) {
  const packet = root.game && root.game.game && root.game.game.packet;
  return !!packet && Array.isArray(packet.tossups)
    && packet.tossups.length === rec.t + Object.keys(rec.tuAt).length
    && (packet.bonuses || []).length === rec.b + Object.keys(rec.boAt).length;
}

// A stored record, checked: sizes and indices small whole numbers, pool
// ids strings. null for anything else.
function cleanTbRecord(rec) {
  if (!rec || typeof rec !== 'object') return null;
  const size = (n) => Number.isInteger(n) && n >= 0 && n <= 999;
  const map = (m, ok) => (m && typeof m === 'object' && !Array.isArray(m)
    && Object.entries(m).every(([k, v]) => /^\d{1,3}$/.test(k) && ok(v)) ? { ...m } : null);
  const tuAt = map(rec.tuAt, (v) => typeof v === 'string');
  const boAt = map(rec.boAt, (v) => typeof v === 'string');
  const reserve = rec.reserve === undefined ? undefined : map(rec.reserve, size);
  if (!size(rec.t) || !size(rec.b) || !tuAt || !boAt || reserve === null) return null;
  return { t: rec.t, b: rec.b, tuAt, boAt, ...(reserve ? { reserve } : {}) };
}

const qbjMatch = (x) => (x && Array.isArray(x.match_questions) ? x
  : x && Array.isArray(x.objects) ? x.objects.find((o) => o && Array.isArray(o.match_questions)) || null : null);

/** The question record of an upload from before uploads carried it,
    rebuilt from what the upload keeps. MODAQ's own QBJ (root.modaq.qbj)
    numbers each question by its place in the game's packet; the stats qbj
    (root.qbj) numbers the same questions as tbRemapMatch did, the packet's
    own 1 to t in order and added ones after, tagged with their pool ids.
    Where the two part says which questions were added, and the saved
    game's packet gives the total. Questions the game never numbered
    (thrown out, or not reached) can't say: added ones among them go
    latest, as a replacement follows the question it replaced and a
    tiebreaker follows the packet. Kept only when it numbers MODAQ's QBJ
    exactly as the stats qbj does and names the same pool questions read;
    otherwise null, as for an upload without MODAQ's QBJ (from before
    10/18/2026, unless tools/modaq_regen.mjs gave it one). Bonuses held
    for a replacement (reserve) and the pool ids of added questions never
    read are not recovered. */
export function tbRebuild(root) {
  const used = root && root.tb && root.tb.used;
  const stats = qbjMatch(root && root.qbj);
  let modaq = null;
  try { modaq = qbjMatch(JSON.parse(root.modaq.qbj)); } catch (e) { return null; }
  const packet = root.game && root.game.game && root.game.game.packet;
  if (!Array.isArray(used) || !stats || !modaq || !packet || !Array.isArray(packet.tossups)) return null;
  const sq = stats.match_questions;
  const mq = modaq.match_questions;
  if (sq.length !== mq.length) return null;
  // each numbered question: game index -> {n: its stats number, id}
  const refs = { tu: new Map(), bo: new Map() };
  const note = (kind, s, m) => {
    if (!s !== !m) return false;
    if (!s) return true;
    const g = m.question_number - 1;
    const n = s.question_number;
    const id = typeof s.qbtd_tiebreaker === 'string' ? s.qbtd_tiebreaker : '';
    if (!Number.isInteger(g) || g < 0 || !Number.isInteger(n) || n < 1) return false;
    const was = refs[kind].get(g);
    if (was && (was.n !== n || was.id !== id)) return false;
    refs[kind].set(g, { n, id });
    return true;
  };
  const slots = (q) => [q.tossup_question, q.replacement_tossup_question, q.bonus && q.bonus.question];
  for (let i = 0; i < sq.length; i++) {
    const [st, sr, sb] = slots(sq[i] || {});
    const [mt, mr, mb] = slots(mq[i] || {});
    if (!note('tu', st, mt) || !note('tu', sr, mr) || !note('bo', sb, mb)) return null;
  }
  const tu = rebuildKind(refs.tu, packet.tossups.length);
  const bo = rebuildKind(refs.bo, (packet.bonuses || []).length);
  if (!tu || !bo) return null;
  const rec = { t: tu.t, b: bo.t, tuAt: tu.at, boAt: bo.at };
  // the check: MODAQ's numbering, renumbered by the record, is the stats qbj's
  const again = tbRemapMatch(modaq, rec).match_questions;
  const same = (x, y) => !x === !y && (!x || (x.question_number === y.question_number && x.qbtd_tiebreaker === y.qbtd_tiebreaker));
  for (let i = 0; i < sq.length; i++) {
    const want = slots(sq[i] || {});
    if (!slots(again[i] || {}).every((x, j) => same(x, want[j]))) return null;
  }
  if (JSON.stringify(tbUsedIds(stats, rec)) !== JSON.stringify(used)) return null;
  return rec;
}

// One kind (tossups or bonuses) for tbRebuild: the packet's own size t and
// the added questions' game indices -> pool ids, from the numbered ones
// ({game index -> {n, id}}) and the game packet's size. A packet question
// at game index g numbered n has g + 1 - n added questions before it; an
// added one numbered n has n - t - 1. The largest t the numbers allow
// (the fewest added questions) is taken.
function rebuildKind(refs, size) {
  const gs = [...refs.keys()].sort((x, y) => x - y);
  // numbers past the packet's end (an overtime question with no tossup
  // left to read) have every added question before them
  const past = gs.filter((g) => g >= size).map((g) => ({ g, ...refs.get(g) }));
  for (let t = size; t >= 0; t--) {
    if (past.some((x) => x.id || x.g + 1 - x.n !== size - t)) continue;
    const at = {};
    let prev = -1; // the last numbered question's game index
    let upTo = 0; // added questions up to and including it
    let ok = true;
    for (const g of gs.filter((x) => x < size)) {
      const { n, id } = refs.get(g);
      const added = n > t;
      const before = added ? n - t - 1 : g + 1 - n;
      const gap = before - upTo; // added among the unnumbered ones since prev
      if ((id && !added) || before < 0 || gap < 0 || gap > g - prev - 1) { ok = false; break; }
      for (let x = g - gap; x < g; x++) at[x] = '';
      if (added) at[g] = id;
      prev = g;
      upTo = before + (added ? 1 : 0);
    }
    // added past the last numbered question: never read, so appended
    const rest = size - t - upTo;
    if (!ok || rest < 0 || rest > size - 1 - prev) continue;
    for (let x = size - rest; x < size; x++) at[x] = '';
    return { t, at };
  }
  return null;
}

/** Where questions added "at the reader's place" go: game indices {t, b}
    so they become the current tossup and the next bonus to read.
    curT/curB are MODAQ's getTossupIndex/getBonusIndex for the current
    cycle (curB -1 when the bonuses ran out). Refused ({error}) when a
    game record already points at or past that place, since MODAQ stores
    question indices in its events and they would then point at the wrong
    question: buzzes on the current tossup, or anything on later cycles.
    The one exception is the current cycle's bonus answer left empty by a
    thrown-out bonus, which is exactly what the new bonus replaces. */
export function readerInsertPoint({ cycles, cycleIndex, curT, curB, bonusCount, tossups, bonuses }) {
  const t = curT;
  const b = curB < 0 ? bonusCount : curB;
  const late = (i) => (i === cycleIndex ? 'current' : 'later');
  for (let i = 0; i < (cycles || []).length; i++) {
    const c = cycles[i] || {};
    if (tossups) {
      const buzzes = [...(c.wrongBuzzes || []), ...(c.correctBuzz ? [c.correctBuzz] : [])];
      if (buzzes.some((x) => x && x.tossupIndex >= t)) return { error: late(i) };
      if ([...(c.thrownOutTossups || []), ...(c.tossupProtests || [])].some((x) => x && x.questionIndex >= t)) {
        return { error: late(i) };
      }
    }
    if (bonuses) {
      const ba = c.bonusAnswer;
      if (ba && ba.bonusIndex >= b) {
        const blank = !(ba.parts || []).some((p) => p && p.points);
        if (!(i === cycleIndex && ba.bonusIndex === b && blank)) return { error: late(i) };
      }
      if ([...(c.thrownOutBonuses || []), ...(c.bonusProtests || [])].some((x) => x && x.questionIndex >= b)) {
        return { error: late(i) };
      }
    }
  }
  return { t, b };
}

/* ---------- Replace tossup / Replace bonus ----------
   The Actions menu items (tb_add_dialog replace mode) throw out a question
   and put one picked question in its place, on the question being read or
   on any earlier one. MODAQ doesn't store which tossup or bonus a question
   (cycle) read: it counts them. A cycle reads tossup (cycle + tossups
   thrown out so far) and bonus (correct buzzes before it + bonuses thrown
   out so far). So a question put in mid-packet moves the packet down by
   one under every later cycle, and the question numbers those cycles
   store (buzzes, throw-outs, protests, bonus answers) move with it.

   A bonus is read only when its tossup is answered, so the count of
   bonuses depends on results. A replaced tossup keeps its question's
   bonus: read again if the replacement is answered. On an earlier
   question, with later ones played, that bonus is held for it
   (tb.reserve: cycle -> game bonus index) and kept thrown out while the
   replacement isn't answered, so later questions keep theirs
   (syncReserved). An earlier tossup nobody answered had no bonus; its
   replacement is held a blank one (placeholderBonus). */

const hasResults = (x) => !!(x && (x.correctBuzz || (x.wrongBuzzes || []).length
  || (x.thrownOutTossups || []).length || (x.thrownOutBonuses || []).length
  || (x.tossupProtests || []).length || (x.bonusProtests || []).length
  || (x.bonusAnswer && (x.bonusAnswer.parts || []).some((p) => p && p.points))));

/** Whether a question can be replaced: {error} ('none' | 'nobonus' |
    'paired'), or {retro, needBonus}. retro: later questions have results;
    needBonus: a tossup replaced then needs a bonus held for it, as the
    question has none of its own (its tossup went unanswered) and none is
    held for it yet. A bonus is replaced once its tossup was answered.
    Formats that pair a bonus with each tossup count bonuses another way,
    so only the latest question is replaced there. */
export function replaceCheck({ cycles, cycleIndex, kind, tb, paired }) {
  const c = (cycles || [])[cycleIndex];
  if (!c) return { error: 'none' };
  if (kind === 'bonus' && !(c.correctBuzz && c.bonusAnswer)) return { error: 'nobonus' };
  const retro = cycles.slice(cycleIndex + 1).some(hasResults);
  if (retro && paired) return { error: 'paired' };
  const held = ((tbState(tb) || {}).reserve || {})[cycleIndex];
  return { retro, needBonus: kind === 'tossup' && retro && held === undefined && !(c.correctBuzz && c.bonusAnswer) };
}

// the game bonus index cycle ci reads, by MODAQ's count (getBonusIndex
// without its end-of-packet -1)
function bonusSlot(cycles, ci) {
  let n = 0;
  for (let i = 0; i <= ci; i++) {
    if (i < ci && cycles[i].correctBuzz) n++;
    n += (cycles[i].thrownOutBonuses || []).length;
  }
  return n;
}

// Later cycles' stored question numbers, moved down past a question put
// in at game index `from` (tossups or bonuses).
function shiftLater(cycles, ci, kind, from, by = 1) {
  const up = (i) => (i >= from ? i + by : i);
  for (let j = ci + 1; j < cycles.length; j++) {
    const c = cycles[j];
    if (kind === 'tu') {
      if (c.correctBuzz) c.correctBuzz = { ...c.correctBuzz, tossupIndex: up(c.correctBuzz.tossupIndex) };
      if (c.wrongBuzzes) c.wrongBuzzes = c.wrongBuzzes.map((b) => ({ ...b, tossupIndex: up(b.tossupIndex) }));
      if (c.thrownOutTossups) c.thrownOutTossups = c.thrownOutTossups.map((x) => ({ ...x, questionIndex: up(x.questionIndex) }));
      if (c.tossupProtests) c.tossupProtests = c.tossupProtests.map((x) => ({ ...x, questionIndex: up(x.questionIndex) }));
    } else {
      if (c.bonusAnswer) c.bonusAnswer = { ...c.bonusAnswer, bonusIndex: up(c.bonusAnswer.bonusIndex) };
      if (c.thrownOutBonuses) c.thrownOutBonuses = c.thrownOutBonuses.map((x) => ({ ...x, questionIndex: up(x.questionIndex) }));
      if (c.bonusProtests) c.bonusProtests = c.bonusProtests.map((x) => ({ ...x, questionIndex: up(x.questionIndex) }));
    }
  }
}

// The question record and packet size a replacement left, so Undo can
// tell nothing else (Add questions) has changed them since
const sigOf = (st, nT, nB) => JSON.stringify([st.tuAt, st.boAt, st.reserve || {}, nT, nB]);

// What Replace changes on its own question, saved so Undo can put it back
const UNDO_FIELDS = ['correctBuzz', 'wrongBuzzes', 'bonusAnswer', 'thrownOutTossups', 'thrownOutBonuses', 'tossupProtests', 'bonusProtests'];
const snapCycle = (c) => Object.fromEntries(UNDO_FIELDS.map((f) => [f, c[f] === undefined ? undefined : JSON.parse(JSON.stringify(c[f]))]));

const throwBonus = (c, k) => {
  if (!(c.thrownOutBonuses || []).some((x) => x.questionIndex === k)) {
    c.thrownOutBonuses = [...(c.thrownOutBonuses || []), { questionIndex: k }];
  }
};

/** Replace the tossup or bonus of cycle `cycleIndex` with `question` (a
    MODAQ Tossup / Bonus; `id` its pool id, '' for a packet file's), and for
    a tossup replaced on an earlier question, hold `bonus` (`bonusId`) for
    it. game: MODAQ's GameState; act(fn) runs fn as one MobX action;
    makePacket(tossups, bonuses, name) builds a PacketState. Checked first,
    and nothing changes on an error. Returns {error} or {tb}: the game
    meta's new tb, to save. */
export function replaceQuestion({ game, cycleIndex: ci, kind, question, id = '', bonus = null, bonusId = '', tb, act, makePacket }) {
  const cycles = game.cycles;
  const check = replaceCheck({ cycles, cycleIndex: ci, kind, tb, paired: !!game.gameFormat.pairTossupsBonuses });
  if (check.error) return check;
  if (check.needBonus && !bonus) return { error: 'needbonus' };
  const c = cycles[ci];
  const packet = game.packet;
  let st = tbState(tb) || { t: packet.tossups.length, b: packet.bonuses.length, tuAt: {}, boAt: {} };
  const reserve = { ...(st.reserve || {}) };
  // for Undo: the question as it was, the record before, the cycle count
  const { undo: undone = [], ...tbBefore } = tbState(tb) || {};
  const undo = { ci, kind, before: snapCycle(c), tb: tb ? tbBefore : null, cycles: cycles.length };
  act(() => {
    let tuAt = null;
    let boAt = null;
    let held = false;
    // the bonus read with this question, now thrown out (and no longer held)
    const voidBonus = (k) => {
      throwBonus(c, k);
      if (c.bonusProtests) c.bonusProtests = c.bonusProtests.filter((x) => x.questionIndex !== k);
      if (reserve[ci] === k) delete reserve[ci];
    };
    if (kind === 'tossup') {
      const t = game.getTossupIndex(ci);
      undo.thrown = t;
      const own = c.correctBuzz && c.bonusAnswer ? c.bonusAnswer.bonusIndex : null;
      c.addThrownOutTossup(t); // MODAQ drops its correct buzz, bonus answer and bonus protests
      const next = afterThrowOut(c, t);
      c.wrongBuzzes = next.wrongBuzzes;
      c.tossupProtests = next.tossupProtests;
      if (next.changed) c.updateNeg(game.gameFormat);
      // the question keeps its bonus. On the latest question MODAQ's count
      // gives it the same one again; on an earlier one it is held
      if (own !== null && own >= 0 && check.retro) reserve[ci] = own;
      tuAt = t + 1;
      if (check.needBonus) { boAt = bonusSlot(cycles, ci); held = true; }
    } else {
      const k = c.bonusAnswer.bonusIndex;
      undo.thrown = k;
      const team = c.bonusAnswer.receivingTeamName;
      const parts = (c.bonusAnswer.parts || []).map(() => ({ teamName: '', points: 0 }));
      voidBonus(k);
      boAt = k + 1;
      c.bonusAnswer = { bonusIndex: k + 1, correctParts: [], receivingTeamName: team, parts };
    }
    if (tuAt !== null) shiftLater(cycles, ci, 'tu', tuAt);
    if (boAt !== null) shiftLater(cycles, ci, 'bo', boAt);
    const base = { t: packet.tossups.length, b: packet.bonuses.length };
    const tuNew = tuAt !== null ? [question] : [];
    const boNew = boAt !== null ? [kind === 'bonus' ? question : bonus] : [];
    st = tbRecordAdd({ ...st, reserve }, base, { t: tuAt ?? base.t, b: boAt ?? base.b },
      { tu: tuNew.map(() => id), bo: boNew.map(() => (kind === 'bonus' ? id : bonusId)) });
    if (held) st.reserve = { ...(st.reserve || {}), [ci]: boAt };
    undo.tuAt = tuAt;
    undo.boAt = boAt;
    undo.sig = sigOf(st, packet.tossups.length + tuNew.length, packet.bonuses.length + boNew.length);
    st.undo = [...undone, undo];
    const ins = (list, i, more) => (i === null ? list : [...list.slice(0, i), ...more, ...list.slice(i)]);
    game.loadPacket(makePacket(ins(packet.tossups, tuAt, tuNew), ins(packet.bonuses, boAt, boNew), packet.name));
    c.updateIfNeeded();
  });
  syncReserved({ game, tb: st, act });
  return { tb: st };
}

/** The bonus held for a tossup replaced on an earlier question, when the TD
    picks none: blank parts, valued as the packet's bonuses are, for the
    moderator to score whichever bonus the TD gives (or to swap with Replace
    bonus). A packet bonus as MODAQ's loader takes it. */
export function placeholderBonus(packetBonuses) {
  const like = (packetBonuses || []).find((b) => b && Array.isArray(b.parts) && b.parts.length);
  const values = like ? like.parts.map((p) => Number(p.value) || 10) : [10, 10, 10];
  return {
    leadin: 'Bonus for the replacement tossup. Please read the bonus the TD gives, and enter its parts here.',
    parts: values.map((_, i) => `Part ${i + 1}`),
    answers: values.map(() => 'From the bonus the TD gives'),
    values,
  };
}

/** Keep each held bonus right for its question's result: read (not thrown
    out, and the bonus answer's) when the replacement was answered, else
    thrown out so later questions keep theirs. Run after any change to
    the game (tb_add_dialog runs it on every result). */
export function syncReserved({ game, tb, act }) {
  const reserve = ((tbState(tb) || {}).reserve) || {};
  const todo = Object.entries(reserve).filter(([ci, k]) => {
    const c = game.cycles[ci];
    if (!c) return false;
    const thrown = (c.thrownOutBonuses || []).some((x) => x.questionIndex === k);
    return c.correctBuzz ? thrown || (c.bonusAnswer && c.bonusAnswer.bonusIndex !== k) : !thrown;
  });
  if (!todo.length) return false;
  act(() => {
    for (const [ci, k] of todo) {
      const c = game.cycles[ci];
      if (c.correctBuzz) {
        const rest = (c.thrownOutBonuses || []).filter((x) => x.questionIndex !== k);
        c.thrownOutBonuses = rest.length ? rest : undefined;
        if (c.bonusAnswer) c.bonusAnswer = { ...c.bonusAnswer, bonusIndex: k };
      } else {
        throwBonus(c, k);
      }
      c.updateIfNeeded();
    }
  });
  return true;
}

/** The replacement Undo would take back (the latest), or null:
    {ci, kind, thrown} — its question and the tossup or bonus it threw out. */
export function undoTop(tb) {
  const list = (tbState(tb) || {}).undo || [];
  const u = list[list.length - 1];
  return u ? { ci: u.ci, kind: u.kind, thrown: u.thrown } : null;
}

/** Take back the latest replacement: its question as it was before (its
    result back, and anything entered on the replacement gone), the
    question it put in taken out of the packet, and later questions' stored
    numbers moved back with it. Replacements come off latest first. Same
    arguments as replaceQuestion; returns {error} or {tb}. */
export function undoReplace({ game, tb, act, makePacket }) {
  const st = tbState(tb);
  const list = (st && st.undo) || [];
  const u = list[list.length - 1];
  if (!u) return { error: 'noundo' };
  const cycles = game.cycles;
  const c = cycles[u.ci];
  if (!c) return { error: 'noundo' };
  if (u.sig !== sigOf(st, game.packet.tossups.length, game.packet.bonuses.length)) return { error: 'changed' };
  act(() => {
    for (const f of UNDO_FIELDS) c[f] = u.before[f] === undefined ? undefined : JSON.parse(JSON.stringify(u.before[f]));
    const packet = game.packet;
    const cut = (list2, i) => (i === null || i === undefined ? list2 : [...list2.slice(0, i), ...list2.slice(i + 1)]);
    if (u.tuAt !== null && u.tuAt !== undefined) shiftLater(cycles, u.ci, 'tu', u.tuAt + 1, -1);
    if (u.boAt !== null && u.boAt !== undefined) shiftLater(cycles, u.ci, 'bo', u.boAt + 1, -1);
    game.loadPacket(makePacket(cut(packet.tossups, u.tuAt), cut(packet.bonuses, u.boAt), packet.name));
    // a cycle the replacement added at the end, unplayed, goes with it
    if (cycles.length > u.cycles && !cycles.slice(u.cycles).some(hasResults)) game.setCycles(cycles.slice(0, u.cycles));
    c.updateIfNeeded();
  });
  const rest = list.slice(0, -1);
  const out = u.tb ? { ...u.tb, ...(rest.length ? { undo: rest } : {}) } : (rest.length ? { undo: rest } : null);
  syncReserved({ game, tb: out, act });
  return { tb: out };
}

/** Whether a throw-out belongs to a replacement, so MODAQ's event log
    offers no undo for it: undoing it would leave the replacement in the
    packet and move later questions onto the wrong tossups and bonuses. */
export function keepsThrownOut(tb, isTossup, index) {
  const st = tbState(tb);
  if (!st) return false;
  if (isTossup) return st.tuAt[index + 1] !== undefined;
  return st.boAt[index + 1] !== undefined || Object.values(st.reserve || {}).includes(index);
}

/** The event log's line for a bonus held for a replacement that wasn't
    answered: it was never read, so it isn't "thrown out". */
export function heldBonusText(tb, index) {
  const st = tbState(tb);
  return st && Object.values(st.reserve || {}).includes(index)
    ? `Bonus #${index + 1} held for the replacement tossup` : null;
}

/** A cycle's negs and tossup protests once tossup `t` is thrown out:
    those on it go (tb_add_dialog clearThrownOutNegs). undefined for none
    left, as MODAQ keeps them. */
export function afterThrowOut(cycle, t) {
  const negs = (cycle.wrongBuzzes || []).filter((b) => b.tossupIndex !== t);
  const protests = (cycle.tossupProtests || []).filter((p) => p.questionIndex !== t);
  return {
    wrongBuzzes: negs.length ? negs : undefined,
    tossupProtests: protests.length ? protests : undefined,
    changed: negs.length !== (cycle.wrongBuzzes || []).length,
  };
}

/** What the Add questions dialog would add, for readerInsertPoint: the
    picked pool questions, or a loaded file's when nothing is picked.
    With neither yet, "Here" is judged as for a tossup. Bonuses alone
    check only the bonus place: a bonus is read after a correct buzz on
    the current tossup, so checking the tossup place too would always
    refuse it. */
export function addCounts(picked, sel, pending) {
  if (picked) return { tossups: sel.tossups.length, bonuses: sel.bonuses.length };
  if (pending) return { tossups: pending.tossups.length, bonuses: pending.bonuses.length };
  return { tossups: 1, bonuses: 0 };
}

/** Per-question rows for the reader's tiebreaker panel: id, kind, and who
    has already heard it ({heard: [{round, room, teams}]}). */
export function tbPanelRows(pool) {
  if (!pool) return [];
  const usesFor = (id) => pool.uses.filter((u) => u && u.q === id);
  return [
    ...pool.tossups.map((q) => ({ id: q.id, kind: 'Tossup', heard: usesFor(q.id) })),
    ...pool.bonuses.map((b) => ({ id: b.id, kind: 'Bonus', heard: usesFor(b.id) })),
  ];
}

/* ---------- game format ----------
   tournaments.settings: {gameFormat: preset key, formatOverrides: partial
   IGameFormat}. The preset picks a MODAQ built-in; overrides layer the
   TO's tweaks (paired bonuses, bouncebacks, powers, ...) on top of it —
   the same fields MODAQ's own customize-format dialog edits, set once for
   every room instead of per reader. */

// tournaments.settings.gameFormat -> key into MODAQ's GameFormats export.
// '' / unknown -> undefined (MODAQ's own default format).
const FORMAT_KEYS = {
  'acf': 'ACFGameFormat',
  'macf-powers': 'StandardPowersMACFGameFormat',
  'pace': 'PACEGameFormat',
};
// The format a tournament plays under when its TO has picked none. mACF
// rather than MODAQ's UndefinedGameFormat: "no format" left the reader
// enforcing nothing (999 tossups) and, worse, gave the .yft and the stat
// report no honest regulation tossup count to scale by — every export
// silently fell back to 20. A real preset is a statement about the rules;
// UndefinedGameFormat is the absence of one.
export const DEFAULT_FORMAT = 'macf-powers';

export const GAME_FORMAT_OPTIONS = [
  { value: 'acf', label: 'ACF (no powers)' },
  { value: 'macf-powers', label: 'mACF with powers' },
  { value: 'pace', label: 'PACE NSC' },
];

// MODAQ's preset formats, mirrored so the dashboard (which doesn't bundle
// MODAQ) can prefill and diff the customize panel. '' is UndefinedGameFormat,
// what a reader gets when no format prop is passed. tests/run_tests.js
// locks every entry against the installed modaq package.
const COMMON = {
  bonusesBounceBack: false, minimumOvertimeQuestionCount: 1,
  overtimeIncludesBonuses: false, regulationTossupCount: 20,
  timeoutsAllowed: 1, pronunciationGuideMarkers: ['("', '")'],
  pairTossupsBonuses: false, version: '2024-03-20',
};
export const PRESET_FORMATS = {
  '': { ...COMMON, displayName: 'Freeform format', negValue: -5,
    powers: [{ marker: '(*)', points: 15 }], regulationTossupCount: 999, timeoutsAllowed: 999 },
  'acf': { ...COMMON, displayName: 'ACF', negValue: -5, powers: [] },
  'macf-powers': { ...COMMON, displayName: 'mACF with powers', negValue: -5,
    powers: [{ marker: '(*)', points: 15 }] },
  'pace': { ...COMMON, displayName: 'PACE', negValue: 0,
    powers: [{ marker: '(*)', points: 20 }] },
};

// The IGameFormat fields a TO may override — exactly MODAQ's
// customize-format dialog. pronunciationGuideMarkers: null means "none"
// (undefined can't survive the settings JSON round trip).
export const OVERRIDE_FIELDS = [
  'regulationTossupCount', 'negValue', 'powers', 'minimumOvertimeQuestionCount',
  'bonusesBounceBack', 'overtimeIncludesBonuses', 'pairTossupsBonuses',
  'pronunciationGuideMarkers',
];

/** Drop unknown keys and wrong-typed values from stored overrides. */
export function cleanOverrides(ov) {
  if (!ov || typeof ov !== 'object') return {};
  const out = {};
  const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
  if (int(ov.regulationTossupCount, 1, 999)) out.regulationTossupCount = ov.regulationTossupCount;
  if (int(ov.negValue, -100, 0)) out.negValue = ov.negValue;
  if (int(ov.minimumOvertimeQuestionCount, 1, 99)) out.minimumOvertimeQuestionCount = ov.minimumOvertimeQuestionCount;
  for (const k of ['bonusesBounceBack', 'overtimeIncludesBonuses', 'pairTossupsBonuses']) {
    if (typeof ov[k] === 'boolean') out[k] = ov[k];
  }
  if (Array.isArray(ov.powers) && ov.powers.every((p) =>
    p && typeof p.marker === 'string' && p.marker && int(p.points, 1, 1000))) {
    out.powers = [...ov.powers].sort((x, y) => y.points - x.points);
  }
  if (ov.pronunciationGuideMarkers === null) out.pronunciationGuideMarkers = null;
  else if (Array.isArray(ov.pronunciationGuideMarkers)
    && ov.pronunciationGuideMarkers.length === 2
    && ov.pronunciationGuideMarkers.every((m) => typeof m === 'string' && m)) {
    out.pronunciationGuideMarkers = ov.pronunciationGuideMarkers;
  }
  return out;
}

/** The full format a reader in this tournament plays under: preset base
    plus any cleaned overrides. Always returns a complete IGameFormat. */
/** The preset a settings object names, or DEFAULT_FORMAT. A stored ''
    (legacy: "MODAQ's own default") resolves to the default preset too —
    PRESET_FORMATS[''] stays only as the mirror of UndefinedGameFormat that
    tests/run_tests.js locks against the modaq package. */
export function formatKey(settings) {
  const key = (settings || {}).gameFormat;
  return key && key in PRESET_FORMATS ? key : DEFAULT_FORMAT;
}

export function effectiveFormat(settings) {
  const s = settings || {};
  const base = PRESET_FORMATS[formatKey(s)];
  const ov = cleanOverrides(s.formatOverrides);
  if (!Object.keys(ov).length) return base;
  const out = { ...base, ...ov, displayName: base.displayName + ' (custom)' };
  if (out.pronunciationGuideMarkers === null) delete out.pronunciationGuideMarkers;
  return out;
}

/** effectiveFormat with the tournament's tiebreak (settings.tiebreak,
    one of stats.js TIEBREAKS; none is points per 20), for what ranks
    teams: the standings, the fills, the public page. Never MODAQ's: it
    has no such field. */
const TIEBREAK_KEYS = ['ppg', 'ppb', 'h2h', 'h2h-ppg', 'h2h-ppb'];
const TIE_STEP_KEYS = ['game', 'ppg', 'h2h', 'ppb', 'pick'];
export function rankFormat(settings) {
  const f = effectiveFormat(settings);
  // the tie order (stats.js tieOrderOf), or the old setting it replaces
  const o = settings && settings.tieOrder;
  if (Array.isArray(o) && o.length === TIE_STEP_KEYS.length && TIE_STEP_KEYS.every((x) => o.includes(x))) return { ...f, tieOrder: [...o] };
  return settings && TIEBREAK_KEYS.includes(settings.tiebreak) ? { ...f, tiebreak: settings.tiebreak } : f;
}

/** The gameFormat prop for MODAQ, or undefined for MODAQ's own default.
    Accepts the settings object (or, legacy, a bare preset key). With no
    overrides a preset resolves to MODAQ's own object when GameFormats is
    supplied. */
export function resolveGameFormat(settings, GameFormats) {
  const s = typeof settings === 'string' ? { gameFormat: settings } : (settings || {});
  const key = formatKey(s);
  const ov = cleanOverrides(s.formatOverrides);
  if (!Object.keys(ov).length) {
    if (!(key in FORMAT_KEYS)) return undefined;
    return (GameFormats && GameFormats[FORMAT_KEYS[key]]) || PRESET_FORMATS[key];
  }
  return effectiveFormat({ gameFormat: key, formatOverrides: ov });
}

/** Only the fields of `want` that differ from the preset — what the
    dashboard stores as settings.formatOverrides. */
export function formatOverridesFrom(presetKey, want) {
  const base = PRESET_FORMATS[formatKey({ gameFormat: presetKey })];
  const ov = {};
  for (const k of OVERRIDE_FIELDS) {
    const baseVal = k === 'pronunciationGuideMarkers' ? (base[k] || null) : base[k];
    if (want[k] !== undefined && JSON.stringify(want[k]) !== JSON.stringify(baseVal)) ov[k] = want[k];
  }
  return ov;
}

/** "marker=points, marker=points" -> IPowerMarker[] sorted by points
    descending (MODAQ requires descending). '' -> no powers. Throws a
    user-facing Error on junk. */
export function parsePowersText(text) {
  const chunks = String(text || '').split(',').map((s) => s.trim()).filter(Boolean);
  const powers = chunks.map((c) => {
    const at = c.lastIndexOf('=');
    const marker = at < 0 ? '' : c.slice(0, at).trim();
    const points = Number(c.slice(at + 1).trim());
    if (!marker || !Number.isInteger(points) || points < 1 || points > 1000) {
      throw new Error('powers: use marker=points, like (*)=15');
    }
    return { marker, points };
  });
  if (new Set(powers.map((p) => p.marker)).size !== powers.length) {
    throw new Error('powers: duplicate marker');
  }
  return powers.sort((x, y) => y.points - x.points);
}

/** Inverse of parsePowersText, for prefilling the dashboard field. */
export function powersText(powers) {
  return (powers || []).map((p) => p.marker + '=' + p.points).join(', ');
}

/* ---------- per-game storage ----------
   Every started game gets its own id, minted at start and carried in the
   URL (?b=<secret>&g=<id>). Storage is keyed by that id:
     qbtdMeta:<secret>:<id> — {a, b, round, packet, t, room, started}
     qbtdGame:<secret>:<id> — MODAQ's persisted GameState
   A game link resumes exactly its own game (no server fetch, no guessing);
   the bare room link always starts fresh with the current packet. Packet
   re-uploads and round changes can't touch an existing game. */

export function metaKey(secret, id) { return `qbtdMeta:${secret}:${id}`; }
export function gameKey(secret, id) { return `qbtdGame:${secret}:${id}`; }
// a shared game's row stamps as this device last matched the room (share.js seen)
export function shareSeenKey(secret, id) { return `qbtdShare:${secret}:${id}`; }

/** Parse + validate a stored game meta. Null on anything short of a
    complete record — callers treat that as "no such game". */
export function parseMeta(text) {
  let m = null;
  try { m = JSON.parse(text); } catch (e) { return null; }
  if (!m || typeof m !== 'object') return null;
  if (typeof m.a !== 'string' || !m.a || typeof m.b !== 'string' || !m.b) return null;
  if (!Number.isInteger(m.round) || m.round < 1) return null;
  if (typeof m.started !== 'number') return null;
  return m;
}

/** A short fingerprint of a text (FNV-1a and its length): the reader
    compares its game's export with the one at the last upload, to know
    whether there are changes the stats don't have (read_main.js). */
export function textHash(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36) + ':' + text.length;
}

/** True when a game's MODAQ store survived as intact JSON — resuming
    without it would mount MODAQ with no packet and no New Game button. */
export function storeIntact(text) {
  try { const s = JSON.parse(text); return !!s && typeof s === 'object'; }
  catch (e) { return false; }
}

/* ---------- reader settings ----------
   MODAQ keeps its View menu and Font dialog choices in each game's own
   store (uiState), so a new game would open with MODAQ's defaults. This
   device keeps the moderator's latest choices under one key, for every
   tournament and room, and each game is opened with them. */

export const PREFS_KEY = 'qbtdReaderPrefs';
// UIState fields set from View and Font... (MODAQ 1.41.1 GameBar.js and
// FontDialogController.js). null stands for MODAQ's own default where it
// keeps the field undefined (the theme's colors).
export const PREF_FIELDS = [
  'fontFamily', 'questionFontSize', 'questionFontColor', 'pronunciationGuideColor',
  'isClockHidden', 'isEventLogHidden', 'isPacketNameHidden', 'isCustomExportStatusHidden',
  'hideBonusOnDeadTossup', 'useDarkMode', 'isScoreVertical', 'noBonusHighlight',
];

/** The settings in MODAQ's uiState, every field present (undefined as null). */
export function readerPrefs(uiState) {
  const out = {};
  for (const f of PREF_FIELDS) out[f] = uiState[f] === undefined ? null : uiState[f];
  return out;
}

/** The saved settings, or null when none are saved or they won't parse.
    Only known fields with a string, number, boolean or null value. */
export function parsePrefs(text) {
  let p = null;
  try { p = JSON.parse(text); } catch (e) { return null; }
  if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
  const out = {};
  for (const f of PREF_FIELDS) {
    if (!(f in p)) continue;
    const v = p[f];
    if (v === null || ['string', 'number', 'boolean'].includes(typeof v)) out[f] = v;
  }
  return Object.keys(out).length ? out : null;
}

/** A game's MODAQ store text with the saved settings written into its
    uiState, ready for MODAQ to load. A new game (no store) gets a store of
    the settings alone; MODAQ fills in the rest as it starts. null settings
    fall back to MODAQ's default (the field left out). Null if the store
    won't parse, so the caller leaves it alone. */
export function storeWithPrefs(storeText, prefs) {
  let s = {};
  if (storeText) {
    try { s = JSON.parse(storeText); } catch (e) { return null; }
    if (!s || typeof s !== 'object' || Array.isArray(s)) return null;
  }
  const ui = { ...(s.uiState && typeof s.uiState === 'object' ? s.uiState : {}) };
  for (const [f, v] of Object.entries(prefs)) {
    if (v === null) delete ui[f];
    else ui[f] = v;
  }
  return JSON.stringify({ ...s, uiState: ui });
}

/** This room's games found in storage, newest first: [{id, ...meta}].
    `get` is a (key) => string lookup so tests can fake localStorage. */
export function gameMetas(allKeys, get, secret) {
  const prefix = `qbtdMeta:${secret}:`;
  const out = [];
  for (const k of allKeys) {
    if (!k.startsWith(prefix)) continue;
    const meta = parseMeta(get(k));
    if (meta) out.push({ id: k.slice(prefix.length), ...meta });
  }
  return out.sort((x, y) => y.started - x.started);
}

/** The saved copies of round `round`'s game, for the room page's
    Continue (read_main renderSaved): this device's games of that round,
    newest first, then the room's upload of it — unless one of this
    device's games is that very upload, unchanged since (meta.upId,
    meta.clean). Only a reader upload can be continued (`game`): it carries
    MODAQ's saved state.
    metas: gameMetas (newest first). games: the room state's `games`
    ({id, round, teams, score, progress?, game}). uploads: false in a test.
    shared: the room's games kept in its live room by other devices
    (read_main listShared: {id, round, teams, score, at, of, final, eds,
    upId, started}); one this device has is its own row, and one continued
    from the upload stands in for it.
    Each row: {src: 'device'|'shared'|'upload', id, teams: [a, b], score:
    [sa, sb] | null, at, of, final, clean}, a device row its `started`, a
    device or shared row `eds` (how many other pages have it open now),
    `who` (their devices' names) and `updated` (when it last changed: on
    this device, its last mark or move; another's, when the room last
    saved it). */
export function savedGames(metas, games, round, { uploads = true, shared = [] } = {}) {
  // one of this device's games as the room has it: who else has it open,
  // and anything another laptop did since this one last had it open (a
  // score, an upload) — the room's copy is the newer then
  const live = new Map((shared || []).map((g) => [g.id, g]));
  const local = (metas || []).filter((m) => m.round === round).map((m) => {
    const sh = live.get(m.id) || {};
    const mine = Number.isFinite(m.upd) ? m.upd : null;
    const theirs = Number.isFinite(sh.updated) && (mine === null || sh.updated > mine);
    return {
      src: 'device', id: m.id, teams: [m.a, m.b], started: m.started,
      updated: theirs ? sh.updated : mine,
      eds: sh.eds || 0, who: sh.who || [],
      score: (theirs || sh.eds) && sh.score ? sh.score : Array.isArray(m.sc) && m.sc.length === 2 ? m.sc : null,
      // how far it got: the furthest question reached, else the one it is on
      at: Math.max(Number.isInteger(m.reached) ? m.reached : 0, Number.isInteger(m.at) ? m.at : 0, Number.isInteger(sh.at) ? sh.at : 0) || null,
      of: Number.isInteger(m.of) ? m.of : sh.of || null,
      final: m.fin === true || sh.final === true,
      clean: typeof sh.clean === 'boolean' ? sh.clean : m.clean === true, upId: sh.upId || m.upId || null,
    };
  });
  const mine = new Set(local.map((r) => r.id));
  const others = (shared || []).filter((g) => g.round === round && !mine.has(g.id))
    .sort((x, y) => (y.started || 0) - (x.started || 0))
    .map((g) => ({ src: 'shared', id: g.id, teams: g.teams, score: g.score || null, at: g.at || null, of: g.of || null,
      final: g.final === true, clean: typeof g.clean === 'boolean' ? g.clean : null, eds: g.eds || 0, who: g.who || [],
      updated: Number.isFinite(g.updated) ? g.updated : null, upId: g.upId || null }));
  const up = uploads ? (games || []).find((g) => g.round === round && g.game) : null;
  const same = up && (local.some((r) => r.upId === up.id && r.clean) || others.some((r) => r.upId === up.id && r.clean !== false));
  const rows = [...local, ...others].map(({ upId, ...r }) => r);
  if (up && !same) {
    const p = up.progress || null;
    rows.push({ src: 'upload', id: up.id, teams: up.teams, score: Array.isArray(up.score) && up.score.length === 2 ? up.score : null,
      at: p ? p.at : null, of: p ? p.of : null, final: !p || p.at >= p.of, clean: true });
  }
  return rows;
}

/** A round button's mark: 'done' when the room's game of that round is
    in and finished, 'part' when one was played only partway (uploaded so,
    or on this device), else ''. */
export function roundMark(metas, games, round) {
  const g = (games || []).find((x) => x.round === round);
  if (g && (!g.progress || g.progress.at >= g.progress.of)) return 'done';
  return g || (metas || []).some((m) => m.round === round) ? 'part' : '';
}

/** Storage keys of this room's oldest games beyond the newest `keep`
    (parsed packets make game states big enough to care about mobile
    quota). Other rooms' games are never touched. */
export function staleGameKeys(metas, secret, keep = 8) {
  return metas.slice(keep).flatMap((m) => [metaKey(secret, m.id), gameKey(secret, m.id), shareSeenKey(secret, m.id)]);
}

/** One picker row per round, merging the reachable packets with this
    device's in-progress games (metas newest-first; the newest game per
    round wins). Rounds with a game but no packet still get a row so the
    game stays reachable. Sorted by round number. */
export function roundRows(packets, metas, currentRound) {
  const byRound = new Map();
  for (const p of packets || []) {
    byRound.set(p.number, {
      number: p.number, packet: p.packet_name, live: p.number === currentRound, game: null,
    });
  }
  for (const m of metas || []) {
    let row = byRound.get(m.round);
    if (!row) {
      row = { number: m.round, packet: null, live: m.round === currentRound, game: null };
      byRound.set(m.round, row);
    }
    if (!row.game) row.game = { id: m.id, a: m.a, b: m.b };
  }
  return [...byRound.values()].sort((x, y) => x.number - y.number);
}
