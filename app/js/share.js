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
// sends it (g.put), and the room stamps it with a rising number s, passes
// it to the other pages (g.rows) and tells this one its s (g.ok). The
// highest s wins. While a page waits for its own row's s, another page's
// row for the same key is older than its own and is skipped. A page that
// rejoins after a drop gets the rows newer than the last s it knew; a row
// it changed meanwhile is sent again and wins.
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
    Returns { frame(m), live(), down(), check(), moved(), here(), keep(), leave(), stop() }:
    frame for each message from the room, live when the socket (re)opens,
    down when it drops, check after any change to the game, moved when
    this page goes to another question, here when its word changes, keep
    to save now, leave when the page is left. */
// this page, as the game's other pages know it (the same on each socket it opens)
export const pageId = Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => (b % 36).toString(36)).join('') + Date.now().toString(36).slice(-4);

export function shareGame({ gid, key, send, read, apply, here, seen = {}, save = () => {}, onPeers = () => {}, onFirst = () => {}, keepMs = KEEP_MS, page = pageId, device = '', browser = '', readOnly = () => false }) {
  const known = new Map();   // k -> {s, v, text}: the room's copy, as far as this page knows
  const base = new Map();    // k -> the page's own text that matches the room's copy
  const pending = new Map(); // k -> puts sent, not yet stamped
  const inflight = new Map(); // put n -> {out: [{k, text, v}], kept}
  const unkept = new Set();  // this page's own rows stamped since its last keep
  const peers = new Map();
  let joined = false, first = true, putN = 0, keepSoon = false, stopped = false;
  let heldSince = 0; // when the oldest of this page's rows not kept was stamped
  let chain = Promise.resolve();
  const queue = (fn) => { chain = chain.then(fn).catch((e) => { console.warn('share', e); }); return chain; };
  const maxS = () => Math.max(0, ...[...known.values()].map((r) => r.s));
  const seenNow = () => Object.fromEntries([...known].map(([k, r]) => [k, r.s]));
  let saveTimer = null;
  const saveSoon = () => { if (!saveTimer) saveTimer = setTimeout(() => { saveTimer = null; save(seenNow()); }, 1000); };
  const tellPeers = () => onPeers([...peers.values()]);

  const join = () => {
    joined = false;
    pending.clear(); inflight.clear(); held.clear();
    const { q, w } = here();
    send({ t: 'g.join', g: gid, p: page, ...(device ? { d: device } : {}), ...(browser ? { v: browser } : {}), since: first ? 0 : maxS(), q, w });
  };
  // the socket dropped: who else is here is unknown until the rejoin
  const down = () => { joined = false; if (peers.size) { peers.clear(); tellPeers(); } };

  // the room's rows into the page: those the page hasn't changed since
  // it last matched the room
  const takeRows = async (rows, isDoc) => {
    const now = read();
    const take = [];
    for (const r of rows) {
      if (!r || typeof r.k !== 'string' || !Number.isSafeInteger(r.s)) continue;
      if ((pending.get(r.k) || 0) > 0) continue; // ours is newer
      const had = known.get(r.k);
      if (had && had.s >= r.s) continue;
      const text = await unseal(key, r.k, r.v);
      if (text === null) continue;
      const mine = now.get(r.k);
      // on the first copy after a load, a row this device changed since it
      // last matched the room (same stamp as then) stays this device's
      const localEdit = isDoc && first ? (seen[r.k] === r.s && mine !== undefined && mine !== text)
        : (base.has(r.k) && mine !== base.get(r.k));
      known.set(r.k, { s: r.s, v: r.v, text });
      if (localEdit) continue;
      if (mine !== text) take.push({ k: r.k, text });
      else base.set(r.k, text);
    }
    if (take.length) {
      apply(take);
      const after = read();
      for (const { k } of take) base.set(k, after.get(k));
    }
    saveSoon();
  };

  // Rows the page changed since they last matched the room go out: at
  // once while another page is on the game. With none, nobody needs them
  // yet: each is sealed as it changes (so a page being left can still send
  // it, there being no time then to wait on the encryption) and goes with
  // the next keep, which the room writes as it stamps them.
  const held = new Map(); // k -> {text, v}: alone, sealed (v) once ready
  const sendHeld = () => {
    const out = [...held].filter(([, h]) => h.v).map(([k, h]) => ({ k, text: h.text, v: h.v }));
    if (!out.length) return;
    for (const { k, text } of out) { held.delete(k); base.set(k, text); pending.set(k, (pending.get(k) || 0) + 1); }
    const n = ++putN;
    inflight.set(n, { out, kept: true });
    send({ t: 'g.put', n, rows: out.map(({ k, v }) => ({ k, v })), keep: true });
  };
  const check = (flush = false) => {
    if (!joined || stopped || readOnly()) return;
    const now = read();
    const out = [];
    for (const [k, text] of now) {
      const b = base.has(k) ? base.get(k) : (known.get(k) || {}).text;
      if (text !== b) out.push({ k, text });
    }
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
    for (const { k, text } of out) { held.delete(k); base.set(k, text); pending.set(k, (pending.get(k) || 0) + 1); }
    const n = ++putN;
    inflight.set(n, { out, kept: false });
    queue(async () => {
      const rows = await Promise.all(out.map(async ({ k, text }) => ({ k, v: await seal(key, k, text) })));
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
    const rows = [...unkept].map((k) => ({ k, ...known.get(k) })).filter((r) => r.s && r.v).map(({ k, s, v }) => ({ k, s, v }));
    unkept.clear();
    if (rows.length) send({ t: 'g.keep', rows });
  };
  const timer = setInterval(() => { if (heldSince && Date.now() - heldSince >= keepMs) keep(); }, Math.min(5000, keepMs / 6));

  // where this page is, for the others (with none, nobody needs it; a page
  // that joins hears it then)
  let hereTimer = null;
  const sendHere = () => { const { q, w } = here(); send({ t: 'g.here', q, w }); };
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
          // (a put the room wrote as it came is kept already)
          if (!sent.kept) { if (!unkept.size) heldSince = Date.now(); unkept.add(r.k); }
          const left = (pending.get(r.k) || 1) - 1;
          if (left > 0) pending.set(r.k, left); else pending.delete(r.k);
        }
        saveSoon();
        if (keepSoon && !pending.size) { keepSoon = false; keep(); }
      });
    } else if (m.t === 'g.full') {
      // the room refused a put (the game too big): its rows aren't waited on,
      // so the others' changes to them still come in
      queue(async () => {
        const sent = inflight.get(m.n);
        if (!sent) return;
        inflight.delete(m.n);
        for (const { k } of sent.out) { const left = (pending.get(k) || 1) - 1; if (left > 0) pending.set(k, left); else pending.delete(k); base.delete(k); }
      });
    } else if (m.t === 'g.rows') {
      queue(() => takeRows(m.rows || [], false));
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

  const onHide = () => { if (document.visibilityState === 'hidden') keep(); };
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
    here: moved,
    stop() {
      stopped = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onHide);
    },
    peers: () => [...peers.values()],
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
