// setchanges.js — what each upload changed, for the set editors' Packets tab:
// every current packet against its previous version, question by question,
// read off the versions' question maps (the set's category map, `q`) and
// the set's ledger (qmatch.js), which names each question by its answer.
//
// A spot is: unchanged; reworded (the same question, another wording);
// moved (out of order in its packet, or come from another packet); or new
// to the set — with `maybe`, a question that left the set and had the same
// answer, for the editor to say whether it is that one. A question pushed
// down by an inserted one keeps its order and is not moved.

import { sameAnswerline, longestRising } from './qmatch.js';

const qOf = (cats, p, v) => ((((cats || {}).packets || {})[p] || {})[v] || {}).q || null;

/**
 * @param packets the set's packet rows ({packet, version, retired})
 * @param cats    the set's category map ({packets: {p: {v: {q, t, b}}}})
 * @param ledger  the set's ledger, or null
 * @returns {packets: [{p, v, prev, t: [spot], b: [spot]}], left: [{id, label, kind, from: [p, pos]}]}
 *   spot: {pos, id, label, status: 'same' | 'reworded' | 'moved' | 'new' | 'first', from?, maybe?}
 */
export function setChanges(packets, cats, ledger) {
  const Q = (ledger && ledger.questions) || {};
  const name = (id, rev) => {
    const x = Q[String(id)];
    const r = x && (x.revs[(rev || x.revs.length) - 1] || x.revs[x.revs.length - 1]);
    return r ? r.label + (r.catName || r.cat ? ` (${r.catName || r.cat})` : '') : '?';
  };
  const current = packets.filter((r) => !r.retired).sort((a, b) => a.packet - b.packet);
  // where each question sits in some version of another packet: its latest such place
  const placesOf = new Map();
  for (const r of [...packets].sort((a, b) => a.version - b.version)) {
    const q = qOf(cats, r.packet, r.version);
    if (!q) continue;
    for (const kind of ['t', 'b']) (q[kind] || []).forEach((e, i) => { if (e) placesOf.set(e[0] + ':' + r.packet, [r.packet, i + 1, r.version]); });
  }
  const out = [];
  const leftIds = new Set();
  for (const cur of current) {
    const p = cur.packet, v = cur.version;
    const q = qOf(cats, p, v);
    if (!q) continue;
    const prevV = Math.max(0, ...packets.filter((r) => r.packet === p && r.version < v && qOf(cats, p, r.version)).map((r) => r.version));
    const prev = prevV ? qOf(cats, p, prevV) : null;
    const row = { p, v, prev: prevV || null, t: [], b: [] };
    for (const kind of ['t', 'b']) {
      const list = q[kind] || [];
      const before = prev ? prev[kind] || [] : [];
      const oldPos = (id) => before.findIndex((e) => e && e[0] === id) + 1;
      // in order against the rest of the packet: a longest rising run of old places
      const kept = list.map((e, i) => ({ i, was: e ? oldPos(e[0]) : 0 })).filter((x) => x.was > 0);
      const rising = new Set(longestRising(kept.map((x) => x.was)).map((k) => kept[k].i));
      // a swap: both halves moved
      for (const x of kept) {
        if (rising.has(x.i) && x.was !== x.i + 1 && kept.some((y) => !rising.has(y.i) && y.was === x.i + 1 && y.i + 1 === x.was)) rising.delete(x.i);
      }
      list.forEach((e, i) => {
        const pos = i + 1;
        if (!e) { row[kind].push({ pos, id: null, label: '?', status: 'same' }); return; }
        const [id, rev] = e;
        const spot = { pos, id, label: name(id, rev), status: 'same' };
        if (!prev) spot.status = 'first';
        else {
          const w = oldPos(id);
          const prevRev = w ? before[w - 1][1] : null;
          if (w) {
            if (!rising.has(i) && w !== pos) { spot.status = 'moved'; spot.from = [p, w]; }
            else if (prevRev !== rev) spot.status = 'reworded';
          } else {
            const other = [...placesOf.entries()].find(([k]) => k.startsWith(id + ':') && Number(k.split(':')[1]) !== p);
            // or back in this packet from a version before the last
            const back = packets.filter((r) => r.packet === p && r.version < prevV).sort((a, b) => b.version - a.version)
              .map((r) => ({ r, i: ((qOf(cats, p, r.version) || {})[kind] || []).findIndex((x) => x && x[0] === id) })).find((x) => x.i >= 0);
            if (other) { spot.status = 'moved'; spot.from = other[1].slice(0, 2); }
            else if (back) { spot.status = back.i + 1 === pos ? 'reworded' : 'moved'; spot.from = [p, back.i + 1]; }
            else {
              spot.status = 'new';
              // a question that left the set with this answer: maybe this one
              const mine = Q[String(id)];
              const ans = mine && mine.revs[mine.revs.length - 1].answer;
              const cand = Object.entries(Q).find(([oid, x]) => Number(oid) !== id && x.kind === kind && !x.at
                && sameAnswerline(kind, ans, x.revs[x.revs.length - 1].answer));
              if (cand) spot.maybe = { id: Number(cand[0]), label: name(Number(cand[0])) };
            }
          }
        }
        row[kind].push(spot);
      });
      // what the previous version held that no current packet has now
      for (const e of before) if (e && !Q[String(e[0])]?.at) leftIds.add(kind + ':' + e[0] + ':' + p + ':' + (before.indexOf(e) + 1));
    }
    out.push(row);
  }
  const left = [...leftIds].map((k) => { const [kind, id, p, pos] = k.split(':'); return { id: Number(id), kind, label: name(Number(id)), from: [Number(p), Number(pos)] }; });
  return { packets: out, left };
}

/**
 * The set's versions: v1 is the first upload of each packet (everything up
 * to the first fix), then one version per upload after it.
 * @returns [{n, at, packets: [packet numbers that version changed]}]
 */
export function setVersions(packets) {
  const rows = [...packets].filter((r) => r.created).sort((a, b) => a.created - b.created || a.packet - b.packet);
  const fix = rows.find((r) => r.version > 1);
  const cut = fix ? fix.created : Infinity;
  const first = rows.filter((r) => r.version === 1 && r.created < cut);
  const later = rows.filter((r) => !first.includes(r));
  return [
    { n: 1, at: first.length ? Math.max(...first.map((r) => r.created)) : 0, packets: first.map((r) => r.packet) },
    ...later.map((r, i) => ({ n: i + 2, at: r.created, packets: [r.packet] })),
  ];
}

/** The packet rows as they stood at time `at`: each packet's newest version then is the current one. */
export function rowsAsOf(packets, at) {
  const rows = packets.filter((r) => !r.created || r.created <= at);
  const newest = new Map();
  for (const r of rows) if (!newest.has(r.packet) || r.version > newest.get(r.packet).version) newest.set(r.packet, r);
  return rows.map((r) => ({ ...r, retired: newest.get(r.packet) === r ? 0 : 1 }));
}
