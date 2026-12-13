// share_modaq.js — a MODAQ game as share.js rows, and back:
//   m   the game's meta as all its pages share it (teams, round, packet
//       name, starters, and whether it was uploaded finished)
//   pk  the packet as MODAQ holds it (questions added or replaced
//       included), with the tiebreaker record that numbers them
//   gm  players, the game format, and how many questions the game has
//   c0, c1, ...  each question's events (MODAQ's Cycle)
// A row coming in replaces that part of the game: a question's events are
// put into its Cycle in place, and MODAQ redraws from them.
import { runInAction } from 'mobx';
import { Cycle } from 'modaq/src/state/Cycle.js';
import { PacketState, Tossup, Bonus } from 'modaq/src/state/PacketState.js';
import { Player } from 'modaq/src/state/TeamState.js';
import { getUpgradedFormatVersion } from 'modaq/src/state/GameFormats.js';
import { merge3 } from './share.js';

// the meta fields every page of a game shares (clean: the stats have it as
// it stands, so each laptop's room page says Exported alike); the rest
// (how far this page got, its live token) is each page's own
export const SHARED_META = ['a', 'b', 'round', 'packet', 'reg', 'off', 'decider', 't', 'room', 'started',
  'starters', 'order', 'fin', 'upHash', 'upId', 'fromUp', 'clean'];
const pick = (meta, keys) => Object.fromEntries(keys.filter((k) => meta[k] !== undefined).map((k) => [k, meta[k]]));

// The packet's text, made again only when MODAQ swaps in a new packet
let packetSeen = null, packetText = null;
function packetJson(packet) {
  if (packet === packetSeen && packetText) return packetText;
  packetSeen = packet;
  packetText = JSON.stringify({ tossups: packet.tossups, bonuses: packet.bonuses, name: packet.name });
  return packetText;
}

/** The game's rows as this page has them: Map k -> text. */
export function gameRows(app, meta) {
  const g = app.game;
  const rows = new Map();
  rows.set('m', JSON.stringify(pick(meta, SHARED_META)));
  rows.set('pk', `{"p":${packetJson(g.packet)},"tb":${JSON.stringify(meta.tb || null)},"tbLogged":${meta.tbLogged ? 'true' : 'false'}}`);
  rows.set('gm', JSON.stringify({ pl: g.players, f: g.gameFormat, n: g.cycles.length }));
  g.cycles.forEach((c, i) => rows.set('c' + i, JSON.stringify(c)));
  return rows;
}

const order = (k) => (k === 'pk' ? 0 : k === 'gm' ? 1 : k === 'm' ? 2 : 3 + Number(k.slice(1)));

function makePacket(p) {
  const packet = new PacketState();
  packet.setTossups((p.tossups || []).map((q) => new Tossup(q.question, q.answer, q.metadata)));
  packet.setBonuses((p.bonuses || []).map((b) => new Bonus(b.leadin, b.parts, b.metadata)));
  packet.setName(p.name);
  return packet;
}

// questions past a game's end, by game: index -> its events
const beyond = new WeakMap();

/** Put rows from another page into this one's game. Returns what changed
    outside MODAQ: { meta: true } when the meta (or tiebreaker record) did. */
export function applyRows(app, meta, rows) {
  const g = app.game;
  let metaChanged = false;
  const sorted = [...rows].sort((x, y) => order(x.k) - order(y.k));
  runInAction(() => {
    for (const { k, text } of sorted) {
      let v;
      try { v = JSON.parse(text); } catch (e) { continue; }
      if (k === 'm') {
        for (const f of SHARED_META) { if (v[f] === undefined) delete meta[f]; else meta[f] = v[f]; }
        metaChanged = true;
      } else if (k === 'pk') {
        g.loadPacket(makePacket(v.p || {}));
        if (v.tb) meta.tb = v.tb; else delete meta.tb;
        if (v.tbLogged) meta.tbLogged = true; else delete meta.tbLogged;
        metaChanged = true;
      } else if (k === 'gm') {
        if (JSON.stringify(g.players) !== JSON.stringify(v.pl || [])) {
          g.setPlayers((v.pl || []).map((p) => new Player(p.name, p.teamName, p.isStarter)));
        }
        if (v.f && JSON.stringify(g.gameFormat) !== JSON.stringify(v.f)) g.setGameFormat(getUpgradedFormatVersion(v.f));
        const n = Number(v.n);
        if (Number.isInteger(n) && n >= 0) {
          if (g.cycles.length > n) g.cycles.splice(n);
          const kept = beyond.get(g) || new Map();
          while (g.cycles.length < n) {
            // a question set aside while the game was shorter comes in now
            const was = kept.get(g.cycles.length);
            kept.delete(g.cycles.length);
            g.cycles.push(newCycle(g, was));
          }
        }
      } else if (/^c\d+$/.test(k)) {
        const i = Number(k.slice(1));
        // a question past the game's end (one undone: Undo after Replace
        // cuts it, but the room keeps its row) isn't added: set aside for
        // if the game grows to it again (its gm row says how many there are)
        if (i >= g.cycles.length) {
          if (!beyond.has(g)) beyond.set(g, new Map());
          beyond.get(g).set(i, v);
          continue;
        }
        // in place: a menu or dialog this page has open on the question
        // holds this Cycle, and what it does next must land in the game
        const fresh = newCycle(g, v);
        if (g.cycles[i]) { for (const f of CYCLE_FIELDS) g.cycles[i][f] = fresh[f]; } else g.cycles[i] = fresh;
        g.markUpdateNeeded();
      }
    }
  });
  return { meta: metaChanged };
}

// A row this page and another both changed (share.js rebase), merged so
// the game stays one MODAQ could have made. A question's outcome (who
// buzzed right or wrong, its bonus, what was thrown out) is one thing: if
// both changed it differently, this page's (the later) stands whole, never
// a buzz from one and a bonus from the other; the same buzz with bonus
// parts marked on each merges the parts. Subs, joins, leaves, timeouts and
// protests merge as sets. The packet row (questions with the tiebreaker
// record that numbers them) is never mixed: this page's. The meta, and
// the players and format, merge key by key. Without the row it was made
// on: this page's.
const OUTCOME = ['correctBuzz', 'wrongBuzzes', 'bonusAnswer', 'thrownOutTossups', 'thrownOutBonuses'];
const sameJson = (x, y) => JSON.stringify(x) === JSON.stringify(y);
export function mergeGameRow(rootText, mineText, theirsText, k) {
  if (rootText === undefined || k === 'pk') return mineText;
  let root, mine, theirs;
  try { root = JSON.parse(rootText); mine = JSON.parse(mineText); theirs = JSON.parse(theirsText); } catch (e) { return mineText; }
  const obj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
  if (!obj(root) || !obj(mine) || !obj(theirs)) return mineText;
  if (!/^c\d+$/.test(k)) return JSON.stringify(merge3(root, mine, theirs));
  const pick = (o, keys) => Object.fromEntries(keys.map((f) => [f, o[f]]));
  const [r, m, t] = [root, mine, theirs].map((o) => pick(o, OUTCOME));
  let outcome;
  if (sameJson(m, r)) outcome = t;
  else if (sameJson(t, r) || sameJson(m, t)) outcome = m;
  else {
    // both changed it: only bonus parts marked on each, on the same buzz and
    // the same team's bonus, go together
    const rest = OUTCOME.filter((f) => f !== 'bonusAnswer');
    const sameBuzz = sameJson(pick(mine, rest), pick(theirs, rest));
    const mb = mine.bonusAnswer, tb = theirs.bonusAnswer;
    const parts = obj(mb) && obj(tb) && Array.isArray(mb.parts) && Array.isArray(tb.parts) && mb.parts.length === tb.parts.length;
    // (the bonus as it was, else as MODAQ starts one: every part unmarked)
    const rb = obj(root.bonusAnswer) && root.bonusAnswer.receivingTeamName === (mb || {}).receivingTeamName
      && Array.isArray(root.bonusAnswer.parts) && parts && root.bonusAnswer.parts.length === mb.parts.length
      ? root.bonusAnswer : parts ? { ...mb, correctParts: [], parts: mb.parts.map(() => ({ teamName: '', points: 0 })) } : null;
    outcome = sameBuzz && parts && rb && mb.receivingTeamName === tb.receivingTeamName && mb.bonusIndex === tb.bonusIndex
      ? { ...m, bonusAnswer: merge3(rb, mb, tb) }
      : m;
  }
  const others = merge3(...[root, mine, theirs].map((o) => Object.fromEntries(Object.entries(o).filter(([f]) => !OUTCOME.includes(f)))));
  const out = {};
  for (const f of new Set([...Object.keys(mine), ...Object.keys(theirs)])) {
    const v = OUTCOME.includes(f) ? outcome[f] : others[f];
    if (v !== undefined) out[f] = v;
  }
  return JSON.stringify(out);
}

// a Cycle's events (MODAQ 1.41.1 Cycle.js), all of what it saves
const CYCLE_FIELDS = ['correctBuzz', 'wrongBuzzes', 'bonusAnswer', 'playerJoins', 'playerLeaves', 'subs', 'timeouts',
  'bonusProtests', 'tossupProtests', 'thrownOutTossups', 'thrownOutBonuses'];

function newCycle(g, json) {
  const c = new Cycle(json);
  c.setUpdateHandler(() => g.markUpdateNeeded());
  return c;
}

/** A game this device doesn't have, from the room's rows: the meta and
    MODAQ's saved store (what its AsyncTrunk would have written), opened
    on question q. null when a row it needs is missing. */
export function storeFromRows(rows, q = 1) {
  const get = (k) => { const r = rows.find((x) => x.k === k); try { return r ? JSON.parse(r.text) : null; } catch (e) { return null; } };
  const m = get('m'), pk = get('pk'), gm = get('gm');
  if (!m || !pk || !gm) return null;
  const n = Number(gm.n) || 0;
  const cycles = [];
  for (let i = 0; i < n; i++) cycles.push(get('c' + i) || {});
  const meta = { ...m, ...(pk.tb ? { tb: pk.tb } : {}), ...(pk.tbLogged ? { tbLogged: true } : {}) };
  const store = {
    game: { packet: pk.p, players: gm.pl, cycles, gameFormat: gm.f, hasUpdates: false, lastUpdate: new Date().toISOString() },
    uiState: { cycleIndex: Math.max(0, Math.min(n - 1, (Number(q) || 1) - 1)) },
  };
  return { meta, store: JSON.stringify(store) };
}
