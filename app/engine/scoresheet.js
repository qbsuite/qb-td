// scoresheet.js — one game's tossup-by-tossup scoresheet from its MODAQ
// match qbj: a row per tossup read, a column per player, each team's
// bonus parts, the category the packet gives that tossup, and the score
// after it. Substitutions come from the qbj lineups (each one is the
// whole set of players in from its first_question on).
//
// The public Scoreboard draws it (pubview.js) behind the stats password,
// once its round has finished, the same rule as buzzpoints.

import { unwrapMatch } from './buzz.js';

// One label per subcategory, short enough for a narrow column: multiword
// ones by their initials, one-word ones by their usual short form.
// Ancient History is AnH so it stays apart from American History (AH).
const SUB_SHORT = {
  'American Literature': 'AL', 'British Literature': 'BL', 'European Literature': 'EL',
  'World Literature': 'WL', 'Other Literature': 'OL',
  'American History': 'AH', 'Ancient History': 'AnH', 'European History': 'EH',
  'World History': 'WH', 'Other History': 'OH',
  'Visual Fine Arts': 'VFA', 'Auditory Fine Arts': 'AFA', 'Other Fine Arts': 'OFA',
  Biology: 'Bio', Chemistry: 'Chem', Physics: 'Phys', Math: 'Math', 'Other Science': 'OSci',
  Anthropology: 'Anth', Economics: 'Econ', Linguistics: 'Ling', Psychology: 'Psy', Sociology: 'Soc',
};
const CAT_SHORT = {
  Literature: 'Lit', History: 'Hist', Science: 'Sci', 'Fine Arts': 'FA', Religion: 'Rel',
  Mythology: 'Myth', Philosophy: 'Phil', 'Social Science': 'SS', Beliefs: 'Bel', Geography: 'Geo',
  'Current Events': 'CE', 'Other Academic': 'OA', Trash: 'Pop', RMPSS: 'RMP',
};
// the color family a category belongs to; RMPSS and its parts share one
const FAMILY = {
  Science: 'sci', Literature: 'lit', History: 'hist', 'Fine Arts': 'fa', RMPSS: 'rmp',
  Religion: 'rmp', Mythology: 'rmp', Philosophy: 'rmp', 'Social Science': 'rmp', Beliefs: 'rmp',
};

// A subcategory as the tables name it. Packets often give the short form
// ("European" under History, "Visual" under Fine Arts, "Other" under
// Science) or add a detail after a colon ("Other Science: Computer").
const PARENT_WORD = { Literature: 'Literature', History: 'History', 'Fine Arts': 'Fine Arts', Science: 'Science' };
// Fine arts packets often name the field rather than the ACF split
// (ACF Fall 2026: "Painting", "Classical Music"); the scoresheet tags them
// as the visual or auditory fine arts they are.
const ARTS_SPLIT = {
  Painting: 'Visual Fine Arts', Sculpture: 'Visual Fine Arts',
  'Classical Music': 'Auditory Fine Arts', Opera: 'Auditory Fine Arts',
};
function fullSub(c, s) {
  const head = s.split(':')[0].trim();
  for (const x of [s, head, PARENT_WORD[c] ? head + ' ' + PARENT_WORD[c] : '']) if (x && SUB_SHORT[x]) return x;
  if (c === 'Fine Arts' && ARTS_SPLIT[head]) return ARTS_SPLIT[head];
  return head;
}

/** {label, family, title} for a catmap entry ({c, s}), or null. A label
    the tables don't know is cut to four characters, so it fits. */
export function catTag(cat) {
  if (!cat || typeof cat.c !== 'string' || !cat.c) return null;
  const c = cat.c;
  const s = typeof cat.s === 'string' && cat.s.trim() && cat.s !== c ? cat.s.trim() : '';
  const sub = s ? fullSub(c, s) : '';
  // a subcategory named for another category ("Social Science: Political"
  // filed under Science) takes that category's tag and colour
  const label = SUB_SHORT[sub] || CAT_SHORT[sub] || CAT_SHORT[c] || (sub || c).slice(0, 4);
  return { label, family: FAMILY[sub] || FAMILY[c] || 'oth', title: s ? c + ' · ' + s : c };
}

/** Initials unique within one team: two players with the same initials
    both take more of the last name (Evan Shah, Emma Stone -> ESh, ESt);
    names still alike after two more letters (Elena Papadopoulou and
    Elena Papadopoulos, or two Ann Kims) take a number instead: EP1, EP2. */
export function teamInitials(names) {
  const parts = names.map((n) => String(n).trim().split(/\s+/).filter(Boolean));
  const tag = (p, k) => (p.length > 1
    ? p.slice(0, -1).map((w) => w[0]).join('') + p[p.length - 1].slice(0, k)
    : (p[0] || '?').slice(0, k + 1));
  const out = new Map();
  names.forEach((name, i) => {
    const clash = (k) => parts.some((q, j) => j !== i && tag(q, k) === tag(parts[i], k));
    let k = 1;
    while (k < 3 && clash(k)) k++;
    let t = tag(parts[i], k);
    if (clash(k)) t = tag(parts[i], 1) + parts.slice(0, i + 1).filter((q) => tag(q, k) === tag(parts[i], k)).length;
    out.set(name, t);
  });
  return out;
}

const nameOf = (x) => (x && typeof x.name === 'string' ? x.name.trim() : '');

/**
 * The scoresheet for one match qbj.
 *   cats: that round's catmap tossup list (catmap.rounds[n].t), or null
 *   regTossups: the format's regulation tossup count; later cycles are OT
 * Returns null when the qbj has no tossup-level data, else
 *   {teams: [{name, players: [{name, initials}]}],
 *    rows: [{n, ot, cat, cells: [[value|null per player] per team],
 *            bonus: [[true/false per part] | null per team],
 *            out: [[bool per player] per team], subs: [teamIndex...],
 *            score: [a, b]}],
 *    subs: [{n, team, in: [names], out: [names]}],
 *    final: [a, b]}
 * Teams are in qbj order; players in lineup order, then anyone who only
 * shows up in match_players or a buzz.
 */
export function buildScoresheet(json, cats = null, regTossups = 20) {
  const match = unwrapMatch(json);
  const questions = Array.isArray(match.match_questions) ? match.match_questions : [];
  const mts = Array.isArray(match.match_teams) ? match.match_teams : [];
  if (!questions.length || mts.length !== 2) return null;

  const teams = mts.map((mt) => {
    const name = nameOf(mt.team);
    const lineups = (Array.isArray(mt.lineups) ? mt.lineups : [])
      .map((l) => ({
        first: Number(l && l.first_question) || 1,
        players: (Array.isArray(l && l.players) ? l.players : []).map(nameOf).filter(Boolean),
      }))
      .sort((a, b) => a.first - b.first);
    const order = [];
    const add = (p) => { if (p && !order.includes(p)) order.push(p); };
    lineups.forEach((l) => l.players.forEach(add));
    (Array.isArray(mt.match_players) ? mt.match_players : []).forEach((mp) => add(nameOf(mp && mp.player)));
    return { name, lineups, order };
  });
  // a buzz by someone neither list names still gets a column
  for (const mq of questions) {
    for (const b of (Array.isArray(mq && mq.buzzes) ? mq.buzzes : [])) {
      const t = teams.find((x) => x.name === nameOf(b && b.team));
      const p = nameOf(b && b.player);
      if (t && p && !t.order.includes(p)) t.order.push(p);
    }
  }

  // who is in on cycle n: the latest lineup that starts at or before it;
  // with no lineups, everyone
  const lineupAt = (t, n) => {
    let cur = null;
    for (const l of t.lineups) if (l.first <= n) cur = l;
    return cur ? new Set(cur.players) : null;
  };

  const score = [0, 0];
  const rows = [];
  const subs = [];
  questions.forEach((mq, i) => {
    if (!mq) return;
    const n = Number(mq.question_number) || i + 1;
    const read = (mq.replacement_tossup_question && mq.replacement_tossup_question.question_number)
      ? mq.replacement_tossup_question : mq.tossup_question;
    const packetNo = (read && read.question_number) || n;
    const tiebreaker = read && typeof read.qbtd_tiebreaker === 'string' && read.qbtd_tiebreaker;
    const cat = !tiebreaker && Array.isArray(cats) ? catTag(cats[packetNo - 1]) : null;

    const cells = teams.map((t) => t.order.map(() => null));
    for (const b of (Array.isArray(mq.buzzes) ? mq.buzzes : [])) {
      const ti = teams.findIndex((x) => x.name === nameOf(b && b.team));
      const pi = ti < 0 ? -1 : teams[ti].order.indexOf(nameOf(b && b.player));
      const value = b && b.result ? Number(b.result.value) : NaN;
      if (pi < 0 || !Number.isFinite(value)) continue;
      cells[ti][pi] = value;
      score[ti] += value;
    }

    // the bonus belongs to the team with the correct buzz; a bounceback
    // scores for the other side
    const bonus = [null, null];
    const b = mq.bonus;
    const ctl = cells.findIndex((row) => row.some((v) => v !== null && v > 0));
    if (b && Array.isArray(b.parts) && b.parts.length && ctl >= 0) {
      bonus[ctl] = b.parts.map((p) => (Number(p && p.controlled_points) || 0) > 0);
      score[ctl] += b.parts.reduce((s, p) => s + (Number(p && p.controlled_points) || 0), 0);
      score[1 - ctl] += b.parts.reduce((s, p) => s + (Number(p && p.bounceback_points) || 0), 0);
    }

    const out = teams.map((t) => {
      const on = lineupAt(t, n);
      return t.order.map((p) => Boolean(on) && !on.has(p));
    });
    const changed = [];
    teams.forEach((t, ti) => {
      const l = t.lineups.find((x) => x.first === n);
      const prev = lineupAt(t, n - 1);
      if (!l || !prev || n === 1) return;
      const now = new Set(l.players);
      const ins = l.players.filter((p) => !prev.has(p));
      const outs = [...prev].filter((p) => !now.has(p));
      if (!ins.length && !outs.length) return;
      changed.push(ti);
      subs.push({ n, team: ti, in: ins, out: outs });
    });

    rows.push({ n, ot: n > regTossups, cat, cells, bonus, out, subs: changed, score: [...score] });
  });

  return {
    teams: teams.map((t) => {
      const init = teamInitials(t.order);
      return { name: t.name, players: t.order.map((p) => ({ name: p, initials: init.get(p) })) };
    }),
    rows,
    subs,
    final: [...score],
  };
}

/**
 * A game in play as the live room carries it (read_main.js watchScore,
 * buzzer/worker.js LiveRoom): one row per question read, by team
 * only, [n, a, b, bonusA, bonusB, scoreA, scoreB]. a and b are the
 * team's tossup points on that question (null: it didn't buzz), its bonus
 * parts as '1'/'0' (null: not its bonus), and the score after it. No
 * categories: it is shown to everyone while other rooms may still be
 * reading the packet. Who buzzed travels beside it (livePlayers).
 * `teams`: [a, b], the order wanted; `upTo`: the question being read (its
 * row fills in as it is marked). On that row
 * an unchecked bonus part is '?', not '0': MODAQ can't tell a part missed
 * from one not judged yet until the moderator moves on.
 */
export function liveRows(json, teams, upTo) {
  const sh = buildScoresheet(json, null, 999);
  if (!sh) return [];
  const o = sh.teams[0].name === teams[1] && sh.teams[1].name === teams[0] ? [1, 0] : [0, 1];
  const tu = (r, ti) => { const v = r.cells[ti].filter((x) => x !== null); return v.length ? v.reduce((s, x) => s + x, 0) : null; };
  const bo = (r, ti) => (r.bonus[ti] ? r.bonus[ti].map((y) => (y ? '1' : r.n === upTo ? '?' : '0')).join('') : null);
  return sh.rows.filter((r) => r.n <= upTo)
    .map((r) => [r.n, tu(r, o[0]), tu(r, o[1]), bo(r, o[0]), bo(r, o[1]), r.score[o[0]], r.score[o[1]]]);
}

/**
 * Who played in the game a live sheet (liveRows) is for, sent beside it:
 *   p  each team's players, in the scoresheet's column order
 *   l  each team's lineups, [[first question, [indexes into p]]], one
 *      wherever who is in changed
 *   w  for each of liveRows' rows, [a, b]: the index of the player who
 *      buzzed for that team, or null
 * Teams in the order `teams` asks for, as liveRows. Null without a sheet.
 */
export function livePlayers(json, teams, upTo) {
  const sh = buildScoresheet(json, null, 999);
  if (!sh) return null;
  const o = sh.teams[0].name === teams[1] && sh.teams[1].name === teams[0] ? [1, 0] : [0, 1];
  const rows = sh.rows.filter((r) => r.n <= upTo);
  const who = (r, ti) => { const k = r.cells[ti].findIndex((v) => v !== null); return k < 0 ? null : k; };
  const lineups = (ti) => {
    const out = [];
    let was = null;
    for (const r of rows) {
      const on = r.out[ti].flatMap((x, k) => (x ? [] : [k]));
      if (on.join() !== was) { out.push([r.n, on]); was = on.join(); }
    }
    return out;
  };
  return { p: o.map((ti) => sh.teams[ti].players.map((x) => x.name)), l: o.map(lineups), w: rows.map((r) => [who(r, o[0]), who(r, o[1])]) };
}

// a live sheet's bonus parts: true got, false missed, null not judged yet
const liveParts = (s) => (s ? [...s].map((c) => (c === '?' ? null : c === '1')) : null);

/**
 * liveRows and livePlayers together as the detailed scoresheet draws it
 * (sheetview.js): a column per player, the lineups, the substitutions. It
 * is put back together as a match qbj and read by buildScoresheet, the
 * detailed scoresheet's own reader, with no categories; the bonus marks
 * and the score are the room's own. Null when the two don't belong together.
 */
export function liveDetail(rows, pl, [a, b], regTossups = 20) {
  if (!pl || !Array.isArray(pl.p) || !Array.isArray(pl.l) || !Array.isArray(pl.w) || pl.w.length !== rows.length || !rows.length) return null;
  const names = [a, b];
  const json = {
    match_teams: [0, 1].map((ti) => ({
      team: { name: names[ti] },
      lineups: (pl.l[ti] || []).map(([first, on]) => ({ first_question: first, players: on.map((k) => ({ name: pl.p[ti][k] })) })),
      match_players: (pl.p[ti] || []).map((name) => ({ player: { name } })),
    })),
    match_questions: rows.map((r, i) => ({
      question_number: r[0],
      buzzes: [0, 1].filter((ti) => r[1 + ti] !== null && pl.w[i][ti] !== null && pl.p[ti][pl.w[i][ti]] !== undefined)
        .map((ti) => ({ team: { name: names[ti] }, player: { name: pl.p[ti][pl.w[i][ti]] }, result: { value: r[1 + ti] } })),
    })),
  };
  const sh = buildScoresheet(json, null, regTossups);
  if (!sh || sh.rows.length !== rows.length) return null;
  sh.rows.forEach((row, i) => {
    row.bonus = [liveParts(rows[i][3]), liveParts(rows[i][4])];
    row.score = [rows[i][5], rows[i][6]];
  });
  sh.final = [rows[rows.length - 1][5], rows[rows.length - 1][6]];
  return sh;
}

/** liveRows as a scoresheet sheetview.js draws: one column per team.
    `who`, beside each row: [a, b], each {text, title} for the player who
    buzzed (shown with the points), or null. */
export function liveSheet(rows, [a, b], regTossups = 20, who = null) {
  const last = rows[rows.length - 1];
  return {
    teams: [a, b].map((name) => ({ name, players: [{ name, initials: 'TU' }] })),
    rows: rows.map(([n, ta, tb, ba, bb, sa, sb], i) => ({ n, ot: n > regTossups, cat: null, cells: [[ta], [tb]],
      bonus: [liveParts(ba), liveParts(bb)], out: [[false], [false]], subs: [], score: [sa, sb], ...(who && who[i] ? { who: who[i] } : {}) })),
    subs: [],
    final: last ? [last[5], last[6]] : [0, 0],
  };
}
