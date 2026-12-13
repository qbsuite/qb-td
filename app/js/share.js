// share.js — shared games: one game edited from several reader pages at
// once (a reader and a scorekeeper, a laptop taking over from another, the
// TD), through the tournament's live room (buzzer/worker.js LiveRoom,
// "Shared games"). The page holds the game; the room holds a copy, as rows
// (m, pk, gm, c0, c1, ...; share_modaq.js says what each is), and passes
// each changed row on to the other pages.
//
// Rows are encrypted here with a key made from the room link's secret and
// the game id, so the room (and anyone reading Cloudflare's storage) only
// ever sees ciphertext: never question text, names or marks.
//
// How a change travels: the page notices a row's text changed (check),
// sends it (g.put) with the s of the room's row it was made on (b), and
// the room stamps it with a rising number s, passes it to the other pages
// (g.rows) and tells this one its s (g.ok). The highest s wins. A change
// made on a row another page has changed since comes back instead (g.ok
// behind): the page merges the two (mergeRows: each side's own changes
// kept) and sends the result, so a page that fell behind can't wipe out
// what the others marked. While a page waits for its own row's s, another
// page's row for the same key is skipped (it comes back with the g.ok). A
// page that rejoins after a drop gets the rows newer than the last s it
// knew; a row it changed meanwhile is sent again.
//
// Out of step: a page also checks its copy against the room's (g.sync,
// the s it has of each row) after each join, every SYNC_MS while others
// are on the game, when it is shown again, and when the room turns its
// score down (g.stale); the room sends back the rows it is missing and
// asks for the ones the room lost. A page's live score goes out only from
// a page in step (ready(): joined, its own changes stamped, nothing newer
// known to be missing), with stamp() beside it: the latest row it has had
// from the room (its own changes don't count: a page that missed the
// others' rows is behind however new its own mark), so the room can turn
// down a score from a copy behind the others' changes (LiveRoom). A room
// that slept lost the puts it held in memory; reading the game back with
// pages on it, it asks them for everything (g.lost) and they keep it all.
//
// The room keeps puts in memory and writes the game only on a keep (each
// row written is what this costs on the Free plan), so a page keeps its
// own rows when it moves to another question, when it is hidden or left,
// and when one has waited KEEP_MS (a question held up). When another page joins,
// each page keeps all it has: a room that slept since lost what it held in
// memory, and gets it back from them. A page alone on its game (most
// games) sends nothing live: its changes and its place go with its keeps.

const KEEP_MS = 60000;
const HERE_MS = 150;
const SYNC_MS = 60000;

const te = new TextEncoder();
const td = new TextDecoder();
const b64 = (bytes) => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function squeeze(bytes, how) {
  const stream = new Blob([bytes]).stream().pipeThrough(how === 'in' ? new CompressionStream('gzip') : new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** The game's key: HKDF of the room link's secret, for this game only. */
export async function shareKey(secret, gid) {
  const base = await crypto.subtle.importKey('raw', te.encode(secret), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: te.encode('qbtd-shared-game-v1'), info: te.encode(gid) },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

// The packet row is large and gzips well; the others are small.
const zipped = (k) => k === 'pk';

/** A row's text, encrypted for the room (its key k bound in). */
export async function seal(key, k, text) {
  let bytes = te.encode(text);
  if (zipped(k)) bytes = await squeeze(bytes, 'in');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: te.encode(k) }, key, bytes));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv); out.set(ct, 12);
  return b64(out);
}

/** A row's text from the room, or null when it won't open. */
export async function unseal(key, k, v) {
  try {
    const all = unb64(v);
    let bytes = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: all.subarray(0, 12), additionalData: te.encode(k) }, key, all.subarray(12)));
    if (zipped(k)) bytes = await squeeze(bytes, 'out');
    return td.decode(bytes);
  } catch (e) { return null; }
}

// Three-way merge of a row's JSON: root is the room's row the page's
// change was made on, mine the page's row now, theirs the room's newer
// row. Each side's own changes are kept; where both changed the same
// thing, mine (the later) wins. Objects merge key by key; a list the same
// length on all three item by item (a bonus's parts); other lists as sets
// (a question's negs, subs, protests: what each side added or took out).
const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
export function merge3(root, mine, theirs) {
  if (same(mine, theirs)) return mine;
  if (same(mine, root)) return theirs;
  if (same(theirs, root)) return mine;
  if (isObj(mine) && isObj(theirs)) {
    const r = isObj(root) ? root : {};
    const out = {};
    for (const k of new Set([...Object.keys(theirs), ...Object.keys(mine)])) {
      const v = merge3(r[k], mine[k], theirs[k]);
      if (v !== undefined) out[k] = v;
    }
    return out;
  }
  if (Array.isArray(mine) && Array.isArray(theirs)) {
    const r = Array.isArray(root) ? root : [];
    if (r.length === mine.length && r.length === theirs.length) return mine.map((x, i) => merge3(r[i], x, theirs[i]));
    const key = (x) => JSON.stringify(x);
    const inRoot = new Set(r.map(key)), inMine = new Set(mine.map(key)), inTheirs = new Set(theirs.map(key));
    return [...mine.filter((x) => inTheirs.has(key(x)) || !inRoot.has(key(x))),
      ...theirs.filter((x) => !inMine.has(key(x)) && !inRoot.has(key(x)))];
  }
  return mine;
}
/** A row both sides changed, as text: each side's changes in it. Without
    the row the change was made on (a device back with what it changed
    offline), or rows that aren't JSON: mine, as before merging. */
export function mergeRows(rootText, mineText, theirsText) {
  if (rootText === undefined) return mineText;
  try {
    return JSON.stringify(merge3(JSON.parse(rootText), JSON.parse(mineText), JSON.parse(theirsText)));
  } catch (e) { return mineText; }
}

// a short fingerprint of a row's text (FNV-1a), for telling it changed
function textHash(t) {
  let h = 2166136261;
  for (let i = 0; i < t.length; i++) { h ^= t.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36) + ':' + t.length.toString(36);
}

/** Share one game.
    key: shareKey's. send(obj) -> false when the socket is down.
    read(): Map of row key -> text, the game as the page has it now.
    apply(rows): put [{k, text}] into the page's game (in that order).
    here(): {q, w}, the question this page is on and its selected word.
    seen: {k: s} the stamps this game's rows had when this device last
      matched the room (from save), so a reload knows which side changed.
    save(seen): keep that for the next load.
    onPeers(list): the other pages on this game, [{id, q, w}].
    onFirst(): the first copy from the room is in (and applied).
    keepMs: the longest a page holds rows it hasn't kept (tests shorten it).
    page: this page's id (pageId; tests with several pages in one process
    give each its own). device: this device's name (deviceName), sealed
    with sealDevice; the other pages get it in their peers' d. browser:
    browserTag, which tells a page its own other tabs (peers' v).
    readOnly(): while true, the page only takes the room's rows (the TD
    watching, read_main ?watch=1) and sends none of its own.
    merge(root, mine, theirs, k): row k, which both this page and another
    changed, as text (mergeRows; share_modaq mergeGameRow knows a game's rows). onReady(): the page has come into step (ready()).
    onOwed(): the page owes the room its score again (the room turned one
    down, or a merge kept a change of this page's the others didn't have).
    Returns { frame(m), live(), down(), check(), moved(), here(), keep(), leave(), stop(),
    ready(), stamp(), sync() }:
    frame for each message from the room, live when the socket (re)opens,
    down when it drops, check after any change to the game, moved when
    this page goes to another question, here when its word changes, keep
    to save now, leave when the page is left; ready() whether the page's
    copy is in step with the room's, stamp() the latest s it has had from
    the room (not its own changes'), sync()
    checks it against the room's now. */
// this page, as the game's other pages know it (the same on each socket it opens)
export const pageId = Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => (b % 36).toString(36)).join('') + Date.now().toString(36).slice(-4);

export function shareGame({ gid, key, send, read, apply, here, seen = {}, save = () => {}, onPeers = () => {}, onFirst = () => {}, keepMs = KEEP_MS, page = pageId, device = '', browser = '', readOnly = () => false, merge = mergeRows, onReady = () => {}, onOwed = () => {}, syncMs = SYNC_MS }) {
  const known = new Map();   // k -> {s, v, text}: the room's copy, as far as this page knows
  const base = new Map();    // k -> the page's own text that matches the room's copy
  const root = new Map();    // k -> {s, text}: the room's row this page's copy of it was made on
  const pending = new Map(); // k -> puts sent, not yet stamped
  const inflight = new Map(); // put n -> {out: [{k, text, v}], kept}
  const unkept = new Set();  // this page's own rows stamped since its last keep
  const peers = new Map();
  let joined = false, first = true, putN = 0, keepSoon = false, stopped = false;
  let heldSince = 0; // when the oldest of this page's rows not kept was stamped
  let staleAt = 0;   // the room turned this page's score down: it had rows up to this s
  let heard = 0;     // the latest s of a row this page has had from the room
  const own = new Set(); // the s of rows this page put (sent back after the room slept as its own)
  let applying = false;  // putting the room's rows in: the page's own check waits
  let wasReady = false;
  let chain = Promise.resolve();
  const queue = (fn) => { chain = chain.then(fn).catch((e) => { console.warn('share', e); }); return chain; };
  const maxS = () => Math.max(0, ...[...known.values()].map((r) => r.s));
  // What a reload needs to tell its own changes from others': for each row,
  // the room's row this page's copy was made on (root: its s and a hash of
  // its text), and the text itself where the page has changed it since, so
  // the change goes up made on that row and merges with whatever another
  // page did meanwhile (the room's s, as before 12/13, could say a row
  // matched when the page hadn't taken it yet, and a reload then lost one
  // side's marks). The packet row: its s and hash only.
  const seenNow = () => {
    const now = read();
    const out = {};
    for (const k of new Set([...root.keys(), ...known.keys()])) {
      const r = root.get(k) || known.get(k);
      if (!r || !r.s) continue;
      const t = typeof r.text === 'string' ? r.text : null;
      out[k] = [r.s, t === null ? '' : textHash(t), ...(t !== null && k !== 'pk' && now.has(k) && now.get(k) !== t ? [t] : [])];
    }
    return out;
  };
  let saveTimer = null;
  const saveSoon = () => { if (!saveTimer) saveTimer = setTimeout(() => { saveTimer = null; save(seenNow()); }, 1000); };
  const tellPeers = () => onPeers([...peers.values()]);

  // in step: joined, its own changes stamped, nothing newer known to be missing
  const ready = () => joined && !stopped && !pending.size && !inflight.size && heard >= staleAt;
  const hear = (s) => { if (s > heard) heard = s; };
  const tellReady = () => {
    const now = ready();
    if (now && !wasReady) { wasReady = true; onReady(); } else if (!now) wasReady = false;
  };
  const sync = () => {
    if (!joined || stopped) return;
    send({ t: 'g.sync', have: Object.fromEntries([...known].map(([k, r]) => [k, r.s])) });
  };
  const join = () => {
    joined = false;
    wasReady = false;
    // changes sent and not stamped may never have reached the room: back to
    // what the room had, so they count as changed and go again
    for (const k of pending.keys()) {
      const r = root.get(k);
      if (r) base.set(k, r.text); else base.delete(k);
    }
    pending.clear(); inflight.clear(); held.clear();
    const { q, w } = here();
    send({ t: 'g.join', g: gid, p: page, ...(device ? { d: device } : {}), ...(browser ? { v: browser } : {}), ...(readOnly() ? { ro: 1 } : {}), since: first ? 0 : maxS(), q, w });
  };
  // the socket dropped: who else is here is unknown until the rejoin
  const down = () => { joined = false; wasReady = false; if (peers.size) { peers.clear(); tellPeers(); } };

  // the room's rows into the page: those the page hasn't changed since
  // it last matched the room
  // (opened first: from reading the page to putting rows in, nothing
  // waits, so a mark made meanwhile is never overwritten)
  const opened = async (rows) => {
    const out = [];
    for (const r of rows) {
      if (!r || typeof r.k !== 'string' || !Number.isSafeInteger(r.s)) continue;
      const had = known.get(r.k);
      if (had && had.s >= r.s) continue;
      out.push({ ...r, text: await unseal(key, r.k, r.v) });
    }
    return out;
  };
  const takeRows = async (rows, isDoc) => {
    const got = await opened(rows);
    const now = read();
    const take = [];
    const was = new Map(); // k -> what known had, put back if the row won't go in
    for (const r of rows) if (r && Number.isSafeInteger(r.s) && known.has(r.k) && known.get(r.k).s >= r.s) hear(r.s); // (had already)
    for (const r of got) {
      if ((pending.get(r.k) || 0) > 0) { hear(r.s); continue; } // ours is newer (and goes after it)
      const had = known.get(r.k);
      if (had && had.s >= r.s) continue;
      const text = r.text;
      // a row that won't open (not this game's key: someone with the room
      // link writing junk): counted as had, so this page is still in step
      // and doesn't ask for it again, but never put into the game
      if (text === null) { known.set(r.k, { s: r.s, v: r.v, text: null }); hear(r.s); continue; }
      const mine = now.get(r.k);
      // on the first copy after a load, a row this device changed since its
      // copy was made (its text no longer the saved row's) goes up made on
      // that row, merging with what changed in the room meanwhile
      let localEdit;
      if (isDoc && first) {
        const sv = seen[r.k];
        if (Array.isArray(sv)) {
          localEdit = mine !== undefined && textHash(mine) !== sv[1] && mine !== text;
          if (localEdit) root.set(r.k, { s: sv[0], ...(typeof sv[2] === 'string' ? { text: sv[2] } : {}) });
        } else localEdit = sv === r.s && mine !== undefined && mine !== text; // (saved before 12/13)
      } else localEdit = base.has(r.k) && mine !== base.get(r.k);
      known.set(r.k, { s: r.s, v: r.v, text });
      if (localEdit) { hear(r.s); continue; } // (goes up with its root's s, and comes back to merge if this one is newer)
      if (mine !== text) { take.push({ k: r.k, text, s: r.s }); was.set(r.k, had); } else { base.set(r.k, text); root.set(r.k, { s: r.s, text }); hear(r.s); }
    }
    if (take.length) {
      // a row that won't go into the game isn't counted as had, so the next
      // check against the room (sync) sends it again
      const failed = [];
      // (MODAQ redrawing calls check: nothing of this is the page's own)
      applying = true;
      try {
        try { apply(take.map(({ k, text }) => ({ k, text }))); } catch (e) {
          for (const x of take) {
            try { apply([{ k: x.k, text: x.text }]); } catch (e2) { failed.push(x.k); console.warn('share: row not applied', x.k, e2); }
          }
        }
        const after = read();
        for (const { k, text, s } of take) {
          if (failed.includes(k)) { const h = was.get(k); if (h) known.set(k, h); else known.delete(k); continue; }
          base.set(k, after.get(k));
          root.set(k, { s, text });
          hear(s);
        }
      } finally { applying = false; }
    }
    saveSoon();
    tellReady();
  };

  // A change this page made on a row another page had changed meanwhile,
  // back from the room with the room's row: the two merged, and the merge
  // sent (when it differs from the room's)
  const rebase = async (rows) => {
    const got = [];
    for (const r of rows) {
      if (!r || typeof r.k !== 'string' || !Number.isSafeInteger(r.s)) continue;
      got.push({ ...r, text: await unseal(key, r.k, r.v) });
    }
    const now = read();
    const take = [];
    for (const r of got) {
      const text = r.text;
      const had = known.get(r.k);
      const from = root.get(r.k);
      hear(r.s);
      // while another put of this row is on its way, that one says what the
      // room should have (base); it comes back too if it was made too early
      const waiting = (pending.get(r.k) || 0) > 0;
      // a row this page has already (a put of its own taken since, or the
      // same row sent back before): nothing to merge; with nothing more on
      // its way, the room has that row, not this page's sent-back change,
      // which goes again (check)
      if (from && from.s >= r.s) {
        if (!waiting) { if (from.text !== undefined) base.set(r.k, from.text); else base.delete(r.k); }
        continue;
      }
      if (text === null) {
        // the room's row won't open (junk): this page's row replaces it,
        // made on it (b: its s) so the room takes it
        if (!had || had.s < r.s) known.set(r.k, { s: r.s, v: r.v, text: null });
        root.set(r.k, { s: r.s, ...(from && from.text !== undefined ? { text: from.text } : {}) });
        if (!waiting) base.delete(r.k);
        continue;
      }
      if (!had || had.s < r.s) known.set(r.k, { s: r.s, v: r.v, text });
      const mine = now.has(r.k) ? now.get(r.k) : text;
      const merged = merge(from ? from.text : undefined, mine, text, r.k);
      root.set(r.k, { s: r.s, text });
      if (!waiting) base.set(r.k, text);
      if (merged !== mine) take.push({ k: r.k, text: merged });
      if (merged !== text) onOwed(); // this page's change is in the game, its score not yet
    }
    if (take.length) {
      try { apply(take); } catch (e) { console.warn('share: merge not applied', e); } // (this page's own goes up as it is)
    }
  };
  // Rows the page changed since they last matched the room go out: at
  // once while another page is on the game. With none, nobody needs them
  // yet: each is sealed as it changes (so a page being left can still send
  // it, there being no time then to wait on the encryption) and goes with
  // the next keep, which the room writes as it stamps them.
  const held = new Map(); // k -> {text, v}: alone, sealed (v) once ready
  // the s of the room's row a change is made on (0: a row new to the room)
  const baseS = (k) => (root.get(k) || {}).s || 0;
  const sendHeld = () => {
    const out = [...held].filter(([, h]) => h.v).map(([k, h]) => ({ k, text: h.text, v: h.v, b: baseS(k) }));
    if (!out.length) return;
    for (const { k, text } of out) { held.delete(k); base.set(k, text); pending.set(k, (pending.get(k) || 0) + 1); }
    const n = ++putN;
    inflight.set(n, { out, kept: true });
    wasReady = false;
    send({ t: 'g.put', n, rows: out.map(({ k, v, b }) => ({ k, v, b })), keep: true });
  };
  const check = (flush = false) => {
    if (stopped || readOnly() || applying) return;
    // (what a reload needs: the rows changed here since, offline too)
    if (!joined) { saveSoon(); return; }
    const now = read();
    const out = [];
    for (const [k, text] of now) {
      const b = base.has(k) ? base.get(k) : (known.get(k) || {}).text;
      if (text !== b) out.push({ k, text });
    }
    if (out.length) saveSoon();
    if (!peers.size && !keepSoon) {
      for (const { k, text } of out) {
        if (held.has(k) && held.get(k).text === text) continue;
        const h = { text, v: null };
        held.set(k, h);
        seal(key, k, text).then((v) => { h.v = v; });
      }
      if (held.size && !heldSince) heldSince = Date.now();
      // the meta (rare: a start, an upload, the first change after one) goes
      // at once: other laptops' room pages show whether the game is exported
      if (flush) sendHeld();
      else if (out.some((x) => x.k === 'm')) setTimeout(sendHeld, 50); // (once it is sealed)
      return;
    }
    if (!out.length) return;
    for (const x of out) { held.delete(x.k); base.set(x.k, x.text); pending.set(x.k, (pending.get(x.k) || 0) + 1); x.b = baseS(x.k); }
    const n = ++putN;
    inflight.set(n, { out, kept: false });
    wasReady = false;
    queue(async () => {
      const rows = await Promise.all(out.map(async ({ k, text, b }) => ({ k, v: await seal(key, k, text), b })));
      for (let i = 0; i < out.length; i++) out[i].v = rows[i].v;
      if (!send({ t: 'g.put', n, rows })) { /* down: live() rejoins and sends again */ }
    });
  };

  const keep = () => {
    // (read-only sends nothing: the editors keep the game)
    if (!joined || readOnly()) return;
    check(true);
    heldSince = held.size ? Date.now() : 0; // (any still sealing go next time)
    if (!unkept.size) return;
    const rows = [...unkept].map((k) => ({ k, ...known.get(k) })).filter((r) => r.s && r.v).map(({ k, s, v }) => ({ k, s, v, ...(own.has(s) ? { o: 1 } : {}) }));
    unkept.clear();
    if (rows.length) send({ t: 'g.keep', rows });
  };
  const timer = setInterval(() => { if (heldSince && Date.now() - heldSince >= keepMs) keep(); }, Math.min(5000, keepMs / 6));
  // with others on the game, checked against the room now and then
  const syncTimer = setInterval(() => { if (peers.size) sync(); }, syncMs);

  // where this page is, for the others (with none, nobody needs it; a page
  // that joins hears it then)
  let hereTimer = null;
  const sendHere = () => { const { q, w } = here(); send({ t: 'g.here', q, w, ...(readOnly() ? { ro: 1 } : {}) }); };
  const moved = () => {
    if (!joined || hereTimer || !peers.size) return;
    hereTimer = setTimeout(() => { hereTimer = null; sendHere(); }, HERE_MS);
  };

  const frame = (m) => {
    if (stopped || !m || typeof m.t !== 'string' || !m.t.startsWith('g.')) return;
    if (m.t === 'g.doc' && m.g === gid) {
      // who is here now, before any later frame says who came or went
      peers.clear();
      for (const p of m.peers || []) if (p && p.id) peers.set(p.id, p);
      tellPeers();
      queue(async () => {
        await takeRows(m.rows || [], true);
        joined = true;
        // where this page is now (it may have moved since it asked to join)
        if (peers.size) sendHere();
        const wasFirst = first;
        first = false;
        keepSoon = true; // a game new to the room is saved at once; any other's missing rows too
        check();
        if (!pending.size) { keepSoon = false; keep(); }
        if (wasFirst) onFirst();
        sync(); // rows the room got back after this page last had them (older s than since)
        tellReady();
      });
    } else if (m.t === 'g.ok') {
      queue(async () => {
        const sent = inflight.get(m.n);
        if (!sent) return;
        inflight.delete(m.n);
        for (const r of m.rows || []) {
          const out = sent.out.find((x) => x.k === r.k);
          if (!out) continue;
          known.set(r.k, { s: r.s, v: out.v, text: out.text });
          root.set(r.k, { s: r.s, text: out.text });
          own.add(r.s);
          // (a put the room wrote as it came is kept already)
          if (!sent.kept) { if (!unkept.size) heldSince = Date.now(); unkept.add(r.k); }
          const left = (pending.get(r.k) || 1) - 1;
          if (left > 0) pending.set(r.k, left); else { pending.delete(r.k); base.set(r.k, out.text); }
        }
        // rows the room won't take (too big): not waited on; the page keeps its own
        for (const k of Array.isArray(m.refused) ? m.refused : []) {
          const out = sent.out.find((x) => x.k === k);
          const left = (pending.get(k) || 1) - 1;
          if (left > 0) pending.set(k, left); else pending.delete(k);
          if (out) base.set(k, out.text);
          console.warn('share: the room refused row', k);
        }
        // made on a row that had changed meanwhile: merged with the room's
        if (Array.isArray(m.behind) && m.behind.length) {
          for (const r of m.behind) {
            const left = (pending.get(r.k) || 1) - 1;
            if (left > 0) pending.set(r.k, left); else pending.delete(r.k);
          }
          await rebase(m.behind);
        }
        // what the room now has against the page: a merge, or a change made
        // while this put was on its way, goes up (nothing when they match)
        check();
        saveSoon();
        if (keepSoon && !pending.size) { keepSoon = false; keep(); }
        tellReady();
      });
    } else if (m.t === 'g.full') {
      // the room refused a put (the game too big): its rows aren't waited on,
      // so the others' changes to them still come in
      queue(async () => {
        const sent = inflight.get(m.n);
        if (!sent) return;
        inflight.delete(m.n);
        for (const { k } of sent.out) { const left = (pending.get(k) || 1) - 1; if (left > 0) pending.set(k, left); else pending.delete(k); base.delete(k); }
        tellReady();
      });
    } else if (m.t === 'g.rows') {
      queue(() => takeRows(m.rows || [], false));
    } else if (m.t === 'g.synced' && m.g === gid) {
      // the room's answer to sync: the rows this page was missing, the ones
      // the room lost (want), and who is on the game now
      if (Array.isArray(m.peers)) {
        const had = peers.size;
        const ids = new Set(m.peers.filter((p) => p && p.id).map((p) => p.id));
        const changed = had !== ids.size || [...ids].some((id) => !peers.has(id));
        for (const id of [...peers.keys()]) if (!ids.has(id)) peers.delete(id);
        for (const p of m.peers) if (p && p.id && !peers.has(p.id)) peers.set(p.id, p);
        if (changed) tellPeers();
        if (!had && peers.size && joined) check(); // not alone after all: what it held goes now
      }
      queue(async () => {
        await takeRows(m.rows || [], false);
        const want = Array.isArray(m.want) ? m.want.filter((k) => known.has(k) && known.get(k).v) : [];
        if (want.length && !readOnly()) { for (const k of want) unkept.add(k); keep(); }
      });
    } else if (m.t === 'g.lost' && m.g === gid) {
      // the room slept and lost what it held in memory: the rows this page
      // has newer than the room's (have) go back; an empty keep if none, so
      // the room knows (it holds the game's scores until then)
      if (joined && !readOnly()) {
        const have = m.have && typeof m.have === 'object' ? m.have : null;
        for (const [k, r] of known) if (!have || !(have[k] >= r.s)) unkept.add(k);
        if (unkept.size) keep(); else send({ t: 'g.keep', rows: [] });
      }
    } else if (m.t === 'g.stale') {
      // the room turned this page's score down: it has rows this page hasn't
      if (Number.isSafeInteger(m.s)) staleAt = Math.max(staleAt, m.s);
      wasReady = false;
      onOwed();
      sync();
    } else if (m.t === 'g.peer' && m.id) {
      const isNew = !peers.has(m.id);
      peers.set(m.id, { id: m.id, q: m.q, w: m.w, ...(m.d ? { d: m.d } : {}), ...(m.v ? { v: m.v } : {}) });
      tellPeers();
      // a page joining: it hears where this one is and what it changed
      // alone, and finds the room's copy; one the room lost while it slept
      // comes back from here
      if (isNew && joined) { sendHere(); check(); for (const k of known.keys()) unkept.add(k); keep(); }
    } else if (m.t === 'g.gone' && m.id) {
      peers.delete(m.id);
      tellPeers();
    }
  };

  // hidden: kept; shown again: checked against the room (a tab the browser
  // slowed or froze meanwhile may have missed what the others did)
  const onHide = () => { if (document.visibilityState === 'hidden') keep(); else sync(); };
  document.addEventListener('visibilitychange', onHide);

  return {
    frame,
    live: join,
    down,
    keep,
    // the page is being left: what it changed goes now, and so does the
    // record of what it last matched (saved a second late otherwise)
    leave() { keep(); clearTimeout(saveTimer); saveTimer = null; save(seenNow()); },
    check,
    moved: () => { keep(); moved(); },
    // (now: true sends it at once, with whether this page is read-only)
    here: (now) => { if (now) { if (joined) sendHere(); } else moved(); },
    stop() {
      stopped = true;
      clearInterval(timer);
      clearInterval(syncTimer);
      document.removeEventListener('visibilitychange', onHide);
    },
    peers: () => [...peers.values()],
    ready,
    stamp: () => heard,
    sync,
  };
}

// Made-up names for the devices on a game, as Google Docs names its
// anonymous editors: one animal a browser, the same each time.
export const ANIMALS = ['Aardvark', 'Albatross', 'Alpaca', 'Armadillo', 'Axolotl', 'Badger', 'Barracuda', 'Beaver', 'Bison',
  'Blobfish', 'Bumblebee', 'Capybara', 'Caribou', 'Chameleon', 'Cheetah', 'Chinchilla', 'Chipmunk', 'Cockatoo', 'Coyote',
  'Cuttlefish', 'Dingo', 'Dodo', 'Dolphin', 'Dormouse', 'Dugong', 'Echidna', 'Emu', 'Ferret', 'Flamingo', 'Gazelle', 'Gecko',
  'Gerbil', 'Gibbon', 'Gnu', 'Hamster', 'Hedgehog', 'Heron', 'Hippo', 'Ibex', 'Ibis', 'Iguana', 'Jackal', 'Jellyfish',
  'Kakapo', 'Kangaroo', 'Kiwi', 'Koala', 'Kookaburra', 'Lemur', 'Llama', 'Lobster', 'Lynx', 'Manatee', 'Marmot', 'Meerkat',
  'Mongoose', 'Moose', 'Narwhal', 'Newt', 'Ocelot', 'Octopus', 'Okapi', 'Orca', 'Otter', 'Pangolin', 'Panda', 'Pelican',
  'Penguin', 'Platypus', 'Puffin', 'Quokka', 'Quail', 'Raccoon', 'Reindeer', 'Salamander', 'Seahorse', 'Sloth', 'Squid',
  'Tapir', 'Tardigrade', 'Toucan', 'Walrus', 'Wombat', 'Yak', 'Zebra'];

/** This device's name on a game: an animal ("Anonymous Axolotl") picked
    by its browser's own id (buzzer_client deviceId), so two laptops on
    the same browser differ and each keeps its name. */
export function deviceName(id) {
  let h = 2166136261;
  for (const c of String(id || '')) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); }
  return 'Anonymous ' + ANIMALS[(h >>> 0) % ANIMALS.length];
}
/** This browser on one game: a short hash of its id and the game, the
    same in each of its tabs, so a page knows its own other tabs; another
    game's is unrelated, so the room can't follow a browser across games. */
export async function browserTag(id, gid) {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', te.encode('qbtd-browser:' + id + ':' + gid)));
  return b64(h.subarray(0, 12)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** A device name sealed for one game (its pages, and the room page, open it). */
export const sealDevice = (key, name) => seal(key, 'd', name);
export const unsealDevice = (key, v) => unseal(key, 'd', v);

/** Colours for the people on one game, apart while there are colours to
    go round: each name its own colour (peerColor) unless a name before it
    (in name order) has it, then the next free one. The room page and each
    page of the game see the same people, so give them the same colours.
    Returns Map name -> colour index. */
export function colorsFor(names) {
  const out = new Map();
  const used = new Set();
  for (const n of [...new Set(names.filter(Boolean))].sort()) {
    let c = peerColor(n);
    for (let i = 0; i < PEER_COLORS && used.has(c); i++) c = (c + 1) % PEER_COLORS;
    used.add(c);
    out.set(n, c);
  }
  return out;
}
const PEER_COLORS = 6;

/** A small stable colour index (0-5) for a name or id. */
export function peerColor(id) {
  let h = 0;
  for (const c of String(id)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h % PEER_COLORS;
}
