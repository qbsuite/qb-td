// buzzer_demo.js — the demo tournament's buzzer room, entirely in the
// browser (no Worker, no socket): buzzer_pub.js joins this instead of
// buzzer_client.js joinRoom when the page is the demo's (?t=demo). It
// answers the same way a real room does ({live, players, buzz, list,
// pending}, and the same whys: hello, pending, buzz, more, clear), so
// the player's sheet runs unchanged, and adds the game's running score
// (state.score, the shape a live room's score frame has, with its
// scoresheet by team in sh and who buzzed in pl).
//
// The other players in the room are stand-ins. A moderator stand-in reads
// 20 cycles. The stand-ins only buzz while the player has "Simulate other
// buzzes" ticked (others()): then on each cycle one of them may buzz a few
// seconds in, and the player can beat them to it. A buzz is judged after a moment (right
// most of the time, with a bonus), the buzzers are cleared and the next
// cycle begins; a miss reopens the cycle once for the other team. After
// the last cycle a new game starts from 0–0.

const OF = 20;
// tests/ui_buzzer_demo.mjs runs the room faster (localStorage qbtdBuzzerDemoSpeed)
const SPEED = (() => { try { const x = Number(localStorage.getItem('qbtdBuzzerDemoSpeed')); return x > 0 ? x : 1; } catch (e) { return 1; } })();
const rand = (lo, hi) => lo + Math.random() * (hi - lo);
const pick = (xs) => xs[Math.floor(Math.random() * xs.length)];

/**
 * teams: [{name, players: [name]}], the two teams of the room's game (the
 * player's own may be one of them). others(): whether the stand-ins buzz.
 * Returns { buzz, clear, retry, close } as joinRoom does, and simulate(),
 * to say others() changed.
 */
export function demoRoom({ room, round, name, team, teams, on, others: simulate = () => false }) {
  const others = teams.flatMap((t) => t.players.filter((p) => !(p === name && t.name === team)).map((p) => ({ name: p, team: t.name, rtt: Math.round(rand(18, 95)) })));
  const state = {
    live: true,
    players: [...others, { name, team, rtt: Math.round(rand(12, 40)) }],
    buzz: null, list: [], pending: false,
    score: teams.length === 2 ? { room, round, a: teams[0].name, b: teams[1].name, sa: 0, sb: 0, tu: 1, of: OF, sh: [],
      // everyone in from the start (scoresheet.js livePlayers)
      pl: { p: teams.map((t) => [...t.players]), l: teams.map((t) => [[1, t.players.map((x, k) => k)]]), w: [] } } : null,
  };
  // the scoresheet's row for the cycle being read, as a live room carries
  // it (scoresheet.js liveRows): [n, a, b, bonusA, bonusB, scoreA, scoreB]
  const row = () => {
    const s = state.score;
    if (!s.sh.length || s.sh[s.sh.length - 1][0] !== s.tu) { s.sh.push([s.tu, null, null, null, null, s.sa, s.sb]); s.pl.w.push([null, null]); }
    return s.sh[s.sh.length - 1];
  };
  if (state.score) row();
  let closed = false;
  let timers = [];
  let missed = null; // the team that missed this cycle's tossup, once
  const later = (ms, fn) => { const t = setTimeout(() => { timers = timers.filter((x) => x !== t); if (!closed) fn(); }, ms / SPEED); timers.push(t); };
  const stop = () => { timers.forEach(clearTimeout); timers = []; };
  const tell = (why) => { if (!closed) on({ ...state, players: [...state.players], list: [...state.list], score: state.score && { ...state.score, sh: state.score.sh.map((r) => [...r]), pl: { ...state.score.pl, w: state.score.pl.w.map((r) => [...r]) } } }, why); };

  // someone presses: the first locks the room at once and is named a
  // moment later; anyone after joins the order behind
  let first = 0; // when the first buzz since Clear came
  function press(who) {
    if (state.list.some((x) => x.name === who.name && x.team === who.team)) return;
    if (!state.list.length) first = Date.now();
    // how long after the first, as a real room says it (d, in ms)
    state.list.push({ ...who, d: Math.round((Date.now() - first) * SPEED) });
    if (state.list.length > 1) { if (state.buzz) tell('more'); return; }
    stop();
    state.pending = true;
    tell('pending');
    later(70, () => {
      state.pending = false;
      state.buzz = { name: who.name, team: who.team };
      tell('buzz');
      later(rand(1800, 2800), () => judge(who));
    });
  }
  // the moderator stand-in rules, then clears
  function judge(who) {
    const s = state.score;
    // the team that missed buzzed again: not theirs to answer, next question
    if (missed && who.team === missed) { clear(); next(); return; }
    const right = Math.random() < 0.72;
    if (s) {
      const k = who.team === s.a ? 0 : 1;
      const tu = right ? 10 : (s.tu <= OF && !missed ? -5 : 0);
      // a tossup got earns its team the bonus: three parts, about half got
      const bonus = right ? [0, 1, 2].map(() => (Math.random() < 0.55 ? '1' : '0')).join('') : null;
      const pts = tu + (bonus ? 10 * bonus.split('1').length - 10 : 0);
      s[k ? 'sb' : 'sa'] += pts;
      const r = row();
      r[1 + k] = (r[1 + k] ?? 0) + tu;
      if (bonus) r[3 + k] = bonus;
      const at = teams[k].players.indexOf(who.name);
      s.pl.w[s.pl.w.length - 1][k] = at < 0 ? null : at;
      r[5] = s.sa; r[6] = s.sb;
    }
    clear();
    if (right || missed) { next(); return; }
    missed = who.team;
    tell('score');
    open(true);
  }
  function clear() {
    state.buzz = null; state.list = []; state.pending = false;
    tell('clear');
  }
  // a cycle opens: maybe one of the stand-ins buzzes a few seconds in
  function open(rebound = false) {
    const can = simulate() ? others.filter((p) => !missed || p.team !== missed) : [];
    if (can.length && Math.random() < (rebound ? 0.45 : 0.8)) {
      const who = pick(can);
      later(rebound ? rand(1500, 4500) : rand(3500, 10000), () => press(who));
    }
    // nobody buzzes: the tossup goes dead and the next one is read
    later(rebound ? 6000 : 12000, () => { if (!state.buzz && !state.pending) next(); });
  }
  function next() {
    stop();
    missed = null;
    const s = state.score;
    if (s) {
      if (s.tu >= OF && s.sa !== s.sb) { later(4000, () => { s.sa = 0; s.sb = 0; s.tu = 1; s.sh = []; s.pl.w = []; row(); tell('score'); open(); }); tell('score'); return; }
      s.tu++;
      row();
      tell('score');
    }
    later(900, () => open());
  }

  setTimeout(() => { if (!closed) { tell('live'); tell('hello'); open(); } }, 150);
  return {
    buzz: () => { if (!state.list.some((x) => x.name === name && x.team === team)) later(35, () => press({ name, team })); },
    clear,
    // the stand-ins were just let in (or kept out): this cycle starts over
    simulate: () => { if (!state.buzz && !state.pending && !state.list.length) { stop(); open(); } },
    retry: () => {},
    close: () => { closed = true; stop(); },
  };
}
