// finals.js — Finals slots that fill themselves.
//
// A finals game's slots name a place in an earlier bracket ("1st in
// 1st–6th place", "2nd in Pool A": plan.js addFinals, or the editor's Add
// phase). Once every game that bracket was scheduled to play is in, its
// standings decide the places, the way the pools decide the playoff slots
// (schedule.js autoFill): winning percentage, then points per 20 tossups
// heard, as the public page ranks them (stats.js standings), from the
// bracket's own games plus the games its pool-mates carry over from the
// stage before — the same carryover the YellowFruit 4 file sets up
// (yft.js yfStages). A bracket whose pools play again (a double round
// robin, Copy this phase) counts each time they played. Ties are settled
// by points per 20 and noted, or wait for the TD when the schedule has a
// Tiebreakers phase. Teams level on points per 20 too keep the order the
// public page lists them in (publicOrder).

import { standings, standingsOrder, levelRuns, dedupeMatches, headToHead, statOf, gameRuns, pickRuns, decidingStep, tieFigures } from './stats.js';
import { isTbRound, tieBlock } from './deciderphases.js';
import { playedMap, teamOf, gameKey, summaryTeams, prelimProgress, autoFill } from './schedule.js';
import { reportData } from './report.js';
import { isGameFile } from './games.js';

const FIN_RE = /^(\d+)(?:st|nd|rd|th) in (.+)$/;
const MINOR = new Set(['tiebreak', 'final']);
const nameOf = (x) => (x && typeof x.team === 'string' && x.team ? x.team : null);
const pairKey = (round, x, y) => round + '\n' + [x, y].sort().join('\n');
const key2 = (x, y) => [x, y].sort().join('\n');

// The teams of bracket `key` in phase p, and the games it was scheduled.
// The prelim pools ("Pool A" as bracket A) are the pools' own games.
function bracketGames(schedule, p, key) {
  const ph = schedule.phases[p];
  const games = [];
  const teams = new Set();
  let open = false;
  for (const r of ph.rounds || []) {
    for (const g of r.games || []) {
      if (g.bracket !== key) continue;
      const a = nameOf(g.a), b = nameOf(g.b);
      if (!a || !b) { open = true; continue; }
      games.push({ round: r.round, a, b });
      teams.add(a); teams.add(b);
    }
    for (const s of r.byes || []) if (s && s.label) open = true;
  }
  return { games, teams: [...teams], open };
}

// A slot as a phase of the same pools again copies it: its team, or the
// place it holds or was filled from
const slotId = (s) => (!s ? null : s.label || s.from ? 'L' + (s.label || s.from) : s.team ? 'T' + s.team : null);

// Each time the pools of bracket `key` in phase p played, earliest first:
// [{phase, key}]. A phase of the same pools again (plan.js planGroups
// `same`: a double round robin's second cycle, Copy this phase, the
// replay Add phase puts after tiered pools) copies the phase before's
// groups slot for slot, so each of its brackets holds exactly the slots of
// one bracket there. Pools made anew (places, tiers, crossovers) hold
// places from the phase before instead, and the walk back stops there. So
// does a replay edited by hand (a team benched, a slot changed): it seeds
// on its own games, as before.
function cyclesOf(schedule, p, key) {
  const slots = (q, k) => {
    const ids = new Set();
    for (const r of schedule.phases[q].rounds || []) {
      for (const g of r.games || []) if (g.bracket === k) for (const s of [g.a, g.b]) if (slotId(s)) ids.add(slotId(s));
    }
    return [...ids].sort().join('\n');
  };
  const out = [{ phase: p, key }];
  if (schedule.phases[p].kind) return out;
  for (let q = p - 1; q >= 0; q--) {
    const ph = schedule.phases[q];
    if (MINOR.has(ph.kind)) continue;
    if (ph.kind) break;
    const mine = slots(out[0].phase, out[0].key);
    const keys = new Set((ph.rounds || []).flatMap((r) => (r.games || []).map((g) => g.bracket)).filter(Boolean));
    const k = [...keys].find((x) => slots(q, x) === mine);
    if (k === undefined) break;
    out.unshift({ phase: q, key: k });
  }
  return out;
}

// Groups of the nearest full stage before phase p: the pools, or that
// phase's brackets. [{teams: [...]}]
function groupsBefore(schedule, p) {
  for (let q = p - 1; q >= 0; q--) {
    const ph = schedule.phases[q];
    if (MINOR.has(ph.kind)) continue;
    const by = new Map();
    for (const r of ph.rounds || []) for (const g of r.games || []) {
      if (!g.bracket) continue;
      for (const t of [nameOf(g.a), nameOf(g.b)]) {
        if (!t) continue;
        if (!by.has(g.bracket)) by.set(g.bracket, new Set());
        by.get(g.bracket).add(t);
      }
    }
    return { phase: q, groups: [...by.values()].map((s) => [...s]) };
  }
  return null;
}

/**
 * Every finals source: the bracket each "Nth in <name>" slot reads.
 * Returns [{name, phase, key, places: [n…], teams, games, open, carry,
 *   carried: [{a, b}] (pool-mate pairs whose earlier games count),
 *   prevRounds: [round…]}]. games are the bracket's over each time its
 * pools played (cyclesOf). opts.filled: the slots already filled from a
 * place (their `from`) read it too, as scheduleFinished needs once the
 * Finals are filled; the brackets they read keep their own teams.
 */
export function finalsSources(schedule, opts = {}) {
  if (!schedule || !Array.isArray(schedule.phases)) return [];
  const brackets = schedule.brackets || [];
  const out = new Map();
  schedule.phases.forEach((ph, fp) => {
    for (const r of ph.rounds || []) {
      for (const s of [...(r.games || []).flatMap((g) => [g.a, g.b]), ...(r.byes || [])]) {
        const place = s && (s.label || (opts.filled ? s.from : null));
        const m = place ? FIN_RE.exec(place) : null;
        if (!m) continue;
        // the latest bracket of that name before the finals
        const b = brackets.filter((x) => x.name === m[2] && x.phase < fp).sort((x, y) => y.phase - x.phase)[0];
        if (!b) continue;
        if (!out.has(m[2])) out.set(m[2], { name: m[2], phase: b.phase, key: b.key, places: new Set() });
        out.get(m[2]).places.add(Number(m[1]));
      }
    }
  });
  return [...out.values()].map((src) => {
    const each = cyclesOf(schedule, src.phase, src.key).map((c) => ({ ...c, ...bracketGames(schedule, c.phase, c.key) }));
    const { teams } = each[each.length - 1];
    const games = each.flatMap((c) => c.games);
    const open = each.some((c) => c.open);
    // carryover: pool-mates of the stage before whose pair this bracket
    // doesn't play again (the YellowFruit rule, yft.js yfStages), from the
    // first time its pools played
    const prev = groupsBefore(schedule, each[0].phase);
    const here = new Set(each[0].games.map((g) => key2(g.a, g.b)));
    const mates = [];
    if (prev && !['single', 'double'].includes(schedule.phases[src.phase].kind)) {
      for (let i = 0; i < teams.length; i++) for (let j = i + 1; j < teams.length; j++) {
        if (prev.groups.some((gr) => gr.includes(teams[i]) && gr.includes(teams[j]))) mates.push({ a: teams[i], b: teams[j] });
      }
    }
    const carry = mates.some((x) => !here.has(key2(x.a, x.b)));
    const prevRounds = prev && carry ? (schedule.phases[prev.phase].rounds || []).map((r) => r.round) : [];
    return { ...src, places: [...src.places].sort((x, y) => x - y), teams, games, open, carry,
      carried: carry ? mates : [], prevRounds };
  });
}

// The order the public page lists a source bracket's teams in, which
// teams level on both counts keep: {order: [names] or null, kept}. Read
// from the public page's own tables (report.js reportData, its stages and
// pools from yft.js yfStages): the table showing the bracket's teams with
// the figures they rank on here, so over the same games. That is a prelim
// pool's table (kept 'pool'), a playoff bracket's, or a double round
// robin's Total (kept 'table'). With none, as for a single round robin or
// Copy this phase, the public page lists them only in its standings of
// the whole field (rd.teams), which orders level teams by points per 20
// with overtime counted, then by name: that order when it shows the
// bracket's teams over the same games (kept 'overall'), else by name
// (order null, kept 'standings'). all: the games, as finalsFill has
// them; rows: the bracket's standings rows here.
function publicOrder(schedule, src, all, rows, settings) {
  let rd;
  try {
    rd = reportData({ name: '', matches: all, roster: null, settings: settings || {}, schedule });
  } catch (e) {
    return { order: null, kept: 'standings' }; // no public tables to read: the fill still goes ahead
  }
  const mine = new Map(rows.map((t) => [t.name, t]));
  const pp = (t) => (t.regTuh ? (t.regPoints / t.regTuh) * rd.regTossups : null);
  const same = (x) => {
    const t = mine.get(x.name);
    return !!t && x.w === t.w && x.l === t.l && x.t === t.t && x.regTuh === t.regTuh
      && (x.pp === pp(t) || (x.pp !== null && pp(t) !== null && Math.abs(x.pp - pp(t)) < 1e-9));
  };
  const full = schedule.phases.findIndex((ph) => !MINOR.has(ph.kind));
  const prelim = src.phase === full && !!(schedule.pools && schedule.pools[src.key]);
  for (const sec of rd.stageStandings || []) {
    for (const pl of sec.pools) {
      // teams with no games aren't ranked here
      const played = pl.teams.filter((x) => x.w + x.l + x.t > 0);
      if (played.length === mine.size && played.every(same)) {
        // the table's name as the public page heads it, for the hub's note
        const table = sec.pools.length > 1 ? `${pl.name} table in ${sec.name}` : `${sec.name} table`;
        return { order: played.map((x) => x.name), kept: prelim ? 'pool' : 'table', ...(prelim ? {} : { table }) };
      }
    }
  }
  const overall = (rd.teams || []).filter((x) => mine.has(x.name));
  if (overall.length === mine.size && overall.every(same)) return { order: overall.map((x) => x.name), kept: 'overall' };
  return { order: null, kept: 'standings' };
}

/**
 * Which finals sources have every game in, from upload metadata alone
 * (each good upload's summary names its two teams), as prelimProgress
 * does for pools. files: the hub's file rows, their summaries under the
 * schedule's team names (schedule.js namedFiles). Returns
 *   ready — source bracket names with nothing left to play
 *   files — the uploads their standings are made from
 *   sig   — changes whenever one of those uploads does
 */
export function finalsProgress(schedule, files) {
  const good = files.filter((f) => isGameFile(f) && Number.isInteger(f.round));
  const have = new Set(good.map((f) => { const x = summaryTeams(f); return x && pairKey(f.round, x[0], x[1]); }).filter(Boolean));
  const ready = [];
  const need = new Set();
  for (const src of finalsSources(schedule)) {
    if (src.open || !src.games.length || !src.games.every((g) => have.has(pairKey(g.round, g.a, g.b)))) continue;
    ready.push(src.name);
    // the games the source ranks on (finalsFill's rankBy): with 'all' or
    // 'carry' its teams' earlier games too; and their tiebreaker games
    const rankBy = ['bracket', 'carry', 'all'].includes(schedule.finalsRankBy) ? schedule.finalsRankBy : (src.carry ? 'carry' : 'bracket');
    const earlier = schedule.phases.slice(0, src.phase).flatMap((ph) => (ph.rounds || []).map((r) => r.round));
    const rounds = new Set([...src.games.map((g) => g.round), ...(rankBy === 'bracket' ? [] : src.carry && rankBy === 'carry' ? src.prevRounds : earlier)]);
    const members = new Set(src.teams);
    for (const f of good) {
      const x = summaryTeams(f);
      if (!x) continue;
      const both = members.has(x[0]) && members.has(x[1]);
      if ((rounds.has(f.round) && (both || (rankBy === 'all' && (members.has(x[0]) || members.has(x[1]))))) || (isTbRound(f.round) && both)) need.add(f);
    }
  }
  const mine = [...need];
  return { ready, files: mine, sig: ready.join('\n') + '|' + mine.map((f) => f.id).sort((x, y) => x - y).join(',') };
}

/**
 * Fill the finals slots whose source bracket is done, on a copy.
 * matches: parsed games (parseMatch), at least those finalsProgress named.
 * ready: source names from finalsProgress. force: names the TD said to
 * fill anyway (ties by points per 20). opts.holdTies as in autoFill;
 * opts.settings: the tournament's game format, for its regulation tossup
 * count (stats.js standings).
 * Returns {schedule, filled, brackets, ties, held}:
 *   ties — [{bracket, record, teams: [{name, pp20tuh, place}], level,
 *          kept}], a tie that reaches a finals place, settled by points
 *          per 20; level: [[names…]], its teams level on points per 20
 *          too, which keep the order the public page lists them in, and
 *          kept, which order that is (publicOrder: 'pool', 'table', 'overall' or
 *          'standings'); with the TD's tiebreak, stat and h2h as
 *          schedule.js fillReport's ties have them
 *   held — the same, waiting for the TD
 */
export function finalsFill(schedule, matches, ready, force = [], opts = {}) {
  const copy = JSON.parse(JSON.stringify(schedule));
  const holdTies = opts.holdTies !== undefined ? opts.holdTies : schedule.phases.some((ph) => ph.kind === 'tiebreak');
  const all = dedupeMatches(matches);
  const order = {};
  const ties = [];
  const held = [];
  for (const src of finalsSources(schedule)) {
    if (!ready.includes(src.name)) continue;
    const members = new Set(src.teams);
    const inBracket = new Set(src.games.map((g) => g.round));
    const carried = new Set(src.carried.map((x) => key2(x.a, x.b)));
    const prev = new Set(src.prevRounds);
    // What the source ranks on (schedule.finalsRankBy, the TD's choice on
    // the Schedule step): 'bracket' its own games, 'carry' those and its
    // teams' earlier games against each other, 'all' every game its teams
    // played up to then. Unset: as the format made it, the carryover
    // (finalsSources) where pool-mates don't meet again, else 'bracket'.
    const rankBy = ['bracket', 'carry', 'all'].includes(schedule.finalsRankBy) ? schedule.finalsRankBy : (src.carry ? 'carry' : 'bracket');
    const earlier = new Set(schedule.phases.slice(0, src.phase).flatMap((ph) => (ph.rounds || []).map((r) => r.round)));
    const upTo = new Set([...earlier, ...inBracket]);
    const counts = (m) => {
      const [a, b] = m.teams.map((t) => t.name);
      if (rankBy === 'all') return upTo.has(m.round) && (members.has(a) || members.has(b));
      if (!members.has(a) || !members.has(b)) return false;
      if (inBracket.has(m.round)) return true;
      if (rankBy === 'bracket') return false;
      return src.carry ? prev.has(m.round) && carried.has(key2(a, b)) : earlier.has(m.round);
    };
    const own = all.filter((m) => !isTbRound(m.round) && counts(m));
    // every scheduled game must be among them (a wrong team name waits)
    const got = new Set(own.filter((m) => inBracket.has(m.round)).map((m) => pairKey(m.round, m.teams[0].name, m.teams[1].name)));
    if (!src.games.every((g) => got.has(pairKey(g.round, g.a, g.b)))) continue;
    // its teams' tiebreaker games too: they settle ties (stats.js), in no record
    const games = [...own, ...all.filter((m) => isTbRound(m.round) && m.teams.every((t) => members.has(t.name)))];
    // ranked as the public page ranks the bracket's table (stats.js
    // standings), teams level on both in the order it lists them
    // (publicOrder); with no such teams, nothing to look up
    const agg = standings(games, null, opts.settings, picksFor(schedule, src.name));
    // the TD's tiebreak, head-to-head over the games the bracket ranks on
    const rule = agg.rule || null;
    const ranked = agg.teams.filter((t) => members.has(t.name));
    const pub = levelRuns(ranked, rule).length ? publicOrder(schedule, src, all, ranked, opts.settings) : { order: null, kept: 'standings' };
    const row = new Map(ranked.map((t) => [t.name, t]));
    // no public table to follow: level teams by name, as the note says
    const rows = standingsOrder(pub.order ? pub.order.map((n) => row.get(n)) : [...ranked].sort((x, y) => x.name.localeCompare(y.name)), rule);
    const rec = (t) => t.w + '–' + t.l + (t.t ? '–' + t.t : '');
    const deepest = Math.max(...src.places);
    // where a place goes: the bracket (or phase) of the game its slot is in
    const toOf = (place) => {
      const label = `${place}${['th', 'st', 'nd', 'rd'][(place % 100 > 10 && place % 100 < 14) || place % 10 > 3 ? 0 : place % 10]} in ${src.name}`;
      for (const [pi, ph] of schedule.phases.entries()) for (const r of ph.rounds || []) for (const g of r.games || []) {
        if (![g.a, g.b].some((sl) => sl && (sl.label === label || sl.from === label))) continue;
        const b = (schedule.brackets || []).find((x) => x.key === g.bracket && x.phase === pi);
        return b ? b.name : ph.name;
      }
      return null;
    };
    let hold = false;
    // with a tie order only the places a waiting tie holds wait (as autoFill's pools)
    const wait = new Set();
    for (let i = 0; i < rows.length && i < deepest;) {
      let j = i + 1;
      while (j < rows.length && rec(rows[j]) === rec(rows[i])) j++;
      // a tie reaching a finals place: the order decides who plays, or who
      // is the leader
      if (j - i > 1) {
        const level = levelRuns(rows.slice(i, j), rule).map((run) => run.map((t) => t.name));
        const hh = rule && rule.h2h ? headToHead(rows.slice(i, j), rule.h2h) : null;
        const fig = (t) => (rule && rule.stat !== 'pp20' ? { val: Math.round(statOf(t, rule.stat) * 100) / 100 } : {});
        // the standings' order, where it is name order anyway, is said as that
        const byName = level.every((run) => run.join('\n') === [...run].sort((x, y) => x.localeCompare(y)).join('\n'));
        const kept = pub.kept === 'overall' && byName ? 'standings' : pub.kept;
        // with a tie order (stats.js): the teams a tiebreaker game would set
        // apart where the Finals' cut runs through them, those level for the
        // TD's pick where a Finals place is among theirs; the step that decided
        // it, and the figures a note shows
        const tied = rows.slice(i, j);
        const ordered = rule && rule.order && (rule.order.includes('game') || rule.order.includes('pick'));
        const names = (runs) => runs.map((run) => run.map((t) => t.name));
        // teams heading for different games (a bracket, the Final, or none) are what a tie decides
        const toAt = new Map(tied.map((t, k) => [t.name, i + k + 1 <= deepest ? toOf(i + k + 1) || 'slot' : null]));
        const apart = (run) => new Set(run.map((n) => toAt.get(n))).size > 1;
        const needGame = ordered ? names(gameRuns(tied, rule)).filter(apart) : [];
        const needPick = ordered ? names(pickRuns(tied, rule)).filter(apart) : [];
        const x = { bracket: src.name, record: rec(rows[i]), rankBy,
          deepest, teams: tied.map((t, k) => ({ name: t.name, pp20tuh: t.pp20tuh, ...fig(t), place: i + k + 1, to: toOf(i + k + 1) })),
          level, kept, ...(pub.table ? { table: pub.table } : {}),
          ...(rule ? { stat: rule.stat } : {}), ...(hh ? { h2h: { records: hh.records, decided: hh.decided } } : {}),
          ...(ordered ? { order: rule.order, needGame, needPick, decidedBy: decidingStep(tied, rule), figures: tieFigures(tied, rule) } : {}) };
        // the tiebreaker packets of the block after the round this bracket ends on
        // (deciders.js: after the prelims, or after the last playoff round)
        const dd = schedule.deciders || {};
        const packets = opts.hold !== undefined ? opts.hold : !!(tieBlock(schedule, 'F:' + src.name) === 'fin' ? dd.holdFinals : dd.hold);
        const dst = schedule.deciders && schedule.deciders.ties && schedule.deciders.ties['F:' + src.name];
        const waits = ordered ? (packets && needGame.length > 0) || needPick.length > 0 || (!!dst && !dst.done) : holdTies;
        if (waits && !force.includes(src.name)) {
          held.push(x);
          if (!ordered) hold = true;
          else for (const n of (dst && !dst.done) ? tied.map((t) => t.name) : [...(packets ? needGame : []), ...needPick].flat()) wait.add(n);
        } else ties.push(x);
      }
      i = j;
    }
    if (!hold) order[src.name] = rows.map((t) => (wait.has(t.name) ? undefined : t.name));
  }
  let filled = 0;
  const done = new Set();
  const resolve = (slot) => {
    const m = slot && slot.label ? FIN_RE.exec(slot.label) : null;
    const team = m && order[m[2]] ? order[m[2]][Number(m[1]) - 1] : null;
    if (!team) return slot;
    filled++;
    done.add(m[2]);
    return { team, from: slot.label };
  };
  for (const ph of copy.phases) {
    for (const r of ph.rounds) {
      for (const g of r.games) { g.a = resolve(g.a); g.b = resolve(g.b); }
      r.byes = (r.byes || []).map(resolve);
    }
  }
  return { schedule: copy, filled, brackets: [...done], ties: ties.filter((x) => done.has(x.bracket)), held };
}

/**
 * What the hub's auto-fill looks at (admin.js autoFillSlots), from upload
 * metadata alone: prelimProgress for the pools (none ready without pools)
 * and finalsProgress for the Finals. files: the hub's file rows under the
 * roster's renames (schedule.js namedFiles). Returns
 *   pools, finals — those two results
 *   files — the uploads both rank on, each once
 *   sig   — changes whenever one of them does
 */
export function fillProgress(saved, files) {
  // as the fill sees it: a filled Final's slots open again (autoFillSaved),
  // so its source shows (a pool's readiness is its prelim games alone)
  const open = unfilled(saved, files, [], true);
  const schedule = open ? open.schedule : saved;
  const pools = schedule.pools ? prelimProgress(schedule, files) : { ready: [], left: {}, files: [], sig: '' };
  const finals = finalsProgress(schedule, files);
  // the tiebreaker games settle ties (stats.js): read them, and fill again
  // when one comes in; and when the TD's picks or the Finals' ranking change
  const tbs = files.filter((f) => isGameFile(f) && isTbRound(f.round));
  const ids = new Set();
  const all = [...pools.files, ...finals.files, ...tbs].filter((f) => !ids.has(f.id) && ids.add(f.id));
  const extra = JSON.stringify([tbs.map((f) => f.id).sort((x, y) => x - y), schedule.tiePicks || null, schedule.finalsRankBy || null]);
  return { pools, finals, files: all, sig: pools.sig + '#' + finals.sig + '#' + extra };
}

// A tie's teams level on points per 20 too, as schedule.filled keeps
// them for the note: {level: [[names…]]}, with a Finals tie's `kept`
// (finalsFill), or nothing when none were; and its head-to-head (h2h)
// when the ranking went by it.
const levelOf = (x) => ({
  ...(x.level && x.level.length ? { level: x.level, ...(x.kept ? { kept: x.kept } : {}), ...(x.table ? { table: x.table } : {}) } : {}),
  ...(x.stat ? { stat: x.stat } : {}),
  ...(x.h2h ? { h2h: x.h2h } : {}),
  // with a tie order: the step that decided it, the steps, each team's figures (the note's table)
  ...(x.order ? { order: x.order, decidedBy: x.decidedBy, figures: x.figures, at: Date.now() } : {}),
});

/**
 * The hub's auto-fill of the saved schedule, on a copy: the pools rank on
 * their prelim games only (autoFill), then the Finals on the schedule
 * with the pools filled (finalsFill). Readiness comes from `saved`, never
 * from an older copy of it: a rename saved since would leave a pool's
 * games out of what was read. matches: the games of fillProgress(saved,
 * files).files, each with its fileId. A pool or the Finals with one of
 * its uploads not among them (a read that failed) waits, as standings
 * without that game would be wrong. Ties points per 20 settled go on
 * schedule.filled, for the pages' notes, with `level` (and a Finals tie's
 * `kept`) when some of a tie's teams were level on points per 20 too
 * (levelOf). force: pool letters, and 'F:' + a finals bracket, the TD
 * said to fill anyway. settings: the tournament's game format, for its
 * regulation tossup count (stats.js standings). Returns {schedule (saved
 * itself when nothing filled), playoffs, finals}: autoFill's and
 * finalsFill's results, or null when nothing of theirs was ready.
 */
// Slots the hub filled itself (they keep the place they read, `from`)
// put back to that place, so the fill below reads the standings again:
// after the TD changes the tie order, the Finals' ranking or a pick, or a
// tiebreaker game comes in. Never a game that has an upload, a slot the
// TD set by hand (no `from`), or one whose standings aren't complete
// (ready: the pools and Finals sources fillProgress has ready), nor a slot
// a tie's deciders filled (`dec`, deciders.js) or the TD filled anyway
// (`forced`): those stand until the TD changes them.
const PLACE_RE = /^([A-Z])(\d+)$/;
// The TD's picks (schedule.tiePicks: [{at, order}], `at` a pool letter or
// 'F:' + a Finals source) as stats.js standings takes them, for one cut
export const picksFor = (schedule, which) => (Array.isArray(schedule.tiePicks) ? schedule.tiePicks : [])
  .filter((p) => p && Array.isArray(p.order) && (which === 'pools' ? !String(p.at).startsWith('F:') : p.at === 'F:' + which)).map((p) => p.order);
const COMPARED_RE = /^(Better|Other|Best|(\d+)(?:st|nd|rd|th)-best) (\d+)(?:st|nd|rd|th) place$/;
function unfilled(saved, files, pools, finals) {
  const played = new Set(files.filter((f) => isGameFile(f) && Number.isInteger(f.round))
    .map((f) => { const x = summaryTeams(f); return x && pairKey(f.round, x[0], x[1]); }).filter(Boolean));
  const allPools = pools === true || (saved.pools ? Object.keys(saved.pools).every((k) => pools.includes(k)) : false);
  const ready = (from) => {
    const p = PLACE_RE.exec(from);
    if (p) return pools === true || pools.includes(p[1]);
    if (COMPARED_RE.test(from)) return allPools;
    const f = FIN_RE.exec(from);
    return !!f && (finals === true || finals.includes(f[2]));
  };
  const back = (sl) => (sl && sl.team && sl.from && !sl.dec && !sl.forced && ready(sl.from) ? { label: sl.from } : sl);
  const copy = JSON.parse(JSON.stringify(saved));
  const sources = new Set();
  for (const ph of copy.phases) for (const r of ph.rounds || []) {
    for (const g of r.games || []) {
      if (g.a && g.b && g.a.team && g.b.team && played.has(pairKey(r.round, g.a.team, g.b.team))) continue;
      for (const side of ['a', 'b']) { const was = g[side]; g[side] = back(was); if (g[side] !== was) sources.add(was.from); }
    }
    r.byes = (r.byes || []).map((sl) => { const b = back(sl); if (b !== sl) sources.add(sl.from); return b; });
  }
  return sources.size ? { schedule: copy, sources } : null;
}
const sourceOf = (from) => { const p = PLACE_RE.exec(from); if (p) return 'pool:' + p[1]; const f = FIN_RE.exec(from); return f ? 'bracket:' + f[2] : 'compared'; };

export function autoFillSaved(saved, files, matches, roster = null, force = [], settings = null) {
  const read = new Set(matches.map((m) => m.fileId));
  // refill what the hub filled (unfilled, above): its notes go with it, and
  // come back from the fill below (a Confirm kept where the outcome is the same)
  // only what will fill again: a pool or Finals source with every upload it ranks on read
  // (readiness read from a copy with every such slot back to its place: a
  // filled Final's source only shows as a source with its slots open)
  const progress = fillProgress(saved, files);
  const poolOf0 = new Map(Object.entries(saved.pools || {}).flatMap(([p, ms]) => ms.map((m) => [m, p])));
  const unread0 = new Set(progress.pools.files.filter((f) => !read.has(f.id)).flatMap((f) => (summaryTeams(f) || []).map((n) => poolOf0.get(n))));
  const readyFinals = progress.finals.files.every((f) => read.has(f.id)) ? progress.finals.ready : [];
  const redo = unfilled(saved, files, progress.pools.ready.filter((p) => !unread0.has(p)), readyFinals);
  let next = saved;
  let before = [];
  if (redo) {
    const keys = new Set([...redo.sources].map(sourceOf));
    before = (saved.filled || []).filter((x) => keys.has(x.pool ? 'pool:' + x.pool : 'bracket:' + x.bracket) || (keys.has('compared') && x.place));
    next = { ...redo.schedule, filled: (saved.filled || []).filter((x) => !before.includes(x)) };
  }
  let playoffs = null;
  let finals = null;
  const prog = saved.pools ? prelimProgress(saved, files) : null;
  if (prog && prog.ready.length) {
    const poolOf = new Map(Object.entries(saved.pools).flatMap(([p, ms]) => ms.map((m) => [m, p])));
    const unread = new Set(prog.files.filter((f) => !read.has(f.id)).flatMap((f) => summaryTeams(f).map((n) => poolOf.get(n))));
    const ids = new Set(prog.files.map((f) => f.id));
    // the prelims' tiebreaker games too: they settle ties (stats.js), in no record
    playoffs = autoFill(next, standings(matches.filter((m) => ids.has(m.fileId) || isTbRound(m.round)), roster, settings, picksFor(next, 'pools')),
      prog.ready.filter((p) => !unread.has(p)), force.filter((x) => !x.startsWith('F:')));
    if (playoffs.filled) {
      const had = new Set((next.filled || []).map((x) => x.pool + ' ' + x.record));
      playoffs.schedule.filled = [...(next.filled || []), ...playoffs.ties.filter((x) => !had.has(x.pool + ' ' + x.record))
        .map((x) => ({ pool: x.pool, record: x.record, teams: x.teams.map((tm) => ({ name: tm.name, bracket: tm.bracket, place: tm.place })), ...levelOf(x) }))];
      next = playoffs.schedule;
    }
  }
  const fp = finalsProgress(next, files);
  if (fp.ready.length) {
    const ready = fp.files.every((f) => read.has(f.id)) ? fp.ready : [];
    finals = finalsFill(next, matches, ready, force.filter((x) => x.startsWith('F:')).map((x) => x.slice(2)), { settings });
    if (finals.filled) {
      const had = new Set((next.filled || []).map((x) => (x.pool || x.bracket) + ' ' + x.record));
      finals.schedule.filled = [...(next.filled || []), ...finals.ties.filter((x) => !had.has(x.bracket + ' ' + x.record))
        .map((x) => ({ bracket: x.bracket, record: x.record, teams: x.teams.map((tm) => ({ name: tm.name, place: tm.place, ...(tm.to ? { to: tm.to } : {}) })), ...levelOf(x) }))];
      next = finals.schedule;
    }
  }
  // a slot filled because the TD said fill anyway stays so (unfilled)
  const forcedPools = new Set(force.filter((x) => !x.startsWith('F:')));
  const forcedBrackets = new Set(force.filter((x) => x.startsWith('F:')).map((x) => x.slice(2)));
  if (force.length && next !== saved) {
    const mark = (sl) => {
      if (!sl || !sl.team || !sl.from || sl.forced) return sl;
      const p = PLACE_RE.exec(sl.from), f = FIN_RE.exec(sl.from);
      return (p && forcedPools.has(p[1])) || (f && forcedBrackets.has(f[2])) ? { ...sl, forced: true } : sl;
    };
    next = JSON.parse(JSON.stringify(next));
    for (const ph of next.phases) for (const r of ph.rounds || []) {
      for (const g of r.games || []) { g.a = mark(g.a); g.b = mark(g.b); }
      r.byes = (r.byes || []).map(mark);
    }
  }
  if (redo) {
    // what the fill says it did: only the slots whose team changed from the
    // saved schedule (a refilled slot that came out the same is no news)
    const changed = [];
    saved.phases.forEach((ph, pi) => (ph.rounds || []).forEach((r, ri) => {
      const r2 = next.phases[pi] && next.phases[pi].rounds[ri];
      if (!r2) return;
      const pairs = [...(r.games || []).flatMap((g, gi) => [[g.a, r2.games[gi] && r2.games[gi].a], [g.b, r2.games[gi] && r2.games[gi].b]]),
        ...(r.byes || []).map((b, bi) => [b, (r2.byes || [])[bi]])];
      for (const [x, y] of pairs) if (y && y.team && y.from && (!x || x.team !== y.team)) changed.push(y.from);
    }));
    if (playoffs) {
      const ps = [...new Set(changed.map((f) => PLACE_RE.exec(f)).filter(Boolean).map((m) => m[1]))].sort();
      playoffs = { ...playoffs, filled: changed.filter((f) => PLACE_RE.test(f) || COMPARED_RE.test(f)).length, pools: ps };
    }
    if (finals) {
      const bs = [...new Set(changed.map((f) => FIN_RE.exec(f)).filter(Boolean).map((m) => m[2]))];
      finals = { ...finals, filled: changed.filter((f) => FIN_RE.test(f)).length, brackets: bs };
    }
    const same = (x, y) => (x.pool || x.bracket) === (y.pool || y.bracket) && x.record === y.record
      && JSON.stringify(x.teams.map((t) => t.name)) === JSON.stringify(y.teams.map((t) => t.name)) && x.decidedBy === y.decidedBy;
    next = { ...next, filled: (next.filled || []).map((x) => { const was = before.find((y) => same(x, y)); return was && was.confirmed ? { ...x, confirmed: true, at: was.at } : was ? { ...x, at: was.at } : x; }) };
    // the same slots and notes as saved: nothing to save. The notes in any
    // order: a refill takes its pool's notes out and adds them back at the
    // end, which alone would save the schedule again (and redeploy it)
    const norm = (x) => JSON.stringify({ ...x, filled: x.filled && x.filled.length ? x.filled.map((y) => JSON.stringify(y)).sort() : undefined });
    if (norm(next) === norm(saved)) next = saved;
  }
  return { schedule: next, playoffs, finals };
}

const andList = (xs) => (xs.length < 2 ? xs.join('') : xs.slice(0, -1).join(', ') + ' and ' + xs[xs.length - 1]);

/**
 * The order a tie's teams level on points per 20 too keep: 'pool' for a
 * pool's tie (autoFill) or a Finals tie from a prelim pool, 'table' for
 * one from another bracket (its table's order), 'overall' for the public
 * standings of the whole field where that is not name order, 'standings'
 * for name order (finalsFill `kept`). keptOrder: the same, for the hub's
 * notes.
 */
export const keptOf = (x) => (x.pool || x.kept === 'pool' ? 'pool' : ['standings', 'overall'].includes(x.kept) ? x.kept : 'table');
export function keptOrder(x) {
  const kept = keptOf(x);
  return kept === 'pool' ? 'their pool order' : kept === 'standings' ? 'name order' : kept === 'overall' ? 'their order in the standings'
    : `their order in the ${x.table || x.bracket + ' table'}`;
}
// "so they kept …" / "so filling now keeps …": with no public table of
// their own, the order kept is by name, said plainly
const keptPast = (x) => (keptOf(x) === 'standings' ? 'they were placed by name' : `they kept ${keptOrder(x)}`);
const keptNow = (x) => (keptOf(x) === 'standings' ? 'filling now places them by name' : `filling now keeps ${keptOrder(x)}`);

// The figure a tie went by (x.stat: the TD's tiebreak), for the notes
const FIG = { pp20: 'points per 20', ppg: 'points per game', ppb: 'points per bonus' };
const fig = (x) => FIG[x.stat] || FIG.pp20;
const Fig = (x) => fig(x)[0].toUpperCase() + fig(x).slice(1);

/** True when all of a tie's teams were level on points per 20 too. */
export const allLevel = (x) => !!x.level && x.level.length === 1 && x.level[0].length === x.teams.length;

const KEPT_LABEL = { pool: 'Fill in pool order', table: 'Fill in table order', overall: 'Fill in standings order', standings: 'Fill by name' };

/**
 * What the Live Hub adds to a tie waiting for the TD (autoFill's or
 * finalsFill's `held`) when its teams are level on points per 20 too, as
 * plain text: {text, label}. text follows the tie's own sentence ('' when
 * none are level); label is the fill button's, to match what filling now
 * does: points per 20, or for teams all level, the order they keep.
 */
export function heldLevel(x) {
  const hh = h2hSaid(x, false);
  if (allLevel(x)) return { text: `${hh} They have the same ${fig(x)}, so ${keptNow(x)}.`, label: KEPT_LABEL[keptOf(x)] };
  return { text: hh + (x.level || []).map((g) => ` ${andList(g)} also have the same ${fig(x)}, so ${keptNow(x)}.`).join(''),
    label: x.h2h && x.h2h.decided !== 'none' ? 'Use head-to-head' : `Use ${fig(x)}` };
}

// Their records against each other, for a note: "Stanford 2–0, Yale 0–2"
const h2hRecords = (x) => Object.entries(x.h2h.records || {}).map(([n, r]) => `${n} ${r}`).join(', ');

/**
 * What a tie's head-to-head (x.h2h: schedule.js fillReport, finalsFill)
 * did, as a sentence the tie's own one leads into, starting with a space:
 * '' when the ranking doesn't go by head-to-head. past: for a filled
 * tie's note, else for one waiting for the TD.
 */
export function h2hSaid(x, past) {
  const h = x.h2h;
  if (!h) return '';
  if (!h.records) {
    return past ? ' They had not all played each other the same number of times, so head-to-head did not count.'
      : ' They have not all played each other the same number of times, so head-to-head does not count.';
  }
  const recs = h2hRecords(x);
  if (h.decided === 'none') return past ? ` They were even head-to-head (${recs}).` : ` They are even head-to-head (${recs}).`;
  if (h.decided === 'all') return past ? ` Head-to-head (${recs}) decided their places.` : ` Head-to-head (${recs}) decides their places.`;
  return past ? ` Head-to-head (${recs}) decided some of their places, ${fig(x)} the rest.`
    : ` Head-to-head (${recs}) decides some of their places, ${fig(x)} the rest.`;
}

/**
 * The Live Hub's note for a tie points per 20 settled (a schedule.filled
 * entry), as plain text: headed by its pool ("Pool A") or its finals
 * source bracket. With head-to-head on (x.h2h), what head-to-head did
 * first (h2hSaid). Teams level on points per 20 too (`level`) kept the
 * order the public page lists them in (keptOrder), so the note says so
 * rather than that points per 20 decided.
 */
export function filledNote(x) {
  const head = x.pool ? 'Pool ' + x.pool : x.bracket;
  const names = andList(x.teams.map((tm) => tm.name));
  const level = (x.level || []).map((g) => ` ${andList(g)} also had the same ${fig(x)}, so ${keptPast(x)}.`).join('');
  // head-to-head on: what it did, and points per 20 only where it was left to
  if (x.h2h) {
    if (allLevel(x)) return `${head}: ${names} were tied at ${x.record}.${h2hSaid(x, true)} They had the same ${fig(x)}, so ${keptPast(x)}.`;
    if (x.h2h.decided === 'all') return `${head}: ${names} were tied at ${x.record}.${h2hSaid(x, true)}`;
    return `${head}: ${names} were tied at ${x.record}.${h2hSaid(x, true)}`
      + (x.h2h.decided === 'none' ? ` ${Fig(x)} decided their places.` : '') + level;
  }
  if (allLevel(x)) return `${head}: ${names} were tied at ${x.record} with the same ${fig(x)}, so ${keptPast(x)}.`;
  return `${head}: ${names} were tied at ${x.record}, so ${fig(x)} decided their places.` + level;
}

/** True when the schedule has a finals slot still to fill. */
export function hasFinalsSlots(schedule) {
  return finalsSources(schedule).length > 0;
}

/**
 * True when the tournament is over: every scheduled game between known
 * teams is in, no playoff slot waits for a team, and each "if needed"
 * game was played or turned out not to be needed — a final the leader
 * is two wins clear of, a second final the leader won the first of, a
 * double elimination reset the unbeaten team won. Tiebreakers never
 * hold it open.
 */
export function scheduleFinished(schedule, matches) {
  if (!schedule || !Array.isArray(schedule.phases) || !schedule.phases.length) return false;
  const played = playedMap(matches);
  if (!played.size) return false;
  const all = schedule.phases.flatMap((ph) => ph.rounds.map((r) => ({ r, ph })));
  // net wins in the bracket a finals slot reads ("1st in Championship"),
  // over its games and the ones carried into it, as finalsFill ranks it.
  // A filled slot keeps the place it read as `from`. That bracket's own
  // slots may have been filled from places too (crossover playoffs after
  // Copy this phase read "1st in Pool A"): they keep their teams, or the
  // bracket would look unplayed and every "if needed" final needed.
  const sources = new Map(finalsSources(schedule, { filled: true }).map((src) => [src.name, src]));
  const netWins = (slot) => {
    const m = slot && slot.from ? FIN_RE.exec(slot.from) : null;
    const src = m ? sources.get(m[2]) : null;
    if (!src) return null;
    const me = teamOf(slot);
    const inBracket = new Set(src.games.map((g) => g.round));
    const prev = new Set(src.prevRounds);
    const carried = new Set(src.carried.map((x) => key2(x.a, x.b)));
    let net = 0;
    for (const { r } of all) {
      const counts = inBracket.has(r.round) || prev.has(r.round);
      if (!counts) continue;
      for (const g of r.games) {
        const [a, b] = [teamOf(g.a), teamOf(g.b)];
        if (a !== me && b !== me) continue;
        if (!inBracket.has(r.round) && !carried.has(key2(a, b))) continue;
        const res = played.get(gameKey(r.round, g));
        if (res && res.win) net += res.win === me ? 1 : -1;
      }
    }
    return net;
  };
  // an elimination phase's games by number ("Winner of game 7")
  const gameNo = (ph, n) => {
    for (const r of ph.rounds) for (const g of r.games) if (g.game === n) return { g, round: r.round };
    return null;
  };
  const needed = (g, round, ph) => {
    const a = teamOf(g.a);
    const b = teamOf(g.b);
    const why = typeof g.ifNeeded === 'string' ? g.ifNeeded : '';
    if (/two wins clear/.test(why)) {
      // the leader against the second: played unless one is two wins clear
      if (!a || !b) return true;
      const na = netWins(g.a);
      const nb = netWins(g.b);
      // two wins clear: four apart in net wins (a win and a loss each)
      return na === null || nb === null || Math.abs(na - nb) < 4;
    }
    if (/loses the first game/.test(why)) {
      // an advantaged final's second game: only if there was a leader (one
      // win clear going in; teams level play one game) and it lost the first
      const na = netWins(g.a);
      const nb = netWins(g.b);
      if (na !== null && nb !== null && na - nb !== 2) return false;
      const first = all.find((x) => x.r.round < round && x.r.games.some((y) => y.ifNeeded && teamOf(y.a) === a && teamOf(y.b) === b));
      if (!first) return false;
      const res = played.get(gameKey(first.r.round, first.r.games.find((y) => teamOf(y.a) === a && teamOf(y.b) === b)));
      // not played: the first game decides whether there is a second
      return !!res && res.win !== a;
    }
    // a double elimination reset: only if the final's second team won it
    const m = /^Winner of game (\d+)$/.exec((g.a && (g.a.label || g.a.from)) || '');
    const src = m ? gameNo(ph, Number(m[1])) : null;
    if (src) {
      const res = played.get(gameKey(src.round, src.g));
      return !res || res.win === teamOf(src.g.b);
    }
    return false;
  };
  for (const { r, ph } of all) {
    if (ph.kind === 'tiebreak') continue;
    for (const g of r.games) {
      if (!g.a && !g.b) continue;
      const done = teamOf(g.a) && teamOf(g.b) && played.has(gameKey(r.round, g));
      if (done) continue;
      if (g.ifNeeded) { if (needed(g, r.round, ph)) return false; continue; }
      return false;
    }
  }
  return true;
}
