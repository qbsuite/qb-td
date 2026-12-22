// worker.js — qb-td backend (Cloudflare Worker + D1 + R2). Deploy/setup:
// ../README.md.
//
// No accounts anywhere. Three access levels, three route families, all
// keyed by unguessable link secrets:
//   /a/*    — the TO's admin API. The admin_secret minted at tournament
//             creation is the only credential; it works for a week of
//             setup, and 72h once the TD starts the tournament (closesAt).
//             Creation itself (POST /api/tournaments) is open,
//             rate-limited per IP.
//   /b/*    — the moderator bucket API. The bucket secret in the URL is
//             the credential. Grants upload + packet download for that
//             one room only, once the tournament has started.
//   /pub/*  — the public stats API. No auth, but only serves tournaments
//             the TO has published: match qbj + roster blobs, never admin
//             metadata, never secrets. Packet text only through the
//             buzzpoints routes the TO switches on: qpacket for rounds
//             all rooms have finished, qtiebreakers once links close.
// Question sets add three more on the same idiom (see "question sets"):
//   /s/*      — a set editor's API; the set link lives two years (SET_TTL).
//   /i/*      — a mirror invite: the editor mints one per mirror, and the
//               TD who starts it gets an ordinary /a/ tournament whose
//               rounds are the set's packets.
//   /pubset/* — the public set page, gated by the set's own publish flag.
//
// Storage: metadata in D1 (schema.sql), blobs in R2 under t/<tid>/...
// (a set's under s/<sid>/...).
// R2 is read only through the Worker, so the publish gate is enforced in
// one place; the public copies on GitHub and qb-td-live are files the
// cron publishes from it ("public snapshots on GitHub", "public state on
// qb-td-live"). Question-text blobs are encrypted at rest under a
// per-tournament key that only the link secrets can unwrap, and the
// secrets themselves are stored hashed — see "question text encryption".

// A tournament runs on two clocks. Setup: from creation the admin link
// works for SETUP_TTL, long enough to build rooms, packets, roster and
// schedule ahead of the day — but room links serve nothing yet, so no
// packet can leave days early. Start: the TD presses Start, and from then
// every link, the admin link and every room's alike, closes RUN_TTL later,
// whatever the setup clock had left, earlier or later (closesAt). Links
// dying is question security: a leaked link stops working soon after the
// tournament, a forgotten one can't be phished later. Published stats
// stay up — the publish flag, not the admin link, gates /pub.
// tournaments.closes_at, when set, replaces both clocks: the operator's
// way to reopen a finished tournament's links for a few more days (README
// "Reopening a tournament"). Nothing in the Worker writes it.

// Per-bracket rounds: the same rules the pages apply (app/engine/brackets.js)
import { qbjTextWithRound } from '../app/engine/modaqfile.js';
import { withRound } from '../app/engine/qbj.js';
import { packetHalf } from '../app/engine/deciderphases.js';
import { rosterNamesFromText } from '../app/engine/games.js';
import { signToken, PLAYER_TOKEN_MS, regionOf, signLiveToken, liveRoomName } from '../buzzer/token.js';
import { storedFileText, rosterExportBody, publicQbjName, publicQbjText } from '../app/engine/exportfile.js';
import { bracketModel, bracketRounds, roomRound, roomBracket, roomIndexOf, followRoomRename, autoAdvance,
  advanceAll, advanceBracket, bracketInfo } from '../app/engine/brackets.js';

const SETUP_TTL = 7 * 24 * 3600 * 1000;
const RUN_TTL = 72 * 3600 * 1000;
// The latest any tournament can still be open: started at the last
// moment of setup. Queries for "tournaments that might be open" use it.
const MAX_LIFE = SETUP_TTL + RUN_TTL;
function closesAt(t) {
  if (t.closes_at) return t.closes_at;
  return t.started ? t.started + RUN_TTL : t.created + SETUP_TTL;
}
// closesAt in SQL, for the tournaments row aliased `p` ('t.') or unaliased.
const closesSql = (p = '') =>
  `COALESCE(${p}closes_at, CASE WHEN ${p}started IS NULL THEN ${p}created + ${SETUP_TTL} ELSE ${p}started + ${RUN_TTL} END)`;
// Live state may be re-served briefly to anything that caches it. The
// public page deliberately revalidates past this (pubview.js) so its
// refresh button can't no-op; the value is here for other /pub consumers
// and for a future CDN in front of the Worker.
const PUB_CACHE_LIVE = 60;               // seconds
const PUB_CACHE_FINAL = 7 * 24 * 3600;   // results can no longer move
// Tournament creation is open; these are griefing backstops.
const CREATE_PER_IP_DAY = 20;
const CREATE_GLOBAL_DAY = 300;
const BUCKET_LIST_LIMIT = 20;            // recent uploads shown to the mod
const MAX_UPLOAD = 8 * 1024 * 1024;      // moderator file cap
const MAX_PACKET = 16 * 1024 * 1024;     // packet cap
const MAX_BUNDLE = 32 * 1024 * 1024;     // rebuild request body cap
const MAX_REBUILD = 200;                 // games per rebuild request (each is its own blob)
const MAX_ROUNDS_PER_FETCH = 100;        // round shards one /pub/:slug/rounds may ask for
const MAX_SCHEDULE = 256 * 1024;         // schedule blob cap
const MAX_BUCKETS = 60;
// Sized for one shared bucket carrying a whole tournament (several mods on
// one link, ~2 files per game, re-exports adding rows).
const MAX_FILES_PER_BUCKET = 600;
const MAX_NAME = 120;
const MAX_TB_BLOB = 8 * 1024 * 1024;     // tiebreaker pool blob cap
const MAX_TB_USES = 500;                 // usage log cap (griefing backstop)
const MAX_PROTESTS = 50;                 // protests kept per uploaded game
const MAX_PROTEST_TEXT = 500;            // reason / given-answer text cap
const MAX_LIVE_GAMES = 50;               // games with live protests per room
const MAX_RULINGS = 500;                 // TD rulings per tournament
const MAX_RULING_NOTE = 300;
const MAX_RULINGS_JSON = 64 * 1024;
// A set is mirrored for a season, not played in a day: its editor link
// lives two years. What it guards is the packets and the power to mint
// mirrors; every mirror it starts still runs on the 72h clocks above.
const SET_TTL = 2 * 365 * 24 * 3600 * 1000; // a set link lasts two years
const SET_CREATE_PER_IP_DAY = 5;
const SET_CREATE_GLOBAL_DAY = 50;
const MAX_SET_MIRRORS = 200;
// Mirrors started from invites, per day. Their own budget: an editor's
// invites must not be able to spend the open-creation quota above (and
// lock every TD out), nor be a way around it.
const START_PER_IP_DAY = 20;
const START_GLOBAL_DAY = 300;
// A claimed invite whose tournament never got linked (the Worker died
// between the two) becomes startable again after this long.
const INVITE_CLAIM_TTL = 5 * 60 * 1000;
const MAX_SET_PACKETS = 400;             // packet versions per set, retired ones included

/* ---------- responses ---------- */
function corsHeaders(env) {
  return {
    'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN,
    'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Vary': 'Origin',
  };
}
function json(env, data, status = 200, cacheSeconds = 0) {
  const headers = { 'Content-Type': 'application/json', ...corsHeaders(env) };
  if (cacheSeconds) headers['Cache-Control'] = 'public, max-age=' + cacheSeconds;
  return new Response(JSON.stringify(data), { status, headers });
}
function err(env, status, message) { return json(env, { error: message }, status); }

function blobResponse(env, r2obj, filename, cacheSeconds = 0) {
  const headers = new Headers(corsHeaders(env));
  headers.set('Content-Type', r2obj.httpMetadata?.contentType || 'application/octet-stream');
  if (filename) {
    headers.set('Content-Disposition', attachmentHeader(filename));
  }
  // slow-moving public blobs let the browser self-serve on refresh spam
  if (cacheSeconds) headers.set('Cache-Control', 'public, max-age=' + cacheSeconds);
  return new Response(r2obj.body, { status: 200, headers });
}

/* ---------- misc helpers ---------- */
function randToken(len = 20) {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789'; // no 0/O/1/l/i
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  let s = '';
  for (const b of bytes) s += alphabet[b % alphabet.length];
  return s;
}
// A packet's name as the TD's file is called ("Packet 1 + 2.docx"): only a
// path and control characters go, and a very long name keeps its head and
// extension. It is what readers, MODAQ's game file and the exports show;
// the R2 key still uses cleanFilename.
function packetName(raw) {
  const base = String(raw || '').split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f]/g, '').trim() || 'packet';
  if (base.length <= 200) return base;
  const ext = (/\.[A-Za-z0-9]{1,8}$/.exec(base) || [''])[0];
  return base.slice(0, 200 - ext.length) + ext;
}

// Content-Disposition for a download: a plain-ASCII filename for old
// clients and the exact name (RFC 6266 filename*) for the rest, so a "+",
// an accent or a quote in a name reaches the TD's disk as it was.
function attachmentHeader(name) {
  const n = String(name || 'file');
  const ascii = n.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const exact = encodeURIComponent(n).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return `attachment; filename="${ascii}"; filename*=UTF-8''${exact}`;
}

function cleanFilename(name) {
  const base = String(name || 'file').split(/[\\/]/).pop().replace(/[^\w.\- ()\[\]]/g, '_');
  if (base.length <= 100) return base || 'file';
  // Long names keep their head, tail, and extension: kind detection and the
  // .qbtd.json rename key off the suffix (".qbj", "_Game.json", ".qbtd.json").
  const ext = (/(?:\.[A-Za-z0-9]{1,8}){1,2}$/.exec(base) || [''])[0];
  const stem = base.slice(0, base.length - ext.length);
  const keep = 100 - ext.length;
  const head = Math.ceil(keep / 2);
  return stem.slice(0, head) + stem.slice(stem.length - (keep - head)) + ext;
}
function cleanName(s) {
  return String(s || '').trim().slice(0, MAX_NAME);
}

/* ---------- question text encryption ----------
   Question-text blobs (packets, the tiebreaker pool, moderator game
   uploads) are encrypted at rest with a random per-tournament content
   key, and that key is stored only WRAPPED under keys derived from the
   link secrets — which are themselves stored only as SHA-256 hashes. So
   neither R2 nor D1 at rest can produce question text: every request
   that legitimately needs plaintext carries a secret in its URL (or the
   buzzpoints derived key in its Authorization header), and the Worker
   unwraps the content key per request, in memory only.

   What this is and is not: it makes question text unreadable to anyone
   browsing the bucket or database (operator included), and once a
   tournament's links expire the text is cryptographically gone even
   though the blobs remain. It does NOT defend against a malicious
   operator modifying the running Worker to capture secrets in flight —
   nothing can, since the Worker must produce plaintext for moderators.

   Mechanics: tournaments carry admin_wrap (content key wrapped under
   the admin secret) and buzz_wrap (wrapped under the buzzpoints derived
   key, written when the TO sets a password — the dashboard sends the
   derived token once, purely for wrapping); each bucket carries wrap
   (wrapped under its own secret). Credential columns hold SHA-256 of
   the secret on new rows (64 hex chars; real secrets are 10-40 chars,
   so lookups check both forms and the two can never collide). Encrypted
   R2 objects are AES-256-GCM (iv || ciphertext) marked with
   customMetadata {enc: '1', ct: <original content type>}; blobs without
   the marker are legacy plaintext and serve as before. Rows without
   admin_wrap are legacy throughout — the 48h TTL ages them out of every
   write path within two days of the migration (migrate-crypt.sql).

   Public blobs (the per-game copies and the round shards built from
   them, schedule, catmap, roster) stay plaintext by design: they are
   text-free and the whole point is serving them without credentials.
   The cron holds no secrets and needs none.

   Question sets use the same scheme one level up: a set has its own
   content key (wrapped under the editor's link, each mirror invite, and
   the set's buzzpoints key), and its packets are encrypted under that. A
   mirror's rounds rows point at those blobs rather than copying them, so
   the mirror carries the set's key encrypted under its own content key
   (tournaments.set_key_enc) — every credential that opens the mirror's
   key opens the set's through it (blobKey below). The cost, stated
   plainly: a mirror's packets stop being "cryptographically gone" when
   its own links expire; they go when the set's link does. */

const enc8 = (s) => new TextEncoder().encode(s);
const b64ToBytes = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

// What credential columns store for new rows. Domain-separated so the
// stored value can't double as anything else derived from the secret.
function secretHash(secret) {
  return sha256Hex('qbtd-cred:' + secret);
}

// AES-GCM key-encryption key for one role ('admin' | 'bucket' | 'buzz')
// of one secret. HKDF, not PBKDF2: link secrets are ~99-bit random
// values, so stretching would cost CPU and buy nothing.
async function deriveKek(secret, role) {
  const ikm = await crypto.subtle.importKey('raw', enc8(secret), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: enc8('qb-td-wrap-v1'), info: enc8(role) },
    ikm, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

async function aesEncrypt(key, bytes) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv); out.set(ct, iv.length);
  return out;
}
async function aesDecrypt(key, bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return crypto.subtle.decrypt({ name: 'AES-GCM', iv: u8.subarray(0, 12) }, key, u8.subarray(12));
}

// wrap/unwrap the raw 32-byte content key under a secret-derived KEK
async function wrapKey(secret, role, rawKey) {
  return b64bytes(await aesEncrypt(await deriveKek(secret, role), rawKey));
}
async function unwrapKey(secret, role, wrapped) {
  return new Uint8Array(await aesDecrypt(await deriveKek(secret, role), b64ToBytes(wrapped)));
}

function contentKey(rawKey) {
  return crypto.subtle.importKey('raw', rawKey, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

// A short string encrypted under the content key, for D1 columns that
// must be readable back through a link but not from the database alone
// (buckets.secret_enc: the room secret, which the TO's dashboard renders
// as the room's links — its credential column holds only the hash).
async function encField(rawKey, text) {
  return b64bytes(await aesEncrypt(await contentKey(rawKey), enc8(text)));
}
async function decField(rawKey, b64) {
  return new TextDecoder().decode(await aesDecrypt(await contentKey(rawKey), b64ToBytes(b64)));
}

function blobEnc(r2obj) {
  return (r2obj.customMetadata || {}).enc === '1';
}

// R2 put that encrypts when the tournament has a content key. `opts`
// may carry onlyIf (conditional writes keep working — the etag guards
// the ciphertext exactly as it would the plaintext), customMetadata, and
// gzip: compress before encrypting (gz: '1'; readBlob undoes it). Only an
// encrypted blob is compressed — a plain one is streamed as stored
// (blobResponse). A room's upload is ~140 KB of JSON carrying its packet
// twice and stores at about a quarter of that (measured 11/1/2026).
async function putBlob(env, key, body, contentType, rawKey, opts = {}) {
  if (!rawKey) {
    return env.DATA.put(key, body, {
      httpMetadata: { contentType },
      customMetadata: opts.customMetadata,
      onlyIf: opts.onlyIf,
    });
  }
  let bytes = typeof body === 'string' ? enc8(body) : new Uint8Array(body);
  if (opts.gzip) bytes = new Uint8Array(await streamBytes(bytes, new CompressionStream('gzip')));
  return env.DATA.put(key, await aesEncrypt(await contentKey(rawKey), bytes), {
    httpMetadata: { contentType: 'application/octet-stream' },
    customMetadata: { ...(opts.customMetadata || {}), enc: '1', ct: contentType, ...(opts.gzip ? { gz: '1' } : {}) },
    onlyIf: opts.onlyIf,
  });
}
const streamBytes = (bytes, through) => new Response(new Blob([bytes]).stream().pipeThrough(through)).arrayBuffer();

// The blob's plaintext bytes, whichever way it is stored. An encrypted
// blob with no key available is a caller bug (the routes that reach one
// always hold a secret); GCM auth failure on a wrong key throws.
async function readBlob(r2obj, rawKey) {
  const buf = await r2obj.arrayBuffer();
  if (!blobEnc(r2obj)) return buf;
  const plain = await aesDecrypt(await contentKey(rawKey), buf);
  return (r2obj.customMetadata || {}).gz === '1' ? streamBytes(plain, new DecompressionStream('gzip')) : plain;
}

// The key that opens one blob for one credential holder — a tournament
// or bucket row carrying ckey (and, on a set's mirror, set_key_enc). A
// set's blobs live under s/ and open with the set's key, recovered
// through the holder's own; everything else is the holder's own. Cached
// on the holder, so a request pays for the unwrap once.
async function blobKey(holder, r2key) {
  if (!String(r2key).startsWith('s/')) return holder.ckey || null;
  if (holder.skey === undefined) {
    holder.skey = holder.ckey && holder.set_key_enc
      ? b64ToBytes(await decField(holder.ckey, holder.set_key_enc)) : null;
  }
  return holder.skey;
}

// blobResponse for maybe-encrypted objects.
async function blobResponseDec(env, r2obj, rawKey, filename, cacheSeconds = 0) {
  if (!blobEnc(r2obj)) return blobResponse(env, r2obj, filename, cacheSeconds);
  const buf = await readBlob(r2obj, rawKey);
  const headers = new Headers(corsHeaders(env));
  headers.set('Content-Type', (r2obj.customMetadata || {}).ct || 'application/octet-stream');
  if (filename) {
    headers.set('Content-Disposition', attachmentHeader(filename));
  }
  if (cacheSeconds) headers.set('Cache-Control', 'public, max-age=' + cacheSeconds);
  return new Response(buf, { status: 200, headers });
}

// The reader uploads ONE `.qbtd.json` per game: {qbj: <match>, game:
// <MODAQ state>, tb?: {used: [ids]}}. The game half holds the full packet
// text, so only the extracted qbj half may ever reach a public blob or
// route. `teams` (the two team names) and `root` (for the tb
// field) ride along for the tiebreaker usage log.
function extractMatch(text) {
  let root;
  try { root = JSON.parse(text); } catch (e) { return { error: 'not valid JSON' }; }
  let obj = root;
  if (obj && obj.qbj && typeof obj.qbj === 'object') obj = obj.qbj;
  let match = obj;
  if (match && Array.isArray(match.objects)) {
    match = match.objects.find((o) => o && (o.match_teams || o.matchTeams)) || match;
  }
  const teams = match && (match.match_teams || match.matchTeams);
  if (!Array.isArray(teams) || teams.length !== 2) {
    return { error: 'no match with exactly two match_teams' };
  }
  const names = teams.map((mt) => {
    const t = mt && mt.team;
    return typeof t === 'string' ? t : (t && typeof t.name === 'string' ? t.name : '');
  });
  // qbj: what the game's public blob stores (an {objects} wrapper is
  // kept as-is — the engine unwraps it — but a combined file
  // contributes only .qbj).
  return { error: null, qbj: obj, root, teams: names, match };
}

/* ---------- protests ----------
   MODAQ logs a protest in its game state and repeats it as free text in
   the match's `notes`. The reader page turns the game state into a
   structured list at upload (app/js/protests.js protestReport — swing
   included, computed the way MODAQ does) and sends it as the .qbtd.json's
   `protests`; the Worker keeps it on the file row as `summary`, with the
   teams and final score, so the hub's Protests drawer needs no blob
   reads. A bare .qbj (one the TD adds, produced elsewhere) has only
   the notes, so those are parsed instead — no swing, since the buzz
   position isn't in the note. Summaries ride only on the admin route;
   public copies carry neither notes nor summaries. */

// A team's final score from its match_team (MODAQ writes no total).
function teamScore(mt) {
  let pts = 0;
  for (const mp of (mt && (mt.match_players || mt.matchPlayers)) || []) {
    for (const ac of (mp && (mp.answer_counts || mp.answerCounts)) || []) {
      const v = ac && ac.answer ? Number(ac.answer.value) : NaN;
      const n = ac ? Number(ac.number) : NaN;
      if (Number.isFinite(v) && Number.isFinite(n)) pts += v * n;
    }
  }
  pts += Number((mt && (mt.bonus_points ?? mt.bonusPoints)) || 0);
  pts += Number((mt && (mt.bonus_bounceback_points ?? mt.bonusBouncebackPoints)) || 0);
  return pts;
}

// MODAQ's two note templates (qbj/QBJ.js): "Tossup protest on tossup #N.
// Team "X" protested because of this reason: "R"." and "Bonus protest on
// bonus #N. Team "X" protested part P because of this reason: "R"."
function protestsFromNotes(notes) {
  if (typeof notes !== 'string' || !notes) return [];
  const out = [];
  const tu = /Tossup protest on tossup #(\d+)\. Team "(.*?)" protested because of this reason: "([\s\S]*?)"\.(?=\n|$)/g;
  const bo = /Bonus protest on bonus #(\d+)\. Team "(.*?)" protested part (\d+) because of this reason: "([\s\S]*?)"\.(?=\n|$)/g;
  let m;
  while ((m = tu.exec(notes))) {
    out.push({ kind: 'tu', q: Number(m[1]), team: m[2], given: '', reason: m[3] });
  }
  while ((m = bo.exec(notes))) {
    out.push({ kind: 'b', q: Number(m[1]), part: Number(m[3]), team: m[2], given: '', reason: m[4] });
  }
  return out.sort((x, y) => x.q - y.q);
}

// The reader's report, bounded. Shape: app/js/protests.js protestReport.
function cleanProtests(list) {
  if (!Array.isArray(list)) return null;
  const text = (s) => String(s ?? '').slice(0, MAX_PROTEST_TEXT);
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const out = [];
  for (const p of list.slice(0, MAX_PROTESTS)) {
    if (!p || typeof p !== 'object') continue;
    const kind = p.kind === 'b' ? 'b' : p.kind === 'tu' ? 'tu' : null;
    const q = Number(p.q);
    if (!kind || !Number.isInteger(q) || q < 1 || q > 999) continue;
    const detail = {};
    for (const k of ['tu', 'neg', 'bonus', 'oppTu', 'oppBonus', 'part']) {
      if (p.detail && p.detail[k] !== undefined) detail[k] = num(p.detail[k]);
    }
    out.push({
      kind, q,
      ...(kind === 'b' ? { part: Math.max(1, Math.min(99, Number(p.part) || 1)) } : {}),
      team: text(p.team), given: text(p.given), reason: text(p.reason),
      ...(kind === 'tu' && Number.isInteger(p.word) ? { word: p.word } : {}),
      to: text(p.to), from: text(p.from), gain: num(p.gain), loss: num(p.loss), detail,
    });
  }
  return out;
}

// A reader upload's progress: the furthest question the moderator reached
// and the format's regulation count ({at, of}), or null. A game short of
// its last regulation question is unfinished: listed and counted in the
// stats, but no room's round is done on it (doneRounds, UNFINISHED_SQL).
function cleanProgress(p) {
  if (!p || typeof p !== 'object') return null;
  const at = Number(p.at);
  const of = Number(p.of);
  return Number.isInteger(at) && Number.isInteger(of) && at >= 1 && of >= 1 && at <= 999 && of <= 999 ? { at, of } : null;
}

// files.summary for a valid match upload: JSON text or null.
function matchSummary(match, reported, progress = null) {
  if (!match) return null;
  const teams = (match.match_teams || match.matchTeams || []).map((mt) => {
    const t = mt && mt.team;
    return typeof t === 'string' ? t : (t && typeof t.name === 'string' ? t.name : '');
  });
  const score = (match.match_teams || match.matchTeams || []).map(teamScore);
  const protests = cleanProtests(reported) || protestsFromNotes(match.notes);
  const prog = cleanProgress(progress);
  const extra = prog ? { progress: prog } : {};
  const json = JSON.stringify({ teams, score, protests, ...extra });
  return json.length > 64 * 1024 ? JSON.stringify({ teams, score, protests: [], ...extra }) : json;
}

// Whole-map write (POST /a/:secret with `rulings`): {key: {r, note, at}},
// keyed by the hub (round + question + team pair). Returns {error} or {json}.
function cleanRulings(map) {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return { error: 'bad rulings' };
  const keys = Object.keys(map);
  if (keys.length > MAX_RULINGS) return { error: `too many rulings (${MAX_RULINGS} max)` };
  const out = {};
  for (const k of keys) {
    const v = map[k];
    if (!v || typeof v !== 'object' || k.length > 400) return { error: 'bad ruling' };
    const r = ['open', 'upheld', 'denied', 'withdrawn'].includes(v.r) ? v.r : null;
    if (!r) return { error: 'bad ruling' };
    const note = String(v.note ?? '').trim().slice(0, MAX_RULING_NOTE);
    if (r === 'open' && !note) continue; // an open protest with nothing to say has no entry
    out[k] = { r, note, at: Number.isInteger(v.at) ? v.at : Date.now() };
  }
  const json = JSON.stringify(out);
  if (json.length > MAX_RULINGS_JSON) return { error: 'rulings too large' };
  return { error: null, json };
}

/* A stale tab's save onto what is stored now (updateGuarded). A key is
   this tab's change when its JSON differs between the copy the tab read
   and the object it sends (a key it dropped counts); that key takes the
   tab's value, or goes. Every other key keeps what is stored. */
const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const ownValue = (o, k) => (hasOwn(o, k) ? o[k] : undefined);
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);
// keys as JSON.parse makes them: own data keys, "__proto__" included
function putOwn(o, k, v) {
  Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });
}
function applyChanges(stored, mine, keys) {
  const out = { ...stored };
  for (const k of keys) {
    if (hasOwn(mine, k)) putOwn(out, k, mine[k]);
    else delete out[k];
  }
  return out;
}
// The game format is the preset and the overrides from it, together.
const FORMAT_KEYS = ['gameFormat', 'formatOverrides'];

/**
 * Settings. baseText: the settings text the tab's copy was read as; mine:
 * the object it saves; storedText: the column now; touched: keys the tab
 * sets or clears whatever its copy held (Reset to preset, statsSeen), so
 * they apply even when its copy already agreed. Whole values, except:
 * gameFormat and formatOverrides move together when either changes, and
 * buzz merges key by key unless the tab changes its password (buzz.hash,
 * or wholeBuzz: the request carries buzz_token), which takes the tab's
 * whole buzz so the hash and buzz_wrap stay a pair.
 * Returns {settings, changed} or {error}.
 */
export function mergeSettings(baseText, mine, storedText, touched = [], wholeBuzz = false) {
  let base;
  try { base = JSON.parse(baseText); } catch (e) { return { error: 'bad settings' }; }
  if (!isPlainObject(base) || !isPlainObject(mine)) return { error: 'bad settings' };
  const changed = [...new Set([...Object.keys(base), ...Object.keys(mine), ...touched])]
    .filter((k) => touched.includes(k) || !sameJson(ownValue(base, k), ownValue(mine, k)));
  if (FORMAT_KEYS.some((k) => changed.includes(k))) {
    for (const k of FORMAT_KEYS) if (!changed.includes(k)) changed.push(k);
  }
  let stored = null;
  try { stored = JSON.parse(storedText); } catch (e) { /* unreadable: the tab's whole copy */ }
  if (!isPlainObject(stored)) return { settings: mine, changed };
  const keyed = changed.includes('buzz') && !wholeBuzz && !touched.includes('buzz')
    && isPlainObject(ownValue(base, 'buzz')) && isPlainObject(ownValue(mine, 'buzz')) && isPlainObject(ownValue(stored, 'buzz'))
    && sameJson(base.buzz.hash, mine.buzz.hash);
  const out = applyChanges(stored, mine, keyed ? changed.filter((k) => k !== 'buzz') : changed);
  if (keyed) {
    const buzzKeys = [...new Set([...Object.keys(base.buzz), ...Object.keys(mine.buzz)])]
      .filter((k) => !sameJson(ownValue(base.buzz, k), ownValue(mine.buzz, k)));
    putOwn(out, 'buzz', applyChanges(stored.buzz, mine.buzz, buzzKeys));
  }
  return { settings: out, changed };
}

/**
 * Rulings. prev: each ruling the tab changes, as its copy had it (null:
 * none); mine: the whole map it saves; storedText: the column now. The
 * tab's copy is mine with those put back: when that is what is stored,
 * mine is the result, as a save without prev stores it. Otherwise only
 * the rulings it changed go onto the stored map, each whole. Returns the
 * map for cleanRulings.
 */
export function mergeRulings(prev, mine, storedText) {
  if (!isPlainObject(mine)) return mine;
  const changed = rulingChanges(prev, mine);
  const was = { ...mine };
  for (const k of changed) {
    if (prev[k] === null || prev[k] === undefined) delete was[k];
    else putOwn(was, k, prev[k]);
  }
  if (JSON.stringify(was) === storedText) return mine;
  let stored = null;
  try { stored = JSON.parse(storedText); } catch (e) { /* unreadable: the tab's whole map */ }
  if (!isPlainObject(stored)) return mine;
  return applyChanges(stored, mine, changed);
}
const rulingChanges = (prev, mine) => Object.keys(prev)
  .filter((k) => !sameJson(prev[k] ?? null, hasOwn(mine, k) ? mine[k] : null));

/**
 * mergeRulings' first question, told from the texts alone, which costs a
 * save of a large map next to nothing: the cleaned map the tab sends
 * (mineJson, cleanRulings) is the stored text with the one ruling it
 * changed put in, new at the end or changed in its place. Then the tab's
 * copy is what is stored and mineJson is the result. False when the texts
 * say otherwise or can't say (no change, a ruling dropped, several):
 * mergeRulings then compares the whole copy.
 */
export function rulingsCurrent(prev, mine, mineJson, storedText) {
  if (!isPlainObject(mine)) return false;
  const changed = rulingChanges(prev, mine);
  const k = changed[0];
  if (changed.length !== 1 || !hasOwn(mine, k)) return false;
  const seg = (v, clean) => {
    const one = {};
    putOwn(one, k, v);
    return ((clean ? cleanRulings(one).json : JSON.stringify(one)) || '{}').slice(1, -1);
  };
  const now = seg(mine[k], true);
  if (!now) return false;
  // compared in slices, which copy neither text
  if (prev[k] === null || prev[k] === undefined) {
    const n = storedText.length - 1;
    return storedText === '{}' ? mineJson === '{' + now + '}'
      : mineJson.slice(n) === ',' + now + '}' && mineJson.slice(0, n) === storedText.slice(0, n);
  }
  // `"k":{` unescaped is only ever ruling k's own place in the text
  const i = mineJson.indexOf(now);
  const was = seg(prev[k], false);
  return i > 0 && storedText.slice(i, i + was.length) === was
    && storedText.slice(0, i) === mineJson.slice(0, i)
    && storedText.slice(i + was.length) === mineJson.slice(i + now.length);
}

// MODAQ writes protest reasons — moderator free text that routinely
// quotes answers — verbatim into the match's `notes`. Nothing public
// renders notes, so every public copy of a qbj (the per-game blob, the
// round shards built from it, and /pub qbj downloads) drops the field;
// the TO's admin downloads keep it for the .yft. Mutates and returns its
// argument.
function stripMatchNotes(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  delete obj.notes;
  if (Array.isArray(obj.objects)) {
    for (const o of obj.objects) {
      if (o && typeof o === 'object') delete o.notes;
    }
  }
  return obj;
}

/* ---------- public game blobs and per-round shards ----------
   The public copy of a game is its own object, t/<tid>/pub/<fileId>.json,
   written once by the upload that produced it. Nothing is shared, so the
   36 rooms of a big tournament never contend, and a moderator's upload
   costs one small write however deep into the day it lands.

   What the stats page reads is derived from those: one shard per round
   (t/<tid>/round/<n>.json) plus a manifest of their stamps
   (t/<tid>/rounds.json). The cron is their only writer — materialize()
   below — so there is no concurrent-writer problem to lose a game to.
   A shard is rebuilt, never mutated: D1's file rows say which games are
   in the round and the per-game blobs hold their contents, so the only
   way to drift is a missing blob, which the rebuild reports and retries
   rather than silently baking in.

   Finished rounds never change again, which is the other half of the
   point: a viewer refreshing late in the day refetches the one round
   that moved instead of every game of the tournament.

   The cost is freshness. A game reaches the public page on the next tick
   (~a minute) rather than the instant it lands — the lag snapshot
   viewers already had, now shared by everyone. */

// Legacy games seeded from the pre-shard bundle per tick (see
// materialize): bounds the work when a tournament that was mid-flight at
// deploy time first materializes.
const PUB_BACKFILL_PER_TICK = 200;

const pubGameKey = (tid, fileId) => `t/${tid}/pub/${fileId}.json`;
const roundBlobKey = (tid, n) => `t/${tid}/round/${n}.json`;
const manifestKey = (tid) => `t/${tid}/rounds.json`;
// Written by whatever rewrites games' public copies in place (the TO's
// rebuild, putBundle; a room move or rename), consumed by the next
// materialize: "rebuild every shard, whether or not its stamp moved".
// A separate object rather than a flag inside the manifest so that
// setting it is a bare put — no read-modify-write to race the cron on.
const rebuildKey = (tid) => `t/${tid}/rebuild.json`;

// A stats stamp: newest file id + how many. Used per round (the client
// refetches a round when its stamp moves) and, folded together, for the
// tournament-wide `version` that predates the shards.
function statsVersion(rows) {
  return (rows.length ? rows[rows.length - 1].id : 0) + ':' + rows.length;
}

// A shard's stamp is statsVersion's id:count, plus, once a forced rebuild
// has changed what the round's games say under the same ids (a room move,
// the TO's rebuild), that rebuild's generation: id:count:gen. D1 knows
// only the ids, so only that part is compared with it; the whole stamp is
// what the GitHub publisher and the viewers' caches see move.
function splitStamp(v) {
  const [id, n, gen] = String(v ?? '').split(':');
  return { ids: id + ':' + n, gen: gen ? ':' + gen : '' };
}

// Uploads with no public copy that a newer one replaced: same room, round
// and file name, a higher id, and that one's copy there. A room that resent
// a game can leave the first like this: the reader's upload gives up after
// UPLOAD_WAIT_MS and says to send it again, and a request that drops
// between its files row and its public copy (bucketUpload) stops there.
// The public page counts only the newest anyway (stats.js dedupeMatches),
// so the public state leaves these out of its file list (pubStateBody),
// rather than have the page say a game is "just in" forever. A game with
// no newer copy stays listed: that is a real gap.
export function replacedMissing(rows, missing) {
  const key = (f) => JSON.stringify([f.bucket_id, f.round, f.filename]);
  const newest = new Map();
  for (const f of rows) if (!missing.has(f.id) && !(newest.get(key(f)) > f.id)) newest.set(key(f), f.id);
  return rows.filter((f) => missing.has(f.id) && newest.get(key(f)) > f.id).map((f) => f.id);
}

function manifestVersion(manifest) {
  let lastId = 0;
  let count = 0;
  for (const v of Object.values(manifest.rounds)) {
    const [id, n] = String(v).split(':').map(Number);
    if (id > lastId) lastId = id;
    count += n || 0;
  }
  return lastId + ':' + count;
}

async function putPubGame(env, tid, entry) {
  await env.DATA.put(pubGameKey(tid, entry.id), JSON.stringify(entry), {
    httpMetadata: { contentType: 'application/json' },
  });
}

async function readManifest(env, tid) {
  const obj = await env.DATA.get(manifestKey(tid));
  const m = obj ? await obj.json().catch(() => null) : null;
  return m && m.rounds && typeof m.rounds === 'object' ? m : { rounds: {} };
}

// The pre-shard whole-tournament bundle, as {fileId -> entry}. Only read
// when a round is missing per-game blobs: tournaments that were already
// running when this layout shipped have their games only in here, and
// this is what moves them across.
async function readLegacyBundle(env, tid) {
  const obj = await env.DATA.get(`t/${tid}/combined.json`);
  const bundle = obj ? await obj.json().catch(() => null) : null;
  if (!bundle || !Array.isArray(bundle.entries)) return null;
  return new Map(bundle.entries
    .filter((e) => e && typeof e.id === 'number')
    .map((e) => [e.id, e]));
}

/**
 * Rebuild every round shard whose stamp no longer matches D1, and the
 * manifest over them. Cron-only: one writer, no locking.
 *
 * A shard is stamped with what it actually contains, not with what D1
 * says it should — so a rebuild that came up short (a blob not written
 * yet, a backfill that ran out of budget) stamps differently from the
 * round's D1 stamp and is retried on the next tick until it converges.
 *
 * @returns {manifest, changed: [round], removed: [round]}
 */
async function materialize(env, t) {
  const tid = t.id;
  // bucket_id and filename ride along for the public state, which the
  // same tick builds from these rows (putPubState) instead of re-querying
  const { results: rows } = await env.DB.prepare(
    `SELECT id, bucket_id, round, filename, ${UNFINISHED_SQL} AS unfinished FROM files WHERE tournament_id = ?1 AND kind IN ('qbj', 'combined') AND error IS NULL ORDER BY round, id`
  ).bind(tid).all();

  const byRound = new Map();
  for (const f of rows) {
    if (!byRound.has(f.round)) byRound.set(f.round, []);
    byRound.get(f.round).push(f);
  }

  const prev = await readManifest(env, tid);
  // A pending TO rebuild re-posted the games' public copies under their
  // existing ids, so the D1 stamps did not move: rebuild every round
  // regardless. The marker is cleared BEFORE the blobs are read, so a
  // rebuild request landing mid-tick either has its blobs read here or
  // leaves a fresh marker for the next tick — never neither.
  const forced = Boolean(await env.DATA.head(rebuildKey(tid)));
  if (forced) await env.DATA.delete(rebuildKey(tid));
  const manifest = { rounds: {}, at: Date.now() };
  // this rebuild's generation (splitStamp), for the rounds it changes
  const gen = forced ? ':' + manifest.at.toString(36) : '';
  const changed = [];
  const removed = [];
  const missing = new Set(); // rows whose public copy this tick couldn't find
  let legacy;             // undefined = not looked for yet, null = none
  let backfill = PUB_BACKFILL_PER_TICK;

  // A forced tick that fails partway puts the marker back: shards it has
  // already written carry its generation, which the manifest left in
  // place doesn't, and only another forced tick brings the two together.
  try {
    for (const [n, fs] of [...byRound].sort((a, b) => a[0] - b[0])) {
      const want = statsVersion(fs);
      const was = prev.rounds[n];
      const same = was !== undefined && splitStamp(was).ids === want;
      if (!forced && same) { manifest.rounds[n] = was; continue; }

      // Each game's public copy is compact JSON (putPubGame) keyed by its
      // file id, so the shard is those texts joined: no parse of every game
      // and re-stringify of the round, which was most of a busy tick's CPU
      // (bench_routes.mjs: ~4-5ms a tournament on 13KB games, against the
      // Free plan's 10ms per cron invocation). A blob that isn't a JSON
      // object is left out like a missing one.
      const entries = new Array(fs.length).fill(null);
      await Promise.all(fs.map(async (f, i) => {
        const obj = await env.DATA.get(pubGameKey(tid, f.id));
        if (!obj) return;
        const text = (await obj.text()).trim();
        if (text.startsWith('{') && text.endsWith('}')) entries[i] = text;
      }));

      const gaps = entries.map((e, i) => (e ? -1 : i)).filter((i) => i >= 0);
      if (gaps.length) {
        if (legacy === undefined) legacy = await readLegacyBundle(env, tid);
        for (const i of gaps) {
          if (backfill <= 0) break;
          const entry = legacy && legacy.get(fs[i].id);
          if (!entry) continue;
          entries[i] = JSON.stringify(entry);
          backfill -= 1;
          await putPubGame(env, tid, entry);
        }
      }

      fs.forEach((f, i) => { if (!entries[i]) missing.add(f.id); });
      const keptIds = fs.filter((f, i) => entries[i]).map((f) => f.id);
      const kept = entries.filter(Boolean);
      if (kept.length < fs.length) {
        console.log('tournament', tid, 'round', n, 'is missing',
          fs.length - kept.length, 'public game blobs; will retry next tick');
      }
      const got = (keptIds.length ? keptIds[keptIds.length - 1] : 0) + ':' + kept.length;
      const shard = (v) => '{"v":' + JSON.stringify(v) + ',"round":' + n + ',"entries":[' + kept.join(',') + ']}';
      if (forced && same && got === want) {
        // nothing the forced rebuild re-read differs from the shard already
        // out: its stamp stays, so nobody refetches the round
        const cur = await env.DATA.get(roundBlobKey(tid, n));
        if (cur && (await cur.text()) === shard(was)) { manifest.rounds[n] = was; continue; }
      }
      // A forced rebuild stamps what it wrote with its own generation. An
      // ordinary one keeps the generation the round had: games only join or
      // leave between forced rebuilds, so the ids plus that generation still
      // name one content, and a stamp a viewer holds can't come back with
      // other games behind it.
      const stamp = got + (forced ? gen : splitStamp(was).gen);
      await env.DATA.put(roundBlobKey(tid, n), shard(stamp), {
        httpMetadata: { contentType: 'application/json' },
      });
      manifest.rounds[n] = stamp;
      changed.push(n);
    }

    // A round whose shard lacks a game never matches its rows' stamp, so
    // it is re-read above whenever the tournament rebuilds: `missing`
    // covers every round.
    const dropped = replacedMissing(rows, missing);
    if (dropped.length) manifest.dropped = dropped;

    for (const n of Object.keys(prev.rounds)) {
      if (manifest.rounds[n] === undefined) {
        await env.DATA.delete(roundBlobKey(tid, n));
        removed.push(Number(n));
      }
    }
    await env.DATA.put(manifestKey(tid), JSON.stringify(manifest), {
      httpMetadata: { contentType: 'application/json' },
    });
  } catch (e) {
    if (forced) {
      await env.DATA.put(rebuildKey(tid), '{}', { httpMetadata: { contentType: 'application/json' } })
        .catch((e2) => console.log('rebuild marker:', e2.message));
    }
    throw e;
  }
  return { manifest, changed, removed, rows };
}

/* ---------- public snapshots on GitHub (optional) ----------
   Moves the audience-scaling bytes off the Worker: every blob the public
   page refetches when stamps move (round shards / schedule / cats /
   roster) is
   also published to a GitHub data repo, one atomic commit per change,
   and /pub/:slug advertises the commit SHA. The page then fetches
   raw.githubusercontent.com/<repo>/<sha>/<slug>/*.json — SHA-pinned raw
   URLs are immutable (no CDN staleness) and don't touch the Worker, so
   viewer count stops mattering to the request budget.

   The small stuff stays here on purpose. /pub/:slug is one response per
   page view — the page does not poll — so serving it from the Worker
   costs almost nothing and, unlike a branch-head raw URL (mutable,
   ~5-minute CDN cache), it is never stale: a refresh shows results as
   soon as the cron has committed them. It also keeps what must stay
   gated (buzzpoints packet text — password-checked per request, must
   never sit in a public repo), and answers every published route as the
   snapshot's fallback.

   Mechanics: mutations set tournaments.pub_dirty (markPub); a 1-minute
   cron publishes dirty published tournaments — cron serializes the
   commits, so simultaneous room uploads can't race two commits against
   each other — and retracts dirty unpublished ones (deletes the slug's
   folder from the branch head; nothing points at it once /pub/:slug
   stops advertising the sha, so this is tidiness, not correctness).
   The publisher claims (dirty=0) before it works and restores the flag
   on failure, so a mutation landing mid-publish just schedules the next
   one. pub_snapshot records what the last commit contained — the
   per-blob stamps mirror pubState's, so the client's
   refetch-on-stamp-move logic works identically either way. Only blobs
   are published, so a mutation that changes nothing a blob holds (the
   round number, the name) needs no publish at all — it reaches
   viewers through /pub/:slug on their next refresh.

   Config (all optional — with SNAPSHOT_REPO unset this whole section is
   dead code): SNAPSHOT_REPO ("owner/repo") + SNAPSHOT_BRANCH vars, and a
   GitHub credential with contents:write on that one repo — either a
   GitHub App (GITHUB_APP_ID + GITHUB_INSTALLATION_ID vars,
   GITHUB_APP_KEY secret holding the PKCS#8 private key) or a
   fine-grained PAT (GITHUB_TOKEN secret). Apply migrate-pub.sql first.
   Setup: ../README.md ("Public snapshots on GitHub"). */

// Bundles above this stay Worker-served (snapshot skips them, the page
// falls back): base64 + commit of a huge blob isn't worth the CPU, and
// tournaments that big are rare.
const PUB_MAX_SNAPSHOT = 12 * 1024 * 1024;

function snapshotsEnabled(env) {
  return Boolean(env.SNAPSHOT_REPO
    && (env.GITHUB_TOKEN || (env.GITHUB_APP_KEY && env.GITHUB_APP_ID && env.GITHUB_INSTALLATION_ID)));
}

// Flag a tournament for the next cron tick. Called from every mutation
// that changes derived public data; a cheap single UPDATE, so it's just
// awaited inline. Unconditional even with snapshots off — the tick also
// materializes the round shards the public page reads, which is why
// migrate-pub.sql is no longer optional.
// pub_dirty_at: when it started waiting. COALESCE keeps the first mark,
// so a tournament that keeps changing can't lose its place in the queue
// (tickTournaments serves the longest-waiting first).
async function markPub(env, tid) {
  await env.DB.prepare('UPDATE tournaments SET pub_dirty = 1, pub_dirty_at = COALESCE(pub_dirty_at, ?2) WHERE id = ?1')
    .bind(tid, Date.now()).run();
}
// markPub for many tournaments in one statement (a set's fan-out to its
// mirrors), so the query count doesn't grow with them. Each one's wait
// starts a millisecond after the one before it in `tids`, so the tick
// takes them in that order, as it would after one markPub per mirror.
async function markPubs(env, tids) {
  if (!tids.length) return;
  await env.DB.prepare(
    'UPDATE tournaments SET pub_dirty = 1, pub_dirty_at = COALESCE(pub_dirty_at, ?2 + j.key) ' +
    'FROM json_each(?1) AS j WHERE tournaments.id = j.value'
  ).bind(JSON.stringify([...new Set(tids)]), Date.now()).run();
}

// For a change that rewrote games' public copies in place (the round
// shards' stamps can't see it): the rebuild marker, then the mark, so the
// tick the mark wakes finds the marker. Called after the blobs are
// written, so a materialize that sees the marker sees them too.
async function forceRebuild(env, tid) {
  await env.DATA.put(rebuildKey(tid), '{}', { httpMetadata: { contentType: 'application/json' } });
  await markPub(env, tid);
}

// The Live Hub's change counter (tournaments.rev) moves by trigger on
// every D1 write it can see (migrate-rev.sql). The tiebreaker pools are
// R2 blobs no trigger watches, so their routes bump it here — only on
// success, and for a set's pool on every mirror's hub. Returns res.
async function bumpRev(env, tid, res) {
  if (res.ok) await env.DB.prepare('UPDATE tournaments SET rev = rev + 1 WHERE id = ?1').bind(tid).run();
  return res;
}
async function bumpSetRev(env, sid, res) {
  if (res.ok) {
    await env.DB.prepare(
      'UPDATE tournaments SET rev = rev + 1 WHERE id IN (SELECT tournament_id FROM set_mirrors WHERE set_id = ?1)'
    ).bind(sid).run();
  }
  return res;
}

/* ----- GitHub auth: App installation token (preferred) or PAT ----- */

let ghTokenCache = null; // { token, expiresAt } — per-isolate

function b64bytes(buf) {
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) {
    s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

async function githubToken(env) {
  if (env.GITHUB_TOKEN) return env.GITHUB_TOKEN;
  if (ghTokenCache && Date.now() < ghTokenCache.expiresAt) return ghTokenCache.token;
  const pem = env.GITHUB_APP_KEY.replace(/-----[A-Z ]+-----|\s/g, '');
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey(
    'pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const now = Math.floor(Date.now() / 1000);
  const enc = new TextEncoder();
  const b64url = (b) => b64bytes(b).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const header = b64url(enc.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const payload = b64url(enc.encode(JSON.stringify({ iat: now - 60, exp: now + 540, iss: env.GITHUB_APP_ID })));
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, enc.encode(header + '.' + payload));
  const jwt = header + '.' + payload + '.' + b64url(sig);
  const data = await github(env, 'POST',
    `/app/installations/${env.GITHUB_INSTALLATION_ID}/access_tokens`, undefined, jwt);
  ghTokenCache = { token: data.token, expiresAt: Date.now() + 55 * 60 * 1000 };
  return data.token;
}

// A slow GitHub must fail the tick — which re-flags the tournament and
// tries again next minute — rather than hang it: a hung tick outlives
// the minute and the next one starts on top of it. GitHub being down
// was always handled; this is for it being merely degraded.
const GITHUB_TIMEOUT_MS = 15000;

async function github(env, method, path, body, bearer) {
  // GITHUB_API_BASE: a local stand-in, for tests (e2e_alerts.js)
  const res = await fetch((env.GITHUB_API_BASE || 'https://api.github.com') + path, {
    method,
    signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    headers: {
      Authorization: `Bearer ${bearer || await githubToken(env)}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'qb-td-snapshots',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 404 && method === 'GET') return null;
  if (!res.ok) throw new Error(`github ${method} ${path}: ${res.status} ${await res.text()}`);
  return res.json();
}

/* ----- the publisher ----- */

// Files go into the tree request as inline `content` rather than one
// POST /git/blobs each: GitHub's secondary rate limit allows 500
// content-creating requests an hour (80 a minute), and a blob per file
// made a busy tick 3 + N of them — ~420/hour at four dirty tournaments
// a minute. Inline, every commit costs 3 (tree, commit, ref) however many
// files it carries. Inline content must be a UTF-8 string, so anything
// that isn't valid UTF-8 (every published file is JSON today) or is large
// still goes up as a blob; the total cap keeps one tree request bounded.
const INLINE_MAX_FILE = 1024 * 1024;
const INLINE_MAX_TOTAL = 4 * 1024 * 1024;

function inlineText(body) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(body); } catch (e) { return null; }
}

// One commit of [path, body, hadBefore] entries onto the branch head:
// body is bytes to write, null means delete — but only when hadBefore
// says the path was actually committed before, so sha:null can't point
// at paths that never existed. A concurrent writer (overlapping cron,
// manual push to the data repo) makes the ref update non-fast-forward;
// retry from a fresh head once. Returns the new commit sha, or the
// unchanged head when nothing needed committing.
async function commitFiles(env, message, entries) {
  const repo = env.SNAPSHOT_REPO;
  const branch = env.SNAPSHOT_BRANCH || 'main';
  for (let attempt = 0; attempt < 2; attempt++) {
    const ref = await github(env, 'GET', `/repos/${repo}/git/ref/heads/${branch}`);
    const head = ref ? ref.object.sha : null;
    const baseTree = head
      ? (await github(env, 'GET', `/repos/${repo}/git/commits/${head}`)).tree.sha
      : undefined;

    const tree = [];
    let inlined = 0;
    for (const [path, body, hadBefore] of entries) {
      if (body !== null) {
        const size = body.byteLength;
        const text = size <= INLINE_MAX_FILE && inlined + size <= INLINE_MAX_TOTAL
          ? inlineText(body) : null;
        if (text !== null) {
          inlined += size;
          tree.push({ path, mode: '100644', type: 'blob', content: text });
          continue;
        }
        const blob = await github(env, 'POST', `/repos/${repo}/git/blobs`,
          { content: b64bytes(body), encoding: 'base64' });
        tree.push({ path, mode: '100644', type: 'blob', sha: blob.sha });
      } else if (hadBefore && head) {
        tree.push({ path, mode: '100644', type: 'blob', sha: null });
      }
    }
    if (!tree.length) return head; // nothing to commit (or delete)

    const newTree = await github(env, 'POST', `/repos/${repo}/git/trees`,
      baseTree ? { base_tree: baseTree, tree } : { tree });
    const commit = await github(env, 'POST', `/repos/${repo}/git/commits`, {
      message,
      tree: newTree.sha,
      parents: head ? [head] : [],
    });
    try {
      if (head) {
        await github(env, 'PATCH', `/repos/${repo}/git/refs/heads/${branch}`, { sha: commit.sha });
      } else {
        await github(env, 'POST', `/repos/${repo}/git/refs`,
          { ref: `refs/heads/${branch}`, sha: commit.sha });
      }
      return commit.sha;
    } catch (e) {
      if (attempt === 1) throw e;
    }
  }
  return null; // unreachable: attempt 1 either returned or threw
}

// Gather one tournament's publishable blobs. Returns { entries, snapOf }:
// entries feed the tick's shared batch commit, and snapOf(batchSha)
// builds the descriptor that pub_snapshot stores and /pub/:slug
// advertises — { sha, at, rounds, schedule, cats, roster, roster_at } —
// once the batch's commit sha is known. Stamps mirror pubState, and
// `rounds` names exactly the round shards the branch holds (the page
// falls back to the Worker route for any round absent from it).
//
// Takes the manifest materialize() just wrote, so the publisher commits
// the shards as they were built rather than re-deriving anything.
//
// shardsOnly: a set's mirror whose own page is off. The set page reads
// its round shards and nothing else, so nothing else is committed — and
// anything a previous full publish left on the branch is deleted.
async function buildPublish(env, t, manifest, shardsOnly = false) {
  const prev = (() => {
    try { return JSON.parse(t.pub_snapshot) || null; } catch (e) { return null; }
  })();

  const [schedObj, catsObj, rosterObj] = shardsOnly ? [null, null, null] : await Promise.all([
    env.DATA.get(`t/${t.id}/schedule.json`),
    env.DATA.get(`t/${t.id}/catmap.json`),
    t.roster_r2_key ? env.DATA.get(t.roster_r2_key) : null,
  ]);

  // cats: same non-empty rule as pubState — an empty backfill marker
  // keeps the tab hidden, so it isn't published either. (The body is read
  // regardless: an unread one would hold one of the invocation's few
  // open connections.)
  const catsStamp = catmapHasRounds(catsObj) ? catsObj.uploaded.getTime() : null;
  const catsBody = catsObj ? await catsObj.arrayBuffer() : null;
  const schedStamp = schedObj ? schedObj.uploaded.getTime() : null;
  const rosterStamp = rosterObj ? rosterObj.uploaded.getTime() : null;

  // A blob whose stamp matches the last publish is already at the branch
  // head (base_tree carries it forward), so re-sending it only grows the
  // tree request and the commit (files ride inline, see commitFiles).
  // Skips need prev.sha: without a prior commit the stamps have nothing
  // on the branch to vouch for.
  const had = {
    schedule: prev && prev.schedule !== null && prev.schedule !== undefined,
    cats: prev && prev.cats !== null && prev.cats !== undefined,
    roster: prev && prev.roster,
  };
  const same = prev && prev.sha ? {
    schedule: had.schedule && prev.schedule === schedStamp,
    cats: had.cats && prev.cats === catsStamp,
    roster: had.roster && prev.roster_at === rosterStamp,
  } : {};
  const entries = [];
  const want = (name, body, key) => {
    if (body !== null) { if (!same[key]) entries.push([`${t.slug}/${name}`, body, false]); }
    else if (had[key]) entries.push([`${t.slug}/${name}`, null, true]);
  };

  // Round shards: publish the ones whose stamp moved, carry the rest
  // forward, and delete the ones that no longer exist. Same skip rule as
  // the blobs above, one round at a time — which is the whole point, a
  // round that finished hours ago is never uploaded again.
  const prevRounds = (prev && prev.sha && prev.rounds) || {};
  const rounds = {};
  for (const [n, v] of Object.entries(manifest.rounds)) {
    if (prevRounds[n] === v) { rounds[n] = v; continue; }
    const obj = await env.DATA.get(roundBlobKey(t.id, n));
    const body = obj ? await obj.arrayBuffer() : null;
    if (body === null || body.byteLength > PUB_MAX_SNAPSHOT) continue; // page falls back to the Worker
    entries.push([`${t.slug}/r${n}.json`, body, false]);
    rounds[n] = v;
  }
  for (const n of Object.keys(prevRounds)) {
    if (manifest.rounds[n] === undefined) entries.push([`${t.slug}/r${n}.json`, null, true]);
  }
  // One-time tidy: a tournament published under the pre-shard layout has
  // a whole-tournament bundle.json at the branch head that nothing reads
  // any more.
  if (prev && prev.bundle) entries.push([`${t.slug}/bundle.json`, null, true]);

  want('schedule.json', schedObj ? await schedObj.arrayBuffer() : null, 'schedule');
  want('cats.json', catsStamp === null ? null : catsBody, 'cats');
  want('roster.json', rosterObj ? await rosterObj.arrayBuffer() : null, 'roster');

  return {
    entries,
    snapOf: (batchSha) => {
      // Nothing of this tournament's in the batch: keep advertising the
      // commit that already holds its blobs (any commit whose tree
      // contains them serves; the last one recorded certainly does).
      const sha = entries.length === 0 && prev && prev.sha ? prev.sha : batchSha;
      return {
        sha,
        at: Date.now(),
        rounds: sha === null ? {} : rounds,
        schedule: schedStamp,
        cats: catsStamp,
        roster: Boolean(rosterObj),
        roster_at: rosterStamp,
      };
    },
  };
}

// Unpublish: deletion entries that remove the slug's folder from the
// branch head, so the page's GitHub poll stops finding it (SHA-pinned
// history keeps old commits fetchable, but nothing advertises them any
// more). Only paths the last descriptor recorded are deleted.
function retractEntries(t) {
  let prev = null;
  try { prev = JSON.parse(t.pub_snapshot) || null; } catch (e) { /* nothing recorded */ }
  const out = [
    [`${t.slug}/bundle.json`, null, prev && prev.bundle], // pre-shard layout
    [`${t.slug}/schedule.json`, null, prev && prev.schedule !== null && prev.schedule !== undefined],
    [`${t.slug}/cats.json`, null, prev && prev.cats !== null && prev.cats !== undefined],
    [`${t.slug}/roster.json`, null, prev && prev.roster],
  ];
  for (const n of Object.keys((prev && prev.rounds) || {})) {
    out.push([`${t.slug}/r${n}.json`, null, true]);
  }
  return out;
}

// Cron tick: for dirty tournaments, rebuild the round shards the public
// page reads (materialize) and then — if snapshots are configured —
// publish what moved. Dirty unpublished ones with a snapshot on the
// branch are retracted instead. A few per minute so a tick stays bounded
// (the rest carry their flag to the next tick).
//
// Materializing is not optional: with snapshots off it is the only thing
// that makes an uploaded game public, so it runs first and independently
// of the GitHub half. The publish half is ONE commit regardless of
// tournament count: a single batch of every tournament's changed shards
// and retractions. A commit costs 5 Git Data API calls, 3 of them
// content-creating (tree, commit, ref), and GitHub's secondary limit is
// 500 content-creating requests an hour: one batch per tick caps the
// publisher at 60 commits, 180 of those an hour, however many
// tournaments are live. Per-tournament commits would break that limit at
// three tournaments changing every minute.
//
// A set's mirror is in the queue whether or not its own page is public:
// its shards are what the set's editors (and, once the set is published,
// the set page) read. Its blobs go to GitHub when either flag says
// public — the mirror's own, or its set's.
async function tickDirty(env) {
  // after the GitHub commit, so each live file carries the snapshot the
  // tick just recorded (pub_snapshot) — as /pub/:slug would serve it
  const { rebuilt, dir } = await tickTournaments(env);
  // the directory file, when an entry moved this tick; it rides the same
  // deploy as the tournaments' own files
  let dirChanged = false;
  try {
    const unlisted = await tickUnlisted(env);
    if (dir || unlisted) dirChanged = (await dirBuild(env)).changed;
  } catch (e) {
    console.log('directory:', e.message);
  }
  await tickLive(env, rebuilt, dirChanged);
  await tickSets(env);
}

// A tournament row as the cron works on it. set_published: the set's page
// shows this mirror — the set is public and the editor has not hidden the
// mirror from it. set_settings: the set's own settings, as
// getPublishedTournament reads them, so buzzConfig sees a set's
// lockMirrorBuzz when the prebuilt public state is written.
const TICK_ROW_SELECT = 'SELECT t.*, (s.published = 1 AND m.hidden = 0) AS set_published, s.settings AS set_settings ' +
  'FROM tournaments t ' +
  'LEFT JOIN sets s ON s.id = t.set_id LEFT JOIN set_mirrors m ON m.tournament_id = t.id ';

/* The CPU-heavy half of a tick — a tournament's round shards and its
   prebuilt public state — as its own Worker invocation. The Free plan's
   CPU allowance is per invocation, so a tick with several dirty
   tournaments no longer pays for all of them at once: the cron calls this
   once per tournament through the REBUILD binding (wrangler.toml), and a
   service-binding call runs as its own invocation with its own CPU
   (measured on Cloudflare 9/28/2026: a caller making five calls that each
   burned more than the Free cap stayed at ~2ms). A named entrypoint is
   only reachable through a binding, never from the public URL. Answers
   the manifest the GitHub publish needs; the publish itself stays in the
   tick, one commit for the batch. */
export const Rebuild = {
  async fetch(request, env) {
    env = metered(env);
    if (env.METER) meter.rebuild_invocations++;
    const tid = Number(new URL(request.url).searchParams.get('tid'));
    if (!Number.isInteger(tid) || tid < 1) return new Response('bad tid', { status: 400 });
    const { results } = await env.DB.prepare(TICK_ROW_SELECT + 'WHERE t.id = ?1').bind(tid).all();
    if (!results.length) return new Response('no such tournament', { status: 404 });
    return Response.json(await rebuildInline(env, results[0]));
  },
};

async function rebuildInline(env, t) {
  // No password (statsOpen): finished rounds' buzzpoints files, with the
  // key the TD left for the Worker (openContentKey)
  if (t.published && statsOpen(t) && buzzConfig(t)) {
    try {
      const ckey = await openContentKey(env, t);
      if (ckey) await publishBuzzRounds(env, t, ckey, await buzzDoneRounds(env, t));
    } catch (e) { console.log('buzzpoints files:', e.message); }
  }
  const { manifest, rows } = await materialize(env, t);
  // /pub/:slug serves this instead of re-deriving it per view
  if (t.published) await putPubState(env, t, { rows, manifest });
  // counts: for the directory entry, from rows this already read
  return { manifest, counts: dirCounts(rows) };
}

// Through the binding when there is one (production, wrangler dev); in
// place otherwise (unit tests, a self-host without the binding).
async function rebuildTournament(env, t) {
  if (!env.REBUILD) return rebuildInline(env, t);
  const res = await env.REBUILD.fetch('https://rebuild/?tid=' + t.id);
  if (!res.ok) throw new Error('rebuild ' + res.status + ': ' + (await res.text()).slice(0, 200));
  return res.json();
}

// Answers { rebuilt, dir }: the ids of the published tournaments it
// rebuilt (the files tickLive redeploys), and whether any tournament's
// directory entry moved.
async function tickTournaments(env) {
  const { results } = await env.DB.prepare(TICK_ROW_SELECT +
    'WHERE t.pub_dirty = 1 AND (t.published = 1 OR t.pub_snapshot IS NOT NULL OR t.set_id IS NOT NULL) ' +
    'ORDER BY t.pub_dirty_at, t.created LIMIT 4'
  ).all();
  const rebuilt = [];
  let dir = false;
  if (!results.length) return { rebuilt, dir };
  // a failed rebuild goes to the back of the queue, so one that keeps
  // failing can't hold a slot every tick
  const reflag = (id) =>
    env.DB.prepare('UPDATE tournaments SET pub_dirty = 1, pub_dirty_at = COALESCE(pub_dirty_at, ?2) WHERE id = ?1')
      .bind(id, Date.now()).run();
  // Claim before working: a mutation mid-tick re-sets the flag and the
  // next tick picks it up, instead of the clear losing its write.
  for (const t of results) {
    await env.DB.prepare('UPDATE tournaments SET pub_dirty = 0, pub_dirty_at = NULL WHERE id = ?1').bind(t.id).run();
    // A mirror that moved makes its half of the set's state blob stale.
    // Recorded in D1, not handed to tickSets in memory, so a rebuild that
    // fails (or a tick that dies in between) still knows what to re-read.
    if (t.set_id) {
      await env.DB.prepare('UPDATE set_mirrors SET state_dirty = 1 WHERE tournament_id = ?1').bind(t.id).run();
      await markSet(env, t.set_id);
    }
  }

  const pubs = [];     // { t, entries, snapOf }
  const retracts = []; // { t, entries }
  const snapshots = snapshotsEnabled(env);
  for (const t of results) {
    try {
      const isPublic = t.published || t.set_published;
      const { manifest, counts } = isPublic || t.set_id ? await rebuildTournament(env, t) : {};
      // its line in the directory: free when the rebuild counted its games,
      // one indexed count otherwise (a page being retracted). Never fails
      // the rebuild it rides on.
      try {
        const c = counts || (t.started ? await dirCountsOf(env, t.id) : { rooms: 0 });
        if (await dirNote(env, t, c)) dir = true;
      } catch (e) {
        console.log('directory entry for', t.slug, e.message);
      }
      // the hub's "Up to date" mark: public data rebuilt as of now. Only a
      // hint, so it never fails the rebuild it describes
      if (isPublic) {
        await env.DB.prepare('UPDATE tournaments SET pub_built = ?2 WHERE id = ?1')
          .bind(t.id, Date.now()).run().catch((e) => console.log('pub_built for', t.slug, e.message));
      }
      if (t.published) rebuilt.push(t.id);
      if (!snapshots) continue;
      // public only through its set: the games go out, the mirror's own
      // page (schedule, roster, category map) stays its TD's call
      if (isPublic) pubs.push({ t, ...(await buildPublish(env, t, manifest, !t.published)) });
      else if (t.pub_snapshot) retracts.push({ t, entries: retractEntries(t) });
    } catch (e) {
      console.log('tick failed for', t.slug, e.message);
      await reflag(t.id);
    }
  }
  if (!pubs.length && !retracts.length) return { rebuilt, dir };

  try {
    const batch = [...pubs, ...retracts].flatMap((p) => p.entries);
    const message = [
      pubs.length ? 'publish ' + pubs.map((p) => p.t.slug).join(', ') : '',
      retracts.length ? 'unpublish ' + retracts.map((r) => r.t.slug).join(', ') : '',
    ].filter(Boolean).join('; ');
    const batchSha = batch.length ? await commitFiles(env, message, batch) : null;

    // Record what each tournament's blobs now are, so /pub/:slug can
    // advertise the sha and the page's stamp comparisons line up with
    // what the branch actually holds.
    const snaps = pubs.map((p) => ({ t: p.t, snap: p.snapOf(batchSha) }));
    for (const { t, snap } of snaps) {
      await env.DB.prepare('UPDATE tournaments SET pub_snapshot = ?2 WHERE id = ?1')
        .bind(t.id, JSON.stringify(snap)).run();
    }
    for (const r of retracts) {
      await env.DB.prepare('UPDATE tournaments SET pub_snapshot = NULL WHERE id = ?1')
        .bind(r.t.id).run();
    }
  } catch (e) {
    console.log('snapshot batch failed:', e.message);
    for (const p of [...pubs, ...retracts]) await reflag(p.t.id);
  }
  return { rebuilt, dir };
}

/* ---------- the directory: tournaments running on this instance ----------
   The home page lists the tournaments that are running here now, so the
   site shows it is in use. The list is one small file, directory.json,
   and like the public state it costs the Worker nothing to serve: it
   rides the qb-td-live deploy as a static file (GET /pub/directory is the
   fallback, and what a self-host without qb-td-live reads). The
   tournaments that HAVE run here are not this file's business: that list
   is the archive's, and joining it takes the operator's approval
   (tools/archive.mjs).

   A tournament is listed by use, not by merely existing, so a row
   somebody made to see what the thing does never shows: it has started,
   and DIR_LIVE_ROOMS rooms have each uploaded a game. An entry carries
   the name, when it started, and when it leaves the list: when its links
   close (closesAt), the same hour the Discord board shows it finished
   (refreshBoard), so nothing goes quiet in between. The page
   drops it then; the hourly sweep then takes it out of the file. The
   leave time is worked out each time the file is built, not stored, so a
   change to the clocks or an operator's reopening (closes_at) reaches
   tournaments already listed. The slug — the
   link — is only there while the TD has the public page on; with it off
   the tournament is listed by name alone. A URL name starting
   DIR_HIDE_PREFIX is never listed: the operator's test runs on
   production (qbtd-soak) use it so they stay out of the list.

   Cost. tournaments.dir_entry holds each tournament's entry as last
   computed (NULL: not listed). The tick already knows a published
   tournament's game rows when it rebuilds it, so recomputing its entry
   reads nothing more; an unpublished one, which the tick otherwise never
   visits, costs one indexed count of its own games when it is dirty.
   Either way the row is only written, and the file only rebuilt, when the
   entry actually changes — the threshold crossed, a rename, the public
   page switched — which is a handful of times in a tournament's life. An
   hourly sweep rebuilds the file regardless (one read of the listed rows)
   so a tournament whose time on the list ran out, a row deleted by hand or a deploy that
   failed cannot leave it wrong for long. Apply migrate-directory.sql
   first. */

const DIR_KEY = 'directory.json';
// the hash of the directory the last forced deploy shipped (hourly sweep)
const DIR_LIVE_KEY = 'directory.live';
const DIR_LIVE_PATH = '/directory.json';
const DIR_LIVE_ROOMS = 2;
const DIR_HIDE_PREFIX = 'qbtd-sim-';
const DIR_MAX = 200;
const DIR_EMPTY = '{"v":1,"t":[]}';

// how many rooms have a readable game in
function dirCounts(rows) {
  return { rooms: new Set(rows.map((f) => f.bucket_id)).size };
}
async function dirCountsOf(env, tid) {
  return (await env.DB.prepare(
    'SELECT COUNT(DISTINCT bucket_id) AS rooms ' +
    "FROM files WHERE tournament_id = ?1 AND kind IN ('qbj', 'combined') AND error IS NULL"
  ).bind(tid).all()).results[0];
}

// A tournament's line in the directory, or null when it isn't listed.
function dirEntry(t, counts) {
  if (!t.started || counts.rooms < DIR_LIVE_ROOMS || String(t.slug).startsWith(DIR_HIDE_PREFIX)) return null;
  return JSON.stringify({ n: t.name, s: t.published ? t.slug : null, d: t.started });
}

// Record t's entry if it moved; true when it did (the file is then stale).
async function dirNote(env, t, counts) {
  const entry = dirEntry(t, counts);
  if (entry === (t.dir_entry ?? null)) return false;
  await env.DB.prepare('UPDATE tournaments SET dir_entry = ?2 WHERE id = ?1').bind(t.id, entry).run();
  return true;
}

// Rebuild directory.json from the listed rows whose links are still open,
// each with its leave time (c) put in from closesAt. Answers { changed,
// text }; R2 is only written when the text differs from what is there.
async function dirBuild(env) {
  const now = Date.now();
  // started > ?1 keeps to the partial index (idx_tournaments_dir): no
  // tournament is open longer than MAX_LIFE after it could have started
  const { results } = await env.DB.prepare(
    'SELECT dir_entry, started, closes_at FROM tournaments WHERE dir_entry IS NOT NULL AND started > ?1 ' +
    `AND ${closesSql()} > ?2 ORDER BY started DESC, id DESC LIMIT ${DIR_MAX}`
  ).bind(now - MAX_LIFE, now).all();
  const entries = [];
  for (const r of results) {
    let e;
    try { e = JSON.parse(r.dir_entry); } catch (err) { continue; }
    // entries written before the leave time was worked out here carry
    // their own c; this one replaces it in place
    entries.push(JSON.stringify({ ...e, c: closesAt(r) }));
  }
  const text = '{"v":1,"t":[' + entries.join(',') + ']}';
  const cur = await env.DATA.get(DIR_KEY);
  if (cur ? (await cur.text()) === text : text === DIR_EMPTY) return { changed: false, text };
  await env.DATA.put(DIR_KEY, text, { httpMetadata: { contentType: 'application/json' } });
  return { changed: true, text };
}

// The tick's half for tournaments its main pass never visits: dirty, with
// the public page off, no snapshot to retract and no set. Their flag is
// cleared (nothing else is waiting on it) and their entry recounted.
// Rides its own partial index, so an idle minute finds nothing to read.
async function tickUnlisted(env) {
  const { results } = await env.DB.prepare(
    'SELECT id, slug, name, published, started, dir_entry FROM tournaments ' +
    'WHERE pub_dirty = 1 AND published = 0 AND pub_snapshot IS NULL AND set_id IS NULL ' +
    'ORDER BY pub_dirty_at LIMIT 4'
  ).all();
  let moved = false;
  for (const t of results) {
    try {
      // claim before working, as the main pass does
      await env.DB.prepare('UPDATE tournaments SET pub_dirty = 0, pub_dirty_at = NULL WHERE id = ?1').bind(t.id).run();
      const counts = t.started ? await dirCountsOf(env, t.id) : { rooms: 0 };
      if (await dirNote(env, t, counts)) moved = true;
    } catch (e) {
      console.log('directory entry for', t.slug, e.message);
    }
  }
  return moved;
}

// The hourly sweep: rebuild the file whatever the flags say, and deploy it
// when it changed or when the last deploy that should have carried it
// did not land.
async function dirSweep(env) {
  const { changed, text } = await dirBuild(env);
  if (!liveEnabled(env)) return;
  // Nothing has ever been listed: no file in R2, so a deploy would ship
  // none and never record one, and every sweep would deploy again.
  if (!changed && text === DIR_EMPTY && !(await env.DATA.head(DIR_KEY))) return;
  const shipped = await env.DATA.get(DIR_LIVE_KEY);
  if (changed || !shipped || (await shipped.text()) !== (await liveHash(text, 'json'))) {
    await tickLive(env, [], true);
  }
}

// GET /pub/directory — the fallback for the static file.
async function pubDirectory(env) {
  const obj = await env.DATA.get(DIR_KEY);
  return new Response(obj ? obj.body : DIR_EMPTY, {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300', ...corsHeaders(env) },
  });
}

/* ---------- public state on qb-td-live ----------
   Every view of the public page used to cost one Worker request: GET
   /pub/:slug, the small state that says which round shards to fetch.
   Those were 58-82% of a tournament day's requests (tests/sim_day.js),
   and the Free plan allows 100,000 a day for everything. Now each
   published tournament's state is a static file, /t/<slug>.json, on a
   second, files-only Worker (LIVE_SCRIPT, e.g. qb-td-live). Requests to
   static assets are free and unlimited and never count toward that limit
   (verified 9/30/2026: 3,934 asset requests, 0 script requests), so a
   view costs the Worker nothing. /pub/:slug stays as the page's fallback.

   Publishing a file is a deploy of that Worker through Cloudflare's API
   (upload session -> upload -> PUT), with a token scoped to it alone
   (LIVE_TOKEN: Individual Workers Editor on LIVE_SCRIPT, account-owned —
   Cloudflare refuses a per-Worker scope on a user-owned token). Soak test,
   9/30/2026: 200 deploys a minute apart, none failed; a new file was
   visible after a median 1.2s (max 26s); 6% of deploys briefly served the
   previous version again for up to ~10s, which the page reads as "nothing
   new". Old versions pile up (no delete endpoint, no documented cap);
   deleting and recreating the Worker clears them and keeps its URL.

   Mechanics: the cron's tick hands the tournaments it just rebuilt to the
   LivePublish entrypoint (its own invocation, like Rebuild, so its
   subrequests and CPU don't come out of the tick's), which deploys at
   most once a tick. Every deploy carries the whole site: a file per
   published tournament. Two columns keep it honest: live_want is the hash
   of the body last built, written BEFORE deploying; live_hash is what the
   last successful deploy shipped, written for every file in it. Whenever
   they differ — a failed deploy, or two overlapping ticks landing out of
   order — the next run redeploys that tournament, so nothing has to be
   reflagged and no stale file can stick. A failure is retried at most
   every LIVE_RETRY_MS; the tick's own fresh changes always go.

   Heartbeat: a failing deploy would otherwise leave viewers on the last
   file with a normal 200 — frozen stats and no reason to fall back. So
   while a tournament is active (rebuilt within LIVE_ACTIVE_MS) its file
   is redeployed at least every LIVE_HEARTBEAT_MS, riding the same
   one-deploy tick, and the file says so (hb_ms, hb_until): a page that
   finds it well overdue knows deploys are stuck and asks the Worker.
   Active tournaments due one within half an interval ride another's
   heartbeat deploy (livePublish), so their heartbeats fall into step.

   Config — all optional; with any missing this section is dead code and
   the page's /pub/:slug path is exactly as before: LIVE_SCRIPT and
   LIVE_ACCOUNT_ID vars, LIVE_TOKEN secret, the LIVE service binding
   (wrangler.toml), migrate-live.sql applied. Setup: ../README.md ("Public
   state on qb-td-live"). */

const LIVE_HEARTBEAT_MS = 10 * 60 * 1000;
const LIVE_ACTIVE_MS = 6 * 3600 * 1000;
const LIVE_RETRY_MS = 5 * 60 * 1000;
// Tournaments one deploy rebuilds: the tick's own (at most 4) first, then
// retries, heartbeats and backfill. Keeps LivePublish's R2 reads, and so
// its subrequests, well inside the Free plan's 50.
const LIVE_MAX_PER_RUN = 10;
const LIVE_BACKFILL_PER_RUN = 5;
// buzzpoints files one deploy reads from R2 for the first time (the rest wait a tick)
const LIVE_BUZZ_PER_RUN = 8;
// A failure stamped this long ago is a real one, not a deploy in flight
// (the stamp goes on before each deploy; see livePublish).
const LIVE_FAILING_AFTER_MS = 60 * 1000;
const LIVE_API_TIMEOUT_MS = 20000;
const LIVE_COMPAT_DATE = '2026-07-01';
// The page on qbsuite.github.io reads these cross-origin. Travels as the
// assets config's _headers text, not as a file.
// buzzpoints files are named by their hash, so they never change
const LIVE_HEADERS = '/*\n  Access-Control-Allow-Origin: *\n/q/*\n  Cache-Control: public, max-age=31536000, immutable\n';
// Always in the manifest, so a deploy with no published tournament still
// has a file, and a probe for "is qb-td-live up" has something to fetch.
const LIVE_HEALTH = JSON.stringify({ service: 'qb-td public state' }) + '\n';

function liveEnabled(env) {
  return Boolean(env.LIVE_SCRIPT && env.LIVE_ACCOUNT_ID && env.LIVE_TOKEN);
}
const livePath = (slug) => `/t/${slug}.json`;

// What the page needs to know it's missing: rows whose file isn't the
// one last built (a retry not yet due waits), active ones due a
// heartbeat, published ones never deployed. Each part rides its own
// partial index (schema.sql), so the tick can ask every minute for the
// price of the rows it finds.
const LIVE_TODO_SQL =
  'SELECT id FROM tournaments WHERE live_want IS NOT live_hash ' +
  'AND (live_failed_at IS NULL OR live_failed_at < ?1) LIMIT ?2';
// A failing file waits out LIVE_RETRY_MS here too: without it a stale
// live_at re-picks it every minute, and each try's fresh failure stamp
// would keep the hub's mark off Delayed for the whole outage.
const LIVE_HEARTBEAT_SQL =
  'SELECT id FROM tournaments WHERE live_hash IS NOT NULL AND pub_built > ?1 AND live_at < ?2 ' +
  'AND (live_failed_at IS NULL OR live_failed_at < ?4) LIMIT ?3';
// pub_built: the cron has built this tournament's pubstate, so there is a
// body to publish. Without it a candidate would come back every minute.
const LIVE_BACKFILL_SQL =
  'SELECT id FROM tournaments WHERE published = 1 AND live_hash IS NULL AND pub_built IS NOT NULL ' +
  'AND live_want IS NULL LIMIT ?1';

// ids: all three, in that order; beats: the ones due a heartbeat.
async function liveCandidates(env, now, limit) {
  const [todo, hb, fill] = await Promise.all([
    env.DB.prepare(LIVE_TODO_SQL).bind(now - LIVE_RETRY_MS, limit).all(),
    env.DB.prepare(LIVE_HEARTBEAT_SQL).bind(now - LIVE_ACTIVE_MS, now - LIVE_HEARTBEAT_MS, limit, now - LIVE_RETRY_MS).all(),
    env.DB.prepare(LIVE_BACKFILL_SQL).bind(Math.min(limit, LIVE_BACKFILL_PER_RUN)).all(),
  ]);
  return {
    ids: [...todo.results, ...hb.results, ...fill.results].map((r) => r.id),
    beats: hb.results.map((r) => r.id),
  };
}

// The file: what /pub/:slug serves (the prebuilt pubstate plus the row's
// live fields), stamped. `final` stays off it — it drives the Worker's
// Cache-Control, and a file would carry it wrong once the tournament
// closes. null when the cron hasn't built a pubstate yet.
async function liveBody(env, t, now) {
  const built = await env.DATA.get(PUBSTATE_KEY(t.id));
  if (!built) return null;
  const rt = await liveToken(env, { slug: t.slug, settings: t.settings, closes: closesAt(t) }, 'viewer');
  const body = { ...(await built.json()), ...pubOverlay(env, t), ...(rt ? { rt } : {}), at: now,
    hb_ms: LIVE_HEARTBEAT_MS,
    hb_until: Math.min((t.pub_built || now) + LIVE_ACTIVE_MS, closesAt(t)) };
  delete body.final;
  return JSON.stringify(body);
}

// A file as a deploy ships it: Cloudflare's asset hash (32 hex of SHA-256
// over base64(content) + the extension, the way its direct-upload docs
// compute it), its size in bytes, and that base64, which is also what
// the upload sends. Each is worked out once: the base64 was most of a
// deploy's CPU when the upload encoded it again.
async function liveAsset(text, ext) {
  const bytes = new TextEncoder().encode(text);
  const b64 = b64bytes(bytes);
  return { hash: await liveB64Hash(b64, ext), size: bytes.byteLength, b64 };
}
// Cloudflare's asset hash: SHA-256 of the base64 body and its extension
async function liveB64Hash(b64, ext) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(b64 + ext));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
}
const liveHash = async (text, ext) => (await liveAsset(text, ext)).hash;

async function cfLive(env, method, path, body, bearer) {
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${env.LIVE_ACCOUNT_ID}${path}`, {
    method,
    signal: AbortSignal.timeout(LIVE_API_TIMEOUT_MS),
    headers: {
      Authorization: `Bearer ${bearer || env.LIVE_TOKEN}`,
      ...(typeof body === 'string' ? { 'Content-Type': 'application/json' } : {}),
    },
    body,
  });
  let out = null;
  try { out = await res.json(); } catch (e) { /* not JSON */ }
  if (!res.ok || (out && out.success === false)) {
    throw new Error(`cloudflare ${method} ${path.split('?')[0]}: ${res.status} ` +
      JSON.stringify((out && out.errors) || '').slice(0, 200));
  }
  return out ? out.result : null;
}

// One deploy of the whole site. manifest: {path: {hash, size}}; b64s:
// hash -> content as base64 (liveAsset) for every file this run built.
// Answers { missing } — the hashes Cloudflare asked for that this run
// didn't build — instead of deploying, so the caller can rebuild those
// files and try once more.
async function deployLive(env, manifest, b64s) {
  const session = await cfLive(env, 'POST', `/workers/scripts/${env.LIVE_SCRIPT}/assets-upload-session`,
    JSON.stringify({ manifest }));
  const buckets = session.buckets || [];
  const missing = buckets.flat().filter((h) => !b64s.has(h));
  if (missing.length) return { missing };
  let jwt = session.jwt;
  for (const bucket of buckets) {
    const form = new FormData();
    for (const h of bucket) {
      form.append(h, new Blob([b64s.get(h)], { type: 'application/json' }), h);
    }
    // 202 per bucket, 201 with the completion token on the last
    const up = await cfLive(env, 'POST', '/workers/assets/upload?base64=true', form, jwt);
    if (up && up.jwt) jwt = up.jwt;
  }
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify({
    assets: { jwt, config: { _headers: LIVE_HEADERS } },
    compatibility_date: LIVE_COMPAT_DATE,
  })], { type: 'application/json' }));
  await cfLive(env, 'PUT', `/workers/scripts/${env.LIVE_SCRIPT}`, form);
  return { ok: true };
}

const inList = (n) => Array.from({ length: n }, (_, i) => '?' + (i + 1)).join(', ');

// The deploy. tickIds: the tournaments the tick just rebuilt. Never
// throws: a failure is recorded on the rows (live_failed_at) and retried.
async function livePublish(env, tickIds = [], dirChanged = false) {
  const now = Date.now();
  const due = await liveCandidates(env, now, LIVE_MAX_PER_RUN);
  const ids = [...new Set([...tickIds, ...due.ids])].slice(0, LIVE_MAX_PER_RUN);
  if (!ids.length && !dirChanged) return { deployed: false };

  const health = await liveAsset(LIVE_HEALTH, 'json');
  const b64s = new Map([[health.hash, health.b64]]);
  // The directory rides every deploy (a deploy carries the whole site), as
  // it stands in R2 now. dirChanged: it is why this deploy is happening.
  const dirObj = await env.DATA.get(DIR_KEY);
  const dirText = dirObj ? await dirObj.text() : null;
  const dir = dirText === null ? null : await liveAsset(dirText, 'json');
  if (dir) b64s.set(dir.hash, dir.b64);
  // id -> { slug, hash, size, at } | { slug, remove: true }; a rider (see
  // below) also has was: the live_hash it had when this run read it
  const built = new Map();
  const unbuildable = [];
  const build = async (rows, ride = false) => {
    for (const t of rows) {
      // a rider is only ever a file to restamp: anything else about it is
      // left to the run that has it due
      if (!t.published) { if (!ride) built.set(t.id, { slug: t.slug, remove: true }); continue; }
      const text = await liveBody(env, t, now);
      if (text === null) { if (!ride) unbuildable.push(t.id); continue; }
      const file = await liveAsset(text, 'json');
      b64s.set(file.hash, file.b64);
      built.set(t.id, { slug: t.slug, settings: t.settings, hash: file.hash, size: file.size, at: now, ...(ride ? { was: t.live_hash } : {}) });
    }
  };
  const rowsFor = async (list) => (await env.DB.prepare(TICK_ROW_SELECT + `WHERE t.id IN (${inList(list.length)})`)
    .bind(...list).all()).results;
  const isRider = (b) => b.was !== undefined;
  const wanted = () => JSON.stringify([...built].filter(([, b]) => !isRider(b))
    .map(([id, b]) => ({ id, w: b.remove ? null : b.hash })));

  try {
    if (ids.length) await build(await rowsFor(ids));
    // Heartbeats fall into step. When this deploy is already some active
    // tournament's heartbeat, the others whose heartbeat falls due within
    // half an interval ride it, rebuilt and stamped now, instead of each
    // costing a deploy (and a stored version) of its own a few minutes
    // later. Only then: a deploy for a change, a retry or the directory
    // takes nobody along (in a busy hour that would only rebuild files
    // sooner), and a run whose rows are all parked still ships nothing.
    // A rider gets no intent and no failure stamp; its live_want moves
    // with live_hash once the deploy has landed. So a failed deploy
    // leaves it as if it had never ridden, and its hub never reads
    // Delayed for a deploy it didn't need.
    if (ids.length < LIVE_MAX_PER_RUN && due.beats.some((id) => built.has(id) && !built.get(id).remove)) {
      const { results: soon } = await env.DB.prepare(LIVE_HEARTBEAT_SQL)
        .bind(now - LIVE_ACTIVE_MS, now - LIVE_HEARTBEAT_MS / 2, LIVE_MAX_PER_RUN, now - LIVE_RETRY_MS).all();
      const riders = soon.map((r) => r.id).filter((id) => !ids.includes(id)).slice(0, LIVE_MAX_PER_RUN - ids.length);
      if (riders.length) await build(await rowsFor(riders), true);
    }
    // Intent before the deploy: a slower run that lands after this one
    // then leaves live_hash != live_want, and the next run repairs it.
    // The failure stamp goes on now too and success clears it, so a run
    // killed outright (CPU, a timeout) still waits LIVE_RETRY_MS to retry.
    await env.DB.prepare(
      "UPDATE tournaments SET live_want = j.value ->> 'w', live_failed_at = ?2 " +
      "FROM json_each(?1) AS j WHERE tournaments.id = j.value ->> 'id'"
    ).bind(wanted(), now).run();
    if (unbuildable.length) {
      // published, but no pubstate to publish: park it (want != hash, so
      // it retries on the failure cadence) rather than every minute
      await env.DB.prepare(
        "UPDATE tournaments SET live_want = '-', live_failed_at = ?2 WHERE id IN (SELECT value FROM json_each(?1))"
      ).bind(JSON.stringify(unbuildable), now).run();
    }
    // nothing to ship (only parked rows came up): no deploy
    if (!built.size && !dirChanged) return { deployed: false };

    let deployed = null;
    let dropped = []; // lost files this run can't rebuild: re-added by backfill
    const buzzLost = new Set(); // buzzpoints files Cloudflare no longer holds: sent again
    let buzzNew = [];           // {id, n, h}: buzzpoints files this deploy carries for the first time
    for (let attempt = 0; attempt < 2 && !deployed; attempt++) {
      // the files already live, and (for their buzzpoints files) the ones
      // this deploy ships for the first time
      const { results: live } = await env.DB.prepare(
        'SELECT t.id, t.slug, t.published, t.live_hash, t.live_size, t.settings, t.buzz_pub, s.settings AS set_settings ' +
        'FROM tournaments t LEFT JOIN sets s ON s.id = t.set_id ' +
        'WHERE t.live_hash IS NOT NULL OR t.id IN (SELECT value FROM json_each(?1))'
      ).bind(JSON.stringify([...built].filter(([, b]) => !b.remove).map(([id]) => id))).all();
      const manifest = { '/health.json': { hash: health.hash, size: health.size } };
      if (dir) manifest[DIR_LIVE_PATH] = { hash: dir.hash, size: dir.size };
      const files = []; // what this deploy ships, for the live_hash write
      for (const r of live) {
        // An unpublished tournament's file goes, whatever its columns say:
        // unpublishing is the TD's privacy switch, so it can't hinge on the
        // one write in updateTournament having landed.
        if (!r.published && !built.has(r.id)) built.set(r.id, { slug: r.slug, remove: true });
        if (built.has(r.id) || dropped.includes(r.id) || !r.live_hash) continue;
        manifest[livePath(r.slug)] = { hash: r.live_hash, size: r.live_size };
        files.push({ id: r.id, h: r.live_hash, s: r.live_size, at: null });
      }
      for (const [id, b] of built) {
        if (b.remove) continue;
        manifest[livePath(b.slug)] = { hash: b.hash, size: b.size };
        files.push({ id, h: b.hash, s: b.size, at: b.at, ...(isRider(b) ? { was: b.was } : {}) });
      }
      // finished rounds' buzzpoints files (buzzpoints packets as static
      // files), for published tournaments with buzzpoints on: those a
      // deploy already carried, by hash; new ones read from R2, a few a run
      buzzNew = [];
      for (const r of live) {
        if (!r.published || dropped.includes(r.id) || (built.get(r.id) || {}).remove || !buzzConfig(r)) continue;
        for (const [n, e] of Object.entries(buzzPubOf(r))) {
          if (!e || !e.h) continue;
          const path = buzzFilePath(r.slug, n, e.h);
          if (e.live && !buzzLost.has(e.h)) { manifest[path] = { hash: e.h, size: e.s }; continue; }
          if (buzzNew.length >= LIVE_BUZZ_PER_RUN) continue;
          if (!b64s.has(e.h)) {
            const obj = await env.DATA.get(BUZZ_FILE_KEY(r.id, n));
            if (!obj) continue;
            const b64 = b64bytes(new Uint8Array(await obj.arrayBuffer()));
            if (await liveB64Hash(b64, 'bin') !== e.h) continue; // made again since: the next run has it
            b64s.set(e.h, b64);
          }
          manifest[path] = { hash: e.h, size: e.s };
          buzzNew.push({ id: r.id, n, h: e.h });
        }
      }
      const res = await deployLive(env, manifest, b64s);
      if (res.ok) { deployed = files; break; }
      // a buzzpoints file Cloudflare lost is read from R2 and sent again
      const buzzHashes = new Set(live.flatMap((r) => Object.values(buzzPubOf(r)).map((e) => e && e.h)));
      const lostBuzz = res.missing.filter((h) => buzzHashes.has(h) && !buzzLost.has(h));
      lostBuzz.forEach((h) => buzzLost.add(h));
      // Cloudflare no longer holds a file an earlier deploy shipped (the
      // Worker was deleted and recreated): rebuild as many as one run may
      // and send everything again. The rest leave this deploy and their
      // rows forget it (live_hash/want NULL), so backfill brings them back
      // a few per tick instead of one run blowing its subrequests.
      const lost = live.filter((r) => res.missing.includes(r.live_hash) && !built.has(r.id)).map((r) => r.id);
      if ((!lost.length && !lostBuzz.length) || attempt === 1) throw new Error('deploy wanted files this run cannot build: ' + res.missing.length);
      // Also dropped: a lost file whose tournament can't be rebuilt (its
      // pubstate is gone) — asking again would fail every deploy for good.
      const room = Math.max(0, LIVE_MAX_PER_RUN - built.size);
      if (room) await build(await rowsFor(lost.slice(0, room)));
      dropped = lost.filter((id) => !built.has(id));
      if (dropped.length) {
        await env.DB.prepare(
          'UPDATE tournaments SET live_want = NULL, live_hash = NULL, live_size = NULL, live_at = NULL ' +
          'WHERE id IN (SELECT value FROM json_each(?1))'
        ).bind(JSON.stringify(dropped)).run();
      }
      await env.DB.prepare(
        "UPDATE tournaments SET live_want = j.value ->> 'w', live_failed_at = ?2 " +
        "FROM json_each(?1) AS j WHERE tournaments.id = j.value ->> 'id'"
      ).bind(wanted(), now).run();
    }

    // What is live now, for every file this deploy carried — unchanged
    // ones included, which is what repairs an out-of-order deploy. Rows
    // already saying so aren't rewritten. A rider's live_want follows its
    // new hash only if the row still reads as this run found it (in sync,
    // at the hash it had): an intent another run wrote meanwhile stays,
    // and the difference brings that tournament back next tick.
    await env.DB.prepare(
      "UPDATE tournaments SET live_hash = j.value ->> 'h', live_size = j.value ->> 's', " +
      "live_at = COALESCE(j.value ->> 'at', tournaments.live_at), " +
      "live_failed_at = CASE WHEN j.value ->> 'at' IS NULL THEN tournaments.live_failed_at ELSE NULL END, " +
      "live_want = CASE WHEN (j.value ->> 'was') IS NOT NULL AND tournaments.live_hash IS (j.value ->> 'was') " +
      "AND tournaments.live_want IS (j.value ->> 'was') THEN j.value ->> 'h' ELSE tournaments.live_want END " +
      "FROM json_each(?1) AS j WHERE tournaments.id = j.value ->> 'id' " +
      "AND (tournaments.live_hash IS NOT (j.value ->> 'h') OR j.value ->> 'at' IS NOT NULL)"
    ).bind(JSON.stringify(deployed)).run();
    // buzzpoints files now on qb-td-live, unless made again meanwhile
    for (const x of buzzNew) {
      await env.DB.prepare(
        `UPDATE tournaments SET buzz_pub = json_set(buzz_pub, '$."' || ?2 || '".live', 1) WHERE id = ?1 AND json_extract(buzz_pub, '$."' || ?2 || '".h') = ?3`
      ).bind(x.id, String(x.n), x.h).run();
    }
    const removed = [...built].filter(([, b]) => b.remove).map(([id]) => id);
    if (removed.length) {
      await env.DB.prepare(
        'UPDATE tournaments SET live_want = NULL, live_hash = NULL, live_size = NULL, live_at = NULL, ' +
        'live_failed_at = NULL WHERE id IN (SELECT value FROM json_each(?1))'
      ).bind(JSON.stringify(removed)).run();
    }
    // what the hourly sweep checks, written only when the directory is
    // what this deploy was for
    if (dirChanged && dir) {
      await env.DATA.put(DIR_LIVE_KEY, dir.hash).catch((e) => console.log('directory.live:', e.message));
    }
    // the live rooms of the tournaments this deploy changed: their pages
    // read the new file now (a rider is only a restamp, nothing to read).
    // at: the file's own stamp, so a page knows it has read this file and
    // not an older one the edge still serves (a rider's restamp is newer
    // than what the page held, yet older than this)
    await Promise.all([...built.values()].filter((b) => !b.remove && !isRider(b))
      .map((b) => liveTell(env, null, b.slug, b.settings, { k: 'pub', at: b.at })));
    return { deployed: true, files: deployed.length, built: built.size };
  } catch (e) {
    console.log('live publish failed:', e.message);
    // riders aren't stamped: they had nothing waiting on this deploy
    const tried = [...built].filter(([, b]) => !isRider(b)).map(([id]) => id);
    if (tried.length) {
      await env.DB.prepare(
        'UPDATE tournaments SET live_failed_at = ?2 WHERE id IN (SELECT value FROM json_each(?1))'
      ).bind(JSON.stringify(tried), now).run().catch((e2) => console.log('live_failed_at:', e2.message));
    }
    return { deployed: false, error: e.message };
  }
}

// The deploy as its own invocation (see Rebuild for why), reachable only
// through the LIVE binding.
export const LivePublish = {
  async fetch(request, env) {
    env = metered(env);
    if (env.METER) meter.live_invocations++;
    const ids = (new URL(request.url).searchParams.get('ids') || '').split(',')
      .map(Number).filter((n) => Number.isInteger(n) && n > 0);
    return Response.json(await livePublish(env, ids, new URL(request.url).searchParams.get('dir') === '1'));
  },
};

// From the tick: deploy when it rebuilt something public, or when a
// retry, heartbeat or backfill is due — never otherwise, so an idle
// minute costs three index lookups and no request.
async function tickLive(env, ids, dirChanged = false) {
  if (!liveEnabled(env)) return;
  try {
    if (!ids.length && !dirChanged && !(await liveCandidates(env, Date.now(), 1)).ids.length) return;
    if (!env.LIVE) { await livePublish(env, ids, dirChanged); return; }
    const res = await env.LIVE.fetch('https://live/?ids=' + ids.join(',') + (dirChanged ? '&dir=1' : ''));
    // read it either way: a binding call whose answer is never read ends
    // as clientDisconnected in the analytics, an error that isn't one
    const text = await res.text();
    if (!res.ok) console.log('live publish', res.status, text.slice(0, 200));
  } catch (e) {
    console.log('live publish call failed:', e.message);
  }
}

// The hub's mark: has the latest change reached viewers? null when the
// page isn't served from qb-td-live (feature off, or page unpublished).
function liveMark(env, t) {
  if (!liveEnabled(env) || !t.published) return null;
  if (t.live_hash && t.live_want === t.live_hash) return { state: 'ok', at: t.live_at ?? null };
  if (t.live_failed_at && Date.now() - t.live_failed_at > LIVE_FAILING_AFTER_MS) {
    return { state: 'failing', since: t.live_failed_at };
  }
  return { state: 'pending' };
}

/* ---------- new-activity alerts (optional) ----------
   A Discord webhook ping when someone puts this instance to use, so a
   real tournament running on it isn't something you find out about days
   later by reading the analytics.

   Tournaments have no messages of their own: they are on the board ("The
   board", below), one message that lists them all and is posted afresh
   when one is created, started or finished, with what moved in a card at
   its top. A new question set still gets a message of its own (a set is
   not on the board), and Mondays bring the usage digest.

   Alerts never carry a credential. An admin link is the whole of a
   tournament's security and this posts to a third party, so what goes out
   is the slug and the name — the slug is already public on a published
   tournament, and the webhook is private.

   Config: the DISCORD_WEBHOOK secret. Unset and this section is dead
   code: no fetch, no query, no write. (tournaments.alert_msg, from
   migrate-alertmsg.sql, held each tournament's own message before the
   board replaced them; nothing writes it now.) */

const ALERT_COLOR = {
  created: 0x5865f2, started: 0x57f287, finished: 0xfee75c, unused: 0x99aab5,
  watch: 0xfee75c, high: 0xed4245,
};
const ALERT_TIMEOUT_MS = 5000;
const ALERT_CRON = '0 * * * *';
// The wrap-up (auto-archiving) only reaches this far back, so a token
// switched on (or back on) after a quiet spell does not archive months of
// old tournaments.
const WRAP_WINDOW = 7 * 24 * 3600 * 1000;
// Each wrap-up is a handful of subrequests; the rest wait an hour.
const WRAP_PER_RUN = 10;

function alertsEnabled(env) {
  return !!(env.DISCORD_WEBHOOK || '').trim();
}

// One call to the webhook: POST a message, or PATCH / DELETE one it posted
// earlier (`id`). Never throws. A webhook that is down, slow, rate-limited
// or simply wrong must not turn a tournament creation into an error, so
// every failure is swallowed and logged, and callers on a request path
// hand this to ctx.waitUntil rather than awaiting it. Answers the posted
// message (POST), true (PATCH, DELETE), or null on failure.
async function hook(env, method, id, payload) {
  try {
    const u = new URL(env.DISCORD_WEBHOOK.trim());
    if (id) u.pathname += '/messages/' + id;
    else u.searchParams.set('wait', 'true'); // answer with the message, for its id
    const res = await fetch(u, {
      method,
      headers: payload ? { 'Content-Type': 'application/json' } : {},
      body: payload ? JSON.stringify(payload) : undefined,
      signal: AbortSignal.timeout(ALERT_TIMEOUT_MS),
    });
    if (!res.ok) { console.log('alert rejected (' + res.status + ')'); return null; }
    return method === 'POST' ? await res.json() : true;
  } catch (e) {
    // the error's name, never its message: an "Invalid URL" message quotes
    // the secret's value, and the webhook URL is a credential
    console.log('alert failed:', e.name);
    return null;
  }
}

// A message of its own (a new set, the usage digest): `name` as the
// title, then "Status: ...", then the lines of `more`.
export function alertBody({ kind, name, status, more = [] }) {
  return {
    embeds: [{
      title: name,
      color: ALERT_COLOR[kind] || ALERT_COLOR.created,
      description: ['Status: ' + status, ...more].filter(Boolean).join('\n'),
      timestamp: new Date().toISOString(),
    }],
  };
}

// Post, and answer the new message's id (a Discord snowflake) or null.
async function postAlert(env, alert) {
  const msg = await hook(env, 'POST', null, alertBody(alert));
  return msg && /^\d{5,25}$/.test(String(msg.id)) ? String(msg.id) : null;
}

/* ---------- feedback ----------
   The feedback form (home page, hubs, archive pages): a kind, the message, and an optional
   email to answer, posted to Discord as one embed. FEEDBACK_WEBHOOK when
   set (a channel of its own), otherwise DISCORD_WEBHOOK; neither and the
   route answers 503. Anyone can post, so FEEDBACK_LIMIT caps it per IP,
   a filled honeypot (`hp`, a field people never see) is thanked and
   dropped, and the text is cut to what one embed holds. Nothing the
   sender types can ping anyone: allowed_mentions parses none. */
export const FEEDBACK_KINDS = ['Bug', 'Feature request', 'Question', 'Other'];
const FEEDBACK_MAX = 4000;   // an embed's description holds 4096
const FEEDBACK_COLOR = 0xeb459e;

export function feedbackBody({ kind, text, email, agent }) {
  const fields = [];
  if (email) fields.push({ name: 'Email', value: email, inline: true });
  if (agent) fields.push({ name: 'Browser', value: agent.slice(0, 300), inline: false });
  return {
    allowed_mentions: { parse: [] },
    embeds: [{
      title: 'Feedback: ' + kind,
      color: FEEDBACK_COLOR,
      description: text,
      fields,
      timestamp: new Date().toISOString(),
    }],
  };
}

async function postFeedback(request, env) {
  const url = (env.FEEDBACK_WEBHOOK || env.DISCORD_WEBHOOK || '').trim();
  if (!url) return err(env, 503, 'feedback is off');
  if (env.FEEDBACK_LIMIT) {
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const { success } = await env.FEEDBACK_LIMIT.limit({ key: 'fb:' + ip });
    if (!success) return err(env, 429, 'too many messages, wait a minute');
  }
  let body;
  try { body = await request.json(); } catch (e) { return err(env, 400, 'bad json'); }
  if (body && body.hp) return json(env, { ok: true });
  const kind = FEEDBACK_KINDS.includes(body?.kind) ? body.kind : null;
  const text = typeof body?.text === 'string' ? body.text.trim() : '';
  const email = typeof body?.email === 'string' ? body.email.trim() : '';
  if (!kind) return err(env, 400, 'unknown kind');
  if (!text || text.length > FEEDBACK_MAX) return err(env, 400, 'bad message length');
  if (email && (email.length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) return err(env, 400, 'bad email');
  const agent = request.headers.get('User-Agent') || '';
  const sent = await hook({ DISCORD_WEBHOOK: url }, 'POST', null, feedbackBody({ kind, text, email, agent }));
  return sent ? json(env, { ok: true }) : err(env, 502, 'could not send');
}

// The public page for a slug, when this instance has a site to point at:
// PAGES_URL (where the app's pages live, e.g. …github.io/qb-td/app), else
// the CORS origin, for a site served from its root.
function publicLink(env, slug) {
  const base = (env.PAGES_URL || '').trim().replace(/\/+$/, '')
    || (env.ALLOWED_ORIGIN || '').split(',')[0].trim();
  return base ? base + '/t.html?t=' + slug : null;
}

// Something new on the instance: a tournament or a set's mirror (`tid`,
// the new tournament's id) puts itself on the board; a question set,
// which the board does not list, gets a message of its own, its slug
// standing in for the public page its editors have yet to publish.
function alertCreated(env, ctx, { what, name, slug, tid }) {
  if (!alertsEnabled(env)) return;
  if (tid) ctx.waitUntil(refreshBoard(env));
  else ctx.waitUntil(postAlert(env, { kind: 'created', name, status: 'New ' + what, more: ['`' + slug + '`'] }));
}

// The TD pressed Start tournament: the setup week is over and the run
// clock is going. The caller only gets here after winning the once-only
// UPDATE.
function alertStarted(env, ctx) {
  if (!alertsEnabled(env)) return;
  ctx.waitUntil(refreshBoard(env));
}

// The hourly look for tournaments whose links have closed, for
// auto-archiving (autoArchive): a set's site that has games gets its
// archive issue opened. Nothing is posted — the board's next look shows
// it finished. tournaments.wrapped is the claim, so each is looked at
// once. Awaited by the cron, not a request.
async function alertWrapUps(env) {
  if (!autoArchiveOn(env)) return;
  const now = Date.now();
  const closes = `(${closesSql()})`;
  const { results } = await env.DB.prepare(
    `SELECT id, slug, name, started, published FROM tournaments ` +
    `WHERE wrapped = 0 AND ${closes} <= ?1 AND ${closes} > ?2 ORDER BY id LIMIT ${WRAP_PER_RUN}`
  ).bind(now, now - WRAP_WINDOW).all();
  for (const t of results) {
    // the claim: two overlapping runs cannot both archive it
    const claim = await env.DB.prepare(
      'UPDATE tournaments SET wrapped = 1 WHERE id = ?1 AND wrapped = 0'
    ).bind(t.id).run();
    if (!claim.meta.changes || !t.started || !t.published) continue;
    const games = (await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM files WHERE tournament_id = ?1 AND kind IN ('qbj', 'combined') AND error IS NULL"
    ).bind(t.id).first()).n;
    if (!games) continue;
    // a mirror of a question set (not hidden from it): the archive issue
    // names the set, so the archive shows it with the set's other sites
    const set = await env.DB.prepare(
      'SELECT s.name, m.host FROM set_mirrors m JOIN sets s ON s.id = m.set_id ' +
      'WHERE m.tournament_id = ?1 AND m.hidden = 0 ORDER BY m.id LIMIT 1'
    ).bind(t.id).all().then((r) => r.results[0] || null, () => null);
    await autoArchive(env, t, set);
  }
}

// Where to archive a finished tournament: with ARCHIVE_REPO set, a new
// issue on that repo with everything filled in but the host. Submitting it
// is the approval, and .github/workflows/archive.yml does the rest. The
// workflow checks the issue's author can push to the repo, so the gate is
// still push access. Unset, null, and the board gives no Archive link
// (tools/archive.mjs does it by hand). `set`: {name, host} when the tournament was a mirror of a
// question set, which fills in the set (the archive shows a set's sites
// together) and the host the set's editor gave the mirror, as host and
// site label both.
function archiveRepo(env) {
  const repo = (env.ARCHIVE_REPO || '').trim();
  return /^[\w.-]+\/[\w.-]+$/.test(repo) ? repo : null;
}
function archiveIssueBody(t, set, auto = false) {
  const host = (set && set.host) || '';
  return [
    'slug: ' + t.slug,
    'date: ' + new Date(t.started).toISOString().slice(0, 10),
    'host: ' + host,
    'set: ' + ((set && set.name) || ''),
    'site: ' + host,
    '',
    auto ? 'Opened by qb-td when the tournament closed.'
      : 'Fill in the host if you know it, then submit to archive this tournament.',
  ].join('\n');
}
export function archiveUrl(env, t, set = null) {
  const repo = archiveRepo(env);
  if (!repo) return null;
  return 'https://github.com/' + repo + '/issues/new?title='
    + linkEnc('Archive ' + t.name) + '&body=' + linkEnc(archiveIssueBody(t, set));
}

// Auto-archiving, for a set's sites only (their set, site, host and date
// are all known; anything else waits for a person to press Archive): with
// the ARCHIVE_TOKEN secret — a token with Issues: write on ARCHIVE_REPO,
// belonging to someone the workflow lets archive (push access) — the
// wrap-up opens the archive issue itself, and .github/workflows/archive.yml
// takes it from there. Never a sim (DIR_HIDE_PREFIX). Answers the issue's
// URL, or null.
const autoArchiveOn = (env) => Boolean(archiveRepo(env) && (env.ARCHIVE_TOKEN || '').trim());
async function autoArchive(env, t, set) {
  const repo = archiveRepo(env);
  const token = (env.ARCHIVE_TOKEN || '').trim();
  if (!set || !autoArchiveOn(env)) return null;
  if (t.slug.startsWith(DIR_HIDE_PREFIX)) return null;
  try {
    const out = await github(env, 'POST', `/repos/${repo}/issues`,
      { title: 'Archive ' + t.name, body: archiveIssueBody(t, set, true) }, token);
    return out && typeof out.html_url === 'string' ? out.html_url : null;
  } catch (e) {
    console.log('auto-archive failed:', e.name);
    return null;
  }
}

/* The board: one message that lists the tournaments by phase — Setting
   up, Running, Finished (the last BOARD_DAYS days) — oldest first in
   each, and under them how many sims (DIR_HIDE_PREFIX) are setting up
   or running, as a count. Dates are Discord timestamps, which each reader
   sees in their own time zone and which keep themselves current ("closes
   in 3 days").

   It is posted afresh at the bottom of the channel (DISCORD_WEBHOOK) when
   a tournament is created, started or finished, and the one before it
   deleted, so the channel holds one board and Discord notifies. What
   moved is said above it ("Started: …", what a notification shows) and
   in a card at its top, one per kind of move, colored like the section
   it moved into. Anything else that changes the board — a sim moving, a
   never-started tournament or an old finished one leaving it — edits it
   in place, which Discord does not notify. Games coming in change
   nothing, which is why a running line shows when it closes rather than
   its round or games. The hourly cron and each creation and start look;
   R2 (BOARD_KEY) keeps the posted message's id, each tournament's phase
   in it, which is what the next look compares against, and the phases
   before it was posted, which an edit draws its cards against.

   A finished tournament with a public page and games has an Archive link
   beside it: WORKER_URL/go/archive/<slug>, which sends the reader on to
   the pre-filled archive issue (archiveUrl) — the issue URL itself is too
   long to repeat down the list. A set's site says "auto-archived" instead
   when the wrap-up archives those itself (autoArchive). */

const BOARD_KEY = 'alerts/board.json';
const BOARD_DAYS = 14;
// Discord: 4096 characters an embed's description, 6000 a message's
// embeds, 2000 its text
const BOARD_EMBED_MAX = 4000;
const BOARD_TOTAL_MAX = 5600;
const BOARD_CONTENT_MAX = 1800;

// Markdown in a tournament's name is shown, not obeyed
const mdEsc = (v) => String(v).replace(/[\\`*_~|[\]()<>#@:]/g, (c) => '\\' + c);

const BOARD_CHANGE = { setup: 'New', running: 'Started', finished: 'Finished' };

// The board for `rows` (refreshBoard's query) at `now`: {body, phases,
// moved}. `prev`: the phases the last board showed ({slug: phase}); a
// tournament that is new to it, or in another phase, moved. Sims never
// move: they are only counted. null: the first board, nothing moved.
// `moved`: whether anything did, which is what reposts it.
export function boardBody(env, rows, now = Date.now(), prev = null) {
  const ts = (ms, f = 'd') => `<t:${Math.floor(ms / 1000)}:${f}>`;
  const plural = (n, w) => n + ' ' + w + (n === 1 ? '' : 's');
  const workerUrl = (env.WORKER_URL || '').trim().replace(/\/+$/, '');
  const goArchive = archiveRepo(env) && /^https?:\/\//.test(workerUrl) ? workerUrl + '/go/archive/' : null;
  const phases = {};
  const sims = { running: 0, setup: 0 };
  const line = (t, phase) => {
    const closes = closesAt(t);
    const link = t.published ? publicLink(env, t.slug) : null;
    const name = link ? `[${mdEsc(t.name)}](${link})` : `**${mdEsc(t.name)}** \`${t.slug}\``;
    const where = t.set_name ? ' · ' + mdEsc(t.set_name) + (t.site ? ': ' + mdEsc(t.site) : '') : '';
    const archive = phase !== 'finished' || !t.published || !t.games ? ''
      : t.set_name && t.site && autoArchiveOn(env) ? ' · auto-archived'
        : goArchive ? ` · [Archive](${goArchive}${t.slug})` : '';
    const detail = phase === 'setup' ? 'setup closes ' + ts(closes, 'R')
      : phase === 'running' ? 'closes ' + ts(closes, 'R')
        : plural(t.games, 'game') + archive;
    return `${ts(t.started || t.created)} ${name}${where} · ${detail}`;
  };
  const phaseOf = (t) => (closesAt(t) > now ? (t.started ? 'running' : 'setup') : t.started ? 'finished' : null);
  const sections = [
    { key: 'setup', title: 'Setting up', color: ALERT_COLOR.created, lines: [] },
    { key: 'running', title: 'Running', color: ALERT_COLOR.started, lines: [] },
    { key: 'finished', title: `Finished (last ${BOARD_DAYS} days)`, color: ALERT_COLOR.finished, lines: [] },
  ];
  const by = Object.fromEntries(sections.map((x) => [x.key, x]));
  // what moved, by what it became: a card each, above the sections
  const cards = sections.map((x) => ({ key: x.key, title: '▶ ' + BOARD_CHANGE[x.key], color: x.color, lines: [], names: [] }));
  const cardOf = Object.fromEntries(cards.map((x) => [x.key, x]));
  for (const t of [...rows].sort((a, b) => (a.started || a.created) - (b.started || b.created))) {
    const phase = phaseOf(t);
    if (!phase) continue; // never started: not news
    phases[t.slug] = phase;
    if (t.slug.startsWith(DIR_HIDE_PREFIX)) {
      if (phase !== 'finished') sims[phase]++;
      continue;
    }
    by[phase].lines.push(line(t, phase));
    // new to the board, or in another phase: what it became (a tournament
    // first seen already running is "Started", not "New")
    if (prev !== null && prev[t.slug] !== phase) {
      cardOf[phase].lines.push(line(t, phase));
      cardOf[phase].names.push(t.name);
    }
  }
  const moved = cards.filter((x) => x.lines.length);
  // over Discord's limits: the oldest lines go first, finished before
  // anything still running, and what moved last of all
  const all = [...moved, ...sections];
  const size = () => all.reduce((n, x) => n + x.lines.join('\n').length + x.title.length + 40, 0);
  for (const x of all) x.dropped = 0;
  for (const x of [by.finished, by.setup, by.running, ...moved]) {
    while (x.lines.length && (size() > BOARD_TOTAL_MAX || x.lines.join('\n').length > BOARD_EMBED_MAX)) {
      x.lines.shift();
      x.dropped++;
    }
  }
  let content = moved.map((x) => `**${BOARD_CHANGE[x.key]}:** ${x.names.map(mdEsc).join(', ')}`).join('\n');
  if (content.length > BOARD_CONTENT_MAX) content = content.slice(0, BOARD_CONTENT_MAX).replace(/[,\s][^,\n]*$/, '') + ' …';
  const simCount = [sims.running ? sims.running + ' running' : null, sims.setup ? sims.setup + ' setting up' : null].filter(Boolean);
  return {
    phases,
    moved: moved.length > 0,
    body: {
      ...(content ? { content } : {}),
      // the names above are text: nobody is pinged by one
      allowed_mentions: { parse: [] },
      embeds: [
        ...moved.map((x) => ({
          title: x.title, color: x.color,
          description: [x.dropped ? `+${x.dropped} more` : null, ...x.lines].filter(Boolean).join('\n'),
        })),
        ...sections.map((x) => ({
          title: `${x.title} (${x.lines.length + x.dropped})`,
          color: x.color,
          description: [x.dropped ? `+${x.dropped} older` : null, ...x.lines].filter(Boolean).join('\n') || 'None',
        })),
        { title: `Sims (${sims.running + sims.setup})`, color: ALERT_COLOR.unused, description: simCount.join(' · ') || 'None' },
      ],
    },
  };
}

async function refreshBoard(env) {
  if (!alertsEnabled(env)) return;
  try {
    const now = Date.now();
    const { results } = await env.DB.prepare(
      'SELECT t.id, t.slug, t.name, t.created, t.started, t.closes_at, t.published, ' +
      's.name AS set_name, m.name AS site, ' +
      "(SELECT COUNT(*) FROM files f WHERE f.tournament_id = t.id AND f.kind IN ('qbj', 'combined') AND f.error IS NULL) AS games " +
      'FROM tournaments t LEFT JOIN sets s ON s.id = t.set_id ' +
      'LEFT JOIN set_mirrors m ON m.tournament_id = t.id AND m.revoked = 0 AND m.hidden = 0 ' +
      `WHERE ${closesSql('t.')} > ?1 ORDER BY t.id`
    ).bind(now - BOARD_DAYS * 86400000).all();
    const keptObj = await env.DATA.get(BOARD_KEY);
    const kept = (keptObj && await keptObj.json().catch(() => null)) || {};
    const asMap = (v) => (v && typeof v === 'object' ? v : null);
    const prev = asMap(kept.phases);
    const { body, phases, moved } = boardBody(env, results, now, prev);
    const same = (a, b) => JSON.stringify(Object.entries(a || {}).sort()) === JSON.stringify(Object.entries(b || {}).sort());
    const oldId = kept.id && /^\d{5,25}$/.test(String(kept.id)) ? String(kept.id) : null;
    if (oldId && same(prev, phases)) return;
    // only a tournament moving reposts it (or a board never posted).
    // Anything else is a silent edit, which keeps what the posted board
    // said moved: drawn against `base`, the phases before that post.
    const repost = !oldId || moved;
    const base = repost ? prev : asMap(kept.base);
    let id = oldId;
    if (repost) {
      const msg = await hook(env, 'POST', null, body);
      if (!msg || !/^\d{5,25}$/.test(String(msg.id))) return;
      id = String(msg.id);
    } else {
      const edit = boardBody(env, results, now, base).body;
      // an edit leaves out nothing it means to clear
      if (!await hook(env, 'PATCH', oldId, { content: '', ...edit })) return;
    }
    // two looks at once (a creation and the cron): the first to record its
    // board keeps it, and the other takes its own back down
    const put = await env.DATA.put(BOARD_KEY, JSON.stringify({ id, phases, base }), {
      httpMetadata: { contentType: 'application/json' },
      onlyIf: keptObj ? { etagMatches: keptObj.etag } : { etagDoesNotMatch: '*' },
    }).catch(() => null);
    if (!repost) return;
    if (!put) { await hook(env, 'DELETE', id); return; }
    if (oldId) await hook(env, 'DELETE', oldId);
  } catch (e) {
    // the name only: an "Invalid URL" message quotes the webhook
    console.log('board failed:', e.name);
  }
}

// GET /go/archive/:slug — the board's Archive link: on to the pre-filled
// archive issue for a published tournament (archiveUrl). Everything it
// fills in is on the public page already.
async function goArchive(env, slug) {
  const t = await env.DB.prepare('SELECT id, slug, name, started FROM tournaments WHERE slug = ?1 AND published = 1').bind(slug).first();
  if (!t || !t.started) return err(env, 404, 'not found');
  const set = await env.DB.prepare(
    'SELECT s.name, m.host FROM set_mirrors m JOIN sets s ON s.id = m.set_id ' +
    'WHERE m.tournament_id = ?1 AND m.hidden = 0 ORDER BY m.id LIMIT 1'
  ).bind(t.id).first();
  const to = archiveUrl(env, t, set || null);
  if (!to) return err(env, 404, 'not found');
  return new Response(null, { status: 302, headers: { Location: to, 'Cache-Control': 'no-store' } });
}

// encodeURIComponent, and parentheses too, which it leaves: one in a name
// like "Penn Bowl (Stanford)" would end a Markdown link early
const linkEnc = (v) => encodeURIComponent(v).replace(/[()]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());

/* Room uploads, cleared once links close. After close nothing reads a
   room's uploads but a set's editors (downloadMirrorFiles): every /a/ and
   /b/ route answers 410, and the public page, stats, protests and which
   rounds are done come from the files rows and each game's public copy
   (pub/), never from the upload itself. So the hourly cron frees their
   space in two steps and keeps every row and public copy: at close, each
   upload a newer one from the same room, round and two teams replaced (a
   correction, a re-export); PRUNE_AFTER later, the rest. A set's mirror
   keeps its newest uploads while the set's link lasts, for that download.
   A row whose upload is gone carries files.gone and leaves the editors'
   list. tournaments.uploads_pruned: 1 after the first step, 2 after the
   second. Needs migrate-prune.sql. */
const PRUNE_AFTER = 7 * 24 * 3600 * 1000;
const PRUNE_PER_RUN = 8;

// What a cleared upload still gives the TO's downloads once an operator
// reopens the tournament (README "Reopening a tournament"): its game's
// public copy, the qbj half without the match notes, as a reader upload
// ({qbj}) or a .qbj added by hand (the match). A reader upload's game
// half carried the packet and is gone for good. null for anything else.
async function clearedUploadBody(env, tid, row) {
  if (!row || !row.gone || row.error || (row.kind !== 'combined' && row.kind !== 'qbj')) return null;
  const obj = await env.DATA.get(pubGameKey(tid, row.id));
  const entry = obj ? await obj.json().catch(() => null) : null;
  if (!entry || !entry.qbj || typeof entry.qbj !== 'object') return null;
  return row.kind === 'combined' ? { qbj: entry.qbj } : entry.qbj;
}

async function pruneUploads(env, now = Date.now()) {
  const closes = `(${closesSql('t.')})`;
  const all = `(${closes} + ${PRUNE_AFTER} <= ?1 AND NOT (s.id IS NOT NULL AND s.created + ${SET_TTL} > ?1))`;
  const { results } = await env.DB.prepare(
    `SELECT t.id, ${all} AS clear_all FROM tournaments t LEFT JOIN sets s ON s.id = t.set_id ` +
    `WHERE ${closes} <= ?1 AND (t.uploads_pruned IS NULL OR (t.uploads_pruned = 1 AND ${all})) ` +
    `ORDER BY t.id LIMIT ${PRUNE_PER_RUN}`
  ).bind(now).all();
  for (const t of results) {
    try {
      const { results: files } = await env.DB.prepare(
        'SELECT id, bucket_id, round, kind, r2_key, error, summary FROM files WHERE tournament_id = ?1 AND gone IS NULL'
      ).bind(t.id).all();
      // only this tournament's upload blobs, whatever a row says
      const doomed = (t.clear_all ? files : replacedUploads(files))
        .filter((f) => f.r2_key.startsWith(`t/${t.id}/bucket/`));
      // R2 deletes up to 1000 keys a call
      for (let i = 0; i < doomed.length; i += 1000) {
        await env.DATA.delete(doomed.slice(i, i + 1000).map((f) => f.r2_key));
      }
      await env.DB.batch([
        env.DB.prepare('UPDATE files SET gone = 1 WHERE id IN (SELECT value FROM json_each(?1))')
          .bind(JSON.stringify(doomed.map((f) => f.id))),
        env.DB.prepare('UPDATE tournaments SET uploads_pruned = ?2 WHERE id = ?1').bind(t.id, t.clear_all ? 2 : 1),
      ]);
    } catch (e) {
      console.log('upload prune for', t.id, e.message);
    }
  }
}

// The uploads a newer one replaced: a valid match with the same room,
// round and two teams (as its summary recorded them) and a lower id.
// Narrower than the public page's own pick (engine/stats.js
// dedupeMatches: round and teams after the roster's renames, any room),
// so a room's second game in a round is never one; a copy another room
// uploaded waits for the second step.
function replacedUploads(files) {
  const newest = new Map();
  const keyed = [];
  for (const f of files) {
    if ((f.kind !== 'qbj' && f.kind !== 'combined') || f.error) continue;
    let teams = null;
    try { teams = JSON.parse(f.summary || 'null').teams; } catch (e) { /* no summary: kept */ }
    if (!Array.isArray(teams) || teams.length !== 2 || !teams.every((n) => typeof n === 'string' && n)) continue;
    const k = JSON.stringify([f.bucket_id, f.round, ...[...teams].sort()]);
    keyed.push([k, f]);
    if (!(newest.get(k) > f.id)) newest.set(k, f.id);
  }
  return keyed.filter(([k, f]) => f.id < newest.get(k)).map(([, f]) => f);
}

/* The weekly usage digest: one message every Monday (DIGEST_CRON) with
   the last seven full UTC days of what can hit a Free-plan limit — Worker
   requests, D1 rows read and written, R2 storage and operations — so a
   trend shows up in the channel before it shows up as an outage. The
   limits that bite are daily, so each line gives the week's busiest day
   against its limit; R2's are monthly and its line is the week's total.

   The numbers come from Cloudflare's GraphQL Analytics API, read with the
   CF_API_TOKEN secret (an API token with Account Analytics: Read, nothing
   else). Unset, or with no webhook, the digest is dead code. tools/
   cf_watch.mjs is the same look for one day from a laptop, in more
   detail. A section Cloudflare refuses is reported as unavailable rather
   than sinking the rest. */

const DIGEST_CRON = '0 15 * * MON';
const CF_API = 'https://api.cloudflare.com/client/v4';
const FREE = {
  requests: 100000,          // Worker requests a day, account-wide
  rowsRead: 5000000,         // D1 rows read a day
  rowsWritten: 100000,       // D1 rows written a day
  r2Bytes: 10e9,             // R2 storage
  r2A: 1000000,              // R2 Class A (writes, lists) a month
  r2B: 10000000,             // R2 Class B (reads) a month
};
// Class A = mutating or listing; everything else that is billed is a read.
const R2_CLASS_A = /^(List|Put|Copy|CompleteMultipartUpload|CreateMultipartUpload|UploadPart|LifecycleStorageTierTransition)/;
const R2_FREE_OPS = /^(Delete|AbortMultipartUpload)/;

function digestAccount(env) {
  return (env.CF_ACCOUNT_ID || env.LIVE_ACCOUNT_ID || '').trim();
}

// One GraphQL query against the account; answers the account node or
// throws with Cloudflare's reason (never the token).
async function cfAnalytics(env, body) {
  const res = await fetch((env.CF_API_BASE || CF_API) + '/graphql', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + env.CF_API_TOKEN.trim(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: `{ viewer { accounts(filter:{accountTag:"${digestAccount(env)}"}) { ${body} } } }` }),
    signal: AbortSignal.timeout(ALERT_TIMEOUT_MS * 2),
  });
  const out = await res.json().catch(() => null);
  if (!res.ok || !out || out.errors || !out.data) {
    const why = out && out.errors && out.errors[0] && out.errors[0].message;
    throw new Error(String(why || 'HTTP ' + res.status).slice(0, 80));
  }
  return out.data.viewer.accounts[0] || {};
}

// "1,234 this week, busiest day 456 (0.5% of 100,000 a day)"
function digestLine(label, byDay, limit) {
  const days = Object.values(byDay);
  const total = days.reduce((a, b) => a + b, 0);
  const peak = Math.max(0, ...days);
  return {
    pct: peak / limit,
    text: `**${label}:** ${total.toLocaleString('en-US')} this week, busiest day ` +
      `${peak.toLocaleString('en-US')} (${(100 * peak / limit).toFixed(1)}% of ${limit.toLocaleString('en-US')} a day)`,
  };
}

async function alertDigest(env, now = Date.now()) {
  if (!alertsEnabled(env) || !(env.CF_API_TOKEN || '').trim() || !digestAccount(env)) return;
  const day = (ms) => new Date(ms).toISOString().slice(0, 10);
  const from = day(now - 7 * 86400000);
  const to = day(now - 86400000);
  const range = `filter:{date_geq:"${from}", date_leq:"${to}"}`;
  const sumBy = (rows, pick) => {
    const out = {};
    for (const r of rows || []) out[r.dimensions.date] = (out[r.dimensions.date] || 0) + (pick(r) || 0);
    return out;
  };
  const lines = [];
  let worst = 0;
  const section = async (label, fn) => {
    try {
      for (const l of await fn()) { lines.push(l.text); worst = Math.max(worst, l.pct || 0); }
    } catch (e) {
      console.log('digest:', label, 'unavailable:', e.message);
      lines.push(`**${label}:** unavailable (${e.message})`);
    }
  };

  await section('Worker requests', async () => {
    const a = await cfAnalytics(env,
      `w: workersInvocationsAdaptive(limit:10000, ${range}) { sum { requests } dimensions { date } }`);
    return [digestLine('Worker requests', sumBy(a.w, (r) => r.sum.requests), FREE.requests)];
  });
  await section('D1', async () => {
    const a = await cfAnalytics(env,
      `d: d1AnalyticsAdaptiveGroups(limit:10000, ${range}) { sum { rowsRead rowsWritten } dimensions { date } }`);
    return [
      digestLine('D1 rows read', sumBy(a.d, (r) => r.sum.rowsRead), FREE.rowsRead),
      digestLine('D1 rows written', sumBy(a.d, (r) => r.sum.rowsWritten), FREE.rowsWritten),
    ];
  });
  await section('R2', async () => {
    const a = await cfAnalytics(env,
      `ops: r2OperationsAdaptiveGroups(limit:10000, ${range}) { sum { requests } dimensions { actionType } } ` +
      `store: r2StorageAdaptiveGroups(limit:1000, ${range}, orderBy:[date_DESC]) { max { payloadSize metadataSize } dimensions { bucketName date } }`);
    let classA = 0;
    let classB = 0;
    for (const r of a.ops || []) {
      const t = String(r.dimensions.actionType);
      if (R2_FREE_OPS.test(t)) continue;
      if (R2_CLASS_A.test(t)) classA += r.sum.requests; else classB += r.sum.requests;
    }
    // each bucket's newest day in the window
    const seen = new Set();
    let bytes = 0;
    for (const r of a.store || []) {
      if (seen.has(r.dimensions.bucketName)) continue;
      seen.add(r.dimensions.bucketName);
      bytes += (r.max.payloadSize || 0) + (r.max.metadataSize || 0);
    }
    // a week's operations against a month's allowance, as a share of the month
    const month = (n, limit) => `${n.toLocaleString('en-US')} (${(100 * n / limit).toFixed(1)}% of ${limit.toLocaleString('en-US')} a month)`;
    return [
      { pct: bytes / FREE.r2Bytes,
        text: `**R2 storage:** ${(bytes / 1e6).toFixed(1)} MB (${(100 * bytes / FREE.r2Bytes).toFixed(1)}% of 10 GB)` },
      { pct: Math.max(classA / FREE.r2A, classB / FREE.r2B) * 4,
        text: `**R2 operations this week:** writes ${month(classA, FREE.r2A)}, reads ${month(classB, FREE.r2B)}` },
    ];
  });

  const kind = worst >= 0.7 ? 'high' : worst >= 0.4 ? 'watch' : 'unused';
  await postAlert(env, {
    kind, name: `Usage, ${from} to ${to}`,
    status: worst >= 0.7 ? 'Close to a Free-plan limit' : worst >= 0.4 ? 'Worth watching' : 'Well within the Free plan',
    more: lines,
  });
}

/* ---------- TO admin API (/a/*, admin-link-authed) ----------
   The router resolves the admin secret and expiry once; every handler
   receives the tournament row `t`. */

// Resolve an admin link. New rows store the secret's hash (and match on
// it); legacy rows match on the raw value. When the row carries
// admin_wrap, the raw secret from the URL unwraps the content key onto
// t.ckey — per request, in memory only; getTournament strips it.
async function getAdminTournament(env, secret) {
  const { results } = await env.DB.prepare(
    'SELECT * FROM tournaments WHERE admin_secret = ?1 OR admin_secret = ?2'
  ).bind(secret, await secretHash(secret)).all();
  const t = results[0] || null;
  if (t && t.admin_wrap) t.ckey = await unwrapKey(secret, 'admin', t.admin_wrap);
  return t;
}
function adminClosed(t) {
  return Date.now() > closesAt(t);
}

// A tournament's data is provably final once every write path is dead,
// and they all die together at closesAt: rooms share the admin link's
// deadline. From then on /pub answers can be cached hard — the long tail
// of finished tournaments costs one request per visitor, and a return
// visit costs none.
function tournamentFinal(t) {
  return Date.now() > closesAt(t);
}
// How long a /pub answer for this tournament stays good.
function pubCache(t) {
  return tournamentFinal(t) ? PUB_CACHE_FINAL : PUB_CACHE_LIVE;
}

const cleanSlug = (s) => String(s || '').trim().toLowerCase();

// {status, message} for a slug + name pair that can't be created, else
// null. Shared by tournaments, sets, and mirrors started from an invite.
function slugNameError(slug, name) {
  if (!/^[a-z0-9][a-z0-9-]{2,39}$/.test(slug)) {
    return { status: 400, message: 'URL name must be 3-40 characters: a-z, 0-9, hyphens' };
  }
  // the in-browser demo tournament owns t.html?t=demo
  // ...and /pub/directory is the list of tournaments (pubDirectory)
  if (slug === 'demo' || slug === 'directory') return { status: 409, message: 'that URL name is reserved' };
  if (!name) return { status: 400, message: 'name required' };
  return null;
}

// The tournament row and its credentials. `set` ({id, key}) makes it a
// set's mirror: it records the set and carries the set's content key
// under its own (see blobKey). Returns null when the slug is taken.
async function insertTournament(env, { slug, name, ip, settings, set }) {
  const adminSecret = randToken();
  const created = Date.now();
  // Content key: minted here, stored only wrapped (see "question text
  // encryption"). D1 gets the secret's hash, never the secret.
  const rawKey = crypto.getRandomValues(new Uint8Array(32));
  try {
    const out = await env.DB.prepare(
      // published = 1: the public page starts on (Stats settings turns it off)
      'INSERT INTO tournaments (slug, name, admin_secret, admin_wrap, creator_ip, settings, created, set_id, set_key_enc, published) ' +
      'VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 1)'
    ).bind(slug, name, await secretHash(adminSecret), await wrapKey(adminSecret, 'admin', rawKey),
      ip, JSON.stringify(settings || {}), created,
      set ? set.id : null, set ? await encField(rawKey, b64bytes(set.key)) : null).run();
    return { id: out.meta.last_row_id, adminSecret, created, rawKey };
  } catch (e) {
    return null;
  }
}

async function createTournament(request, env, ctx) {
  let body;
  try { body = await request.json(); } catch (e) { return err(env, 400, 'bad json'); }
  const slug = cleanSlug(body.slug);
  const name = cleanName(body.name);
  const bad = slugNameError(slug, name);
  if (bad) return err(env, bad.status, bad.message);

  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const since = Date.now() - 24 * 3600 * 1000;
  // set mirrors are counted against their own budget (startInvite)
  const { results } = await env.DB.prepare(
    'SELECT SUM(creator_ip = ?1) AS mine, COUNT(*) AS all_ips FROM tournaments WHERE created > ?2 AND set_id IS NULL'
  ).bind(ip, since).all();
  if ((results[0].mine || 0) >= CREATE_PER_IP_DAY || results[0].all_ips >= CREATE_GLOBAL_DAY) {
    return err(env, 429, 'creation limit reached, try again tomorrow');
  }

  const made = await insertTournament(env, { slug, name, ip, settings: body.settings });
  if (!made) return err(env, 409, 'that URL name is already taken');
  alertCreated(env, ctx, { what: 'tournament', name, slug, tid: made.id });
  return json(env, {
    id: made.id, slug, name,
    admin_secret: made.adminSecret, closes: made.created + SETUP_TTL,
  });
}

// A leaked admin link mid-tournament: mint a new secret, the old link
// dies. The content key is rewrapped under the new secret (the request
// already unwrapped it), so the old link can no longer decrypt anything.
async function rotateAdmin(env, t) {
  const adminSecret = randToken();
  await env.DB.prepare(
    'UPDATE tournaments SET admin_secret = ?2, admin_wrap = ?3 WHERE id = ?1'
  ).bind(t.id, await secretHash(adminSecret),
    t.ckey ? await wrapKey(adminSecret, 'admin', t.ckey) : null).run();
  return json(env, { admin_secret: adminSecret });
}

async function getTournament(env, t, ctx) {
  const id = t.id;
  const [buckets, rounds, files, starts, liveProtests, catsHead, rosterHead, sets, setPackets, tbOwn, tbSet] = await Promise.all([
    env.DB.prepare('SELECT id, room_name, secret, secret_enc, created FROM buckets WHERE tournament_id = ?1 ORDER BY id').bind(id).all(),
    env.DB.prepare('SELECT number, packet_name, packet_r2_key FROM rounds WHERE tournament_id = ?1 ORDER BY number').bind(id).all(),
    env.DB.prepare('SELECT id, bucket_id, round, kind, r2_key, filename, size, error, created, summary, gone FROM files WHERE tournament_id = ?1 ORDER BY created DESC').bind(id).all(),
    env.DB.prepare('SELECT bucket_id, round, at FROM room_starts WHERE tournament_id = ?1').bind(id).all(),
    env.DB.prepare('SELECT bucket_id, round, game, summary, at FROM live_protests WHERE tournament_id = ?1').bind(id).all(),
    env.DATA.head(`t/${id}/catmap.json`),
    t.roster_r2_key ? env.DATA.head(t.roster_r2_key) : null,
    t.set_id
      ? env.DB.prepare('SELECT slug, name, published, settings FROM sets WHERE id = ?1').bind(t.set_id).all()
      : { results: [] },
    t.set_id
      ? env.DB.prepare(
        'SELECT packet, version, name, r2_key, retired FROM set_packets WHERE set_id = ?1 ORDER BY packet, version'
      ).bind(t.set_id).all()
      : { results: [] },
    // the two blobs the pool route merges (mergedTbPool), for tb_stamp
    env.DATA.head(TB_KEY(id)),
    t.set_id ? env.DATA.head(SET_TB_KEY(t.set_id)) : null,
  ]);
  // packets from before category extraction existed — or from before
  // the current parser (version in R2 custom metadata): backfill once,
  // off the response path
  const catsMeta = (catsHead && catsHead.customMetadata) || {};
  const staleCats = !catsHead || (catsMeta.v !== CATMAP_VERSION
    && !(catsMeta.v === 'retry' && Date.now() - Number(catsMeta.at) < CATMAP_RETRY_MS));
  if (staleCats && ctx && rounds.results.some((r) => /\.(json|docx)$/i.test(r.packet_name))) {
    ctx.waitUntil(rebuildCatmap(env, t));
  }
  // Room secrets go back to the TO in the clear — they ARE the room
  // links — but the credential column holds only the hash on new rows;
  // the plaintext travels encrypted under the content key this request
  // just unwrapped (secret_enc). Legacy rows carry the secret itself.
  const rooms = await Promise.all(buckets.results.map(async ({ secret_enc, ...b }) => ({
    ...b, secret: secret_enc && t.ckey ? await decField(t.ckey, secret_enc) : b.secret,
  })));
  // announce: the retired broadcasts column, still on old rows
  const { admin_secret, creator_ip, admin_wrap, buzz_wrap, ckey, skey, set_key_enc, announce, alert_msg, wrapped, dir_entry, ...pub_t } = t;
  return json(env, {
    // `set` is what the dashboard's mirror notice reads: whose packets
    // these are, that the games are shared with that set's editors, and
    // whether those editors have switched mirror buzzpoints off.
    // set_packets lets the TD put any of the set's packets on any round.
    tournament: {
      ...pub_t, closes: closesAt(t), live: liveMark(env, t),
      // the live room's TD token: the hub is told when something moved
      rt: await liveToken(env, { slug: t.slug, settings: t.settings, closes: closesAt(t) }, 'td'),
      // when the roster was last saved: the hub reloads its renames when
      // this moves, so another tab's rename reaches it (admin.js hubNames)
      roster_at: rosterHead ? rosterHead.uploaded.getTime() : null,
      set: sets.results[0] ? {
        slug: sets.results[0].slug, name: sets.results[0].name, published: sets.results[0].published,
        lock_buzz: mirrorBuzzLocked(sets.results[0].settings),
        locks: setLocks(sets.results[0].settings),
        // the set's MODAQ settings, which this mirror's TD can't change
        format: !!setSettingsObj(sets.results[0].settings).gameFormat,
      } : null,
    },
    set_packets: setPackets.results,
    buckets: rooms,
    rounds: rounds.results,
    files: files.results,
    // which rooms have started which rounds (noteRoomStart): the Live
    // Hub's auto-advance chips
    starts: starts.results,
    // protests in games not uploaded yet (bucketLiveProtests)
    live_protests: liveProtests.results,
    // which version of the tiebreaker pool GET /tiebreakers would merge:
    // it moves on any write to either blob (an upload, a removal, a room's
    // usage log), so the hub refetches the pool only when it moves
    tb_stamp: (tbOwn ? tbOwn.etag : '-') + '|' + (tbSet ? tbSet.etag : '-'),
    // each room's round (its bracket's, when brackets keep their own) and
    // the game files uploaded for a round their room hasn't reached
    ...(await roomRoundsDetail(env, t, buckets.results, files.results)),
  });
}

async function roomRoundsDetail(env, t, buckets, files) {
  const byRoom = {};
  if (t.bracket_rounds !== null && t.bracket_rounds !== undefined) {
    const obj = await env.DATA.get(`t/${t.id}/schedule.json`);
    const model = bracketModel(obj ? await obj.json().catch(() => null) : null);
    const state = bracketRounds(model, t.current_round, t.bracket_rounds);
    for (const b of buckets) {
      byRoom[b.id] = state.phase ? roomRound(model, state, roomIndexOf(model.schedule, b), t.current_round) : t.current_round;
    }
  } else {
    for (const b of buckets) byRoom[b.id] = t.current_round;
  }
  const early = files
    .filter((f) => ['qbj', 'combined', 'game'].includes(f.kind) && f.round > (byRoom[f.bucket_id] ?? t.current_round))
    .map((f) => f.id);
  return { room_rounds: byRoom, early };
}

async function updateTournament(request, env, t) {
  const id = t.id;
  let body;
  try { body = await request.json(); } catch (e) { return err(env, 400, 'bad json'); }

  const sets = [];
  const binds = [];
  if (body.name !== undefined) {
    const name = cleanName(body.name);
    if (!name) return err(env, 400, 'bad name');
    sets.push('name = ?'); binds.push(name);
  }
  if (body.current_round !== undefined) {
    const n = Number(body.current_round);
    if (!Number.isInteger(n) || n < 1 || n > 999) return err(env, 400, 'bad round');
    sets.push('current_round = ?'); binds.push(n);
    // Set round puts every bracket on that round (brackets.js)
    if (t.bracket_rounds !== null && t.bracket_rounds !== undefined) {
      sets.push('bracket_rounds = ?'); binds.push('{}');
    }
  }
  // Advance all brackets, or one ({advance: 'all' | bracketKey}) — the
  // Live Hub's buttons when brackets keep their own rounds
  if (body.advance !== undefined) {
    if (sets.length) return err(env, 400, 'advance goes alone');
    const obj = await env.DATA.get(`t/${id}/schedule.json`);
    const model = bracketModel(obj ? await obj.json().catch(() => null) : null);
    const state = bracketRounds(model, t.current_round, t.bracket_rounds);
    const res = body.advance === 'all'
      ? advanceAll(model, state, t.current_round)
      : state.phase ? advanceBracket(model, state, String(body.advance)) : null;
    if (!res) return err(env, 400, 'that bracket is at the end of its phase');
    const multi = t.bracket_rounds !== null && t.bracket_rounds !== undefined;
    const moved = await writeBracketRounds(env, id, t.current_round, t.bracket_rounds,
      multi ? res : { current: res.current, rounds: null });
    if (!moved) return err(env, 409, 'the round moved meanwhile; reload');
    return json(env, { ok: true, current_round: res.current, bracket_rounds: res.rounds });
  }
  if (body.published !== undefined) {
    sets.push('published = ?'); binds.push(body.published ? 1 : 0);
    // off: its qb-td-live file should go — want nothing, and the next
    // deploy (want != hash) drops it. On is the tick's rebuild's job.
    if (!body.published && liveEnabled(env)) sets.push('live_want = NULL');
  }
  // A set with MODAQ settings of its own decides its mirrors' (pushSetFormat):
  // whatever the TD's copy says, the set's go back in
  // and a set that has cleared its sites (Set is clear) lets
  // scoresheets and buzzpoints on without a password of the TD's
  let setKeyed = false;
  if (t.set_id && body.settings && typeof body.settings === 'object') {
    const row = await env.DB.prepare('SELECT settings FROM sets WHERE id = ?1').bind(t.set_id).first();
    const ss = setSettingsObj(row && row.settings);
    const sl = setLocks(ss);
    setKeyed = sl.statsOpen === 'on';
    if (ss.gameFormat) {
      body.settings = { ...body.settings, gameFormat: ss.gameFormat };
      if (ss.formatOverrides) body.settings.formatOverrides = ss.formatOverrides;
      else delete body.settings.formatOverrides;
    }
  }
  // A hub's save that says what its copy was (settings_base, rulings_prev)
  // lands on what is stored now: updateGuarded, below. Without either, the
  // request's whole object is stored, as it always was.
  if ((body.settings !== undefined && body.settings_base !== undefined)
    || (body.rulings !== undefined && body.rulings_prev !== undefined)) {
    return updateGuarded(env, t, body, sets, binds, setKeyed);
  }
  if (body.settings !== undefined) {
    if (typeof body.settings !== 'object' || body.settings === null) return err(env, 400, 'bad settings');
    const s = JSON.stringify(body.settings);
    if (s.length > 4096) return err(env, 400, 'settings too large');
    // Scoresheets and buzzpoints are only ever behind the stats password:
    // neither switches on without one stored (settings.buzz.hash).
    // (or with the TD's "No password: the set is clear", statsOpen)
    const key = body.settings.buzz;
    const hasKey = Boolean(key && typeof key.hash === 'string' && key.hash);
    if ((body.settings.scoresheets === true || (key && key.mode === 'password')) && !hasKey
      && body.settings.statsOpen !== true && !setKeyed) {
      return err(env, 400, 'set a password first');
    }
    sets.push('settings = ?'); binds.push(s);
    // Setting the stats password: the dashboard sends the derived token
    // once, purely so the content key can be wrapped under it — that wrap
    // is what lets the password-gated qpacket route decrypt packets. The
    // token is never stored; hash and wrap always move together, so an
    // existing wrap is only replaced by a matching one. Buzzpoints may be
    // off when it is set (mode 'off'): the wrap is made all the same, so
    // switching them on later needs no new password.
    if (typeof body.buzz_token === 'string' && body.buzz_token
      && t.ckey && hasKey) {
      sets.push('buzz_wrap = ?');
      binds.push(await wrapKey(body.buzz_token, 'buzz', t.ckey));
      // a new password: viewers who had the old one can't read new rounds
      sets.push('buzz_key_enc = NULL', 'buzz_pub = NULL');
    }
    // No password (statsOpen): the TD's own request — which holds the
    // content key — leaves the Worker a copy it can open for viewers'
    // finished-round packets (openContentKey). Never served; gone again the
    // moment the TD asks for a password back.
    if (body.settings.statsOpen === true && t.ckey) {
      await env.DATA.put(OPEN_KEY(t.id), JSON.stringify({ wrap: await wrapKey(openSecret(env), 'open', t.ckey) }),
        { httpMetadata: { contentType: 'application/json' } });
    } else if (body.settings.statsOpen !== true) {
      await env.DATA.delete(OPEN_KEY(t.id));
      // back to a password: the buzzpoints key was public while open
      if (statsOpen(t)) sets.push('buzz_key_enc = NULL', 'buzz_pub = NULL');
    }
  }
  // broadcasts were retired (9/28/2026); a dashboard still open from
  // before then hears so instead of a silent no-op
  if (body.announce !== undefined) return err(env, 400, 'broadcasts were removed');
  if (body.rulings !== undefined) {
    const cleaned = cleanRulings(body.rulings);
    if (cleaned.error) return err(env, 400, cleaned.error);
    sets.push('rulings = ?'); binds.push(cleaned.json);
  }
  if (!sets.length) return err(env, 400, 'nothing to update');

  await env.DB.prepare(
    `UPDATE tournaments SET ${sets.join(', ')} WHERE id = ?`
  ).bind(...binds, id).run();
  // Flagging on every field is deliberately broad. Most of these (name,
  // round) only ever reach viewers through /pub/:slug, so
  // they need no publish at all; settings can change what a blob holds,
  // and publishing recomputes cheaply and idempotently, so one flag for
  // the whole route beats reasoning about which fields matter.
  // Unpublishing flags too: the cron sees published = 0 and retracts the
  // slug's folder from the branch.
  await markPub(env, id);
  // switching auto-advance on after every room has already started opens
  // the next round now, rather than at a start that will never come
  const advanced = body.settings && body.settings.autoAdvance ? await maybeAdvance(env, id) : false;
  return json(env, { ok: true, advanced });
}

// A hub's settings or rulings save that says what its copy was
// (app/js/saves.js): settings_base, the settings text its copy was read
// as, with settings_touched, the keys it sets or clears whatever its copy
// held; rulings_prev, each ruling it changes as its copy had it. When the
// copy is what is stored (one tab, the usual case) the request's whole
// object is stored, exactly as updateTournament stores it without them.
// When another tab saved in between, only this tab's changes go onto
// what is stored now (mergeSettings, mergeRulings), so the other tab's
// are kept. Either way the UPDATE lands only while the column still
// holds what was read; a write in the moment between makes it read the
// row again and merge once more, three tries in all. The password rule,
// buzz_wrap and the open key follow what is stored, made once each.
async function updateGuarded(env, t, body, sets, binds, setKeyed = false) {
  const id = t.id;
  const mine = body.settings;
  const sBase = mine !== undefined ? body.settings_base : undefined;
  const rPrev = body.rulings !== undefined ? body.rulings_prev : undefined;
  if (mine !== undefined && (typeof mine !== 'object' || mine === null)) return err(env, 400, 'bad settings');
  if (sBase !== undefined && typeof sBase !== 'string') return err(env, 400, 'bad settings');
  if (rPrev !== undefined && (!rPrev || typeof rPrev !== 'object' || Array.isArray(rPrev))) return err(env, 400, 'bad rulings');
  const touched = Array.isArray(body.settings_touched) ? body.settings_touched.filter((k) => typeof k === 'string') : [];
  const token = typeof body.buzz_token === 'string' && body.buzz_token ? body.buzz_token : null;
  let row = { settings: t.settings, rulings: t.rulings }; // what this try merges onto
  let wrap = null;      // buzz_wrap under the token, made once
  let openFor = null;   // the statsOpen the open key was last put or deleted for
  // the open key follows statsOpen, as in updateTournament, once per state
  const openKey = async (s) => {
    const on = s.statsOpen === true;
    if (openFor === on) return;
    openFor = on;
    if (on && t.ckey) {
      await env.DATA.put(OPEN_KEY(t.id), JSON.stringify({ wrap: await wrapKey(openSecret(env), 'open', t.ckey) }),
        { httpMetadata: { contentType: 'application/json' } });
    } else if (!on) {
      await env.DATA.delete(OPEN_KEY(t.id));
    }
  };
  // a try that stores nothing leaves the open key as the stored settings have it
  const refuse = async (status, message) => {
    if (openFor !== null) {
      let s = {};
      try { s = JSON.parse(row.settings) || {}; } catch (e) { /* keep {} */ }
      await openKey(s);
    }
    return err(env, status, message);
  };
  let settings = null;  // what the last try stores
  let merged = null;    // its merge, or null: the request's whole object
  for (let attempt = 1; ; attempt++) {
    const s = sets.slice();
    const b = binds.slice();
    const cas = [];
    const casBinds = [];
    if (mine !== undefined) {
      merged = sBase !== undefined && sBase !== row.settings
        ? mergeSettings(sBase, mine, row.settings, touched, token !== null) : null;
      if (merged && merged.error) return refuse(400, merged.error);
      settings = merged ? merged.settings : mine;
      const text = JSON.stringify(settings);
      if (text.length > 4096) return refuse(400, 'settings too large');
      const key = settings.buzz;
      const hasKey = Boolean(key && typeof key.hash === 'string' && key.hash);
      if ((settings.scoresheets === true || (key && key.mode === 'password')) && !hasKey
        && settings.statsOpen !== true && !setKeyed) {
        return refuse(400, 'set a password first');
      }
      s.push('settings = ?'); b.push(text);
      if (token && t.ckey && hasKey) {
        s.push('buzz_wrap = ?'); b.push(wrap || (wrap = await wrapKey(token, 'buzz', t.ckey)));
        s.push('buzz_key_enc = NULL', 'buzz_pub = NULL'); // a new password, a new buzzpoints key
      } else if (settings.statsOpen !== true && statsOpen({ settings: row.settings })) {
        s.push('buzz_key_enc = NULL', 'buzz_pub = NULL'); // back to a password: the key was public while open
      }
      if (attempt === 1) await openKey(settings);
      if (sBase !== undefined) { cas.push('settings = ?'); casBinds.push(row.settings); }
    }
    if (body.announce !== undefined) return refuse(400, 'broadcasts were removed');
    if (body.rulings !== undefined) {
      // the map as sent, as without rulings_prev, when the tab's copy is current
      let cleaned = cleanRulings(body.rulings);
      if (rPrev !== undefined && !(cleaned.json && rulingsCurrent(rPrev, body.rulings, cleaned.json, row.rulings))) {
        cleaned = cleanRulings(mergeRulings(rPrev, body.rulings, row.rulings));
      }
      if (cleaned.error) return refuse(400, cleaned.error);
      s.push('rulings = ?'); b.push(cleaned.json);
      if (rPrev !== undefined) { cas.push('rulings = ?'); casBinds.push(row.rulings); }
    }
    const out = await env.DB.prepare(
      `UPDATE tournaments SET ${s.join(', ')} WHERE id = ?${cas.map((c) => ' AND ' + c).join('')}`
    ).bind(...b, id, ...casBinds).run();
    if (!cas.length || out.meta.changes) break;
    const now = await env.DB.prepare('SELECT settings, rulings FROM tournaments WHERE id = ?1').bind(id).first();
    if (!now) return refuse(404, 'bad link');
    row = now;
    if (attempt === 3) return refuse(409, 'Another tab saved a change at the same moment. Please try again.');
  }
  // a later try may have stored another statsOpen than the first one's
  if (settings) await openKey(settings);
  await markPub(env, id);
  // auto-advance switched on (updateTournament); a merge runs it only when
  // this request is the one switching it on, not on another tab's say
  const advanced = settings && settings.autoAdvance && (!merged || merged.changed.includes('autoAdvance'))
    ? await maybeAdvance(env, id) : false;
  return json(env, { ok: true, advanced });
}

async function createBucket(request, env, t) {
  const id = t.id;
  let body;
  try { body = await request.json(); } catch (e) { return err(env, 400, 'bad json'); }
  const roomName = cleanName(body.room_name);
  if (!roomName) return err(env, 400, 'room_name required');

  const { results } = await env.DB.prepare(
    'SELECT COUNT(*) AS n FROM buckets WHERE tournament_id = ?1'
  ).bind(id).all();
  if (results[0].n >= MAX_BUCKETS) return err(env, 403, 'bucket cap reached');

  // New-style tournaments store the hash plus the secret encrypted under
  // the content key (getTournament hands it back to the TO). A legacy
  // tournament has no content key, so its rooms stay legacy too —
  // plaintext secret, plaintext blobs — rather than becoming rows whose
  // links the dashboard could never render again.
  const secret = randToken();
  const out = await env.DB.prepare(
    'INSERT INTO buckets (tournament_id, room_name, secret, wrap, secret_enc, created) VALUES (?1, ?2, ?3, ?4, ?5, ?6)'
  ).bind(id, roomName, t.ckey ? await secretHash(secret) : secret,
    t.ckey ? await wrapKey(secret, 'bucket', t.ckey) : null,
    t.ckey ? await encField(t.ckey, secret) : null, Date.now()).run();
  await markPub(env, id); // room names ride the published state (files[].room)
  return json(env, { id: out.meta.last_row_id, room_name: roomName, secret });
}

// Start the tournament: room links begin serving packets and taking
// games, and every link closes RUN_TTL from now — replacing whatever the
// setup clock had left. Once only; there is no un-start.
async function startTournament(env, t, ctx) {
  if (t.started) return err(env, 409, 'already started');
  const started = Date.now();
  const out = await env.DB.prepare(
    'UPDATE tournaments SET started = ?2 WHERE id = ?1 AND started IS NULL'
  ).bind(t.id, started).run();
  if (!out.meta.changes) return err(env, 409, 'already started');
  await markPub(env, t.id);
  alertStarted(env, ctx);
  // the live room closes with the tournament's new clock (pages joining
  // with a token from before the start only ever move its close later)
  liveTell(env, ctx, t.slug, t.settings, { k: 'close', closes: started + RUN_TTL });
  return json(env, { started, closes: started + RUN_TTL });
}

async function deleteBucket(env, t, bucketId) {
  // Files already uploaded stay downloadable; only the mod's access dies.
  await env.DB.prepare(
    'DELETE FROM buckets WHERE id = ?1 AND tournament_id = ?2'
  ).bind(bucketId, t.id).run();
  await env.DB.prepare(
    'DELETE FROM live_protests WHERE bucket_id = ?1 AND tournament_id = ?2'
  ).bind(bucketId, t.id).run();
  await markPub(env, t.id); // room count feeds buzz_done's expected-games math
  return json(env, { ok: true });
}

async function renameBucket(request, env, t, bucketId) {
  let body;
  try { body = await request.json(); } catch (e) { return err(env, 400, 'bad json'); }
  const roomName = cleanName(body.room_name);
  if (!roomName) return err(env, 400, 'room_name required');
  // the rooms before the rename: the schedule finds this one by its old name
  const { results: rooms } = await env.DB.prepare(
    'SELECT id, room_name FROM buckets WHERE tournament_id = ?1'
  ).bind(t.id).all();
  const was = rooms.find((b) => b.id === bucketId);
  if (!was) return err(env, 404, 'no such room');
  const out = await env.DB.prepare(
    'UPDATE buckets SET room_name = ?3 WHERE id = ?1 AND tournament_id = ?2'
  ).bind(bucketId, t.id, roomName).run();
  if (!out.meta.changes) return err(env, 404, 'no such room');
  // The saved schedule keeps its own copy of each room's name: follow the
  // rename on the schedule room this one resolves to (its link, else its
  // old name), so the public schedule and the reader say the new name
  // without a trip through the schedule editor, and a room matched by
  // name stays matched. The write lands only on the copy it read, so a
  // hub's schedule save in between is renamed too, not overwritten; the
  // answer names both copies (sched_was, sched_etag), so the hub that
  // held the one renamed knows its copy is current.
  const schedKey = `t/${t.id}/schedule.json`;
  let follow = {};
  for (let attempt = 0; attempt < 4; attempt++) {
    const obj = await env.DATA.get(schedKey);
    const sched = obj ? await obj.json().catch(() => null) : null;
    if (!followRoomRename(sched, was, roomName, rooms.map((b) => b.id))) break;
    const put = await putOver(env, schedKey, JSON.stringify(sched), {
      httpMetadata: { contentType: 'application/json' },
    }, obj.etag);
    if (put) { follow = { sched_was: obj.etag, sched_etag: put.etag }; break; }
    if (attempt === 3) console.log('room rename lost the schedule retry race for tournament', t.id);
  }
  // The room's games carry its name in their public copies, and the round
  // shards hold those: rewrite them and force the rebuild, as moveFile
  // does, so set pages (which label buzzes from the shards) follow too.
  const { results: games } = await env.DB.prepare(
    "SELECT id FROM files WHERE tournament_id = ?1 AND bucket_id = ?2 AND kind IN ('qbj', 'combined') AND error IS NULL"
  ).bind(t.id, bucketId).all();
  const rewrote = await Promise.all(games.map(async (f) => {
    const pobj = await env.DATA.get(pubGameKey(t.id, f.id));
    const entry = pobj ? await pobj.json().catch(() => null) : null;
    if (!entry || entry.room === roomName) return false;
    await putPubGame(env, t.id, { ...entry, room: roomName });
    return true;
  }));
  // game rows on the public page carry the room's name either way
  await (rewrote.some(Boolean) ? forceRebuild(env, t.id) : markPub(env, t.id));
  return json(env, { id: bucketId, room_name: roomName, ...follow });
}

/* Text-free per-question category map (t/<tid>/catmap.json, {rounds:
   {"<n>": {t: [{c, s} | null, ...], b: [...]}}}), extracted from
   qbreader-format JSON packets at upload time. It powers the public
   categories tab without exposing any question text; docx packets carry
   no category data, so their rounds simply stay absent. One packet at a
   time touches a round, but two rounds can land at once, so this one
   keeps its conditional-write retry. */

// Primary categories we recognize inside ACF/YAPP metadata strings
// ("History - World, Author" / "Author, History - World" / "Physics,
// Author"). Keys are lowercase, values the canonical display form, so
// differently-cased tags land in one bucket; "Pop Culture" reads as
// Trash so a set mixing the two names stays one bucket.
const META_CATS = new Map([
  ['literature', 'Literature'], ['history', 'History'], ['science', 'Science'],
  ['fine arts', 'Fine Arts'], ['religion', 'Religion'], ['mythology', 'Mythology'],
  ['philosophy', 'Philosophy'], ['social science', 'Social Science'],
  ['current events', 'Current Events'], ['geography', 'Geography'],
  ['other academic', 'Other Academic'], ['trash', 'Trash'], ['pop culture', 'Trash'],
  // newer distributions (2026 Terrapin) tag Religion and Mythology's share
  // "Beliefs (Narratives and Practices)"; Beliefs is one category, its
  // half kept as the subcategory when the tag names it ("Beliefs -
  // Narratives")
  ['beliefs', 'Beliefs'], ['beliefs (narratives and practices)', 'Beliefs'],
]);

// Bare distribution labels ("American History", "Physics", "Painting /
// Sculpture", "Other") used by sets that tag each question with a single
// label instead of ACF-style metadata. Field labels map onto their
// primary category; "<Sub> History/Literature/Science/Fine Arts" splits
// on the suffix ("Any" reads as no subcategory).
const SCIENCE_FIELDS = new Set(['physics', 'chemistry', 'biology', 'math',
  'astronomy', 'computer science', 'earth science', 'engineering']);
const ARTS_FIELDS = new Set(['painting / sculpture', 'painting/sculpture',
  'painting', 'sculpture', 'classical music', 'music', 'opera', 'jazz',
  'architecture', 'film', 'photography', 'dance', 'musicals']);
const SOCIAL_FIELDS = new Set(['political science', 'economics', 'psychology',
  'sociology', 'anthropology', 'linguistics']);
// "Social Science" before "Science": "Other Social Science" is social
const LABEL_SUFFIXES = [[' social science', 'Social Science'],
  [' history', 'History'], [' literature', 'Literature'],
  [' fine arts', 'Fine Arts'], [' science', 'Science']];

function categoryFromLabel(label) {
  const lower = label.toLowerCase();
  if (lower === 'other') return { c: 'Other Academic', s: '' };
  if (SCIENCE_FIELDS.has(lower)) return { c: 'Science', s: label };
  if (ARTS_FIELDS.has(lower)) return { c: 'Fine Arts', s: label };
  if (SOCIAL_FIELDS.has(lower)) return { c: 'Social Science', s: label };
  for (const [suffix, cat] of LABEL_SUFFIXES) {
    if (lower.length > suffix.length && lower.endsWith(suffix)) {
      const sub = label.slice(0, label.length - suffix.length).trim();
      // a sub that is itself a primary category ("Science History") means
      // the label reads backwards — let the vocabulary sort it out
      if (META_CATS.has(sub.toLowerCase())) break;
      return { c: cat, s: sub.toLowerCase() === 'any' ? '' : sub };
    }
  }
  return null;
}

// One comma-chunk of a metadata string. Dash-separated segments (plain
// hyphen needs spaces; en/em dashes don't) are scanned for a primary
// category — it may sit anywhere ("Author - History - European"), and
// whatever follows it is the subcategory, kept in the set's own words.
// A chunk with no dashes falls back to the bare-label vocabulary.
// Beliefs' halves on their own: 2026 Terrapin tags those questions just
// "Narratives" or "Practices" (after the writers' initials). Matched only
// as a whole comma-chunk, where the bare word can't be anything else.
const BELIEF_HALVES = new Map([['narratives', 'Narratives'], ['practices', 'Practices']]);

function categoryFromChunk(chunk) {
  const half = BELIEF_HALVES.get(chunk.toLowerCase());
  if (half) return { c: 'Beliefs', s: half };
  const segs = chunk.split(/\s+-\s+|\s*[–—]\s*/)
    .map((s) => s.trim()).filter(Boolean);
  for (let i = 0; i < segs.length; i++) {
    const canon = META_CATS.get(segs[i].toLowerCase());
    if (canon) return { c: canon, s: segs.slice(i + 1).join(' - ') };
  }
  return segs.length === 1 ? categoryFromLabel(segs[0]) : null;
}

// Last-resort vocabulary for tags nothing above understood: real-world
// subcategory spellings ("Euro Lit", "AmHist", "Bio", "Theology"...)
// collected from qbreader's packet-parser standardize-subcats table
// (github.com/qbreader/packet-parser), mapped onto qb-td display
// categories. Matched by token subset over the whole metadata string,
// so separators, author names, and word order don't matter. A few
// packet-parser spellings that are common surnames or lone generic
// words (Law, Rock, R&B, Soul, Culture, Thought, Stories, Practices,
// Performance) are deliberately left out — down here a false positive
// is worse than an uncategorized question.
const CAT_VOCAB = [
  // Literature
  ['American Lit|AmLit|US Literature|US Lit|U.S. Literature|Miscellaneous American', 'Literature', 'American'],
  ['British Lit|Brit Lit|Anglo Lit|British Literature|British Miscellaneous', 'Literature', 'British'],
  ['Ancient Literature|Classical Literature', 'Literature', 'Classical'],
  ['European Lit|Euro Lit|EuroLit|European/World Lit|European Literature', 'Literature', 'European'],
  ['World Lit|World Literature', 'Literature', 'World'],
  ['Other Lit|Mixed Lit|Any Lit|Misc Lit|Misc Literature|Miscellaneous Literature|Literary Criticism|Nonfiction|Essay|Other Literature', 'Literature', 'Other'],
  ['Literature Shakespeare', 'Literature', 'European'],
  ['Drama', 'Literature', 'Drama'], ['Poetry', 'Literature', 'Poetry'],
  ['Long Fiction', 'Literature', 'Long Fiction'], ['Short Fiction', 'Literature', 'Short Fiction'],
  // History
  ['American Hist|AmHist|US Hist|US History|U.S. History|American History', 'History', 'American'],
  ['Ancient History|Classical History', 'History', 'Ancient'],
  ['British History|BritHist|European Hist|Euro History|Europe History|Continental History|ContHist|Mediterranean History|Other Western History|European History', 'History', 'European'],
  ['World Hist|International Hist|Commonwealth History|Commonwealth/Misc|African History|Asian History|World History', 'History', 'World'],
  ['Misc History|Misc. History|Mixed History|Any History|Other History|Historiography|Archaeology|Historio/Archaeo|Zeitgeist', 'History', 'Other'],
  // Science
  ['Bio|Biology|Botany', 'Science', 'Biology'],
  ['Chem|Chemistry', 'Science', 'Chemistry'],
  ['Phys|Physics', 'Science', 'Physics'],
  ['Math|Mathematics|Statistics', 'Science', 'Math'],
  ['Astro|Astronomy', 'Science', 'Astronomy'],
  ['Computer Science|CompSci', 'Science', 'Computer Science'],
  ['Earth Science|Earth Sci|Earth|Atmospheric Science|Environmental Science|Ocean Science', 'Science', 'Earth Science'],
  ['Engineering', 'Science', 'Engineering'],
  ['Other Sci|OSci|Misc Science|Misc. Science|Science Tech|Science History|Science Culture|Science Academic|Science African|Science Applied/Eng|Other Science', 'Science', 'Other'],
  // Fine Arts
  ['Painting', 'Fine Arts', 'Painting'], ['Sculpture', 'Fine Arts', 'Sculpture'],
  ['Visual FA|Visual Fine Art|Visual Fine Arts|Visual Arts|Visual Art|European Art|World Art', 'Fine Arts', 'Visual'],
  ['Auditory FA|Auditory Fine Art|Auditory Fine Arts|Audial Fine Arts|Auditory Arts|Auditory Art', 'Fine Arts', 'Auditory'],
  ['Classical Music|Fine Arts Music', 'Fine Arts', 'Classical Music'],
  ['Photography', 'Fine Arts', 'Photography'], ['Architecture', 'Fine Arts', 'Architecture'],
  ['Film', 'Fine Arts', 'Film'], ['Jazz', 'Fine Arts', 'Jazz'],
  ['Opera', 'Fine Arts', 'Opera'], ['Musicals', 'Fine Arts', 'Musicals'],
  ['Dance|Ballet', 'Fine Arts', 'Dance'], ['Theatre|Theater', 'Fine Arts', 'Theater'],
  ['Other Arts|Other Fine Art|Misc. FA|Misc Art|Misc. Art|Any Art|OArts|OArt|OtherArt|OVisArt|OAudArt|Performing Arts|Fashion|Other Fine Arts', 'Fine Arts', 'Other'],
  // RMP
  ['Rel|Theology|Buddhism|Hinduism|Islam|Bible|New Testament|Hebrew Bible|Christian Practice|Jewish Practice|Bible/Christianity', 'Religion', ''],
  ['Myth|Legends|Misc Belief', 'Mythology', ''],
  ['Phil/Thought|PhilO', 'Philosophy', ''],
  // Social Science
  ['Econ|Economics|Economy|Economic', 'Social Science', 'Economics'],
  ['Psych|Psychology', 'Social Science', 'Psychology'],
  ['Linguistics', 'Social Science', 'Linguistics'],
  ['Sociology', 'Social Science', 'Sociology'],
  ['Anthro|Anthropology', 'Social Science', 'Anthropology'],
  ['Political Science', 'Social Science', 'Political Science'],
  ['Other Social Science', 'Social Science', 'Other'],
  // the rest
  ['CE|Modern World', 'Current Events', ''],
  ['Geo', 'Geography', ''],
  ["Misc. Academic|Mixed Academic|Miscellaneous|General Knowledge|Writer's Choice|Writer’s Choice|My Choice|OA", 'Other Academic', ''],
  ['Movies', 'Trash', 'Movies'], ['Pop Music', 'Trash', 'Music'],
  ['Sports', 'Trash', 'Sports'], ['TV|Small Screen|Television', 'Trash', 'Television'],
  ['Video Games', 'Trash', 'Video Games'],
  ['Comic|Comics|Manga|Popular Culture|Other Pop Culture', 'Trash', 'Other'],
];

const metaTokens = (s) => s.toLowerCase().replace(/[–—()]/g, ' ')
  .split(/[\s\/,;:.&-]+/).filter(Boolean);

// compiled once: every spelling as a token list, most words first so
// "Classical Music" wins over a hypothetical one-word cousin
const VOCAB = CAT_VOCAB
  .flatMap(([spellings, c, s]) =>
    spellings.split('|').map((sp) => ({ tokens: metaTokens(sp), c, s })))
  .sort((a, b) => b.tokens.length - a.tokens.length);

function categoryFromVocab(meta) {
  const tokens = new Set(metaTokens(meta));
  for (const v of VOCAB) {
    if (v.tokens.every((t) => tokens.has(t))) return { c: v.c, s: v.s };
  }
  return null;
}

// A tag without its writer: ACF-style metadata leads with who wrote the
// question ("Jordan Patel, Visual Culture"), sometimes as initials ("JP,
// ..."). The first comma-segment is dropped when it reads as a person's
// name and something follows it. A name is initials, or two to four
// capitalized words (particles like "van" or "de" allowed), none of them
// a word the category vocabulary knows — so "CE, Politics" and "Visual
// Arts, Film" stay whole. One capitalized word ("Politics") is too often
// a topic to count.
const NAME_PARTICLES = new Set(['de', 'da', 'di', 'del', 'della', 'der', 'van', 'von', 'la', 'le', 'du', 'bin', 'ibn', 'al', 'y']);
let vocabWords = null;
// several writers share a tag as "JPMT/AY", "IBP/MS" or "Ann Lee & Bo
// Kim": each of them must read as a name
function looksLikeName(seg) {
  const writers = seg.split(/\s*[\/&]\s*|\s+and\s+/).filter(Boolean);
  return writers.length > 0 && writers.every(looksLikeOneName);
}
function looksLikeOneName(seg) {
  if (!vocabWords) {
    vocabWords = new Set([...META_CATS.keys()].flatMap(metaTokens)
      .concat(VOCAB.flatMap((v) => v.tokens)));
  }
  const words = seg.trim().split(/\s+/).filter(Boolean);
  if (!words.length || words.length > 4) return false;
  let named = 0, initialsOnly = true;
  for (const w of words) {
    if (NAME_PARTICLES.has(w.toLowerCase())) continue;
    if (vocabWords.has(w.toLowerCase().replace(/[.'’]/g, ''))) return false;
    const initials = /^(\p{Lu}\.?){1,4}$/u.test(w);
    const word = /^\p{Lu}[\p{Ll}\p{Lu}'’-]*\p{Ll}[\p{L}'’-]*\.?$/u.test(w);
    if (!initials && !word) return false;
    if (!initials) initialsOnly = false;
    named++;
  }
  return named >= 2 || (named === 1 && initialsOnly);
}
export function tagWithoutWriter(meta) {
  if (typeof meta !== 'string') return '';
  const parts = meta.split(',').map((p) => p.trim()).filter(Boolean);
  return (parts.length > 1 && looksLikeName(parts[0]) ? parts.slice(1) : parts).join(', ');
}

export function categoryFromMetadata(meta) {
  if (typeof meta !== 'string' || !meta) return null;
  let best = null;
  for (const part of meta.split(',')) {
    const cand = categoryFromChunk(part.trim());
    // a part carrying a subcategory beats one without
    if (cand && (!best || (cand.s && !best.s))) best = cand;
  }
  return best || categoryFromVocab(meta);
}

// Round entry shape: {t: [{c, s} | null, ...], b: [{c, s, d?} | null, ...]}
// — tossup and bonus categories by packet position. `d` is a bonus's
// difficulty marks, one e/m/h letter per part in packet order, from the
// packet's own difficultyModifiers (MODAQ / qbreader JSON; YAPP writes
// them from "[10e]"-style markers); absent when the packet has none.
// Maps written before bonuses were extracted store a bare tossup array;
// readers accept both.
// a question whose tag nothing recognizes keeps the tag itself (`u`),
// minus the writer's name, so the Categories tab can list it under
// Unknown instead of leaving it out
const questionCat = (q) => {
  if (!q) return null;
  if (typeof q.category === 'string' && q.category) {
    return { c: q.category, s: typeof q.subcategory === 'string' ? q.subcategory : '' };
  }
  const meta = typeof q.metadata === 'string' ? q.metadata.replace(/<[^>]*>/g, '').trim() : '';
  if (!meta) return null;
  return categoryFromMetadata(meta) || { u: tagWithoutWriter(meta).slice(0, 120) };
};
const bonusMarksOf = (q) => {
  const m = q && Array.isArray(q.difficultyModifiers) ? q.difficultyModifiers : null;
  if (!m || !m.length) return '';
  const d = m.map((x) => String(x || '').trim().toLowerCase().charAt(0)).join('');
  return d.length === m.length && /^[emh]+$/.test(d) ? d : '';
};
// a bonus's entry: its category, with its e/m/h marks when it has them
const bonusCat = (q) => {
  const c = questionCat(q);
  const d = bonusMarksOf(q);
  return c && d ? { ...c, d } : c;
};

export function packetCategories(body, filename) {
  if (!/\.json$/i.test(filename)) return null;
  let parsed;
  try { parsed = JSON.parse(new TextDecoder().decode(body)); } catch (e) { return null; }
  if (!parsed || !Array.isArray(parsed.tossups) || !parsed.tossups.length) return null;
  const t = parsed.tossups.map(questionCat);
  const b = (Array.isArray(parsed.bonuses) ? parsed.bonuses : []).map(bonusCat);
  return t.some(Boolean) || b.some(Boolean) ? { t, b } : null;
}

/* ---------- .docx packets: YAPP's parse, kept ----------
   A .docx packet is read through YAPP, the public parser MODAQ's own demo
   uses. It used to be read again by every reader, viewer and backfill
   that needed its questions, each one a call to YAPP. Now the first parse
   is kept: YAPP's JSON goes into R2 beside the packet (parsed/ for
   packet/, encrypted the same way), stamped with the etag of the file it
   was made from, and every route that hands out the questions hands out
   that JSON. The upload makes it, so YAPP sees a packet once; a packet
   from before (or one YAPP couldn't be reached for) gets it the first
   time anything asks. A file YAPP refuses (a 4xx: not a packet it can
   read) is remembered as refused under the same etag and not sent again.
   The .docx itself stays as it was, for the downloads.
   YAPP takes about three requests in a burst, then answers 429 with
   Retry-After: 1 (measured 10/24/2026), so a 429 waits and tries again
   (a viewer opening every round at once still ends with every parse
   kept), and rebuildCatmap spaces its rounds out (YAPP_GAP_MS). Any
   other failure is not retried: the caller falls back as described. */
const YAPP_URL = 'https://www.quizbowlreader.com/yapp/api/parse?modaq=true';
const YAPP_TIMEOUT_MS = 20000;
const YAPP_TRIES = 4;
const YAPP_GAP_MS = 400;
const isDocx = (name) => /\.docx$/i.test(String(name));
const parsedKeyOf = (key) => String(key).replace(/^([ts]\/[^/]+\/)packet\//, '$1parsed/');

// One YAPP parse of `body`: {text} (its JSON), or {status} — the HTTP
// status, 0 when YAPP couldn't be reached.
async function yappParse(env, body, tries) {
  let res;
  try {
    for (let i = 1; ; i++) {
      res = await fetch(env.YAPP_URL || YAPP_URL, { method: 'POST', body, signal: AbortSignal.timeout(YAPP_TIMEOUT_MS) });
      if (res.status !== 429 || i >= tries) break;
      await res.arrayBuffer().catch(() => {});
      const wait = Math.min(5, Number(res.headers.get('retry-after')) || 1);
      await new Promise((r) => setTimeout(r, wait * 1000 + 100));
    }
    if (!res.ok) { await res.arrayBuffer().catch(() => {}); return { status: res.status }; }
    return { text: await res.text() };
  } catch (e) {
    return { status: 0 };
  }
}
const yappRefused = (status) => status >= 400 && status < 500 && status !== 429;

// The kept parse of the .docx packet at `key`, whose stored copy has
// `etag`: {text} (YAPP's JSON), {failed: status} when YAPP refused this
// copy, or null when there is none to give — not a .docx, or YAPP not
// reached this time. Without a kept parse YAPP is asked (`tries` times on
// a 429), with `plain` (the packet's bytes) when the caller has them
// and the stored copy otherwise; make: false only looks.
async function parsedPacket(env, key, etag, rawKey, { plain = null, tries = YAPP_TRIES, make = true } = {}) {
  if (!isDocx(key) || !etag) return null;
  const pkey = parsedKeyOf(key);
  const kept = await env.DATA.get(pkey);
  const meta = (kept && kept.customMetadata) || {};
  if (kept && meta.src === etag) {
    if (meta.fail) return { failed: Number(meta.fail) };
    return { text: new TextDecoder().decode(await readBlob(kept, rawKey)) };
  }
  if (!make) return null;
  let body = plain;
  if (!body) {
    const obj = await env.DATA.get(key);
    if (!obj || obj.etag !== etag) return null; // replaced meanwhile: the new copy's to parse
    body = await readBlob(obj, rawKey);
  }
  const out = await yappParse(env, body, tries);
  if (out.text !== undefined) {
    await putBlob(env, pkey, out.text, 'application/json', rawKey, { customMetadata: { src: etag } });
    return { text: out.text };
  }
  if (yappRefused(out.status)) {
    await putBlob(env, pkey, '', 'application/json', rawKey, { customMetadata: { src: etag, fail: String(out.status) } });
    return { failed: out.status };
  }
  return null;
}

// A packet's questions as the routes that read them answer: YAPP's JSON
// for a .docx (made here if need be), 422 for one YAPP refused, and the
// stored file itself otherwise — a JSON packet, or a .docx YAPP couldn't
// be reached for, which the browser then sends to YAPP as it always has.
async function packetQuestionsResponse(env, obj, key, rawKey, filename) {
  const parsed = await parsedPacket(env, key, obj.etag, rawKey);
  if (parsed && parsed.text !== undefined) {
    return new Response(parsed.text, { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders(env) } });
  }
  if (parsed && parsed.failed) return err(env, 422, 'the packet parser could not read this packet (' + parsed.failed + ')');
  return blobResponseDec(env, obj, rawKey, filename);
}

// A packet's categories, from its bytes (`plain`) for a JSON packet and
// from its kept parse for a .docx, so each tossup and bonus keeps the
// place MODAQ reads it in, and YAPP's metadata (the packet's <Category,
// Subcategory> tags) is read as a JSON packet's would be. Answers the
// map, null when the packet has no categories (or YAPP refused it), or
// throws when YAPP can't be reached, so a backfill knows to try again.
async function packetCategoriesOf(env, key, etag, rawKey, name, plain, tries = YAPP_TRIES) {
  if (!isDocx(name)) return packetCategories(plain || await readBlob(await env.DATA.get(key), rawKey), name);
  const parsed = await parsedPacket(env, key, etag, rawKey, { plain, tries });
  if (!parsed) throw new Error('YAPP unreachable');
  if (parsed.failed) return null;
  return packetCategories(new TextEncoder().encode(parsed.text), 'yapp.json');
}

// Parser generation, stamped into R2 custom metadata on every catmap
// write. Bump it when categoryFromMetadata learns new formats: maps
// written by an older parser then read as stale and the dashboard load
// backfills them, so already-uploaded tournaments pick up the
// improvement without a re-upload.
// '3': bonuses carry their e/m/h difficulty marks.
// '4': Beliefs is a category; unrecognized tags are kept (`u`).
// '5': bare "Narratives" / "Practices" are Beliefs; slash-joined writers.
// '6': .docx packets too, through YAPP (packetCategoriesOf).
const CATMAP_VERSION = '6';
const CATMAP_RETRY_MS = 10 * 60 * 1000;

// The "checked, nothing found" map rebuildCatmap leaves. It is the only
// empty map ever stored (the other writers add a round or delete the
// blob), so a stored map longer than this has a round, and the public
// state can tell from the object's size alone, without a parse.
const EMPTY_CATMAP = JSON.stringify({ rounds: {} });
const catmapHasRounds = (obj) => Boolean(obj) && obj.size > EMPTY_CATMAP.length;

// Backfill for packets uploaded before category extraction existed (or
// before the current parser understood their format): recompute the
// whole map from the stored packets. Triggered from the dashboard load
// when the map is missing or version-stale; writes the empty marker
// (EMPTY_CATMAP) when nothing has categories so the attempt isn't
// repeated every load.
async function rebuildCatmap(env, t) {
  const tid = t.id;
  const { results } = await env.DB.prepare(
    'SELECT number, packet_r2_key, packet_name FROM rounds WHERE tournament_id = ?1'
  ).bind(tid).all();
  const map = { rounds: {} };
  let failed = false;
  for (const row of results) {
    if (!/\.(json|docx)$/i.test(row.packet_name)) continue;
    const key = row.packet_r2_key;
    let cats = null;
    if (isDocx(row.packet_name)) {
      // the kept parse when there is one; YAPP, spaced out, when not
      const head = await env.DATA.head(key);
      if (!head) continue;
      const rawKey = await blobKey(t, key);
      let parsed = await parsedPacket(env, key, head.etag, rawKey, { make: false });
      if (!parsed) {
        await new Promise((r) => setTimeout(r, YAPP_GAP_MS));
        parsed = await parsedPacket(env, key, head.etag, rawKey, { tries: YAPP_TRIES });
      }
      if (!parsed) {
        console.log('catmap round', row.number, 'of tournament', tid, 'YAPP unreachable');
        failed = true;
      } else if (parsed.text !== undefined) cats = packetCategories(new TextEncoder().encode(parsed.text), 'yapp.json');
    } else {
      const obj = await env.DATA.get(key);
      if (!obj) continue;
      cats = packetCategories(await readBlob(obj, await blobKey(t, key)), row.packet_name);
    }
    if (cats) map.rounds[String(row.number)] = cats;
  }
  // replacement and tiebreaker questions games have read (tbCatsOf)
  try {
    const read = await readTbPool(env, TB_READ_KEY(tid), t.ckey);
    const tb = tbCatsOf(read.pool.tossups, read.pool.bonuses);
    if (Object.keys(tb.t).length || Object.keys(tb.b).length) map.tb = tb;
  } catch (e) { console.log('catmap replacement lists unreadable for tournament', tid); }
  // a round YAPP couldn't be reached for keeps the map stale, so a later
  // load tries again — that round only, the others' parses being kept,
  // and not before CATMAP_RETRY_MS (a refused packet is not retried)
  await env.DATA.put(`t/${tid}/catmap.json`, JSON.stringify(map), {
    httpMetadata: { contentType: 'application/json' },
    customMetadata: failed ? { v: 'retry', at: String(Date.now()) } : { v: CATMAP_VERSION },
  });
  await markPub(env, tid);
}

/* Replacement and tiebreaker questions in the category map: a game's qbj
   names one it read by its pool id (qbtd_tiebreaker), not by a packet
   number, so the round lists can't place it. The map's `tb` lists do,
   {tb: {t: {TU1: {c, s}}, b: {B1: {c, s, d?}}}}, from the same tags a
   packet question has. Only questions a game has read are listed (the
   tiebreaker log's own moment, logTbUses), so the public map says nothing
   of the spare questions still to come; an entry stays once written, as
   the games that read the question do. */
const hasTbCats = (map) => Boolean(map && map.tb && typeof map.tb === 'object'
  && (Object.keys(map.tb.t || {}).length || Object.keys(map.tb.b || {}).length));
function tbCatsOf(tossups, bonuses) {
  const t = {};
  const b = {};
  for (const q of tossups || []) { const c = q && typeof q.id === 'string' ? questionCat(q) : null; if (c) t[q.id] = c; }
  for (const q of bonuses || []) { const c = q && typeof q.id === 'string' ? bonusCat(q) : null; if (c) b[q.id] = c; }
  return { t, b };
}
async function addTbCats(env, tid, tossups, bonuses) {
  const add = tbCatsOf(tossups, bonuses);
  if (!Object.keys(add.t).length && !Object.keys(add.b).length) return;
  const key = `t/${tid}/catmap.json`;
  for (let attempt = 0; attempt < 4; attempt++) {
    const cur = await env.DATA.get(key);
    let map = { rounds: {} };
    if (cur) {
      map = await cur.json().catch(() => ({ rounds: {} }));
      if (!map || typeof map.rounds !== 'object') map = { rounds: {} };
    }
    const tb = map.tb && typeof map.tb === 'object' ? map.tb : {};
    const next = { t: { ...(tb.t || {}), ...add.t }, b: { ...(tb.b || {}), ...add.b } };
    if (JSON.stringify(next) === JSON.stringify({ t: tb.t || {}, b: tb.b || {} })) return; // all there already
    map.tb = next;
    // a map made here has no round checked yet: stamped old, so the next
    // dashboard load rebuilds it (rebuildCatmap, which keeps these lists)
    const v = cur ? (cur.customMetadata || {}).v || '1' : '1';
    const onlyIf = cur ? { etagMatches: cur.etag } : { etagDoesNotMatch: '*' };
    try {
      const put = await env.DATA.put(key, JSON.stringify(map), {
        httpMetadata: { contentType: 'application/json' },
        customMetadata: { ...(cur ? cur.customMetadata || {} : {}), v },
        onlyIf,
      });
      if (put) { await markPub(env, tid); return; }
    } catch (e) { /* precondition failed -> retry */ }
  }
  console.log('catmap replacement lists lost the retry race for tournament', tid);
}

// mark: false when the caller flags the tournament itself afterwards (a
// set's fan-out, which flags all its mirrors in one statement).
async function updateCatmap(env, tid, round, cats, mark = true) {
  const key = `t/${tid}/catmap.json`;
  for (let attempt = 0; attempt < 4; attempt++) {
    const cur = await env.DATA.get(key);
    let map = { rounds: {} };
    if (cur) {
      map = await cur.json().catch(() => ({ rounds: {} }));
      if (!map || typeof map.rounds !== 'object') map = { rounds: {} };
    }
    if (cats) map.rounds[String(round)] = cats;
    else if (cur) delete map.rounds[String(round)]; // replacement without categories clears the round
    else return; // nothing stored, nothing to clear
    if (!Object.keys(map.rounds).length && !hasTbCats(map)) {
      // an empty map reads as "no categories": drop the blob so the tab hides
      if (cur) { await env.DATA.delete(key); if (mark) await markPub(env, tid); }
      return;
    }
    // merging one round into a map an older parser wrote must not mark
    // the whole map current — keep its version so the backfill still
    // rebuilds the other rounds; only rebuildCatmap certifies current
    const v = cur ? (cur.customMetadata || {}).v || '1' : CATMAP_VERSION;
    const onlyIf = cur ? { etagMatches: cur.etag } : { etagDoesNotMatch: '*' };
    try {
      const put = await env.DATA.put(key, JSON.stringify(map), {
        httpMetadata: { contentType: 'application/json' },
        customMetadata: { v },
        onlyIf,
      });
      if (put) { if (mark) await markPub(env, tid); return; }
    } catch (e) { /* precondition failed -> retry */ }
  }
  console.log('catmap update lost the retry race for tournament', tid);
}

async function pubCats(env, slug) {
  const t = await getPublishedTournament(env, slug);
  if (!t) return err(env, 404, 'not found');
  const obj = await env.DATA.get(`t/${t.id}/catmap.json`);
  if (!obj) return err(env, 404, 'no categories');
  return blobResponse(env, obj, null, pubCache(t));
}

async function uploadPacket(request, url, env, t) {
  // a set's site plays the set's packets: a fix is the editors' to upload,
  // so every site gets it and the set's stats stay one set of questions
  if (t.set_id) return err(env, 403, 'this tournament plays its set\'s packets: ask the set\'s editors to upload a fix');
  const id = t.id;
  const round = Number(url.searchParams.get('round'));
  if (!Number.isInteger(round) || round < 1 || round > 999) return err(env, 400, 'bad round');
  // the key a safe filename; the round's packet_name the file's own name
  const filename = cleanFilename(url.searchParams.get('name'));
  const name = packetName(url.searchParams.get('name'));

  const body = await request.arrayBuffer();
  if (!body.byteLength) return err(env, 400, 'empty body');
  if (body.byteLength > MAX_PACKET) return err(env, 413, 'packet too large');

  let key = `t/${id}/packet/${round}/${filename}`;
  // another round reading this very blob (a move, or a packet split in
  // halves across two rounds) keeps it: the new file goes beside it
  const { results: shared } = await env.DB.prepare(
    'SELECT 1 AS ok FROM rounds WHERE tournament_id = ?1 AND packet_r2_key = ?2 AND number != ?3 LIMIT 1'
  ).bind(id, key, round).all();
  if (shared.length) key = `t/${id}/packet/${round}/${Date.now().toString(36)}-${filename}`;
  // encrypted at rest; category extraction below reads the plaintext body
  // (and for a .docx keeps YAPP's parse of it, for every later reader)
  const stored = await putBlob(env, key, body,
    request.headers.get('Content-Type') || 'application/octet-stream', t.ckey);
  await env.DB.prepare(
    'INSERT INTO rounds (tournament_id, number, packet_r2_key, packet_name) VALUES (?1, ?2, ?3, ?4) ' +
    'ON CONFLICT(tournament_id, number) DO UPDATE SET packet_r2_key = ?3, packet_name = ?4'
  ).bind(id, round, key, name).run();
  let cats = null;
  try { cats = await packetCategoriesOf(env, key, stored.etag, t.ckey, name, body); } catch (e) { console.log('catmap upload:', e.message); }
  await updateCatmap(env, id, round, cats);
  await dropBuzzRounds(env, id, [round]);
  await markPub(env, id); // packet_rounds rides the published state
  // every room may already have started the current round, waiting only
  // on this packet (auto-advance)
  if (round === t.current_round + 1
    || (t.bracket_rounds !== null && t.bracket_rounds !== undefined && round > t.current_round)) {
    await maybeAdvance(env, id);
  }
  return json(env, { round, filename: name });
}

// POST /a/:secret/packets/move {from, to}: a round's packet to another
// round, swapped with the packet there or moved when it has none, its
// categories with it. Games stay in their rounds. A set's mirror keeps its
// rounds, since the set re-points them by number (mirrorsOpenFor).
async function movePacket(request, env, t) {
  let body;
  try { body = await request.json(); } catch (e) { return err(env, 400, 'bad json'); }
  const from = Number(body && body.from);
  const to = Number(body && body.to);
  if (![from, to].every((n) => Number.isInteger(n) && n >= 1 && n <= 999) || from === to) return err(env, 400, 'bad rounds');
  // a set's site moves its packets too: a fix its editors upload finds the
  // packet by its key wherever it sits (mirrorsOpenFor), not by round
  const { results } = await env.DB.prepare(
    'SELECT number, packet_r2_key, packet_name FROM rounds WHERE tournament_id = ?1 AND number IN (?2, ?3)'
  ).bind(t.id, from, to).all();
  const a = results.find((r) => r.number === from);
  const b = results.find((r) => r.number === to);
  if (!a) return err(env, 404, 'no packet in round ' + from);
  const point = (n, r) => env.DB.prepare(
    'UPDATE rounds SET packet_r2_key = ?3, packet_name = ?4 WHERE tournament_id = ?1 AND number = ?2'
  ).bind(t.id, n, r.packet_r2_key, r.packet_name);
  await env.DB.batch(b ? [point(from, b), point(to, a)] : [
    env.DB.prepare('INSERT INTO rounds (tournament_id, number, packet_r2_key, packet_name) VALUES (?1, ?2, ?3, ?4)')
      .bind(t.id, to, a.packet_r2_key, a.packet_name),
    env.DB.prepare('DELETE FROM rounds WHERE tournament_id = ?1 AND number = ?2').bind(t.id, from),
  ]);
  await swapCatmap(env, t.id, from, to);
  await dropBuzzRounds(env, t.id, [from, to]);
  await markPub(env, t.id);
  // as an upload does: rooms may be waiting on this round's packet
  if (to === t.current_round + 1
    || (t.bracket_rounds !== null && t.bracket_rounds !== undefined && to > t.current_round)) {
    await maybeAdvance(env, t.id);
  }
  return json(env, { from, to, swapped: Boolean(b) });
}

// POST /a/:secret/packets/copy {from, to}: round `to` reads the packet
// round `from` reads (the same blob, its categories with it), for a packet
// played in halves on two rounds. Tiebreaker packets are rounds past
// TB_ROUND, so either end may be one. Refused once `to` has a game.
async function copyPacket(request, env, t) {
  let body;
  try { body = await request.json(); } catch (e) { return err(env, 400, 'bad json'); }
  const from = Number(body && body.from);
  const to = Number(body && body.to);
  if (![from, to].every((n) => Number.isInteger(n) && n >= 1 && n <= 999) || from === to) return err(env, 400, 'bad rounds');
  const [{ results }, { results: played }] = await Promise.all([
    env.DB.prepare('SELECT packet_r2_key, packet_name FROM rounds WHERE tournament_id = ?1 AND number = ?2').bind(t.id, from).all(),
    env.DB.prepare("SELECT 1 AS ok FROM files WHERE tournament_id = ?1 AND round = ?2 AND kind IN ('qbj', 'combined') AND error IS NULL LIMIT 1").bind(t.id, to).all(),
  ]);
  if (!results.length) return err(env, 404, 'no packet in round ' + from);
  if (played.length) return err(env, 409, (to > TB_ROUND ? 'Tiebreaker ' + (to - TB_ROUND) : 'Round ' + to) + ' already has games');
  const a = results[0];
  // served resets as chooseSetPacket's does: nobody here was handed this one in `to`
  await env.DB.prepare(
    'INSERT INTO rounds (tournament_id, number, packet_r2_key, packet_name) VALUES (?1, ?2, ?3, ?4) ' +
    'ON CONFLICT(tournament_id, number) DO UPDATE SET packet_name = ?4, ' +
    'served = CASE WHEN packet_r2_key = ?3 THEN served ELSE 0 END, packet_r2_key = ?3'
  ).bind(t.id, to, a.packet_r2_key, a.packet_name).run();
  const cur = await env.DATA.get(`t/${t.id}/catmap.json`);
  const map = cur ? await cur.json().catch(() => null) : null;
  await updateCatmap(env, t.id, to, (map && map.rounds && map.rounds[String(from)]) || null);
  await dropBuzzRounds(env, t.id, [to]);
  await markPub(env, t.id);
  if (to === t.current_round + 1
    || (t.bracket_rounds !== null && t.bracket_rounds !== undefined && to > t.current_round)) {
    await maybeAdvance(env, t.id);
  }
  return json(env, { from, to });
}

// POST /a/:secret/packets/clear {round}: round (or tiebreaker slot) reads
// no packet. The file stays where it is: another round may read it, and the
// hub keeps a copy of the TD's own as a staged chip. Refused once the round
// has a game, which was read from what is there.
async function clearPacket(request, env, t) {
  let body;
  try { body = await request.json(); } catch (e) { return err(env, 400, 'bad json'); }
  const round = Number(body && body.round);
  if (!Number.isInteger(round) || round < 1 || round > 999) return err(env, 400, 'bad round');
  const { results: played } = await env.DB.prepare(
    "SELECT 1 AS ok FROM files WHERE tournament_id = ?1 AND round = ?2 AND kind IN ('qbj', 'combined') AND error IS NULL LIMIT 1"
  ).bind(t.id, round).all();
  if (played.length) return err(env, 409, (round > TB_ROUND ? 'Tiebreaker ' + (round - TB_ROUND) : 'Round ' + round) + ' already has games');
  await env.DB.prepare('DELETE FROM rounds WHERE tournament_id = ?1 AND number = ?2').bind(t.id, round).run();
  await updateCatmap(env, t.id, round, null);
  await dropBuzzRounds(env, t.id, [round]);
  await markPub(env, t.id);
  return json(env, { round });
}

// Swap two rounds' entries in the category map (a missing one swaps as
// missing), under the same etag retry as updateCatmap.
async function swapCatmap(env, tid, x, y) {
  const key = `t/${tid}/catmap.json`;
  for (let attempt = 0; attempt < 4; attempt++) {
    const cur = await env.DATA.get(key);
    if (!cur) return;
    const map = await cur.json().catch(() => null);
    if (!map || !map.rounds || typeof map.rounds !== 'object') return;
    const ex = map.rounds[String(x)];
    const ey = map.rounds[String(y)];
    if (ex === undefined && ey === undefined) return;
    if (ey === undefined) delete map.rounds[String(x)]; else map.rounds[String(x)] = ey;
    if (ex === undefined) delete map.rounds[String(y)]; else map.rounds[String(y)] = ex;
    try {
      const put = await env.DATA.put(key, JSON.stringify(map), {
        httpMetadata: { contentType: 'application/json' },
        customMetadata: cur.customMetadata || {},
        onlyIf: { etagMatches: cur.etag },
      });
      if (put) return;
    } catch (e) { /* precondition failed -> retry */ }
  }
}

async function uploadRoster(request, url, env, t) {
  const id = t.id;
  const filename = cleanFilename(url.searchParams.get('name') || 'roster.qbj');
  const body = await request.arrayBuffer();
  if (!body.byteLength) return err(env, 400, 'empty body');
  if (body.byteLength > MAX_UPLOAD) return err(env, 413, 'roster too large');

  const key = `t/${id}/roster.qbj`;
  // ?base=: the etag of the copy a hub's roster editor or upload read
  // (app/js/saves.js), in the query so the POST stays a simple request
  // with no preflight. The put lands only on that copy; refused, one head
  // tells the hub the copy stored now, and nothing is written.
  const base = url.searchParams.get('base');
  const put = await putOver(env, key, body, { httpMetadata: { contentType: 'application/json' } }, base);
  if (base && !put) {
    const cur = await env.DATA.head(key);
    return json(env, { ok: false, conflict: true, etag: cur ? cur.etag : null });
  }
  await env.DB.prepare(
    'UPDATE tournaments SET roster_r2_key = ?2, roster_name = ?3 WHERE id = ?1'
  ).bind(id, key, filename).run();
  await markPub(env, id);
  return json(env, base ? { filename, etag: put.etag } : { filename });
}

// An R2 put that lands only on the stored copy whose etag is `base` (a
// hub's read): null when another save got there first. Without a base,
// the plain put.
async function putOver(env, key, body, opts, base) {
  if (!base) return env.DATA.put(key, body, opts);
  try {
    return await env.DATA.put(key, body, { ...opts, onlyIf: { etagMatches: base } });
  } catch (e) {
    if (/precondition/i.test(String(e && e.message))) return null;
    throw e;
  }
}

async function adminDownload(url, env, t) {
  const key = url.searchParams.get('key') || '';
  // Ownership boundary: only this tournament's prefix is reachable —
  // plus, on a set's mirror, the set's packets.
  if (!key.startsWith(`t/${t.id}/`)) {
    // any of the set's packets: the site may put it on a round or split
    // it into Extras (the hub's set packet chips), and it holds the set's
    // key to read them all anyway
    const { results } = t.set_id && key.startsWith(`s/${t.set_id}/packet/`)
      ? await env.DB.prepare(
        'SELECT 1 AS ok FROM set_packets WHERE set_id = ?1 AND r2_key = ?2'
      ).bind(t.set_id, key).all()
      : { results: [] };
    if (!results.length) return err(env, 403, 'bad key');
  }
  const obj = await env.DATA.get(key);
  const dl = url.searchParams.get('dl') || key.split('/').pop();
  if (!obj) {
    // only a room upload is ever cleared (pruneUploads)
    return key.startsWith(`t/${t.id}/bucket/`) ? clearedDownload(env, t, key, dl, url.searchParams.get('part'))
      : err(env, 404, 'no such file');
  }
  // parsed=1 on a packet: its questions (the hub's preview), not the file
  if (url.searchParams.get('parsed') === '1' && /^[ts]\/[^/]+\/packet\//.test(key)) {
    return packetQuestionsResponse(env, obj, key, await blobKey(t, key), dl);
  }
  const part = url.searchParams.get('part');
  if (part === 'roster' && key === t.roster_r2_key) return rosterExportResponse(env, obj, await blobKey(t, key), dl);
  const res = await storedFileResponse(env, obj, await blobKey(t, key), dl, part,
    part && t.roster_r2_key ? await rosterNames(env, t.roster_r2_key, await blobKey(t, t.roster_r2_key)) : null);
  // the schedule and the roster as stored: which copy this is, for the
  // hub's next save of it (X-Qbtd-Base, ?base=)
  if (!part && (key === `t/${t.id}/schedule.json` || key === t.roster_r2_key)) {
    res.headers.set('X-Qbtd-Etag', obj.etag);
    res.headers.set('Access-Control-Expose-Headers', 'X-Qbtd-Etag');
  }
  return res;
}

// A game upload the cleanup cleared, from its public copy
// (clearedUploadBody): its .qbj; its game file is gone.
async function clearedDownload(env, t, key, dl, part) {
  const row = await env.DB.prepare(
    'SELECT id, kind, gone, error FROM files WHERE tournament_id = ?1 AND r2_key = ?2'
  ).bind(t.id, key).first();
  const body = await clearedUploadBody(env, t.id, row);
  if (!body) return err(env, 404, 'no such file');
  const names = part && t.roster_r2_key ? await rosterNames(env, t.roster_r2_key, await blobKey(t, t.roster_r2_key)) : null;
  return storedTextResponse(env, JSON.stringify(body), dl, part, names);
}

// The roster as it leaves qb-td (the Setup Download): without the former
// names only qb-td reads (engine/exportfile.js rosterExportBody), as the
// roster editor's download and the QBJ bundle give it. A roster with none
// comes down as it was stored, byte for byte.
async function rosterExportResponse(env, obj, rawKey, dl) {
  const buf = await readBlob(obj, rawKey);
  const text = rosterExportBody(new TextDecoder().decode(buf));
  const body = text === null ? buf : text;
  const headers = new Headers(corsHeaders(env));
  headers.set('Content-Type', (blobEnc(obj) ? (obj.customMetadata || {}).ct : obj.httpMetadata?.contentType) || 'application/octet-stream');
  headers.set('Content-Disposition', attachmentHeader(dl));
  return new Response(body, { status: 200, headers });
}

// The roster's renames (qbj.js rosterNameMap) for a game download, so a
// game played under a team's or player's old name comes down under the
// new one, as the stats count it. null without a roster or a rename.
async function rosterNames(env, rosterKey, rawKey) {
  if (!rosterKey) return null;
  const obj = await env.DATA.get(rosterKey);
  if (!obj) return null;
  // A roster without renames skips the parse (games.js rosterNamesFromText).
  try {
    return rosterNamesFromText(new TextDecoder().decode(await readBlob(obj, rawKey)));
  } catch (e) { return null; }
}

// GET /a/:secret/games?ids=1,2,… — up to MAX_GAMES_BATCH games' public
// copies ({id, round, room, filename, qbj}: the qbj half, notes stripped)
// in one request. The hub ranks on these (auto-fill, Fill playoff slots):
// one request per game, each carrying ~60KB of packet text, was most of
// the Worker's requests on 10/17/2026. The copies are compact JSON
// (putPubGame), joined as text like the cron's shards, so a batch costs
// R2 reads and no parse. Only this tournament's prefix is read, so an id
// from elsewhere is just missing; the hub reads a missing one on its own.
const MAX_GAMES_BATCH = 100;
async function adminGames(url, env, t) {
  const ids = [...new Set(String(url.searchParams.get('ids') || '').split(',')
    .map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (!ids.length) return err(env, 400, 'no ids');
  if (ids.length > MAX_GAMES_BATCH) return err(env, 400, 'at most ' + MAX_GAMES_BATCH + ' ids');
  const texts = await Promise.all(ids.map(async (id) => {
    const obj = await env.DATA.get(pubGameKey(t.id, id));
    if (!obj) return null;
    const text = (await obj.text()).trim();
    return text.startsWith('{') && text.endsWith('}') ? text : null;
  }));
  const missing = ids.filter((id, i) => !texts[i]);
  return new Response(`{"games":[${texts.filter(Boolean).join(',')}],"missing":${JSON.stringify(missing)}}`, {
    status: 200, headers: { ...corsHeaders(env), 'Content-Type': 'application/json' },
  });
}

// GET /a/:secret/uploads?ids=1,2,… — up to MAX_UPLOADS_BATCH stored game
// uploads (.qbj, reader .qbtd.json, MODAQ game file) as they were
// uploaded, decrypted: {"files":[{"id","body"} | {"id","text"}],
// "missing":[ids]}. What the hub's QBJ bundle and Rebuild read, one
// request per game before. A .qbj or reader upload was parsed when it
// came in (uploadFile: one that wasn't JSON has an error and is never
// asked for), so its bytes go out as they are, with no parse or decode
// here; a game file added by hand never was, so it comes as text
// (`text`) for the hub to parse. A reader upload carries its packet text
// (~140 KB), so a batch is kept to ten, and is streamed: one upload is
// read while the one before goes out, so a batch holds two in memory,
// not ten and their copies. An id that isn't this tournament's game
// upload, or whose blob is gone or no longer an object, is missing: the
// hub reads it on its own, and shows why. A cleared one comes as its
// public copy (clearedUploadBody). A read that fails mid-stream
// cuts the answer short; the hub then reads that batch one by one.
const MAX_UPLOADS_BATCH = 10;
async function adminUploads(url, env, t) {
  const ids = [...new Set(String(url.searchParams.get('ids') || '').split(',')
    .map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (!ids.length) return err(env, 400, 'no ids');
  if (ids.length > MAX_UPLOADS_BATCH) return err(env, 400, 'at most ' + MAX_UPLOADS_BATCH + ' ids');
  const { results } = await env.DB.prepare(
    `SELECT id, kind, r2_key, gone, error FROM files WHERE tournament_id = ?1 AND error IS NULL AND kind IN ('qbj', 'combined', 'game') AND id IN (${ids.map((_, i) => '?' + (i + 2)).join(',')})`
  ).bind(t.id, ...ids).all();
  const rows = new Map(results.map((r) => [r.id, r]));
  const enc = new TextEncoder();
  // one upload's part of the answer, as chunks, or null when it is missing
  const part = async (id) => {
    const row = rows.get(id);
    if (!row || !row.r2_key.startsWith(`t/${t.id}/`)) return null;
    const obj = await env.DATA.get(row.r2_key);
    if (!obj) {
      const cleared = await clearedUploadBody(env, t.id, row);
      return cleared ? [enc.encode(`{"id":${id},"body":${JSON.stringify(cleared)}}`)] : null;
    }
    const bytes = new Uint8Array(await readBlob(obj, await blobKey(t, row.r2_key)));
    if (row.kind === 'game') return [enc.encode(`{"id":${id},"text":${JSON.stringify(new TextDecoder().decode(bytes))}}`)];
    // the object itself, without a byte-order mark or the whitespace
    // around it: bytes that no longer read as an object (a blob rewritten
    // since) would break the whole batch
    const space = (b) => b === 0x20 || b === 0x0a || b === 0x0d || b === 0x09;
    let a = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
    let z = bytes.length - 1;
    while (a <= z && space(bytes[a])) a++;
    while (z >= a && space(bytes[z])) z--;
    if (bytes[a] !== 0x7b || bytes[z] !== 0x7d) return null; // { … }
    return [enc.encode(`{"id":${id},"body":`), bytes.subarray(a, z + 1), enc.encode('}')];
  };
  const { readable, writable } = new TransformStream();
  const out = writable.getWriter();
  (async () => {
    const missing = [];
    let sent = 0;
    try {
      await out.write(enc.encode('{"files":['));
      let next = part(ids[0]).catch(() => null);
      for (let i = 0; i < ids.length; i++) {
        const got = await next;
        next = i + 1 < ids.length ? part(ids[i + 1]).catch(() => null) : null;
        if (!got) { missing.push(ids[i]); continue; }
        if (sent++) await out.write(enc.encode(','));
        for (const c of got) await out.write(c);
      }
      await out.write(enc.encode(`],"missing":${JSON.stringify(missing)}}`));
      await out.close();
    } catch (e) {
      await out.abort(e).catch(() => {});
    }
  })();
  return new Response(readable, {
    status: 200, headers: { ...corsHeaders(env), 'Content-Type': 'application/json' },
  });
}

// A stored blob as a download, decrypted with `rawKey`. part=qbj|game
// splits a combined reader upload (.qbtd.json = {qbj, game}) into the
// file consumers actually use; on a bare .qbj or game file it is that
// file. Either comes down under the roster's renames (`names`). Only ever
// behind a credential that holds the tournament's key — the TO's link,
// or the link of the set it mirrors: the game half carries the packet text.
async function storedFileResponse(env, obj, rawKey, dl, part, names = null) {
  if (part !== 'qbj' && part !== 'game') return blobResponseDec(env, obj, rawKey, dl);
  return storedTextResponse(env, new TextDecoder().decode(await readBlob(obj, rawKey)), dl, part, names);
}

// The same for a file's decoded text `raw`; without a part, the text as it is.
function storedTextResponse(env, raw, dl, part, names = null) {
  // MODAQ's own file for this half, or the hand-added file renamed
  // (engine/exportfile.js storedFileText)
  const { text, missing } = part === 'qbj' || part === 'game' ? storedFileText(raw, part, names) : { text: raw };
  if (missing) return err(env, 404, 'no ' + part + ' half in this file');
  const headers = new Headers(corsHeaders(env));
  headers.set('Content-Type', 'application/json');
  headers.set('Content-Disposition', attachmentHeader(dl));
  return new Response(text, { status: 200, headers });
}

async function deleteFile(env, t, fileId) {
  const id = t.id;
  const { results } = await env.DB.prepare(
    'SELECT r2_key, kind, error FROM files WHERE id = ?1 AND tournament_id = ?2'
  ).bind(fileId, id).all();
  if (!results.length) return err(env, 404, 'no such file');
  await env.DATA.delete(results[0].r2_key);
  await env.DB.prepare('DELETE FROM files WHERE id = ?1').bind(fileId).run();
  if ((results[0].kind === 'qbj' || results[0].kind === 'combined') && !results[0].error) {
    await env.DATA.delete(pubGameKey(id, fileId));
    await markPub(env, id);
  }
  return json(env, { ok: true });
}

// The TD reattributes an upload to another room (a moderator used the
// wrong room's link). The stored blob stays where it is — its R2 path is
// only a name — but everything that reports a room follows: the row, the
// game's public copy, and the tiebreaker log's entries for that game.
// The forced rebuild gives the round a new stamp (splitStamp), so the
// GitHub snapshot and viewers holding the shard pick the new room up.
async function moveFile(request, env, t, fileId) {
  let body;
  try { body = await request.json(); } catch (e) { return err(env, 400, 'bad json'); }
  if (body && body.round !== undefined) return moveFileRound(env, t, fileId, Number(body.round));
  if (body && body.modaq !== undefined) return saveModaqFiles(env, t, fileId, body.modaq);
  const bucketId = Number(body.bucket_id);
  if (!Number.isInteger(bucketId)) return err(env, 400, 'bucket_id required');
  const [file, bucket] = await Promise.all([
    env.DB.prepare(
      'SELECT kind, error, round, summary, bucket_id FROM files WHERE id = ?1 AND tournament_id = ?2'
    ).bind(fileId, t.id).all(),
    env.DB.prepare(
      'SELECT room_name FROM buckets WHERE id = ?1 AND tournament_id = ?2'
    ).bind(bucketId, t.id).all(),
  ]);
  if (!file.results.length) return err(env, 404, 'no such file');
  if (!bucket.results.length) return err(env, 404, 'no such room');
  const f = file.results[0];
  const roomName = bucket.results[0].room_name;
  if (f.bucket_id === bucketId) return json(env, { ok: true });
  await env.DB.prepare('UPDATE files SET bucket_id = ?2 WHERE id = ?1').bind(fileId, bucketId).run();

  if ((f.kind === 'qbj' || f.kind === 'combined') && !f.error) {
    const obj = await env.DATA.get(pubGameKey(t.id, fileId));
    const entry = obj ? await obj.json().catch(() => null) : null;
    if (entry) await putPubGame(env, t.id, { ...entry, room: roomName });
    // Force the shards to be rebuilt: a set's pages label buzzes with the
    // room held in them, and nothing else would rewrite them.
    await forceRebuild(env, t.id);
  }
  let teams = null;
  try { teams = JSON.parse(f.summary || 'null').teams; } catch (e) { /* no summary */ }
  if (f.kind === 'combined' && Array.isArray(teams) && teams.every(Boolean)) {
    const pairKey = (ts) => [...ts].sort().join('\n');
    // the log lives in the tournament's own blob, even on a set's mirror
    const { cur } = await readTbPool(env, TB_KEY(t.id), t.ckey);
    if (cur) {
      await writeTbPool(env, TB_KEY(t.id), t.ckey, (pool) => {
        for (const u of pool.uses) {
          if (u.round === f.round && pairKey(u.teams || []) === pairKey(teams)) u.room = roomName;
        }
      });
    }
  }
  return json(env, { ok: true, room_name: roomName });
}

// The TD refiles an upload under another round (a game read off the next
// round's packet; a one-game final filed as the second final). Unlike a
// room, the round is written inside the game itself (_round, which
// parseMatch reads before the round the upload came with), so three things
// move together, in this order: the stored file, the game's public copy,
// then the row. A failure part way leaves the row — and with it the hub,
// the stats' round and the public shards — where they were, and the TD
// can press again. Nothing is deleted: the next tick rebuilds the round
// shards from the rows (the old round's shard goes when it has no games).
// A game already filed under `round` whose file says another (one added
// before uploads were stamped) is stamped where it is.
async function moveFileRound(env, t, fileId, round) {
  if (!Number.isInteger(round) || round < 1 || round > 999) return err(env, 400, 'round must be 1 to 999');
  const { results } = await env.DB.prepare(
    'SELECT kind, error, round, summary, r2_key FROM files WHERE id = ?1 AND tournament_id = ?2'
  ).bind(fileId, t.id).all();
  if (!results.length) return err(env, 404, 'no such file');
  const f = results[0];
  const game = (f.kind === 'qbj' || f.kind === 'combined') && !f.error;
  // already there: a file that can't be stamped is left as it was
  const there = (status, msg) => (f.round === round ? json(env, { ok: true, round }) : err(env, status, msg));
  if (f.round === round && !game) return there();
  let stamped = false;
  if (game) {
    const obj = await env.DATA.get(f.r2_key);
    if (!obj) return there(404, 'stored file missing');
    const rawKey = await blobKey(t, f.r2_key);
    let text;
    let root;
    try {
      text = new TextDecoder().decode(await readBlob(obj, rawKey));
      root = JSON.parse(text);
    } catch (e) { return there(400, 'stored file unreadable'); }
    const filed = filedText(root, text, round);
    if (!filed) return there(400, 'no match in this file');
    if (filed.text !== text) {
      await putBlob(env, f.r2_key, filed.text, 'application/json', rawKey, { gzip: true });
      stamped = true;
    }
    const pobj = await env.DATA.get(pubGameKey(t.id, fileId));
    const entry = pobj ? await pobj.json().catch(() => null) : null;
    const qbj = entry ? withRound(entry.qbj, round) : null;
    if (qbj && (qbj !== entry.qbj || entry.round !== round)) {
      await putPubGame(env, t.id, { ...entry, round, qbj });
      stamped = true;
    }
  }
  if (f.round !== round) {
    await env.DB.prepare('UPDATE files SET round = ?2 WHERE id = ?1').bind(fileId, round).run();
    // the tiebreaker log names the round each game drew from
    let teams = null;
    try { teams = JSON.parse(f.summary || 'null').teams; } catch (e) { /* no summary */ }
    if (f.kind === 'combined' && Array.isArray(teams) && teams.every(Boolean)) {
      const pairKey = (ts) => [...ts].sort().join('\n');
      const { cur } = await readTbPool(env, TB_KEY(t.id), t.ckey);
      if (cur) {
        await writeTbPool(env, TB_KEY(t.id), t.ckey, (pool) => {
          for (const u of pool.uses) {
            if (u.round === f.round && pairKey(u.teams || []) === pairKey(teams)) u.round = round;
          }
        });
      }
    }
  }
  if (game && (f.round !== round || stamped)) await forceRebuild(env, t.id);
  return json(env, { ok: true, round });
}

// MODAQ's own export files for a reader upload from before the reader saved
// them, regenerated from its saved game with MODAQ's code
// (tools/modaq_regen.mjs): kept beside the upload's halves as `modaq`, which
// the qbj and game downloads hand back as they are (engine/modaqfile.js).
// The stats' qbj half is not touched. The texts must be this game's: its
// two teams and the round it is filed under.
async function saveModaqFiles(env, t, fileId, modaq) {
  if (!modaq || typeof modaq.qbj !== 'string' || typeof modaq.game !== 'string') return err(env, 400, 'modaq {qbj, game} texts required');
  if (modaq.qbj.length + modaq.game.length > MAX_UPLOAD) return err(env, 413, 'too large');
  const { results } = await env.DB.prepare(
    'SELECT kind, error, round, summary, r2_key FROM files WHERE id = ?1 AND tournament_id = ?2'
  ).bind(fileId, t.id).all();
  if (!results.length) return err(env, 404, 'no such file');
  const f = results[0];
  if (f.kind !== 'combined' || f.error) return err(env, 400, 'not a reader upload');
  let qbj; let game;
  try { qbj = JSON.parse(modaq.qbj); game = JSON.parse(modaq.game); } catch (e) { return err(env, 400, 'not JSON'); }
  const names = (Array.isArray(qbj && qbj.match_teams) ? qbj.match_teams : []).map((mt) => mt && mt.team && mt.team.name);
  let teams = null;
  try { teams = JSON.parse(f.summary || 'null').teams; } catch (e) { /* no summary */ }
  const same = (x, y) => Array.isArray(x) && Array.isArray(y) && x.length === 2 && [...x].sort().join('\n') === [...y].sort().join('\n');
  if (!same(names, teams)) return err(env, 400, 'these files are another game: the teams differ');
  if (qbj._round !== f.round) return err(env, 400, `the QBJ says round ${qbj._round}; the upload is filed under round ${f.round}`);
  // MODAQ's game file names its teams through its players
  const gameTeams = game && Array.isArray(game.players) ? [...new Set(game.players.map((pl) => pl && pl.teamName))] : null;
  if (!same(gameTeams, teams)) return err(env, 400, 'the game file is another game');
  const obj = await env.DATA.get(f.r2_key);
  if (!obj) return err(env, 404, 'stored file missing');
  const rawKey = await blobKey(t, f.r2_key);
  let root;
  try { root = JSON.parse(new TextDecoder().decode(await readBlob(obj, rawKey))); } catch (e) { return err(env, 400, 'stored file unreadable'); }
  if (!root || typeof root !== 'object' || !root.qbj) return err(env, 400, 'not a reader upload');
  root.modaq = { qbj: modaq.qbj, game: modaq.game };
  await putBlob(env, f.r2_key, JSON.stringify(root), 'application/json', rawKey, { gzip: true });
  return json(env, { ok: true });
}

// A game upload's text (`text`, parsed as `root`) filed under `round`:
// {text, qbj}, the text to store and the qbj half for the public copy,
// both saying `round` (engine/qbj.js withRound), since parseMatch reads
// _round before the round the upload is filed in. A reader upload
// ({qbj, game, modaq?}) has its qbj half and MODAQ's own QBJ text stamped
// together; a bare .qbj keeps its own bytes but for its _round
// (engine/modaqfile.js qbjTextWithRound), and its public copy reads the
// same. `text` comes back as it was when it already says `round`, as a
// reader's upload always does (the reader writes both QBJ copies under the
// one round); null when there's no match.
export function filedText(root, text, round) {
  const reader = root && root.qbj && typeof root.qbj === 'object';
  const qbj = withRound(reader ? root.qbj : root, round);
  if (!qbj) return null;
  if (qbj === (reader ? root.qbj : root)) return { qbj, text };
  if (!reader) {
    const stamped = qbjTextWithRound(text, round);
    return { qbj: JSON.parse(stamped), text: stamped };
  }
  const m = root.modaq && typeof root.modaq.qbj === 'string' ? root.modaq : null;
  return { qbj, text: JSON.stringify({ ...root, qbj, ...(m ? { modaq: { ...m, qbj: qbjTextWithRound(m.qbj, round) } } : {}) }) };
}

// Escape hatch for drift: the dashboard re-posts the public copies of
// games it fetched from the stored files, and the next tick rebuilds
// every shard from them. The rebuild marker is what forces that —
// otherwise unchanged round stamps would skip the rebuild — and a round
// that comes out different gets a new stamp (splitStamp). The manifest
// itself is left alone, so viewers keep the current shards until the
// rebuilt ones exist rather than getting an empty page for a tick.
//
// Posted in batches, because each entry is its own write: MAX_REBUILD
// bounds one request's R2 traffic, and app/js/admin.js chunks to match.
async function putBundle(request, env, t) {
  const id = t.id;
  const body = await request.arrayBuffer();
  if (body.byteLength > MAX_BUNDLE) return err(env, 413, 'bundle too large');
  let parsed;
  try { parsed = JSON.parse(new TextDecoder().decode(body)); } catch (e) { return err(env, 400, 'bad json'); }
  if (!parsed || !Array.isArray(parsed.entries)) return err(env, 400, 'bad bundle');
  if (parsed.entries.length > MAX_REBUILD) {
    return err(env, 400, `post at most ${MAX_REBUILD} games per request`);
  }
  const entries = parsed.entries.filter((e) => e && typeof e === 'object' && Number.isInteger(e.id));
  // The dashboard rebuilds from admin downloads, which keep match notes;
  // no public copy may (stripMatchNotes).
  await Promise.all(entries.map((e) => putPubGame(env, id, {
    id: e.id, round: e.round, room: e.room, filename: e.filename, qbj: stripMatchNotes(e.qbj),
  })));
  await forceRebuild(env, id);
  return json(env, { entries: entries.length });
}

/* ---------- schedule (R2 blob t/<tid>/schedule.json) ----------
   Written whole by the TO's schedule editor; served publicly on the
   tournament page and to reader rooms (which preselect the scheduled
   teams). Same publish/secret gates as every other blob. */

function scheduleShapeError(parsed) {
  if (!parsed || typeof parsed !== 'object') return 'bad schedule';
  if (parsed.v !== 1) return 'unknown schedule version';
  if (!Array.isArray(parsed.rooms) || !Array.isArray(parsed.phases)) return 'bad schedule';
  return null;
}

async function putSchedule(request, env, t) {
  const body = await request.arrayBuffer();
  if (body.byteLength > MAX_SCHEDULE) return err(env, 413, 'schedule too large');
  let parsed;
  try { parsed = JSON.parse(new TextDecoder().decode(body)); } catch (e) { return err(env, 400, 'bad json'); }
  const shapeErr = scheduleShapeError(parsed);
  if (shapeErr) return err(env, 400, shapeErr);
  // A hub's save names the stored copy it edited (X-Qbtd-Base: the etag
  // of its read, app/js/saves.js) and lands only on that copy. Without
  // the header the put is unconditional, as before.
  const base = request.headers.get('X-Qbtd-Base');
  const put = await putOver(env, `t/${t.id}/schedule.json`, body, {
    httpMetadata: { contentType: 'application/json' },
  }, base);
  // brackets keep their own rounds only when the schedule has more than
  // one bracket in a phase; keep rounds already stored across re-saves
  const model = bracketModel(parsed);
  const multi = !!(model && model.multi);
  if (base && !put) return scheduleRefused(env, t, body, multi);
  await env.DB.prepare(
    'UPDATE tournaments SET current_round = current_round, bracket_rounds = ' +
    (multi ? "COALESCE(bracket_rounds, '{}')" : 'NULL') + ' WHERE id = ?1'
  ).bind(t.id).run();
  await markPub(env, t.id);
  // the etag goes back on any save, so a hub that just made the schedule
  // (Generate) guards its next save too; older pages ignore it
  return json(env, { ok: true, brackets: multi, etag: put.etag });
}

// A schedule save refused because the stored copy moved on: one read of
// what is stored now. The same bytes (two hubs filling the same slots)
// count as saved, with no write. Otherwise the hub gets the stored copy
// (joined as stored: it was JSON when saved) and its etag, and nothing
// is written; a schedule deleted meanwhile comes back as null.
async function scheduleRefused(env, t, body, multi) {
  const cur = await env.DATA.get(`t/${t.id}/schedule.json`);
  if (!cur) return json(env, { ok: false, conflict: true, etag: null, schedule: null });
  const stored = new Uint8Array(await cur.arrayBuffer());
  const sent = new Uint8Array(body);
  if (stored.length === sent.length && stored.every((x, i) => x === sent[i])) {
    return json(env, { ok: true, brackets: multi, etag: cur.etag });
  }
  const text = new TextDecoder().decode(stored).trim();
  const schedule = text.startsWith('{') && text.endsWith('}') ? text : 'null';
  return new Response(`{"ok":false,"conflict":true,"etag":${JSON.stringify(cur.etag)},"schedule":${schedule}}`, {
    status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders(env) },
  });
}

async function deleteSchedule(env, t) {
  await env.DATA.delete(`t/${t.id}/schedule.json`);
  await env.DB.prepare(
    'UPDATE tournaments SET current_round = current_round, bracket_rounds = NULL WHERE id = ?1'
  ).bind(t.id).run();
  await markPub(env, t.id);
  return json(env, { ok: true });
}

async function pubSchedule(env, slug) {
  const t = await getPublishedTournament(env, slug);
  if (!t) return err(env, 404, 'not found');
  const obj = await env.DATA.get(`t/${t.id}/schedule.json`);
  if (!obj) return err(env, 404, 'no schedule');
  return blobResponse(env, obj, null, pubCache(t));
}

// The reader room's view: the whole schedule plus which room index this
// bucket is (rooms[].bucket link), so it can preselect the round's teams.
// Fetched once per page load — deliberately not part of the polled
// bucket state.
async function bucketSchedule(env, secret, url) {
  const b = await getBucketRow(env, secret);
  const gate = bucketGate(env, b, await testAccess(env, b, url));
  if (gate) return gate;
  const obj = await env.DATA.get(`t/${b.tournament_id}/schedule.json`);
  if (!obj) return err(env, 404, 'no schedule');
  let schedule;
  try { schedule = await obj.json(); } catch (e) { return err(env, 404, 'no schedule'); }
  const rooms = Array.isArray(schedule.rooms) ? schedule.rooms : [];
  // bucket link first; fall back to a room-name match so schedules made
  // before the rooms existed (or never hand-linked) still resolve
  const norm = (x) => String(x || '').trim().toLowerCase();
  let room = rooms.findIndex((r) => r && r.bucket === b.id);
  if (room === -1) room = rooms.findIndex((r) => r && norm(r.name) === norm(b.room_name));
  // a bye room is no room of the schedule, whatever it is called
  if (isByeRoom(b)) room = -1;
  // brackets: every game tagged, and the bracket list with the schedule
  // editor's colours; `multi` says whether the room page should show them
  const model = bracketModel(schedule);
  const place = await roomPlace(env, b);
  return json(env, {
    room: room === -1 ? null : room,
    schedule: model ? model.schedule : schedule,
    brackets: model ? model.brackets : [],
    multi: !!(model && model.multi),
    round: place.round,
  });
}

/* ---------- tiebreakers (R2 blob t/<tid>/tiebreakers.json) ----------
   The TO uploads a tiebreaker packet; it is split into individually
   trackable questions (TU1, B1, ...) because MODAQ adds tiebreakers to a
   game one question at a time. Every room's reader appends the whole pool
   to its packet, and each reader upload reports which pool questions the
   game actually read (root.tb.used), so the log always says which teams
   have heard which question. Blob shape:
     {v: 1, seq: {t, b},
      tossups: [{id, from, question, answer, ...}],
      bonuses: [{id, from, leadin, parts, answers, values, ...}],
      uses:    [{q, round, room, teams: [a, b], at}]}
   Question text is served only through admin/bucket-authed routes — the
   same trust level as packets. */

const TB_KEY = (tid) => `t/${tid}/tiebreakers.json`;
// Every pool question the tournament's games actually read, in the pool's
// blob shape, for the buzzpoints tab's Replacements view
// (pubQTiebreakers). A replacement may be read again later in the
// tournament, so this opens only once the tournament has closed.
const TB_READ_KEY = (tid) => `t/${tid}/tbread.json`;
// A set's pool: same blob shape, under the set's key. Starting a mirror
// copies it (without the usage log) into the new tournament's own pool.
const SET_TB_KEY = (sid) => `s/${sid}/tiebreakers.json`;

function emptyTbPool() {
  return { v: 1, seq: { t: 0, b: 0 }, tossups: [], bonuses: [], uses: [] };
}

async function readTbPool(env, key, rawKey) {
  const obj = await env.DATA.get(key);
  if (!obj) return { cur: null, pool: emptyTbPool() };
  const pool = await readBlob(obj, rawKey)
    .then((buf) => JSON.parse(new TextDecoder().decode(buf))).catch(() => null);
  if (!pool || pool.v !== 1 || !Array.isArray(pool.tossups)) {
    return { cur: obj, pool: emptyTbPool() };
  }
  pool.bonuses = Array.isArray(pool.bonuses) ? pool.bonuses : [];
  pool.uses = Array.isArray(pool.uses) ? pool.uses : [];
  pool.seq = pool.seq && Number.isInteger(pool.seq.t) ? pool.seq : { t: 0, b: 0 };
  return { cur: obj, pool };
}

async function writeTbPool(env, key, rawKey, mutate) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const { cur, pool } = await readTbPool(env, key, rawKey);
    const out = mutate(pool);
    if (out && out.error) return out;
    const text = JSON.stringify(pool);
    if (text.length > MAX_TB_BLOB) return { error: 'tiebreaker pool too large' };
    const onlyIf = cur ? { etagMatches: cur.etag } : { etagDoesNotMatch: '*' };
    try {
      const put = await putBlob(env, key, text, 'application/json', rawKey, { onlyIf });
      if (put) return { error: null, pool };
    } catch (e) { /* precondition failed -> retry */ }
  }
  console.log('tiebreaker update lost the retry race for', key);
  return { error: 'concurrent update, try again' };
}

// POST /a/:secret/tiebreakers?name=... (and /s/:secret/tiebreakers, for a
// set's pool) — split a packet JSON into pool questions. Repeated uploads
// append (ids keep counting); the same rules as the reader's own packet
// validation, so a pool question is guaranteed to load in MODAQ.
async function uploadTiebreakers(request, url, env, poolKey, rawKey) {
  const name = cleanFilename(url.searchParams.get('name') || 'tiebreakers.json');
  if (!/\.json$/i.test(name)) {
    return err(env, 400, 'extras packets must be .json (docx cannot be split server-side)');
  }
  const body = await request.arrayBuffer();
  if (!body.byteLength) return err(env, 400, 'empty body');
  if (body.byteLength > MAX_PACKET) return err(env, 413, 'packet too large');
  let parsed;
  try { parsed = JSON.parse(new TextDecoder().decode(body)); } catch (e) { return err(env, 400, 'not valid JSON'); }
  // a pool packet may hold tossups, bonuses or both: spare bonuses come
  // as a file of their own
  if (!parsed || typeof parsed !== 'object') return err(env, 400, 'packet JSON has no questions');
  const tossups = Array.isArray(parsed.tossups) ? parsed.tossups : [];
  const bonuses = Array.isArray(parsed.bonuses) ? parsed.bonuses : [];
  if (!tossups.length && !bonuses.length) return err(env, 400, 'packet JSON has no tossups or bonuses');
  for (const q of tossups) {
    if (!q || typeof q.question !== 'string' || typeof q.answer !== 'string') {
      return err(env, 400, 'a tossup is missing question or answer text');
    }
  }
  for (const b of bonuses) {
    if (!b || !Array.isArray(b.parts) || !Array.isArray(b.answers)) {
      return err(env, 400, 'a bonus is missing parts or answers');
    }
  }
  const out = await writeTbPool(env, poolKey, rawKey, (pool) => {
    for (const q of tossups) {
      pool.tossups.push({ id: 'TU' + (++pool.seq.t), from: name, ...q });
    }
    for (const b of bonuses) {
      pool.bonuses.push({ id: 'B' + (++pool.seq.b), from: name, ...b });
    }
  });
  if (out.error) return err(env, 400, out.error);
  return json(env, {
    added: { tossups: tossups.length, bonuses: bonuses.length },
    tossups: out.pool.tossups.length,
    bonuses: out.pool.bonuses.length,
  });
}

async function deleteTiebreakers(env, poolKey) {
  await env.DATA.delete(poolKey);
  return json(env, { ok: true });
}

// DELETE /a/:secret/tiebreakers?id=TU3 (and /s/:secret/...) — take one
// question out of the pool. Ids are never handed out again (the counter
// stays), and the usage log keeps what was read: a game that heard the
// question still heard it. A mirror removes only its own questions; the
// set's (S-TU1 here) aren't in this pool to find.
async function removeTiebreaker(env, poolKey, rawKey, id) {
  let found = false;
  const out = await writeTbPool(env, poolKey, rawKey, (pool) => {
    const keep = (q) => q.id !== id;
    found = pool.tossups.some((q) => q.id === id) || pool.bonuses.some((q) => q.id === id);
    if (!found) return { error: 'no such question' };
    pool.tossups = pool.tossups.filter(keep);
    pool.bonuses = pool.bonuses.filter(keep);
    return null;
  });
  if (out.error) return err(env, found ? 400 : 404, out.error);
  return json(env, { ok: true, tossups: out.pool.tossups.length, bonuses: out.pool.bonuses.length });
}

// A set's pool is emptied, not deleted: its id counter must survive, or a
// re-upload would hand out TU1 again and every mirror's "heard by" log
// would attach to a different question.
async function clearSetTiebreakers(env, s) {
  const out = await writeTbPool(env, SET_TB_KEY(s.id), s.ckey, (pool) => {
    pool.tossups = [];
    pool.bonuses = [];
  });
  if (out.error) return err(env, 400, out.error);
  return json(env, { ok: true });
}

// The pool a tournament's rooms and dashboard see. On a set's mirror that
// is the SET's pool — read live, so questions the editors add mid-season
// reach mirrors already running — followed by the TD's own; the set's
// ids are prefixed so the two counters can't collide, and the usage log
// (the mirror's alone) refers to the merged ids. `holder` is a tournament
// or bucket row ({ckey, set_key_enc}); returns null when there is nothing.
async function mergedTbPool(env, holder, tid, setId) {
  const own = await readTbPool(env, TB_KEY(tid), holder.ckey);
  const pool = own.pool;
  if (setId) {
    const fromSet = await readTbPool(env, SET_TB_KEY(setId), await blobKey(holder, SET_TB_KEY(setId)));
    const tag = (q) => ({ ...q, id: 'S-' + q.id, set: true });
    pool.tossups = [...fromSet.pool.tossups.map(tag), ...pool.tossups];
    pool.bonuses = [...fromSet.pool.bonuses.map(tag), ...pool.bonuses];
  }
  return pool.tossups.length || pool.bonuses.length ? pool : null;
}

async function adminTiebreakers(env, t) {
  const pool = await mergedTbPool(env, t, t.id, t.set_id);
  return pool ? json(env, pool) : err(env, 404, 'no tiebreakers');
}

// GET /b/:secret/tiebreakers — the reader's copy of the pool: full
// question text (packet trust level) plus the usage log, so the mod can
// see which teams have already heard each question.
async function bucketTiebreakers(env, secret, url) {
  const b = await getBucketRow(env, secret);
  const gate = bucketGate(env, b, await testAccess(env, b, url));
  if (gate) return gate;
  const pool = await mergedTbPool(env, b, b.tournament_id, b.set_id);
  return pool ? json(env, pool) : err(env, 404, 'no tiebreakers');
}

// A reader upload reported which pool questions its game read. One game =
// one log entry set: a re-export of the same game (same round + teams)
// replaces its earlier entries instead of double-logging.
async function logTbUses(env, b, roomName, round, teams, usedIds) {
  const tid = b.tournament_id;
  const rawKey = b.ckey;
  // the ids a game may report: the merged pool's. On a mirror with only
  // the set's questions the log still lives in the mirror's own blob,
  // which this write creates.
  const merged = await mergedTbPool(env, b, tid, b.set_id);
  if (!merged) return; // no pool: nothing to log against (and nothing to clear)
  const known = new Set([...merged.tossups, ...merged.bonuses].map((q) => q.id));
  const pairKey = (ts) => [...ts].sort().join('\n');
  const gameKey = round + '\n' + pairKey(teams);
  await writeTbPool(env, TB_KEY(tid), rawKey, (pool) => {
    const ids = [...new Set(usedIds.filter((id) => known.has(id)))];
    pool.uses = pool.uses.filter((u) =>
      u.round + '\n' + pairKey(u.teams || []) !== gameKey);
    const now = Date.now();
    for (const q of ids) {
      pool.uses.push({ q, round, room: roomName, teams, at: now });
    }
    pool.uses = pool.uses.slice(-MAX_TB_USES);
  });
  // copy the read questions' text into the Replacements blob
  const read = (list) => list.filter((q) => usedIds.includes(q.id));
  const tus = read(merged.tossups);
  const bos = read(merged.bonuses);
  if (!tus.length && !bos.length) return;
  await writeTbPool(env, TB_READ_KEY(tid), rawKey, (pool) => {
    const have = new Set([...pool.tossups, ...pool.bonuses].map((q) => q.id));
    const strip = ({ from, ...q }) => q;
    pool.tossups.push(...tus.filter((q) => !have.has(q.id)).map(strip));
    pool.bonuses.push(...bos.filter((q) => !have.has(q.id)).map(strip));
  });
  // and their categories into the category map, so category stats count them
  await addTbCats(env, tid, tus, bos);
}

/* ---------- moderator bucket API (/b/*, secret-authed) ---------- */

// Same raw-or-hash lookup as getAdminTournament; b.ckey is the unwrapped
// content key when this bucket's tournament is encrypted.
async function getBucketRow(env, secret) {
  const { results } = await env.DB.prepare(
    'SELECT b.id, b.room_name, b.created, b.tournament_id, b.wrap, t.name AS tournament_name, ' +
    't.current_round, t.bracket_rounds, t.roster_r2_key, t.settings, t.set_id, t.set_key_enc, ' +
    't.created AS t_created, t.started, t.closes_at, t.slug ' +
    'FROM buckets b JOIN tournaments t ON t.id = b.tournament_id WHERE b.secret = ?1 OR b.secret = ?2'
  ).bind(secret, await secretHash(secret)).all();
  const b = results[0] || null;
  if (b && b.wrap) b.ckey = await unwrapKey(secret, 'bucket', b.wrap);
  return b;
}

// A room lives exactly as long as its tournament (closesAt). 410 keeps
// "expired" distinct from "never existed" so the mod's page can say
// "room closed" instead of "bad link".
function bucketClosed(b) {
  return Date.now() > closesAt({ created: b.t_created, started: b.started, closes_at: b.closes_at });
}
// Before Start a room link serves nothing at all — not the round's
// packet, not the tiebreakers, not uploads — whatever the setup clock
// says. The message is what the mod's page shows.
const NOT_STARTED = "Tournament hasn't started";
// The two gates every /b/ route passes, as one error response or null.
function bucketGate(env, b, test) {
  if (!b) return err(env, 404, 'bad link');
  if (bucketClosed(b)) return err(env, 410, 'room closed');
  if (!b.started && !test) return err(env, 403, NOT_STARTED);
  return null;
}
// The bye room (settings.byeRoom: a bucket id): the one room the hub keeps
// to read to teams on a bye, apart from the playing rooms. It is read like
// a Test link, before Start and after it, with no test token in its link:
// it reads the packets up to the round being played (never a later one),
// and nothing it does is kept
// — no uploads, round starts or protests. It is no room of the schedule:
// it never counts toward a round's games or its rooms started.
function byeRoomIds(settingsText) {
  try { const s = JSON.parse(settingsText || '{}') || {}; return Number.isInteger(s.byeRoom) ? [s.byeRoom] : []; }
  catch (e) { return []; }
}
function isByeRoom(b) { return byeRoomIds(b.settings).includes(b.id); }
// The bucket rows ({id, ...}) that play, the bye room left out: what a
// round waits on, for the tournament and for its set's state alike.
function playingRooms(buckets, settingsText) {
  const bye = byeRoomIds(settingsText);
  return buckets.filter((x) => !bye.includes(x.id));
}
const byeRefusal = (env) => err(env, 403, 'This is a bye room, so nothing from it is saved');

// The TD's Test link (admin.js renderRoomsSec): a room link that also
// carries the tournament's test token (?test=) reads the room before
// Start, so the TD can try a game with the real packets. Reads only —
// uploads, round starts and protests keep the gate — and only until
// Start: from then on the link is the plain room link.
// The token is a hash of the admin credential's stored hash (admin.js
// derives the same from the raw secret). No column holds it, so a
// forwarded Test link opens no admin route and unwraps no key, and a new
// admin link changes it.
async function testToken(stored) {
  // legacy rows hold the raw secret, new ones its 64-hex hash (schema.sql)
  const hash = /^[0-9a-f]{64}$/.test(stored) ? stored : await secretHash(stored);
  return sha256Hex('qbtd-test:' + hash);
}
async function testAccess(env, b, url) {
  // a bye room is always read this way, before Start and after it
  if (b && isByeRoom(b)) return 'bye';
  const key = url.searchParams.get('test');
  if (!key || !b || b.started) return false;
  const { results } = await env.DB.prepare(
    'SELECT admin_secret, created, started, closes_at FROM tournaments WHERE id = ?1'
  ).bind(b.tournament_id).all();
  const t = results[0];
  return !!t && !adminClosed(t) && sameDigest(key, await testToken(t.admin_secret));
}

// Where this room is: its round and bracket. With brackets off
// (bracket_rounds NULL: one bracket, or no schedule) it's current_round
// and no schedule is read, exactly as before.
async function roomPlace(env, b) {
  const plain = { round: b.current_round, bracket: null, model: null, state: null, room: null };
  if (b.bracket_rounds === null || b.bracket_rounds === undefined || isByeRoom(b)) return plain;
  const obj = await env.DATA.get(`t/${b.tournament_id}/schedule.json`);
  const sched = obj ? await obj.json().catch(() => null) : null;
  const model = bracketModel(sched);
  if (!model || !model.multi) return plain;
  const state = bracketRounds(model, b.current_round, b.bracket_rounds);
  const room = roomIndexOf(model.schedule, { id: b.id, room_name: b.room_name });
  const round = roomRound(model, state, room, b.current_round);
  const key = roomBracket(model, state, room, b.current_round);
  const info = key ? bracketInfo(model, key) : null;
  return { round, bracket: info ? { key: info.key, name: info.name, color: info.color } : null, model, state, room };
}

// GET /b/:secret/load — the four answers a room link's page asks for
// first (read_main.js), in one request: the room, its schedule, roster
// and tiebreaker pool, each exactly as its own route gives it — status,
// type and body — so the page reads them as if it had asked each one.
// 10/17/2026: ~490 reader loads at four requests each before the packet.
// The routes only read, so they run side by side. A part that throws
// answers what the router's boundary would give its own route, and the
// other three still go out.
const ROOM_LOAD = [['', bucketState], ['/schedule', bucketSchedule], ['/roster', bucketRoster], ['/tiebreakers', bucketTiebreakers]];
const loadPart = async (res) => ({ s: res.status, t: res.headers.get('Content-Type') || '', b: await res.text() });
async function bucketLoad(env, secret, url) {
  const parts = await Promise.all(ROOM_LOAD.map(async ([sub, answer]) => {
    let part;
    try {
      part = await loadPart(await answer(env, secret, url));
    } catch (e) {
      part = await loadPart(routeFailed(env, 'GET', '/b/' + secret + sub, e));
    }
    return JSON.stringify(sub) + ':' + JSON.stringify(part);
  }));
  return new Response('{' + parts.join(',') + '}', { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders(env) } });
}

async function bucketState(env, secret, url) {
  const b = await getBucketRow(env, secret);
  const test = await testAccess(env, b, url);
  const gate = bucketGate(env, b, test);
  if (gate) return gate;
  const place = await roomPlace(env, b);
  const [rounds, uploads, count, starts, games] = await Promise.all([
    env.DB.prepare(
      'SELECT number, packet_name FROM rounds WHERE tournament_id = ?1 AND number <= ?2 ORDER BY number'
    // a test reads any round's packet, not only those reached so far
    ).bind(b.tournament_id, test === true ? 1e9 : place.round).all(),
    env.DB.prepare(
      'SELECT id, round, kind, filename, size, error, created FROM files WHERE bucket_id = ?1 ORDER BY created DESC LIMIT ?2'
    ).bind(b.id, BUCKET_LIST_LIMIT).all(),
    env.DB.prepare(
      'SELECT COUNT(*) AS n FROM files WHERE bucket_id = ?1'
    ).bind(b.id).all(),
    // the rounds this room has started a game in, on any device: the
    // reader warns before a round whose scheduled game never started
    env.DB.prepare('SELECT round FROM room_starts WHERE bucket_id = ?1 ORDER BY round').bind(b.id).all(),
    // each round's game as it counts (the newest game file, games.js
    // newestOf): the room page offers to continue it (GET /b/:secret/game).
    // A test or the bye room uploads nothing, so it has none to continue.
    test ? { results: [] } : env.DB.prepare(
      "SELECT f.id, f.round, f.kind, f.summary FROM files f WHERE f.id IN (SELECT MAX(id) FROM files WHERE bucket_id = ?1 AND kind IN ('qbj', 'combined') AND error IS NULL GROUP BY round) ORDER BY f.round"
    ).bind(b.id).all(),
  ]);
  let settings = {};
  try { settings = JSON.parse(b.settings) || {}; } catch (e) { /* keep {} */ }
  // Rooms need the reader game format, nothing else — the buzzpoints
  // config in particular carries the stored password hash, which must
  // never leave the Worker (see "buzzpoints gate").
  delete settings.buzz;
  // The buzzer setting carries the players' password: the room gets a
  // join token for its own buzzer instead, when it has one.
  const buzzer = await roomBuzzer(env, b, settings.buzzer);
  delete settings.buzzer;
  // the live room's scorer token: the reader sends this room's score as a
  // game is played (not for a TD's test, nor the bye room, which upload nothing)
  const rt = test || isByeRoom(b) ? null
    : await liveToken(env, { slug: b.slug, settings: b.settings, closes: closesAt({ created: b.t_created, started: b.started, closes_at: b.closes_at }) }, 'scorer', b.id);
  const sched = await roomSchedule(env, b);
  // a round played on half its packet says which half (the reader reads only that)
  const halves = roundPartsOf(sched);
  const packets = rounds.results.filter((p) => p.number <= TB_ROUND || test === true).map((p) => (halves[p.number] ? { ...p, part: halves[p.number] } : p));
  // the tiebreaker packets this room plays a decider on, listed as rounds of their own
  const decs = test === true ? [] : await roomDeciders(env, b, sched);
  if (decs.length) {
    const { results: tbs } = await env.DB.prepare(
      'SELECT number, packet_name FROM rounds WHERE tournament_id = ?1 AND number > ?2 ORDER BY number'
    ).bind(b.tournament_id, TB_ROUND).all();
    for (const g of decs) {
      const p = tbs.find((x) => x.number === TB_ROUND + g.tb);
      if (p && !packets.some((x) => x.number === p.number)) packets.push({ ...p, tb: g.tb, decider: g.decider, after: g.after, part: g.part, done: g.done });
    }
  }
  return json(env, {
    tournament: b.tournament_name,
    room: b.room_name,
    ...(test ? { test: true } : {}),
    // this room's round (its bracket's, when brackets keep their own)
    current_round: place.round,
    // the tournament's (lowest bracket's) round, and this room's bracket
    tournament_round: b.current_round,
    bracket: place.bracket,
    closes: closesAt({ created: b.t_created, started: b.started, closes_at: b.closes_at }),
    packet: packets.find((p) => p.number === place.round) || null,
    packets,
    roster: !!b.roster_r2_key,
    settings,
    ...(buzzer ? { buzzer } : {}),
    ...(rt ? { rt } : {}),
    uploads: uploads.results,
    games: games.results.map(roomGame).filter(Boolean),
    upload_count: count.results[0].n,
    started_rounds: starts.results.map((x) => x.round),
  });
}

// A round's game for the room page: its teams, score and how far it got
// (matchSummary), the protests left out. Only a reader upload carries
// MODAQ's saved game, so only it can be continued (`game`).
function roomGame(f) {
  let s = null;
  try { s = JSON.parse(f.summary || 'null'); } catch (e) { s = null; }
  if (!s || !Array.isArray(s.teams) || s.teams.length !== 2) return null;
  return { id: f.id, round: f.round, teams: s.teams, score: s.score || [], ...(s.progress ? { progress: s.progress } : {}), game: f.kind === 'combined' };
}

// GET /b/:secret/game?id=n — one of this room's own reader uploads as it
// was sent ({qbj, game, progress, …}), for the room page's Continue: the
// game half is MODAQ's saved state, which the reader resumes from, as Edit
// in MODAQ does from the hub. Only this room's files, only while it is open.
async function bucketGame(env, secret, url) {
  const b = await getBucketRow(env, secret);
  const test = await testAccess(env, b, url);
  const gate = bucketGate(env, b, test);
  if (gate) return gate;
  if (test) return err(env, 404, 'no such game');
  const id = Number(url.searchParams.get('id'));
  if (!Number.isInteger(id) || id < 1) return err(env, 400, 'bad id');
  const { results } = await env.DB.prepare(
    "SELECT r2_key FROM files WHERE id = ?1 AND bucket_id = ?2 AND kind = 'combined' AND error IS NULL"
  ).bind(id, b.id).all();
  if (!results.length) return err(env, 404, 'no such game');
  const obj = await env.DATA.get(results[0].r2_key);
  if (!obj) return err(env, 404, 'no such game');
  const buf = await readBlob(obj, await blobKey(b, results[0].r2_key));
  return new Response(buf, { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...corsHeaders(env) } });
}

async function bucketUpload(request, url, env, secret, ctx = null) {
  const b = await getBucketRow(env, secret);
  const gate = bucketGate(env, b);
  if (gate) return gate;
  if (isByeRoom(b)) return byeRefusal(env);

  const { results } = await env.DB.prepare(
    'SELECT COUNT(*) AS n FROM files WHERE bucket_id = ?1'
  ).bind(b.id).all();
  if (results[0].n >= MAX_FILES_PER_BUCKET) return err(env, 403, 'upload cap reached');

  const filename = cleanFilename(url.searchParams.get('name'));
  let round = Number(url.searchParams.get('round'));
  if (!Number.isInteger(round) || round < 1 || round > 999) round = (await roomPlace(env, b)).round;

  const buf = await request.arrayBuffer();
  if (!buf.byteLength) return err(env, 400, 'empty file');
  if (buf.byteLength > MAX_UPLOAD) return err(env, 413, 'file too large');

  const isQbj = /\.qbj$/i.test(filename);
  const isCombined = /\.qbtd\.json$/i.test(filename);
  const kind = isQbj ? 'qbj' : isCombined ? 'combined' : /_game\.json$/i.test(filename) ? 'game' : 'other';
  let error = null;
  let qbjObj = null;
  let stored = buf;    // what R2 keeps: the file, saying the round it is filed under
  let summary = null;  // files.summary: teams, score, protests (matchSummary)
  let tbReport = null; // {teams, used} from a reader upload's tb field
  if (isQbj || isCombined) {
    const text = new TextDecoder().decode(buf);
    const parsed = extractMatch(text);
    error = parsed.error;
    qbjObj = parsed.qbj || null;
    if (!error) {
      // a game the TD adds may say another round than the one picked for
      // it: the file takes the filed round, as on a move (moveFileRound)
      const filed = filedText(parsed.root, text, round);
      if (filed) {
        qbjObj = filed.qbj;
        if (filed.text !== text) stored = enc8(filed.text);
      }
      summary = matchSummary(parsed.match, isCombined && parsed.root ? parsed.root.protests : null,
        isCombined && parsed.root ? parsed.root.progress : null);
    }
    if (!error && isCombined && parsed.root && parsed.root.tb
      && Array.isArray(parsed.root.tb.used) && parsed.teams.every(Boolean)) {
      tbReport = {
        teams: parsed.teams,
        used: parsed.root.tb.used.filter((x) => typeof x === 'string').slice(0, 200),
      };
    }
  }

  // Encrypted at rest: a combined upload's game half carries the full
  // packet text. The extracted qbj half (text-free) goes to this game's
  // public blob below in plaintext — that is the only public copy.
  const key = `t/${b.tournament_id}/bucket/${b.id}/${randToken(8)}-${filename}`;
  await putBlob(env, key, stored, 'application/json', b.ckey, { gzip: true });
  const out = await env.DB.prepare(
    'INSERT INTO files (tournament_id, bucket_id, round, kind, r2_key, filename, size, error, created, summary) ' +
    'VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)'
  ).bind(b.tournament_id, b.id, round, kind, key, filename, stored.byteLength, error, Date.now(), summary).run();
  const fileId = out.meta.last_row_id;

  if (qbjObj && !error) {
    // One small write of this game alone — no shared object to read back,
    // re-serialize or lose a race on. The cron folds it into its round's
    // shard on the next tick.
    await putPubGame(env, b.tournament_id, {
      id: fileId, round, room: b.room_name, filename, qbj: stripMatchNotes(qbjObj),
    });
    await markPub(env, b.tournament_id);
  }
  if (tbReport) {
    await logTbUses(env, b, b.room_name, round, tbReport.teams, tbReport.used);
  }
  // the upload that finishes a round makes its buzzpoints file (buzzpoints
  // packets as static files); never at the upload's expense
  if (!error && b.ckey && (b.set_id || /"buzz"|"statsOpen"/.test(b.settings || ''))) {
    try {
      const t = await buzzRow(env, b.tournament_id);
      if (t && buzzConfig(t) && await roundDone(env, t, round)) await publishBuzzRounds(env, t, b.ckey, [round]);
    } catch (e) { console.log('buzzpoints file:', e.message); }
  }
  // the hub shows it at once; a good upload of a finished game also ends
  // the room's live score (a timed export mid-game leaves it running)
  let unfinished = false;
  try { const p = summary && JSON.parse(summary).progress; unfinished = !!(p && p.at < p.of); } catch (e) { /* finished */ }
  liveTell(env, ctx, b.slug, b.settings, { k: 'rev', room: b.id, round, upload: !error && !unfinished });
  return json(env, { id: fileId, filename, round, kind, error });
}

// Deciders (app/js/deciders.js): tiebreaker packet k is stored as round
// TB_ROUND + k, and the saved schedule lists the games that read it
// (deciders.games). A room is handed a tiebreaker packet only while the
// schedule has it playing a decider on it.
const TB_ROUND = 900;
async function roomSchedule(env, b) {
  const obj = await env.DATA.get(`t/${b.tournament_id}/schedule.json`);
  if (!obj) return null;
  try { return await obj.json(); } catch (e) { return null; }
}
// The rounds the TD has played on half their packet (Packets' part menu):
// {round: 'first' | 'second'}
function roundPartsOf(s) {
  const rp = s && s.deciders && s.deciders.roundParts;
  if (!rp || typeof rp !== 'object') return {};
  return Object.fromEntries(Object.entries(rp).filter(([k, v]) => /^\d+$/.test(k) && Number(k) <= TB_ROUND && (v === 'first' || v === 'second')));
}
async function roomDeciders(env, b, sched) {
  const s = sched === undefined ? await roomSchedule(env, b) : sched;
  if (!s) return [];
  const d = s && s.deciders;
  if (!d || !Array.isArray(d.games) || !Array.isArray(s.rooms)) return [];
  const room = s.rooms.findIndex((r) => r && r.bucket === b.id);
  if (room < 0) return [];
  // only the tiebreaker packets the TD has released (Moderator packets)
  const released = Number(d.released) || 0;
  return d.games.filter((g) => g && g.room === room && Number.isInteger(g.tb) && g.tb >= 1 && g.tb <= 99 && g.tb <= released)
    .map((g) => ({ tb: g.tb, decider: g.n, after: Number.isInteger(g.after) ? g.after : null, part: ['first', 'second'].includes((d.parts || {})[g.tb]) ? d.parts[g.tb] : 'whole', done: !!g.done }));
}

async function bucketPacket(env, secret, url, ctx = null) {
  const b = await getBucketRow(env, secret);
  const test = await testAccess(env, b, url);
  const gate = bucketGate(env, b, test);
  if (gate) return gate;
  // Played rounds stay readable (a room running behind still needs them);
  // future rounds stay locked (question security).
  const place = await roomPlace(env, b);
  let round = Number(url.searchParams.get('round'));
  if (!Number.isInteger(round) || round < 1) round = place.round;
  // a tiebreaker packet: only for a room playing a decider on it
  const tb = round > TB_ROUND && test !== true ? (await roomDeciders(env, b)).some((g) => TB_ROUND + g.tb === round) : false;
  if (round > place.round && test !== true && !tb) return err(env, 403, 'not the live round yet');
  const { results } = await env.DB.prepare(
    'SELECT packet_r2_key, packet_name FROM rounds WHERE tournament_id = ?1 AND number = ?2'
  ).bind(b.tournament_id, round).all();
  if (!results.length) return err(env, 404, 'no packet for round ' + round);
  const obj = await env.DATA.get(results[0].packet_r2_key);
  if (!obj) return err(env, 404, 'packet missing');
  // On a set's mirror, the first room to be handed a round pins it: from
  // here on some moderator is reading this text, so a fix the editors
  // upload must not swap the round underneath the others (mirrorsOpenFor).
  // A write only the first time; the WHERE makes every later one a no-op.
  // (a TD's test reads it without pinning it or counting as a start)
  if (b.set_key_enc && !test) {
    await env.DB.prepare(
      'UPDATE rounds SET served = 1 WHERE tournament_id = ?1 AND number = ?2 AND served = 0'
    ).bind(b.tournament_id, round).run();
  }
  // The reader warms its cache on page load (warm=1) and says when a game
  // really starts (bucketStartRound); any other fetch is a room taking the
  // packet to read — the uploads page's download link.
  // (a decider is no round of the schedule: it starts nothing for auto-advance)
  if (url.searchParams.get('warm') !== '1' && !test && !tb && await noteRoomStart(env, b, round, place)) {
    liveTell(env, ctx, b.slug, b.settings, { k: 'rev', room: b.id, round });
  }
  // the reader asks for the questions (parsed=1); the download link, the file
  const rawKey = await blobKey(b, results[0].packet_r2_key);
  if (url.searchParams.get('parsed') === '1') {
    return packetQuestionsResponse(env, obj, results[0].packet_r2_key, rawKey, results[0].packet_name);
  }
  return blobResponseDec(env, obj, rawKey, results[0].packet_name);
}

// POST /b/:secret/start?round=n — the reader started a game on round n.
async function bucketStartRound(env, secret, url, ctx = null) {
  const b = await getBucketRow(env, secret);
  const gate = bucketGate(env, b);
  if (gate) return gate;
  if (isByeRoom(b)) return byeRefusal(env);
  const place = await roomPlace(env, b);
  const round = Number(url.searchParams.get('round'));
  if (Number.isInteger(round) && round > TB_ROUND && (await roomDeciders(env, b)).some((g) => TB_ROUND + g.tb === round)) return json(env, { ok: true });
  if (!Number.isInteger(round) || round < 1 || round > place.round) return err(env, 400, 'bad round');
  if (await noteRoomStart(env, b, round, place)) liveTell(env, ctx, b.slug, b.settings, { k: 'rev', room: b.id, round });
  return json(env, { ok: true });
}

// POST /b/:secret/protests?round=n&g=<game> — the reader's protest list
// for a game it hasn't uploaded yet, sent whenever the list changes (and
// so a protest reaches the hub the moment it's lodged, not at upload).
// Body {teams: [a, b], protests: [...]} (protests.js protestReport); an
// empty list clears the game's row. The uploaded game replaces these on
// the hub (protests.js protestRows).
async function bucketLiveProtests(request, url, env, secret, ctx = null) {
  const b = await getBucketRow(env, secret);
  const gate = bucketGate(env, b);
  if (gate) return gate;
  if (isByeRoom(b)) return byeRefusal(env);
  const game = String(url.searchParams.get('g') || '');
  if (!/^[a-z0-9]{1,24}$/.test(game)) return err(env, 400, 'bad game');
  const round = Number(url.searchParams.get('round'));
  if (!Number.isInteger(round) || round < 1 || round > 999) return err(env, 400, 'bad round');
  const text = await request.text();
  if (text.length > 64 * 1024) return err(env, 413, 'too large');
  let body;
  try { body = JSON.parse(text); } catch (e) { return err(env, 400, 'bad json'); }
  const protests = cleanProtests(body && body.protests);
  const teams = Array.isArray(body && body.teams) ? body.teams.map((x) => String(x ?? '').slice(0, MAX_NAME)) : [];
  if (!protests || teams.length !== 2 || !teams[0] || !teams[1]) return err(env, 400, 'bad protests');
  if (!protests.length) {
    await env.DB.prepare('DELETE FROM live_protests WHERE bucket_id = ?1 AND game = ?2').bind(b.id, game).run();
    liveTell(env, ctx, b.slug, b.settings, { k: 'rev', room: b.id, round });
    return json(env, { ok: true });
  }
  const { results } = await env.DB.prepare(
    'SELECT COUNT(*) AS n FROM live_protests WHERE bucket_id = ?1 AND game != ?2'
  ).bind(b.id, game).all();
  if (results[0].n >= MAX_LIVE_GAMES) return err(env, 403, 'too many games');
  await env.DB.prepare(
    'INSERT OR REPLACE INTO live_protests (bucket_id, tournament_id, round, game, summary, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)'
  ).bind(b.id, b.tournament_id, round, game, JSON.stringify({ teams, protests }), Date.now()).run();
  liveTell(env, ctx, b.slug, b.settings, { k: 'rev', room: b.id, round });
  return json(env, { ok: true });
}

/* ---------- rounds that open themselves (settings.autoAdvance) ----------
   A room has started a round once it has been handed that round's packet
   — the reader fetches it to start a game, and a room reading off paper
   or its own MODAQ downloads it from its uploads page — so the packet
   route is the signal, and nothing polls. With the TD's switch on, the
   next round opens the moment every room with a game in the current one
   has started it: rooms that finish early get their next packet without
   waiting on the TD. It checks on a room's first start in the round, on
   the next round's packet arriving, and on the TD switching it on — never
   on the TD setting a round, so a round set back by hand stays put. It
   never opens a round with no packet (the conditional UPDATE also loses
   to a TD's change landing at the same moment). */

// The rooms with a game in `round`: the schedule's, resolved to buckets
// the way bucketSchedule does (bucket link, then room name), or every room
// when the schedule has no such round. `unmatched` counts scheduled games
// whose room is no bucket — nobody could ever start those, so a round
// with one never opens by itself.
function roomsPlaying(sched, round, buckets) {
  const norm = (x) => String(x || '').trim().toLowerCase();
  for (const ph of (sched && sched.phases) || []) {
    for (const r of ph.rounds || []) {
      if (r.round !== round) continue;
      const ids = new Set();
      let unmatched = 0;
      for (const g of (r.games || []).filter((x) => x.a && x.b)) {
        const room = (sched.rooms || [])[g.room] || {};
        const b = buckets.find((x) => x.id === room.bucket)
          || buckets.find((x) => norm(x.room_name) === norm(room.name));
        if (b) ids.add(b.id);
        else unmatched++;
      }
      return { ids: [...ids], unmatched };
    }
  }
  return { ids: buckets.map((x) => x.id), unmatched: 0 };
}

// First time only: a room re-fetching a packet (a reload, a second game)
// changes nothing — and so can't push on a round the TD set back by hand,
// whose rooms had all started it before.
async function noteRoomStart(env, b, round, place) {
  const out = await env.DB.prepare(
    'INSERT OR IGNORE INTO room_starts (bucket_id, tournament_id, round, at) VALUES (?1, ?2, ?3, ?4)'
  ).bind(b.id, b.tournament_id, round, Date.now()).run();
  // the first room into a round moves the public page's Live now
  // (pubStateBody live_round)
  if (out.meta.changes) {
    const { results } = await env.DB.prepare(
      'SELECT COUNT(*) AS n FROM room_starts WHERE tournament_id = ?1 AND round >= ?2 AND bucket_id != ?3'
    ).bind(b.tournament_id, round, b.id).all();
    if (!results[0].n) await markPub(env, b.tournament_id);
  }
  // a room's start moves only its own bracket (brackets.js)
  const at = place ? place.round : b.current_round;
  if (out.meta.changes && round === at) {
    await maybeAdvance(env, b.tournament_id, place && place.bracket ? place.bracket.key : null);
  }
  return !!out.meta.changes;
}

async function maybeAdvance(env, tid, onlyBracket = null) {
  const { results: tr } = await env.DB.prepare(
    'SELECT current_round, settings, bracket_rounds FROM tournaments WHERE id = ?1'
  ).bind(tid).all();
  if (!tr.length) return false;
  let settings = {};
  try { settings = JSON.parse(tr[0].settings) || {}; } catch (e) { /* keep {} */ }
  if (!settings.autoAdvance) return false;
  const n = tr[0].current_round;
  if (tr[0].bracket_rounds !== null && tr[0].bracket_rounds !== undefined) {
    const moved = await maybeAdvanceBrackets(env, tid, n, tr[0].bracket_rounds, onlyBracket);
    if (moved !== null) return moved;
    // not multi after all (schedule changed underneath): as before
  }
  const [buckets, starts, next, schedObj] = await Promise.all([
    env.DB.prepare('SELECT id, room_name FROM buckets WHERE tournament_id = ?1').bind(tid).all(),
    env.DB.prepare('SELECT bucket_id FROM room_starts WHERE tournament_id = ?1 AND round = ?2').bind(tid, n).all(),
    env.DB.prepare('SELECT 1 FROM rounds WHERE tournament_id = ?1 AND number = ?2').bind(tid, n + 1).all(),
    env.DATA.get(`t/${tid}/schedule.json`),
  ]);
  if (!next.results.length) return false;
  const sched = schedObj ? await schedObj.json().catch(() => null) : null;
  // bye rooms play no round: never waited on
  const { ids, unmatched } = roomsPlaying(sched, n, playingRooms(buckets.results, tr[0].settings));
  if (unmatched || !ids.length) return false;
  const started = new Set(starts.results.map((x) => x.bucket_id));
  if (!ids.every((id) => started.has(id))) return false;
  const out = await env.DB.prepare(
    'UPDATE tournaments SET current_round = ?2 WHERE id = ?1 AND current_round = ?3'
  ).bind(tid, n + 1, n).run();
  if (!out.meta.changes) return false;
  await markPub(env, tid); // the round rides the public state, like a TD's advance
  return true;
}

// Per-bracket auto-advance (brackets.js autoAdvance). null when the
// schedule isn't multi (the caller then runs the one-round rule).
async function maybeAdvanceBrackets(env, tid, n, stored, onlyBracket) {
  const [schedObj, buckets, starts, packets] = await Promise.all([
    env.DATA.get(`t/${tid}/schedule.json`),
    env.DB.prepare('SELECT id, room_name FROM buckets WHERE tournament_id = ?1').bind(tid).all(),
    env.DB.prepare('SELECT bucket_id, round FROM room_starts WHERE tournament_id = ?1').bind(tid).all(),
    env.DB.prepare('SELECT number FROM rounds WHERE tournament_id = ?1').bind(tid).all(),
  ]);
  const sched = schedObj ? await schedObj.json().catch(() => null) : null;
  const model = bracketModel(sched);
  if (!model || !model.multi) return null;
  const state = bracketRounds(model, n, stored);
  if (!state.phase) return null;
  const bucketOf = model.schedule.rooms.map((r, i) => {
    const b = buckets.results.find((x) => x.id === (r || {}).bucket)
      || buckets.results.find((x) => roomIndexOf(model.schedule, x) === i);
    return b ? b.id : null;
  });
  const have = new Set(packets.results.map((r) => r.number));
  const res = autoAdvance(model, state, n, {
    matched: (i) => bucketOf[i] !== null && bucketOf[i] !== undefined,
    started: (round) => new Set(bucketOf.map((id, i) => [id, i])
      .filter(([id]) => id !== null && starts.results.some((x) => x.bucket_id === id && x.round === round))
      .map(([, i]) => i)),
    hasPacket: (round) => have.has(round),
  }, onlyBracket);
  if (!res) return false;
  return writeBracketRounds(env, tid, n, stored, res);
}

// Store {current, rounds} if nothing else moved the rounds meanwhile.
// current_round is in the SET list either way, so the Live Hub's change
// counter (rev trigger) moves with a bracket.
async function writeBracketRounds(env, tid, n, stored, res) {
  const out = await env.DB.prepare(
    'UPDATE tournaments SET current_round = ?2, bracket_rounds = ?3 WHERE id = ?1 AND current_round = ?4 AND bracket_rounds IS ?5'
  ).bind(tid, res.current, res.rounds === null ? null : JSON.stringify(res.rounds), n, stored).run();
  if (!out.meta.changes) return false;
  await markPub(env, tid);
  return true;
}

// The reader page (read.html) preloads the roster into its embedded MODAQ so
// the mod only picks teams. Same credential + lifetime rules as the packet.
async function bucketRoster(env, secret, url) {
  const b = await getBucketRow(env, secret);
  const gate = bucketGate(env, b, await testAccess(env, b, url));
  if (gate) return gate;
  if (!b.roster_r2_key) return err(env, 404, 'no roster');
  const obj = await env.DATA.get(b.roster_r2_key);
  if (!obj) return err(env, 404, 'roster missing');
  return blobResponse(env, obj, 'roster.qbj');
}

/* ---------- public stats API (/pub/*, publish-gated) ---------- */

async function getPublishedTournament(env, slug) {
  const { results } = await env.DB.prepare(
    // SELECT * rather than an explicit column list: pub_snapshot only
    // exists after migrate-pub.sql, and naming it here would break every
    // /pub route on a deploy that lands before the migration. With * the
    // column simply reads as undefined and `pub` stays null.
    // (created and started ride along for tournamentFinal(): they decide
    // how long public answers cache.)
    // set_settings: see buzzConfig.
    'SELECT t.*, s.settings AS set_settings FROM tournaments t LEFT JOIN sets s ON s.id = t.set_id ' +
    'WHERE t.slug = ?1 AND t.published = 1'
  ).bind(slug).all();
  return results[0] || null;
}

/* ---------- buzzpoints gate ----------
   Password is the ONLY mode: buzzpoints are off or gated, never open.
   The gated resource is packet text; buzz positions themselves ride in
   the public round shards.

   The TD's dashboard stores settings.buzz. Two shapes:

     {mode, kdf: 'pbkdf2', iters, salt, hash} — current. app/js/buzzkey.js
     stretches the password in the browser with PBKDF2-SHA256; the derived
     key is what arrives in the Authorization header, and `hash` is SHA-256
     of that key. So the Worker never receives the password, and its work
     per request stays one hash — the free tier allows 10 ms CPU, nowhere
     near enough to run PBKDF2 here. `iters` and `salt` are published in
     /pub/:slug because a viewer's browser needs them to derive the same
     key; a salt is not a secret, it only stops one precomputed table from
     covering every tournament.

     {mode, salt, hash} — tournaments whose password predates the KDF.
     hash is SHA-256("salt:password") and the password itself is on the
     wire. Still accepted so those tournaments keep working; the TD
     setting a new password upgrades them.

   Either way `hash` never leaves the Worker, so there is nothing public
   to attack offline. buzz_v — a one-way stamp derived from the salt —
   moves when the TD sets a new password, so viewers' cached keys
   invalidate. Online guessing is capped in pubQPacket. */

const MIN_BUZZ_ITERS = 100000;

// A set's editors choose some of its mirrors' player-page settings for
// them: settings.locks on the SET, {buzz, sheets, catStats}, each 'on' or
// 'off' (absent: the mirror's TD picks). They are applied when a mirror's
// settings are read (tournamentSettings, buzzConfig), never written into
// the mirror, so taking a lock off gives the TD back what they had chosen.
// The older settings.lockMirrorBuzz is locks.buzz 'off'. Buzzpoints and
// scoresheets locked on still sit behind the mirror TD's own password.
//
// The password's other way out is the set's, not the TD's: a mirror's TD
// can't switch the password off (statsOpen), and the set's "Set is
// clear" (settings.clear) switches it off on every mirror at once —
// for a set nobody will play again. setLocks reports it as statsOpen,
// 'on' or 'off', on every mirror. The Worker then opens finished rounds
// through the set's own open copy of its key (openContentKey).
const SET_LOCK_KEYS = ['buzz', 'sheets', 'catStats'];
function setSettingsObj(setSettings) {
  try { return (typeof setSettings === 'string' ? JSON.parse(setSettings || '{}') : setSettings) || {}; } catch (e) { return {}; }
}
function setLocks(setSettings) {
  const x = setSettingsObj(setSettings);
  const given = x.locks && typeof x.locks === 'object' ? x.locks : {};
  const out = {};
  for (const k of SET_LOCK_KEYS) if (given[k] === 'on' || given[k] === 'off') out[k] = given[k];
  if (x.lockMirrorBuzz && !out.buzz) out.buzz = 'off';
  out.statsOpen = x.clear === true ? 'on' : 'off';
  return out;
}
export { setLocks as setLocksForTest };
function mirrorBuzzLocked(setSettings) {
  return setLocks(setSettings).buzz === 'off';
}

// `t` is any row with a settings column — a tournament or a set. A
// tournament row from getPublishedTournament carries its set's settings
// (set_settings), which can veto the tournament's own.
function buzzConfig(t) {
  const lock = t.set_settings ? setLocks(t.set_settings).buzz : null;
  if (lock === 'off') return null;
  if (statsOpen(t)) {
    const on = lock === 'on' || (tournamentSettings(t).buzz || {}).mode === 'password';
    return on ? OPEN_STATS : null;
  }
  const b = statsKey(t);
  // locked on: behind the TD's password, whatever their own switch says
  if (lock === 'on') return b ? { ...b, mode: 'password' } : null;
  return b && b.mode === 'password' ? b : null;
}

// The TD's "No password: the set is clear" (settings.statsOpen): buzzpoints
// and scoresheets need no password, and the Worker opens finished rounds'
// packets itself. Only for a question set nobody will play again — anyone
// with the public link reads those rounds' questions. The rest holds: only
// rounds every room has finished, and a set still being played elsewhere
// keeps its mirrors' buzzpoints off (mirrorBuzzLocked above).
const OPEN_STATS = Object.freeze({ open: true, mode: 'open' });
const OPEN_KEY = (tid) => `t/${tid}/open-key.json`;
const SET_OPEN_KEY = (sid) => `s/${sid}/open-key.json`;
// OPEN_KEY_SECRET (a Worker secret) locks the stored copy, so the copy alone
// opens nothing; the fallback only serves local development.
const openSecret = (env) => env.OPEN_KEY_SECRET || 'qbtd-stats-open';
// The content key the TD left for "No password" (saved with the setting),
// or null when there's none — set the option again to make one.
async function openContentKey(env, t) {
  // a set that locks No password on: its own open copy, then the mirror's key
  if (t.set_id && t.set_settings && setLocks(t.set_settings).statsOpen === 'on') {
    try {
      const so = await env.DATA.get(SET_OPEN_KEY(t.set_id));
      const sx = so ? await so.json().catch(() => null) : null;
      if (!sx || typeof sx.wrap !== 'string') return null;
      return await mirrorContentKey(env, await unwrapKey(openSecret(env), 'open', sx.wrap), t.set_id, t.id);
    } catch (e) { return null; }
  }
  const obj = await env.DATA.get(OPEN_KEY(t.id));
  const x = obj ? await obj.json().catch(() => null) : null;
  if (!x || typeof x.wrap !== 'string') return null;
  try { return await unwrapKey(openSecret(env), 'open', x.wrap); } catch (e) { return null; }
}
function statsOpen(t) {
  return tournamentSettings(t).statsOpen === true;
}

// The stats password itself, whatever it is switched on for. settings.buzz
// keeps it with buzzpoints off too (mode 'off'), so scoresheets can use it
// alone. A set's buzzpoints lock doesn't reach it: scoresheets carry no
// question text.
function statsKey(t) {
  try {
    const b = (JSON.parse(t.settings) || {}).buzz;
    if (!b || typeof b.salt !== 'string' || typeof b.hash !== 'string') return null;
    if (b.kdf === undefined) return b; // legacy sha256("salt:password")
    if (b.kdf !== 'pbkdf2') return null;
    if (!Number.isInteger(b.iters) || b.iters < MIN_BUZZ_ITERS) return null;
    return b;
  } catch (e) { /* fall through */ }
  return null;
}

// A row that carries its set's settings (set_settings: the public routes,
// the cron, the live publisher) reads them with the set's locks applied.
function tournamentSettings(t) {
  let s;
  try { s = JSON.parse(t.settings) || {}; } catch (e) { s = {}; }
  if (!t.set_settings) return s;
  const l = setLocks(t.set_settings);
  if (l.sheets) s.scoresheets = l.sheets === 'on';
  if (l.catStats) s.catStats = l.catStats === 'on';
  if (l.statsOpen) s.statsOpen = l.statsOpen === 'on';
  return s;
}

// Scoresheets on the public Scoreboard: the TD's switch, and only ever
// behind the stats password.
function scoresheetsOn(t) {
  return tournamentSettings(t).scoresheets === true && (statsOpen(t) || Boolean(statsKey(t)));
}

// Category stats: the Categories tab, on unless the TD has switched it
// off. Only the tab — the category map itself is served as before.
function catStatsOn(t) {
  return tournamentSettings(t).catStats !== false;
}

// What the public page's password unlocks, for whichever of buzzpoints
// and scoresheets is on; null when neither is.
function unlockKey(t) {
  return buzzConfig(t) || (scoresheetsOn(t) ? (statsOpen(t) ? OPEN_STATS : statsKey(t)) : null);
}

// The game-format half of a tournament's settings, for the public page.
// Deliberately a whitelist, not a delete-list: settings is the TO's own
// JSON and gains keys over time, and the buzzpoints password hash lives
// in it.
// The tie order (stats.js tieOrderOf; kept apart: stats.js stays out of the
// Worker): the five steps, each once, in the TD's order.
const TIE_STEPS = ['game', 'ppg', 'h2h', 'ppb', 'pick'];
const DEFAULT_TIE_ORDER = ['game', 'ppg', 'h2h', 'ppb', 'pick'];
const isTieOrder = (o) => Array.isArray(o) && o.length === TIE_STEPS.length && TIE_STEPS.every((x) => o.includes(x));

function pubFormat(t) {
  try {
    const s = JSON.parse(t.settings) || {};
    const out = {};
    if (typeof s.gameFormat === 'string') out.gameFormat = s.gameFormat;
    if (s.formatOverrides && typeof s.formatOverrides === 'object') {
      out.formatOverrides = s.formatOverrides;
    }
    // how ties in record are ranked (read_core.js rankFormat): the tie
    // order, or the old setting a tournament made before it keeps
    if (isTieOrder(s.tieOrder)) out.tieOrder = s.tieOrder;
    else if (['ppg', 'ppb', 'h2h', 'h2h-ppg', 'h2h-ppb'].includes(s.tiebreak)) out.tiebreak = s.tiebreak;
    return out;
  } catch (e) { return {}; }
}

// buzz_v: a one-way stamp that moves with the password (see above).
async function buzzStamp(b) {
  return (await sha256Hex('buzzv:' + b.salt)).slice(0, 12);
}

// The KDF parameters a viewer's browser needs, and nothing else.
function buzzKdf(b) {
  return b && b.kdf === 'pbkdf2' ? { kdf: 'pbkdf2', iters: b.iters, salt: b.salt } : null;
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

// Both sides are digests, never the secret, so a timing leak would give an
// attacker nothing they could invert — but constant time costs four lines
// and saves the next reader from having to work that out.
function sameDigest(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function buzzAllowed(request, b) {
  const auth = request.headers.get('Authorization') || '';
  if (!/^Buzz /.test(auth)) return false;
  const token = auth.slice(5);
  // pbkdf2: the browser already did the stretching, so hash the derived
  // key once. legacy: the token IS the password.
  const got = b.kdf === 'pbkdf2'
    ? await sha256Hex(token)
    : await sha256Hex(b.salt + ':' + token);
  return sameDigest(got, b.hash);
}

// 1 for a game file whose reader reported it short of its last regulation
// question (matchSummary progress), else 0. Read beside the game rows that
// decide which rounds are done; no extra rows.
const UNFINISHED_SQL = "CASE WHEN json_valid(summary) THEN COALESCE(json_extract(summary, '$.progress.at') < json_extract(summary, '$.progress.of'), 0) ELSE 0 END";

// Scheduled games with both slots filled for a round; null when the
// schedule doesn't cover it.
function scheduledGames(sched, round) {
  // a tiebreaker packet's round: the deciders the schedule has reading it (deciders.js)
  if (round > 900) {
    const games = sched && sched.deciders && Array.isArray(sched.deciders.games) ? sched.deciders.games : [];
    const n = games.filter((g) => g && g.tb === round - 900).length;
    return n || null;
  }
  for (const ph of (sched && sched.phases) || []) {
    for (const r of ph.rounds || []) {
      if (r.round === round) return (r.games || []).filter((g) => g.a && g.b).length;
    }
  }
  return null;
}

// Rounds every room has turned in, from the clean game rows ({round,
// bucket_id}), the count of rooms that play (playingRooms: no bye room),
// the schedule (or null) and any extra candidate rounds: roundDone's rule
// over all rounds at once, for the /pub state's buzz_done and a set's
// per-mirror copy. A bye room never turns a game in, so a count that
// includes one leaves a round no schedule covers never done.
function doneRounds(rows, roomCount, sched, candidates = []) {
  const inByRound = new Map();
  for (const f of rows) {
    if (f.unfinished) continue; // still being played
    if (!inByRound.has(f.round)) inByRound.set(f.round, new Set());
    inByRound.get(f.round).add(f.bucket_id);
  }
  return [...new Set([...inByRound.keys(), ...candidates])].filter((rn) => {
    const scheduled = scheduledGames(sched, rn);
    const expected = scheduled !== null ? scheduled : roomCount;
    return (inByRound.get(rn) || new Set()).size >= expected;
  }).sort((x, y) => x - y);
}

// A round is done when every scheduled game (every bucket room, without
// a schedule) has a clean game file its reader didn't report unfinished. Buzzpoints stay hidden for a round
// until nobody is still playing it — a lagging room's teams must not
// read the round's answers mid-game.
async function roundDone(env, t, round) {
  const [files, buckets] = await Promise.all([
    env.DB.prepare(
      `SELECT DISTINCT bucket_id FROM files WHERE tournament_id = ?1 AND round = ?2 AND kind IN ('qbj', 'combined') AND error IS NULL AND NOT ${UNFINISHED_SQL}`
    ).bind(t.id, round).all(),
    env.DB.prepare('SELECT id FROM buckets WHERE tournament_id = ?1').bind(t.id).all(),
  ]);
  // bye rooms play no game: they don't count
  let expected = playingRooms(buckets.results, t.settings).length;
  const obj = await env.DATA.get(`t/${t.id}/schedule.json`);
  if (obj) {
    const n = scheduledGames(await obj.json().catch(() => null), round);
    if (n !== null) expected = n;
  }
  return files.results.length >= expected;
}

// The password gate, in two halves. buzzLimit runs first thing in each
// gated route, before any D1 or R2 read, so a flood of guesses costs only
// the Worker requests themselves: no database rows, no storage reads.
// buzzGate then checks the password against the stored hash. Each returns
// null when the request may proceed, else the response to send. `scope`
// keys the attempt counter (a set's slugs are their own namespace).
async function buzzLimit(request, env, scope) {
  // a request with no password at all needs no lookup to turn away
  const auth = request.headers.get('Authorization') || '';
  if (!/^Buzz ./.test(auth) || auth.length > 1024) return err(env, 401, 'bad password');
  return ipLimit(request, env, scope);
}

// The per-IP cap behind buzzLimit, for a request whatever it carries: a
// tournament with no password (statsOpen) has nothing to guess, but its
// packets are still only handed out at a viewer's pace.
// ---------------------------------------------------------------- buzzer
// Buzzer rooms (buzzer/worker.js, its own Worker). settings.buzzer is
// { online, rooms: [bucket ids], pw }: every room when the tournament is
// online, else the ticked ones. This Worker only decides who may join and
// signs a token saying so (buzzer/token.js, under BUZZER_SECRET, which
// both Workers hold); the rooms themselves never call back here.
function buzzerConfig(settingsText) {
  let s;
  try { s = JSON.parse(settingsText || '{}') || {}; } catch (e) { return null; }
  const c = s.buzzer;
  if (!c || typeof c !== 'object') return null;
  return { online: !!c.online, rooms: Array.isArray(c.rooms) ? c.rooms.filter(Number.isInteger) : [], pw: typeof c.pw === 'string' ? c.pw : '', region: regionOf(c.region) };
}
// Players can get in: a password is set and some room has a buzzer.
function buzzerOn(c) { return !!(c && c.pw && (c.online || c.rooms.length)); }
// What the public state says of the buzzer: that there is one, and where
// its rooms are when that is not the default (a page holding a token for
// another region then asks for a new one).
function pubBuzzerMark(t) {
  const c = buzzerConfig(t.settings);
  if (!buzzerOn(c)) return {};
  return c.region === 'enam' ? { buzzer: 1 } : { buzzer: 1, bzg: c.region };
}
// A moderator's token for this room's buzzer, with its room page's state.
async function roomBuzzer(env, b, c) {
  if (!env.BUZZER_SECRET || !b.slug || !c || typeof c !== 'object') return null;
  if (!c.online && !(Array.isArray(c.rooms) && c.rooms.includes(b.id))) return null;
  const closes = closesAt({ created: b.t_created, started: b.started, closes_at: b.closes_at });
  if (Date.now() >= closes) return null;
  const token = await signToken(env.BUZZER_SECRET, { slug: b.slug, role: 'reader', rooms: [b.id], expires: closes, closes, region: c.region });
  return { slug: b.slug, room: b.id, token };
}
// POST /pub/:slug/buzzer {pw}: a player's token for every buzzer room.
async function pubBuzzer(request, env, slug) {
  const limited = await ipLimit(request, env, 'bz:' + slug);
  if (limited) return limited;
  const t = await getPublishedTournament(env, slug);
  const c = t && buzzerConfig(t.settings);
  if (!env.BUZZER_SECRET || !buzzerOn(c)) return err(env, 404, 'not found');
  const closes = closesAt(t);
  if (Date.now() >= closes) return err(env, 410, 'tournament closed');
  let body = null;
  try { body = await request.json(); } catch (e) { /* refused below */ }
  const pw = body && typeof body.pw === 'string' ? body.pw.trim().slice(0, 200) : '';
  if (!pw || !sameDigest(await sha256Hex(pw), await sha256Hex(c.pw.trim()))) return err(env, 403, 'wrong password');
  const { results } = await env.DB.prepare('SELECT id FROM buckets WHERE tournament_id = ?1').bind(t.id).all();
  const bye = byeRoomIds(t.settings);
  const rooms = results.map((r) => r.id).filter((id) => !bye.includes(id) && (c.online || c.rooms.includes(id)));
  const token = await signToken(env.BUZZER_SECRET, { slug, role: 'player', rooms, expires: Math.min(closes, Date.now() + PLAYER_TOKEN_MS), closes, region: c.region });
  return json(env, { token, rooms, closes, region: c.region });
}

// ------------------------------------------------------------ live rooms
// A tournament's live room (buzzer/worker.js LiveRoom, in the buzzer's
// Worker): the public page and the Live Hub hold a socket to it and are
// told when something moved, instead of waiting for a reload or a poll,
// and each room's reader sends its running score there while a game is
// played. This Worker signs who may join (buzzer/token.js signLiveToken,
// under BUZZER_SECRET) and sends the room its notices through the
// LIVEROOM binding; the room never calls back. On only with LIVE_ROOMS
// set to "1" (wrangler.toml); off, no page gets a token and every page
// behaves as before.
function liveRoomsOn(env) { return env.LIVE_ROOMS === '1' && !!env.BUZZER_SECRET; }
// the tournament's region: the buzzer's (settings.buzzer.region), else enam
function liveRegion(settingsText) { const c = buzzerConfig(settingsText); return c ? c.region : 'enam'; }
// { token, g? } for one role, or null. `closes`: when the links close.
async function liveToken(env, { slug, settings, closes }, role, room = null) {
  if (!liveRoomsOn(env) || !slug || !(Date.now() < closes)) return null;
  const region = liveRegion(settings);
  const token = await signLiveToken(env.BUZZER_SECRET, { slug, role, room, expires: closes, closes, region });
  // the slug rides along: a reader's game keeps this, and its page knows
  // the tournament only by name
  return region === 'enam' ? { token, slug } : { token, slug, g: region };
}
// Tell the room something moved: {k:'pub', at} a deploy carrying it went out
// (at: that file's stamp),
// {k:'rev', room?, round?, upload?} something the hub shows. Never fails
// the request that caused it; with a ctx it outlives the response.
function liveTell(env, ctx, slug, settings, msg) {
  if (!liveRoomsOn(env) || !env.LIVEROOM || !slug) return null;
  const region = liveRegion(settings);
  const stub = env.LIVEROOM.get(env.LIVEROOM.idFromName(liveRoomName(slug, region)), { locationHint: region });
  const p = stub.fetch('https://live/notify', { method: 'POST', body: JSON.stringify(msg) })
    .then((r) => { if (r.body) return r.body.cancel(); }, (e) => console.log('live notice:', e.message));
  if (ctx && ctx.waitUntil) ctx.waitUntil(p);
  return p;
}

async function ipLimit(request, env, scope) {
  // Guessing the password is an online attack, so cap attempts per IP.
  // Generous enough for a viewer opening every round of a long tournament,
  // tight enough that a wordlist is hopeless. Two limits of what this is:
  // Cloudflare's rate limiter counts per colo rather than globally, and it
  // runs inside the Worker, so it spares the password and the database
  // but not the request count itself (README).
  if (env.BUZZ_LIMIT) {
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const { success } = await env.BUZZ_LIMIT.limit({ key: scope + ':' + ip });
    if (!success) return err(env, 429, 'too many attempts, wait a minute');
  }
  return null;
}
// The way into a gated public route: the rate limit for a request that
// brings a password, then the published tournament. A request without one
// is turned away unless the TD chose no password (statsOpen) — that case
// costs the one lookup, which a password tournament's refusal used to skip.
// {t} or {res: the refusal}.
async function buzzEntry(request, env, slug) {
  const authed = /^Buzz ./.test(request.headers.get('Authorization') || '');
  if (authed) {
    const limited = await buzzLimit(request, env, slug);
    if (limited) return { res: limited };
  }
  const t = await getPublishedTournament(env, slug);
  if (!t) return { res: err(env, 404, 'not found') };
  if (!authed && !statsOpen(t)) return { res: err(env, 401, 'bad password') };
  if (!authed) {
    const limited = await ipLimit(request, env, slug);
    if (limited) return { res: limited };
  }
  return { t };
}

async function buzzGate(request, env, b) {
  if (b && b.open) return null; // no password: the set is clear (statsOpen)
  if (!(await buzzAllowed(request, b))) return err(env, 401, 'bad password');
  return null;
}

// The content key a verified token opens: buzz_wrap, written when the
// password was set. Throws when there is none.
async function buzzContentKey(env, request, t) {
  if (!t.buzz_wrap) throw new Error('no wrap');
  return unwrapKey((request.headers.get('Authorization') || '').slice(5), 'buzz', t.buzz_wrap);
}
// A mirror's content key through its set's (raw bytes), or a throw.
async function mirrorContentKey(env, setKey, sid, tid) {
  const row = await env.DB.prepare(
    'SELECT mirror_key_enc FROM set_mirrors WHERE set_id = ?1 AND tournament_id = ?2'
  ).bind(sid, tid).first();
  if (!row || !row.mirror_key_enc) throw new Error('no mirror key');
  return b64ToBytes(await decField(setKey, row.mirror_key_enc));
}

// A gated packet, decrypted with the key `opener` answers for the verified
// token (buzzContentKey: buzz_wrap, written when the password was set).
// `holderOf` turns that key into blobKey's holder. An opener that throws
// means the password was set by a client that never sent the token —
// setting it again repairs it.
async function gatedPacket(request, env, obj, key, name, opener, holderOf, open = null, half = null) {
  let rawKey = null;
  // no password (statsOpen): the key the TD left for it opens the packet
  if (open && blobEnc(obj)) {
    const ckey = await openContentKey(env, open);
    if (!ckey) return err(env, 409, 'packets locked — choose No password again in the hub');
    rawKey = await blobKey(await holderOf(ckey), key);
  } else if (blobEnc(obj)) {
    try {
      const unwrapped = await opener();
      rawKey = await blobKey(await holderOf(unwrapped), key);
    } catch (e) {
      return err(env, 409, 'packets locked — set the buzzpoints password again');
    }
  }
  // only ever read for its questions: a .docx as YAPP's kept parse
  let res = await packetQuestionsResponse(env, obj, key, rawKey, name);
  if (res.ok && half) {
    // half a tiebreaker packet (deciders.js): the other half is left out, as in its finished file
    const cut = isDocx(name) && !/json/.test(res.headers.get('Content-Type') || '') ? null : packetHalf(await res.text(), half);
    if (!cut) return err(env, 403, 'half a packet');
    res = new Response(cut, { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders(env) } });
  }
  if (res.ok) res.headers.set('Cache-Control', 'private, max-age=60');
  return res;
}

/* ---------- buzzpoints packets as static files ----------
   Browsing buzzpoints used to cost a Worker request per finished round per
   page load (each round's packet, decrypted on request): on 10/24/2026 two
   tournaments' players doubled the day's requests after the last round.
   Now a finished round's packet, encrypted under the tournament's
   buzzpoints key, rides the qb-td-live deploy as
   /q/<slug>/<round>-<hash>.bin, which a viewer's browser reads for free.

   The buzzpoints key is not the content key (that one also opens room
   links and unfinished packets): a random key per tournament, stored only
   encrypted under the content key (buzz_key_enc). A viewer gets it from
   /pub/:slug/unlock, once per device, after the same password check and
   attempt limit as before, so it is never published and nobody can try
   passwords offline. With No password (statsOpen) the public state
   carries it.

   A file is made where the content key is at hand: the upload that
   finishes a round, an unlock, and for No password the cron
   (openContentKey). buzz_pub lists them ({round: {h, s, live}}; live once
   a deploy carried it). A new password, or a round's packet replaced or
   moved, drops the key or the round, and they are made again. Rounds not
   yet a file are read through /pub/:slug/qpacket as before. */
const BUZZ_FILE_KEY = (tid, round) => `t/${tid}/buzzpub/${round}.bin`;
const buzzFilePath = (slug, round, h) => `/q/${slug}/${round}-${h}.bin`;
const BUZZ_PUBLISH_MAX = 6; // rounds one request publishes
const buzzPubOf = (t) => { try { return JSON.parse((t && t.buzz_pub) || '{}') || {}; } catch (e) { return {}; } };

// The full row the buzzpoints files need (buzzConfig's set_settings too).
async function buzzRow(env, tid) {
  const { results } = await env.DB.prepare(
    'SELECT t.*, s.settings AS set_settings FROM tournaments t LEFT JOIN sets s ON s.id = t.set_id WHERE t.id = ?1'
  ).bind(tid).all();
  return results[0] || null;
}

// The buzzpoints key (raw bytes), made on first use. Two requests making
// one at once: the first write wins and both use it.
async function buzzReadKey(env, t, ckey) {
  if (t.buzz_key_enc) {
    try { return b64ToBytes(await decField(ckey, t.buzz_key_enc)); } catch (e) { /* not this content key's: make one */ }
  }
  const enc = await encField(ckey, b64bytes(crypto.getRandomValues(new Uint8Array(32))));
  await env.DB.prepare('UPDATE tournaments SET buzz_key_enc = ?2, buzz_pub = NULL WHERE id = ?1 AND buzz_key_enc IS ?3')
    .bind(t.id, enc, t.buzz_key_enc ?? null).run();
  const { results } = await env.DB.prepare('SELECT buzz_key_enc, buzz_pub FROM tournaments WHERE id = ?1').bind(t.id).all();
  t.buzz_key_enc = results[0].buzz_key_enc;
  t.buzz_pub = results[0].buzz_pub;
  return b64ToBytes(await decField(ckey, t.buzz_key_enc));
}

// Finished rounds, as the public state's buzz_done counts them.
async function buzzDoneRounds(env, t) {
  const [files, buckets, packets, schedObj] = await Promise.all([
    env.DB.prepare(`SELECT bucket_id, round, ${UNFINISHED_SQL} AS unfinished FROM files WHERE tournament_id = ?1 AND kind IN ('qbj', 'combined') AND error IS NULL`).bind(t.id).all(),
    env.DB.prepare('SELECT id FROM buckets WHERE tournament_id = ?1').bind(t.id).all(),
    env.DB.prepare('SELECT number FROM rounds WHERE tournament_id = ?1').bind(t.id).all(),
    env.DATA.get(`t/${t.id}/schedule.json`),
  ]);
  const sched = schedObj ? await schedObj.json().catch(() => null) : null;
  return doneRounds(files.results, playingRooms(buckets.results, t.settings).length, sched, packets.results.map((r) => r.number))
    .filter((n) => n <= t.current_round);
}

// Make the files for `rounds` that aren't files yet (at most
// BUZZ_PUBLISH_MAX), with the content key `ckey`. Answers how many.
// A file holds the questions as JSON (p): a JSON packet as it is, a .docx
// as YAPP's kept parse, so a viewer's browser has nothing to send to YAPP.
// A .docx YAPP couldn't be reached for goes up as the file (d: when),
// and is made again from its parse after BUZZ_PARSE_RETRY_MS; one YAPP
// refused stays the file (x). A file from before these marks is made
// again when its packet is a .docx, and only marked when it is JSON.
const BUZZ_PARSE_RETRY_MS = 30 * 60 * 1000;
// Which part of its packet a tiebreaker round's decider reads (deciders.js: 'first', 'second' or
// 'whole'), from the saved schedule. Ordinary rounds read all of theirs.
async function tbParts(env, t, rounds) {
  if (!rounds.some((n) => n > TB_ROUND)) return {};
  const obj = await env.DATA.get(`t/${t.id}/schedule.json`);
  const sched = obj ? await obj.json().catch(() => null) : null;
  return (sched && sched.deciders && sched.deciders.parts) || {};
}

async function publishBuzzRounds(env, t, ckey, rounds) {
  if (!ckey || !buzzConfig(t)) return 0;
  const bkey = await contentKey(await buzzReadKey(env, t, ckey));
  const have = buzzPubOf(t);
  const now = Date.now();
  const wanted = (e) => !e || (!e.p && !e.x && !(e.d && now - e.d < BUZZ_PARSE_RETRY_MS));
  const todo = [...new Set(rounds)].filter((n) => wanted(have[String(n)])).slice(0, BUZZ_PUBLISH_MAX);
  if (!todo.length) return 0;
  const { results } = await env.DB.prepare(
    `SELECT number, packet_r2_key, packet_name FROM rounds WHERE tournament_id = ?1 AND number IN (${todo.map((_, i) => '?' + (i + 2)).join(', ')})`
  ).bind(t.id, ...todo).all();
  // one mark on an entry, for a file that stays as it is
  const mark = (n, field, value) => env.DB.prepare(
    `UPDATE tournaments SET buzz_pub = json_set(buzz_pub, '$."' || ?2 || '".' || ?3, ?4) WHERE id = ?1 AND buzz_key_enc IS ?5`
  ).bind(t.id, String(n), field, value, t.buzz_key_enc).run();
  const parts = await tbParts(env, t, todo);
  let made = 0;
  for (const row of results) {
    const old = have[String(row.number)];
    const docx = isDocx(row.packet_name);
    const half = row.number > TB_ROUND && ['first', 'second'].includes(parts[row.number - TB_ROUND]) ? parts[row.number - TB_ROUND] : null;
    // a JSON packet's file from before the marks already holds JSON
    if (old && !docx) { await mark(row.number, 'p', 1); continue; }
    const holder = { ckey, set_key_enc: t.set_key_enc };
    const rawKey = await blobKey(holder, row.packet_r2_key);
    let parsed = null;
    if (docx) {
      const head = await env.DATA.head(row.packet_r2_key);
      if (!head) continue;
      parsed = await parsedPacket(env, row.packet_r2_key, head.etag, rawKey);
    }
    const json = Boolean(parsed && parsed.text !== undefined);
    // the file up there is already the .docx this would put up
    if (old && docx && !json) { await mark(row.number, parsed ? 'x' : 'd', parsed ? 1 : now); continue; }
    let plain;
    if (json) plain = new TextEncoder().encode(parsed.text);
    else {
      const obj = await env.DATA.get(row.packet_r2_key);
      if (!obj) continue;
      plain = new Uint8Array(await readBlob(obj, rawKey));
    }
    if (half) {
      // a .docx that could not be parsed can't be cut: its other half stays unpublished with it
      const cut = docx && !json ? null : packetHalf(new TextDecoder().decode(plain), half);
      if (!cut) { await mark(row.number, 'd', now); continue; }
      plain = new TextEncoder().encode(cut);
    }
    const body = await aesEncrypt(bkey, plain);
    const entry = { h: await liveB64Hash(b64bytes(body), 'bin'), s: body.byteLength, live: 0,
      ...(!docx || json ? { p: 1 } : parsed ? { x: 1 } : { d: now }) };
    await env.DATA.put(BUZZ_FILE_KEY(t.id, row.number), body, { httpMetadata: { contentType: 'application/octet-stream' } });
    // only under the key it was made with: a password set meanwhile dropped it
    await env.DB.prepare(
      `UPDATE tournaments SET buzz_pub = json_set(COALESCE(buzz_pub, '{}'), '$."' || ?2 || '"', json(?3)) WHERE id = ?1 AND buzz_key_enc IS ?4`
    ).bind(t.id, String(row.number), JSON.stringify(entry), t.buzz_key_enc).run();
    made++;
  }
  if (made) await markPub(env, t.id);
  return made;
}

// A round's packet changed: its file goes, and is made again from the new one.
async function dropBuzzRounds(env, tid, rounds) {
  for (const n of rounds) {
    await env.DB.prepare(`UPDATE tournaments SET buzz_pub = json_remove(buzz_pub, '$."' || ?2 || '"') WHERE id = ?1 AND buzz_pub IS NOT NULL`)
      .bind(tid, String(n)).run();
  }
}

// POST /a/:secret/buzzfiles — finished rounds' files under the current
// buzzpoints key, a few rounds a call (BUZZ_PUBLISH_MAX keeps one call's
// R2 and D1 calls well inside a request's limits). The hub calls it after
// a new password or buzzpoints switched on, until nothing is left, so
// viewers read every finished round for free from the start.
async function remakeBuzzFiles(env, t) {
  if (!t.ckey) return err(env, 409, 'no key for this tournament');
  const full = await buzzRow(env, t.id);
  if (!full || !buzzConfig(full)) return json(env, { made: 0, left: 0 });
  const done = await buzzDoneRounds(env, full);
  const made = await publishBuzzRounds(env, full, t.ckey, done);
  const now = buzzPubOf(await buzzRow(env, t.id));
  return json(env, { made, left: done.filter((n) => !now[String(n)]).length });
}

// Packet text for the buzzpoints tab: publish-gated, buzz-gated, and —
// same question-security rule as the moderator route — played rounds
// only, where played means every room has turned the round in.
async function pubQPacket(request, url, env, slug) {
  const entry = await buzzEntry(request, env, slug);
  if (entry.res) return entry.res;
  const { t } = entry;
  const b = buzzConfig(t);
  if (!b) return err(env, 404, 'not found');
  const denied = await buzzGate(request, env, b);
  if (denied) return denied;
  const round = Number(url.searchParams.get('round'));
  if (!Number.isInteger(round) || round < 1) return err(env, 400, 'bad round');
  if (round > t.current_round && round <= TB_ROUND) return err(env, 403, 'not the live round yet');
  if (!(await roundDone(env, t, round))) return err(env, 403, 'round in progress');
  const part = round > TB_ROUND ? (await tbParts(env, t, [round]))[round - TB_ROUND] : null;
  const { results } = await env.DB.prepare(
    'SELECT packet_r2_key, packet_name FROM rounds WHERE tournament_id = ?1 AND number = ?2'
  ).bind(t.id, round).all();
  if (!results.length) return err(env, 404, 'no packet for round ' + round);
  const obj = await env.DATA.get(results[0].packet_r2_key);
  if (!obj) return err(env, 404, 'packet missing');
  // the token opens the tournament's key; on a mirror that opens the set's
  return gatedPacket(request, env, obj, results[0].packet_r2_key, results[0].packet_name,
    () => buzzContentKey(env, request, t), (ckey) => ({ ckey, set_key_enc: t.set_key_enc }), b.open ? t : null,
    ['first', 'second'].includes(part) ? part : null);
}

// Checks a viewer's stats password, nothing more: the public page asks
// here when unlocking, so a tournament with scoresheets on but no packets
// (nothing for the qpacket probe to fetch) still turns a wrong password
// away. Rate-limited like the other gated routes.
async function pubUnlock(request, env, slug, ctx) {
  const entry = await buzzEntry(request, env, slug);
  if (entry.res) return entry.res;
  const { t } = entry;
  const key = unlockKey(t);
  if (!key) return err(env, 404, 'not found');
  const denied = await buzzGate(request, env, key);
  if (denied) return denied;
  // buzzpoints on: the buzzpoints key, through the content key the
  // password's token opens (buzz_wrap); finished rounds not yet files
  // are made after the answer
  const b = buzzConfig(t);
  if (!b || b.open || !t.buzz_wrap) return json(env, { ok: true });
  let ckey;
  try { ckey = await buzzContentKey(env, request, t); }
  catch (e) { return json(env, { ok: true }); }
  const bkey = await buzzReadKey(env, t, ckey);
  const work = buzzDoneRounds(env, t).then((done) => publishBuzzRounds(env, t, ckey, done))
    .catch((e) => console.log('buzzpoints files:', e.message));
  if (ctx) ctx.waitUntil(work); else await work;
  return json(env, { ok: true, key: b64bytes(bkey) });
}

// Text of every tiebreaker the tournament read (TB_READ_KEY), for the
// buzzpoints tab's Replacements view: buzz-gated like pubQPacket, and only
// once the tournament has closed, since until then a replacement may still
// be read in a later round. 404 when none was read.
async function pubQTiebreakers(request, url, env, slug) {
  const entry = await buzzEntry(request, env, slug);
  if (entry.res) return entry.res;
  const { t } = entry;
  const b = buzzConfig(t);
  if (!b) return err(env, 404, 'not found');
  const denied = await buzzGate(request, env, b);
  if (denied) return denied;
  if (!tournamentFinal(t)) return err(env, 403, 'tournament not closed yet');
  const key = TB_READ_KEY(t.id);
  const obj = await env.DATA.get(key);
  if (!obj) return err(env, 404, 'no tiebreakers read');
  return gatedPacket(request, env, obj, key, 'tiebreakers.json',
    () => buzzContentKey(env, request, t), (ckey) => ({ ckey, set_key_enc: t.set_key_enc }), b.open ? t : null);
}

// The /pub/:slug body. Served fresh on every page load or refresh: the
// page never polls, so this stays on the Worker where it can't be stale.
// `pub` is the snapshot descriptor to advertise: the route passes the
// stored one, the publisher passes the one it just committed.
// `loaded`: the game rows and manifest the cron's materialize just read
// (same query, same order), so building the prebuilt state doesn't read
// them twice
async function pubStateBody(env, t, pub, loaded = null) {
  const key = unlockKey(t);
  const [files, buckets, schedObj, packetRounds, catsHead, manifest, started] = await Promise.all([
    loaded && loaded.rows ? { results: loaded.rows } : env.DB.prepare(
      `SELECT id, bucket_id, round, filename, ${UNFINISHED_SQL} AS unfinished FROM files WHERE tournament_id = ?1 AND kind IN ('qbj', 'combined') AND error IS NULL ORDER BY round, id`
    ).bind(t.id).all(),
    env.DB.prepare(
      'SELECT id, room_name FROM buckets WHERE tournament_id = ?1'
    ).bind(t.id).all(),
    // the schedule's rounds count only toward buzz_done below; otherwise
    // its upload time (the tab's stamp) is all this needs
    key ? env.DATA.get(`t/${t.id}/schedule.json`) : env.DATA.head(`t/${t.id}/schedule.json`),
    env.DB.prepare(
      'SELECT number FROM rounds WHERE tournament_id = ?1 AND (number <= ?2 OR number > 900) ORDER BY number'
    ).bind(t.id, t.current_round).all(),
    env.DATA.head(`t/${t.id}/catmap.json`),
    loaded && loaded.manifest ? loaded.manifest : readManifest(env, t.id),
    env.DB.prepare('SELECT MAX(round) AS n FROM room_starts WHERE tournament_id = ?1').bind(t.id).all(),
  ]);
  // an empty map is a "checked, nothing found" backfill marker: the
  // tab stays hidden
  const catsStamp = catmapHasRounds(catsHead) ? catsHead.uploaded.getTime() : null;
  const buzz = buzzConfig(t);
  const rooms = Object.fromEntries(buckets.results.map((b) => [b.id, b.room_name]));
  const rows = files.results;
  // rounds every room has turned in — the only rounds the buzz tab and
  // the scoresheets show
  let buzzDone = [];
  let buzzV = null;
  // the round packets released so far, then (below) the tiebreaker packets whose games are all in
  let packetList = packetRounds.results.map((r) => r.number).filter((n) => n <= TB_ROUND);
  const tbPacketRounds = { results: packetRounds.results.filter((r) => r.number > TB_ROUND) };
  if (key) {
    buzzV = key.open ? 'open' : await buzzStamp(key);
    const sched = schedObj ? await schedObj.json().catch(() => null) : null;
    buzzDone = doneRounds(rows, playingRooms(buckets.results, t.settings).length, sched, packetList);
    // each after the round its deciders follow
    const games = sched && sched.deciders && Array.isArray(sched.deciders.games) ? sched.deciders.games : [];
    const tbs = buzzDone.filter((n) => n > TB_ROUND && tbPacketRounds.results.some((r) => r.number === n));
    for (const n of tbs) {
      const g = games.find((x) => x && x.tb === n - TB_ROUND);
      const after = g && Number.isInteger(g.after) ? g.after : null;
      let at = packetList.length;
      if (after !== null) { at = 0; packetList.forEach((m, i) => { if (m <= after || (m > TB_ROUND && m < n)) at = Math.max(at, i + 1); }); }
      packetList = [...packetList.slice(0, at), n, ...packetList.slice(at)];
    }
  }
  // finished rounds' packets as static files on qb-td-live (buzzpoints
  // packets as static files): round -> hash. With No password the key
  // rides along; otherwise a viewer gets it from /pub/:slug/unlock.
  const buzzFiles = {};
  let buzzKey = null;
  if (buzz) {
    const pubd = buzzPubOf(t);
    for (const n of buzzDone) if (pubd[String(n)]) buzzFiles[n] = pubd[String(n)].h;
    if (buzz.open && t.buzz_key_enc && Object.keys(buzzFiles).length) {
      try {
        const ckey = await openContentKey(env, t);
        if (ckey) buzzKey = await decField(ckey, t.buzz_key_enc);
      } catch (e) { /* the page reads packets through the Worker */ }
    }
  }
  return {
    name: t.name,
    current_round: t.current_round,
    live_round: liveRound(t, started.results[0] && started.results[0].n, rows),
    roster: !!t.roster_r2_key,
    // stamp for the schedule tab: refetch only when this moves
    schedule: schedObj ? schedObj.uploaded.getTime() : null,
    // buzzpoints tab: the mode, the KDF parameters a viewer's browser
    // needs to derive the key, and buzz_v — which moves with the password
    // so viewers re-enter it. Never the hash.
    // ('open': no password, the set is clear)
    buzz: buzz ? buzz.mode : null,
    // the Scoreboard's scoresheets, behind the same password and the
    // same finished-round rule (buzz_done) as buzzpoints
    scoresheets: scoresheetsOn(t),
    buzz_kdf: buzzKdf(key),
    buzz_v: buzzV,
    buzz_done: buzzDone,
    buzz_files: buzzFiles,
    ...(buzzKey ? { buzz_key: buzzKey } : {}),
    packet_rounds: buzz ? packetList : [],
    // categories tab: refetch the (text-free) category map when this moves
    cats: catsStamp,
    // the TD's Category stats switch: it shows or hides the Categories
    // tab and nothing else (the map above still serves buzzpoints'
    // By Category and the scoresheets)
    cat_tab: catStatsOn(t),
    // The tournament's MODAQ game format, as stored — the public stat
    // report scales its rate stats by the regulation tossup count and
    // splits overtime on it, exactly as the TO's downloaded report does
    // (app/engine/report.js). Resolved against the presets client-side
    // (read_core.js effectiveFormat) so the preset table lives in one
    // place. Only these two keys: settings also holds the buzzpoints
    // config, whose hash must never leave the Worker.
    format: pubFormat(t),
    // Stats: one stamp per round shard, so a client refetches the round
    // that moved and nothing else. These follow the materialized shards
    // rather than the file rows above — a game that has landed but is not
    // in a shard yet must not move a stamp, or the client would fetch,
    // find nothing new, and stop looking.
    rounds: manifest.rounds,
    // Fold of the same stamps, kept for anything that just wants to know
    // whether the stats moved at all.
    version: manifestVersion(manifest),
    // Latest GitHub snapshot (see "public snapshots on GitHub"): the page
    // fetches its blobs SHA-pinned from raw.githubusercontent.com instead
    // of the /pub blob routes, falling back here when absent/stale.
    pub,
    // less the replaced uploads with no public copy (replacedMissing)
    files: rows.filter((f) => !(manifest.dropped || []).includes(f.id)).map((f) => ({
      id: f.id, round: f.round, filename: f.filename, room: rooms[f.bucket_id] || null,
    })),
    // Every write path has expired: nothing here can move again, so the
    // answer caches for a week.
    final: tournamentFinal(t),
  };
}

// The round being played, for the public page's Live now. Rooms get the
// next round as soon as it opens (auto-advance opens it once every room
// has started the current one), but the round on the floor is the newest
// one a room has actually started (room_starts: its reader pressed Start,
// or it downloaded the packet) or sent a game from, never past the open
// round(s). Nothing started yet: the open round.
function liveRound(t, maxStarted, rows) {
  let open = t.current_round;
  if (t.bracket_rounds) {
    try { open = Math.max(open, ...Object.values(JSON.parse(t.bracket_rounds)).map(Number).filter(Number.isInteger)); }
    catch (e) { /* keep current_round */ }
  }
  const played = Math.max(Number(maxStarted) || 0, ...rows.map((f) => f.round));
  return played ? Math.min(played, open) : t.current_round;
}

/* The public state, prebuilt. pubStateBody reads every game row, the
   rooms, the rounds and three blobs — ~2 D1 rows per game on every view,
   the Worker's largest D1 cost and its heaviest route. The cron already
   rebuilds a tournament whenever markPub flags it; it now also stores
   the body here, and a view reads one blob. Fields the tournament row
   carries (and the view reads anyway) are overlaid live, so a rename or a
   new round number shows at once; the rest trails a mutation by the tick,
   as the round shards always have. */
const PUBSTATE_KEY = (tid) => `t/${tid}/pubstate.json`;

async function putPubState(env, t, loaded) {
  const body = await pubStateBody(env, t, null, loaded);
  await env.DATA.put(PUBSTATE_KEY(t.id), JSON.stringify(body),
    { httpMetadata: { contentType: 'application/json' } });
}

// The fields a view takes from the tournament row rather than the
// prebuilt pubstate: the row's own columns, and the GitHub snapshot the
// cron last recorded. Shared by /pub/:slug and the qb-td-live file, so
// the two can't drift.
function pubOverlay(env, t) {
  const pub = (() => {
    if (!env.SNAPSHOT_REPO || !t.pub_snapshot) return null;
    try {
      const snap = JSON.parse(t.pub_snapshot);
      return snap && snap.sha ? { repo: env.SNAPSHOT_REPO, ...snap } : null;
    } catch (e) { return null; }
  })();
  return { name: t.name, current_round: t.current_round, roster: !!t.roster_r2_key,
    format: pubFormat(t), pub, ...pubBuzzerMark(t) };
}

// fb: the page came here because the qb-td-live file failed it (404, err,
// old, latched — app/js/pubview.js loadState). Logged, so Workers Logs
// count the fallbacks; nothing else changes.
async function pubState(env, slug, ctx, fb = null) {
  if (fb) console.log('live fallback', slug, String(fb).replace(/[^a-z0-9]/g, '').slice(0, 12));
  const t = await getPublishedTournament(env, slug);
  if (!t) return err(env, 404, 'not found');
  const { pub } = pubOverlay(env, t);
  const built = await env.DATA.get(PUBSTATE_KEY(t.id));
  // the live room's viewer token (public, like the page; it only proves
  // the tournament is published, and stops at the close)
  const rt = await liveToken(env, { slug: t.slug, settings: t.settings, closes: closesAt(t) }, 'viewer');
  if (built) {
    const body = { ...(await built.json()), ...pubOverlay(env, t), ...(rt ? { rt } : {}), final: tournamentFinal(t) };
    return json(env, body, 200, pubCache(t));
  }
  // not built yet (published before this existed, or the first tick
  // hasn't run): derive it live, and have the next tick build it
  if (ctx) ctx.waitUntil(markPub(env, t.id));
  const body = await pubStateBody(env, t, pub);
  Object.assign(body, pubBuzzerMark(t), rt ? { rt } : {});
  // Games but no shards to serve them from: a tournament published
  // before the round shards existed. Flag it so the next tick
  // materializes it — otherwise
  // a finished tournament, which nothing can mutate any more, would
  // have no way back. And don't let this answer cache for the week a
  // finished tournament normally gets, because it is about to change.
  const unbuilt = body.files.length > 0 && !Object.keys(body.rounds).length;
  if (unbuilt && ctx) ctx.waitUntil(markPub(env, t.id));
  return json(env, body, 200, unbuilt ? PUB_CACHE_LIVE : pubCache(t));
}

/* Games for the rounds asked for: ?n=3,4,5 -> {"rounds":[<shard>, ...]}.
   The stamps in /pub/:slug `rounds` say which ones to ask for, and a
   finished round's shard never changes again, so a refresh asks for the
   round in progress and nothing else.

   Each round may carry the stamp the caller expects, ?n=3@120:36,4@...,
   which this route ignores: it exists to make the URL differ whenever
   the stamp does, so the browser's HTTP cache (this response is
   max-age'd like every public blob) can never hand back the shard from
   before the round moved. Without it a viewer refreshing twice inside
   the cache window would hold a stale round while believing it current.

   Batched on purpose. Snapshot viewers fetch one file per round from
   GitHub, where per-round granularity is free; here, one request per
   round would mean a first load of a 17-round tournament costing 18
   Worker requests instead of 2 — and the Worker path is what serves
   every viewer of a tournament that predates snapshots, or any
   tournament while publishing is broken.

   The shards are streamed back to back, bytes as stored: no parse, no
   whole-tournament buffer, so serving all of a big tournament costs
   about what serving one round does. */
async function pubRounds(env, slug, url) {
  const t = await getPublishedTournament(env, slug);
  if (!t) return err(env, 404, 'not found');
  return streamRounds(env, t.id, url, pubCache(t));
}

async function streamRounds(env, tid, url, cacheSeconds) {
  const asked = [...new Set((url.searchParams.get('n') || '').split(',')
    .map((s) => Number(s.split('@')[0]))
    .filter((n) => Number.isInteger(n) && n > 0 && n < 1000))];
  if (!asked.length) return err(env, 400, 'no rounds requested');
  if (asked.length > MAX_ROUNDS_PER_FETCH) {
    return err(env, 400, `at most ${MAX_ROUNDS_PER_FETCH} rounds per request`);
  }
  const objs = (await Promise.all(asked.sort((a, b) => a - b)
    .map((n) => env.DATA.get(roundBlobKey(tid, n))))).filter(Boolean);

  const enc = new TextEncoder();
  const { readable, writable } = new TransformStream();
  (async () => {
    const w = writable.getWriter();
    try {
      await w.write(enc.encode('{"rounds":['));
      for (let i = 0; i < objs.length; i++) {
        if (i) await w.write(enc.encode(','));
        const reader = objs[i].body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          await w.write(value);
        }
      }
      await w.write(enc.encode(']}'));
      await w.close();
    } catch (e) {
      // Viewer navigated away mid-stream, or a blob read failed: the
      // response is already committed, so all that's left is to end it.
      await w.abort(e).catch(() => {});
    }
  })();

  const headers = new Headers(corsHeaders(env));
  headers.set('Content-Type', 'application/json');
  if (cacheSeconds) headers.set('Cache-Control', 'public, max-age=' + cacheSeconds);
  return new Response(readable, { status: 200, headers });
}

// Public per-game qbj download, served from the game's public blob
// rather than the stored file: that blob is exactly the public copy —
// validated match qbj only (a combined file's game half carries the full
// packet text), notes stripped, and readable without the content key
// that encrypts the stored file at rest. A file with no public blob
// (validation error, or a deletion) is simply not public.
async function pubQbj(env, slug, fileId) {
  const t = await getPublishedTournament(env, slug);
  if (!t) return err(env, 404, 'not found');
  const [obj, names] = await Promise.all([env.DATA.get(pubGameKey(t.id, fileId)),
    t.roster_r2_key ? rosterNames(env, t.roster_r2_key, null) : null]);
  const entry = obj ? await obj.json().catch(() => null) : null;
  if (!entry || !entry.qbj) return err(env, 404, 'no such file');
  const headers = new Headers(corsHeaders(env));
  headers.set('Content-Type', 'application/json');
  headers.set('Cache-Control', 'public, max-age=' + pubCache(t));
  headers.set('Content-Disposition', attachmentHeader(publicQbjName(entry.filename)));
  // indented as MODAQ writes its own exports, under the roster's current names
  return new Response(publicQbjText(entry.qbj, names), { status: 200, headers });
}

async function pubRoster(env, slug) {
  const t = await getPublishedTournament(env, slug);
  if (!t) return err(env, 404, 'not found');
  if (!t.roster_r2_key) return err(env, 404, 'no roster');
  const obj = await env.DATA.get(t.roster_r2_key);
  if (!obj) return err(env, 404, 'roster missing');
  return blobResponse(env, obj, 'roster.qbj', pubCache(t));
}

/* ---------- question sets (/s/*, /i/*, /pubset/*) ----------
   A set is the editor's side of a mirrored tournament: the packets are
   uploaded once, each mirror's TD gets an invite, and the games every
   mirror collects come back as set-wide stats, category stats and
   buzzpoints.

   Lifetimes. The set link lives two years (SET_TTL) — it is mirrored for a
   season. Nothing else changes clocks: an invite is NOT a tournament. It
   is a one-time, revocable credential the editor can mint weeks ahead.
   The TD either starts it when the event is close — which creates an
   ordinary tournament on the ordinary clocks (a week of setup, 72h from
   Start — closesAt), its rounds and reader game format already filled in — or
   uses it to join a tournament they have already made (joinSet).

   Packets, not rounds. The set numbers its PACKETS; which round a mirror
   plays a packet in is its TD's business (chooseSetPacket) — a site
   short on time skips one, a site with playoffs reorders them. A mirror
   starts with packet N on round N, and everything set-wide is keyed by
   the packet a game was read from, never by the round it was played in.

   Packets are referenced, not copied. A mirror's rounds rows point at
   the set's blobs (s/<sid>/packet/<packet>/v<version>-<token>/<name>),
   and the mirror carries the set's content key under its own (blobKey).
   Every upload is a new immutable version; the one before it is retired,
   never deleted. A fix therefore reaches the mirrors that have not
   started that packet yet — live ones only, skipping any round a TD gave
   a packet of their own — while a mirror whose rooms have opened it
   stays pinned to the text its buzz positions are recorded against.

   Questions keep their identity across all of that. Editors fix wording,
   move questions between packets, repacketize. Each packet version can
   carry a question map — per position, [question id, text revision] —
   so the set page follows a QUESTION wherever it was read: every play of
   it counts towards its conversion, buzz positions are laid only over
   the wording they were recorded against, and a question that moved or
   was reworded says so. The map is text-free and public (it lives in the
   category map blob). It is computed in the editor's browser, which has
   the text and no CPU budget to respect (app/engine/qmatch.js), against
   a ledger of every question the set has held — that one is question
   text, so it is stored under the set's key and only the set link reads
   it (getLedger / putQmap). A version without a map simply stands alone.

   Reading the games back needs no keys at all. A mirror's public copies
   and round shards are text-free plaintext (see "public game blobs"), so
   the set routes simply stream the mirrors' shards. The cron keeps one
   small state blob per set (s/<sid>/state.json: which mirrors, their
   shard stamps and snapshot shas, which packet version each round ran,
   which rounds each has finished) so the set page costs one D1 row and
   one R2 read however many mirrors there are — it is rebuilt only for
   the mirrors a tick actually touched, the rest carried forward.

   The stored game files are another matter: a reader upload's game half
   is MODAQ's full state, encrypted under the MIRROR's key. Editors get
   them too — a mirror hands its set its key when it starts or joins
   (set_mirrors.mirror_key_enc, the mirror's content key under the set's)
   — and the invite page and the mirror's dashboard both say so.

   Who sees what. The editor's link reads everything, always. The public
   set page exists while the set's own `published` flag is on, and then
   shows every mirror's results — a mirror TD's publish switch governs
   only that mirror's own page (schedule). Set-wide buzzpoint
   text is password-gated exactly like a tournament's (buzzGate), served
   for a packet version once any mirror has finished a round on it; when
   to hand that password out, with later mirrors still to play, is the
   editor's call — and the same editors can switch their mirrors' own
   buzzpoints off altogether (mirrorBuzzLocked). */

const setPacketPrefix = (sid) => `s/${sid}/packet/`;
const setCatmapKey = (sid) => `s/${sid}/catmap.json`;
const setStateKey = (sid) => `s/${sid}/state.json`;
// The state blob's shape. A blob of an older one has every mirror re-read
// once (rebuildSetState): 2 added each mirror's renames, 3 counts its
// rounds done without its bye room.
const SET_STATE_V = 3;
const setLedgerKey = (sid) => `s/${sid}/ledger.json`;
const MAX_LEDGER = 8 * 1024 * 1024;
const MAX_QMAP = 500;                    // questions per packet side in a question map

// Flag a set's state blob for the next tick (the cron is its only writer).
async function markSet(env, sid) {
  await env.DB.prepare('UPDATE sets SET state_dirty = 1 WHERE id = ?1').bind(sid).run();
}

// Resolve a set link: s.ckey is the set's content key, per request.
async function getAdminSet(env, secret) {
  const { results } = await env.DB.prepare(
    'SELECT * FROM sets WHERE admin_secret = ?1'
  ).bind(await secretHash(secret)).all();
  const s = results[0] || null;
  if (s) s.ckey = await unwrapKey(secret, 'set', s.admin_wrap);
  return s;
}
function setClosed(s) {
  return Date.now() > s.created + SET_TTL;
}

async function createSet(request, env, ctx) {
  let body;
  try { body = await request.json(); } catch (e) { return err(env, 400, 'bad json'); }
  const name = cleanName(body.name);
  if (!name) return err(env, 400, 'name required');
  // the home page sends no URL name: it comes from the set's name, moving on
  // to -2, -3… when taken (as a site's does, startInvite). One sent is kept as is.
  const own = cleanSlug(body.slug) !== '';
  let base = own ? cleanSlug(body.slug) : slugOf(name);
  if (!own && slugNameError(base, name)) base = 'set-' + randToken(8).toLowerCase();
  const bad = slugNameError(base, name);
  if (bad) return err(env, bad.status, bad.message);

  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const { results } = await env.DB.prepare(
    'SELECT SUM(creator_ip = ?1) AS mine, COUNT(*) AS all_ips FROM sets WHERE created > ?2'
  ).bind(ip, Date.now() - 24 * 3600 * 1000).all();
  if ((results[0].mine || 0) >= SET_CREATE_PER_IP_DAY || results[0].all_ips >= SET_CREATE_GLOBAL_DAY) {
    return err(env, 429, 'creation limit reached, try again tomorrow');
  }

  const adminSecret = randToken();
  const created = Date.now();
  const rawKey = crypto.getRandomValues(new Uint8Array(32));
  const [hash, wrap] = [await secretHash(adminSecret), await wrapKey(adminSecret, 'set', rawKey)];
  for (let i = 1; i <= (own ? 1 : 20); i++) {
    const slug = i === 1 ? base : `${base.slice(0, 40 - String(i).length - 1).replace(/-+$/, '')}-${i}`;
    if (slugNameError(slug, name)) continue;
    try {
      const out = await env.DB.prepare(
        'INSERT INTO sets (slug, name, admin_secret, admin_wrap, creator_ip, created) VALUES (?1, ?2, ?3, ?4, ?5, ?6)'
      ).bind(slug, name, hash, wrap, ip, created).run();
      alertCreated(env, ctx, { what: 'set', name, slug });
      return json(env, {
        id: out.meta.last_row_id, slug, name,
        admin_secret: adminSecret, closes: created + SET_TTL,
      });
    } catch (e) {
      // taken: the next number (anything else is not ours to retry)
      if (!/UNIQUE/i.test(String(e && e.message))) throw e;
    }
  }
  return err(env, 409, 'that URL name is already taken');
}

// A leaked set link: same move as rotateAdmin. Invites and mirrors are
// untouched — they hold the content key under their own secrets.
async function rotateSet(env, s) {
  const adminSecret = randToken();
  await env.DB.prepare(
    'UPDATE sets SET admin_secret = ?2, admin_wrap = ?3 WHERE id = ?1'
  ).bind(s.id, await secretHash(adminSecret), await wrapKey(adminSecret, 'set', s.ckey)).run();
  return json(env, { admin_secret: adminSecret });
}

async function getSet(env, s, ctx) {
  const [packets, mirrors, games, catsHead, tbHead] = await Promise.all([
    env.DB.prepare(
      'SELECT packet, version, name, retired, created, warnings, checked FROM set_packets WHERE set_id = ?1 ORDER BY packet, version'
    ).bind(s.id).all(),
    env.DB.prepare(
      'SELECT m.id, m.name, m.slug, m.host, m.event_date, m.invite_enc, m.created, m.revoked, m.hidden, m.started, ' +
      'm.tournament_id, m.mirror_key_enc IS NOT NULL AS files, t.slug AS t_slug, t.name AS t_name, ' +
      't.created AS t_created, t.started AS t_started, t.closes_at AS t_closes_at, t.current_round AS t_round, t.published AS t_published ' +
      // a deleted site (deleteMirror) is revoked; it leaves the list
      'FROM set_mirrors m LEFT JOIN tournaments t ON t.id = m.tournament_id WHERE m.set_id = ?1 AND m.revoked = 0 ORDER BY m.id'
    ).bind(s.id).all(),
    env.DB.prepare(
      "SELECT tournament_id, COUNT(*) AS n FROM files WHERE kind IN ('qbj', 'combined') AND error IS NULL " +
      'AND tournament_id IN (SELECT tournament_id FROM set_mirrors WHERE set_id = ?1 AND tournament_id IS NOT NULL) ' +
      'GROUP BY tournament_id'
    ).bind(s.id).all(),
    env.DATA.head(setCatmapKey(s.id)),
    env.DATA.head(SET_TB_KEY(s.id)),
  ]);
  // same lazy backfill as a tournament's map: a parser bump re-reads the
  // stored packets, off the response path
  // (a set with .docx packets, once: maps from before they were read carry no `docx` mark)
  const staleCats = !catsHead || (catsHead.customMetadata || {}).v !== CATMAP_VERSION
    || ((catsHead.customMetadata || {}).docx !== '1' && packets.results.some((r) => isDocx(r.name)));
  if (staleCats && ctx && packets.results.some((r) => /\.(json|docx)$/i.test(r.name))) {
    ctx.waitUntil(rebuildSetCatmap(env, s));
  }
  const gamesBy = new Map(games.results.map((g) => [g.tournament_id, g.n]));
  const { admin_secret, admin_wrap, buzz_wrap, creator_ip, ckey, ...pub_s } = s;
  return json(env, {
    set: { ...pub_s, closes: s.created + SET_TTL },
    packets: packets.results,
    tiebreakers: !!tbHead,
    mirrors: await Promise.all(mirrors.results.map(async ({ invite_enc, t_slug, t_name, t_created, t_started, t_closes_at, t_round, t_published, ...m }) => ({
      ...m,
      // an invite is only worth showing while it can still be used
      invite: !m.tournament_id && !m.revoked ? await decField(s.ckey, invite_enc) : null,
      tournament: m.tournament_id ? {
        id: m.tournament_id, slug: t_slug, name: t_name, created: t_created,
        current_round: t_round, published: !!t_published,
        started: t_started || null, games: gamesBy.get(m.tournament_id) || 0,
        // until then its rooms can still upload — and a packet fix still
        // reaches its unplayed rounds (mirrorsOpenFor uses the same window)
        closes: closesAt({ created: t_created, started: t_started, closes_at: t_closes_at }),
        final: closesAt({ created: t_created, started: t_started, closes_at: t_closes_at }),
      } : null,
    }))),
  });
}

async function updateSet(request, env, s) {
  let body;
  try { body = await request.json(); } catch (e) { return err(env, 400, 'bad json'); }
  const sets = [];
  const binds = [];
  if (body.name !== undefined) {
    const name = cleanName(body.name);
    if (!name) return err(env, 400, 'bad name');
    sets.push('name = ?'); binds.push(name);
  }
  if (body.published !== undefined) {
    sets.push('published = ?'); binds.push(body.published ? 1 : 0);
  }
  let next = null;
  if (body.settings !== undefined) {
    if (typeof body.settings !== 'object' || body.settings === null) return err(env, 400, 'bad settings');
    next = { ...body.settings };
    const text = JSON.stringify(next);
    if (text.length > SET_SETTINGS_MAX) return err(env, 400, 'settings too large');
    sets.push('settings = ?'); binds.push(text);
    // same one-time token handoff as updateTournament: hash and wrap move together
    if (typeof body.buzz_token === 'string' && body.buzz_token
      && body.settings.buzz && body.settings.buzz.mode === 'password') {
      sets.push('buzz_wrap = ?');
      binds.push(await wrapKey(body.buzz_token, 'buzz', s.ckey));
    }
  }
  if (!sets.length) return err(env, 400, 'nothing to update');
  await env.DB.prepare(`UPDATE sets SET ${sets.join(', ')} WHERE id = ?`).bind(...binds, s.id).run();
  const was = setLocks(s.settings);
  const now = next ? setLocks(next) : was;
  // Set is clear: the set leaves the Worker an open copy of its key
  // (openContentKey), and takes it back the moment it is switched off
  if (now.statsOpen === 'on' && was.statsOpen !== 'on') {
    await env.DATA.put(SET_OPEN_KEY(s.id), JSON.stringify({ wrap: await wrapKey(openSecret(env), 'open', s.ckey) }),
      { httpMetadata: { contentType: 'application/json' } });
  } else if (now.statsOpen !== 'on' && was.statsOpen === 'on') {
    await env.DATA.delete(SET_OPEN_KEY(s.id));
  }
  // MODAQ settings are the set's when it has them: written into each
  // mirror still open, and the TD's step locked (updateGuarded keeps them)
  if (next && FORMAT_KEYS.some((k) => !sameJson(setSettingsObj(s.settings)[k], next[k])) && next.gameFormat) {
    await pushSetFormat(env, s.id, next);
  }
  // The set's published flag decides whether its mirrors' blobs belong on
  // GitHub, and its locks decide what their public state offers: when
  // either changes, queue the mirrors so the cron publishes, retracts or
  // rebuilds each. Leaving or entering a password regime also retires the
  // buzzpoints key the old one handed out.
  const lockChanged = JSON.stringify(was) !== JSON.stringify(now);
  if (body.published !== undefined || lockChanged) {
    // back to a password: the buzzpoints key was public while clear
    await env.DB.prepare(
      'UPDATE tournaments SET pub_dirty = 1, pub_dirty_at = COALESCE(pub_dirty_at, ?2)' +
      (was.statsOpen === 'on' && now.statsOpen !== 'on' ? ', buzz_key_enc = NULL, buzz_pub = NULL' : '') + ' WHERE id IN ' +
      '(SELECT tournament_id FROM set_mirrors WHERE set_id = ?1 AND tournament_id IS NOT NULL)'
    ).bind(s.id, Date.now()).run();
  }
  await markSet(env, s.id);
  return json(env, { ok: true });
}

const SET_SETTINGS_MAX = 16384;

// The set's game format into each of its mirrors that is still open.
async function pushSetFormat(env, sid, settings) {
  await env.DB.prepare(
    "UPDATE tournaments SET settings = json_set(COALESCE(NULLIF(settings, ''), '{}'), '$.gameFormat', ?2, '$.formatOverrides', json(?3)) " +
    `WHERE id IN (SELECT tournament_id FROM set_mirrors WHERE set_id = ?1 AND tournament_id IS NOT NULL) AND json_valid(COALESCE(NULLIF(settings, ''), '{}')) AND ${closesSql()} > ?4`
  ).bind(sid, settings.gameFormat, JSON.stringify(settings.formatOverrides || {}), Date.now()).run();
}

/* ----- packets ----- */

// The set's category map: like a tournament's, keyed one level deeper —
// {packets: {"<packet>": {"<version>": {t, b, q}}}} — because mirrors of
// one set can have played different versions of a packet. `q` is the
// version's question map ({t: [[qid, rev] | null, ...], b: [...]}, see
// putQmap); t/b are absent for a packet with no category data. `patch`
// is merged into the version's entry. Text-free, so public. `first` is
// the map as the caller already read it (getSetCatmap), for the first
// attempt. Returns 'ok', 'race' (other writers kept winning) or
// 'unreadable'.
async function updateSetCatmap(env, sid, packet, version, patch, first = null) {
  const key = setCatmapKey(sid);
  for (let attempt = 0; attempt < 4; attempt++) {
    const { cur, map } = (attempt === 0 && first) || await getSetCatmap(env, sid);
    if (!map) {
      console.log('set catmap unreadable, left as it is', sid);
      return 'unreadable';
    }
    const p = String(packet);
    if (!map.packets[p] || typeof map.packets[p] !== 'object') map.packets[p] = {};
    map.packets[p][String(version)] = { ...(map.packets[p][String(version)] || {}), ...patch };
    // an older parser's map stays marked old (see updateCatmap); a new one
    // reads .docx packets from the start (getSet's `docx` mark)
    const v = cur ? (cur.customMetadata || {}).v || '1' : CATMAP_VERSION;
    const docx = cur ? (cur.customMetadata || {}).docx : '1';
    const onlyIf = cur ? { etagMatches: cur.etag } : { etagDoesNotMatch: '*' };
    try {
      const put = await env.DATA.put(key, JSON.stringify(map), {
        httpMetadata: { contentType: 'application/json' },
        customMetadata: { v, ...(docx ? { docx } : {}) },
        onlyIf,
      });
      if (put) return 'ok';
    } catch (e) { /* precondition failed -> retry */ }
  }
  console.log('catmap update lost the retry race for set', sid);
  return 'race';
}

// A stored set category map, or null when it can't be read. Its question
// maps are the editors' work and exist nowhere else, so neither writer
// replaces a map it can't read: starting over from an empty one would
// drop them all.
async function readSetCatmap(obj) {
  const map = await obj.json().catch(() => null);
  return map && map.packets && typeof map.packets === 'object' && !Array.isArray(map.packets) ? map : null;
}

// {cur, map}: the stored object and its map, an empty map when there is
// none, null when it can't be read
async function getSetCatmap(env, sid) {
  const cur = await env.DATA.get(setCatmapKey(sid));
  return { cur, map: cur ? await readSetCatmap(cur) : { packets: {} } };
}

// Recompute every version's categories from the stored packets (a parser
// bump). Question maps are the editor's work, not derivable here, so
// they are carried over from the map being replaced.
async function rebuildSetCatmap(env, s) {
  const [{ results }, prevObj] = await Promise.all([
    env.DB.prepare('SELECT packet, version, r2_key, name FROM set_packets WHERE set_id = ?1').bind(s.id).all(),
    env.DATA.get(setCatmapKey(s.id)),
  ]);
  const prev = prevObj ? await readSetCatmap(prevObj) : { packets: {} };
  if (!prev) {
    console.log('set catmap unreadable, not rebuilt', s.id);
    return;
  }
  const map = { packets: {} };
  for (const row of results) {
    const old = (prev.packets[String(row.packet)] || {})[String(row.version)] || {};
    let cats = null;
    if (/\.(json|docx)$/i.test(row.name)) {
      const obj = await env.DATA.get(row.r2_key);
      // a .docx through its kept YAPP parse (packetCategoriesOf): only one
      // YAPP has never seen costs a call
      if (obj) {
        try { cats = await packetCategoriesOf(env, row.r2_key, obj.etag, s.ckey, row.name); } catch (e) { cats = null; }
      }
    }
    const entry = { ...(cats || {}), ...(old.q ? { q: old.q } : {}) };
    if (!Object.keys(entry).length) continue;
    if (!map.packets[String(row.packet)]) map.packets[String(row.packet)] = {};
    map.packets[String(row.packet)][String(row.version)] = entry;
  }
  // conditional on the map this rebuild started from: a question map
  // recorded meanwhile (putQmap) must not be rebuilt away — the next
  // dashboard load simply rebuilds again from the newer map
  try {
    await env.DATA.put(setCatmapKey(s.id), JSON.stringify(map), {
      httpMetadata: { contentType: 'application/json' },
      customMetadata: { v: CATMAP_VERSION, docx: '1' },
      onlyIf: prevObj ? { etagMatches: prevObj.etag } : { etagDoesNotMatch: '*' },
    });
  } catch (e) { return; }
  await markSet(env, s.id);
}

// A version's {t, b} categories from the set's map, or null.
function versionCats(setCats, packet, version) {
  const e = setCats && setCats.packets && setCats.packets[String(packet)]
    && setCats.packets[String(packet)][String(version)];
  return e && (Array.isArray(e.t) || Array.isArray(e.b)) ? { t: e.t || [], b: e.b || [] } : null;
}

// Where a change to one packet still reaches: [{tid, round}] — every
// round, in a started mirror still inside its own write window, that
// points at some version of the packet, has no clean game yet, and has
// not been handed to a room (rounds.served, set by bucketPacket). Once
// one moderator is reading a version the whole site stays on it, or that
// site's buzz positions would be recorded against two different texts.
// A round the TD gave a packet of their own never matches the prefix.
//
// `offer`: the packet is brand new to the set, so mirrors that have
// neither it nor anything on the round of the same number get it there —
// the default a mirror would have started with.
async function mirrorsOpenFor(env, sid, packet, offer) {
  const prefix = `${setPacketPrefix(sid)}${packet}/%`;
  const now = Date.now();
  const since = now - MAX_LIFE; // an index-friendly pre-filter (closes_at aside); openAt decides
  const openAt = (n) => `${closesSql('t.')} > ?${n}`;
  const mirrors = '(SELECT tournament_id FROM set_mirrors WHERE set_id = ?1 AND tournament_id IS NOT NULL)';
  const played = "SELECT 1 FROM files f WHERE f.tournament_id = t.id AND f.kind IN ('qbj', 'combined') AND f.error IS NULL AND f.round = ";
  const { results: open } = await env.DB.prepare(
    'SELECT r.tournament_id AS tid, r.number AS round FROM rounds r JOIN tournaments t ON t.id = r.tournament_id ' +
    `WHERE (t.created > ?2 OR t.closes_at IS NOT NULL) AND ${openAt(4)} ` +
    `AND t.id IN ${mirrors} AND r.served = 0 AND r.packet_r2_key LIKE ?3 ` +
    `AND NOT EXISTS (${played}r.number)`
  ).bind(sid, since, prefix, now).all();
  if (!offer) return open;
  const { results: fresh } = await env.DB.prepare(
    `SELECT t.id AS tid, ?4 AS round FROM tournaments t WHERE (t.created > ?2 OR t.closes_at IS NOT NULL) AND ${openAt(5)} AND t.id IN ${mirrors} ` +
    'AND NOT EXISTS (SELECT 1 FROM rounds r WHERE r.tournament_id = t.id AND (r.number = ?4 OR r.packet_r2_key LIKE ?3)) ' +
    `AND NOT EXISTS (${played}?4)`
  ).bind(sid, since, prefix, packet, now).all();
  return [...open, ...fresh];
}

async function uploadSetPacket(request, url, env, s) {
  const packet = Number(url.searchParams.get('packet'));
  if (!Number.isInteger(packet) || packet < 1 || packet > 999) return err(env, 400, 'bad packet number');
  const filename = cleanFilename(url.searchParams.get('name'));
  const name = packetName(url.searchParams.get('name'));
  const body = await request.arrayBuffer();
  if (!body.byteLength) return err(env, 400, 'empty body');
  if (body.byteLength > MAX_PACKET) return err(env, 413, 'packet too large');

  const { results } = await env.DB.prepare(
    'SELECT COUNT(*) AS n, MAX(CASE WHEN packet = ?2 THEN version END) AS v, ' +
    'SUM(packet = ?2 AND retired = 0) AS live FROM set_packets WHERE set_id = ?1'
  ).bind(s.id, packet).all();
  if (results[0].n >= MAX_SET_PACKETS) return err(env, 403, 'packet cap reached');
  const version = (results[0].v || 0) + 1;
  // new to the set, or back after being removed: offered to mirrors
  // that have nothing on its round
  const offer = !results[0].live;

  // the token keeps two racing uploads of one packet from sharing a blob
  const key = `${setPacketPrefix(s.id)}${packet}/v${version}-${randToken(6)}/${filename}`;
  const stored = await putBlob(env, key, body,
    request.headers.get('Content-Type') || 'application/octet-stream', s.ckey);
  try {
    await env.DB.batch([
      env.DB.prepare('UPDATE set_packets SET retired = 1 WHERE set_id = ?1 AND packet = ?2').bind(s.id, packet),
      env.DB.prepare(
        'INSERT INTO set_packets (set_id, packet, version, r2_key, name, created) VALUES (?1, ?2, ?3, ?4, ?5, ?6)'
      ).bind(s.id, packet, version, key, name, Date.now()),
    ]);
  } catch (e) {
    // two uploads of one packet raced for the same version number
    return err(env, 409, 'concurrent upload, try again');
  }
  // a .docx: YAPP's parse, kept for the editor's review and every mirror —
  // and read for its categories, as a tournament's .docx round is
  let cats = packetCategories(body, name);
  if (isDocx(name)) {
    await parsedPacket(env, key, stored.etag, s.ckey, { plain: body, tries: YAPP_TRIES });
    try { cats = await packetCategoriesOf(env, key, stored.etag, s.ckey, name, body); } catch (e) { cats = null; }
  }
  if (cats) await updateSetCatmap(env, s.id, packet, version, cats);

  const open = await mirrorsOpenFor(env, s.id, packet, offer);
  // (an upsert's SELECT needs a WHERE, or SQLite reads ON as a join's)
  await fanOut(env, s.id, open, env.DB.prepare(
    'INSERT INTO rounds (tournament_id, number, packet_r2_key, packet_name) ' +
    "SELECT j.value ->> 'tid', j.value ->> 'round', ?2, ?3 FROM json_each(?1) AS j WHERE true " +
    'ON CONFLICT(tournament_id, number) DO UPDATE SET packet_r2_key = ?2, packet_name = ?3 WHERE served = 0'
  ).bind(JSON.stringify(open), key, name), cats);
  return json(env, { packet, version, filename: name, mirrors: new Set(open.map((o) => o.tid)).size });
}

// The rest of a packet change, for the open mirror rounds mirrorsOpenFor
// found: `write` re-points (or clears) all of them in one statement, so
// the request makes the same few D1 queries however many mirrors are
// open. Each round's category map is still its own R2 write, in the same
// order, and the mirrors are flagged after those, as markPub after
// updateCatmap did: a tick in between must not build a mirror's public
// state from its old map and clear the flag. The flags land even when a
// map write throws, since the rounds are already re-pointed, and the set
// is flagged either way, since its packet list changed.
export async function fanOut(env, sid, open, write, cats) {
  try {
    if (!open.length) return;
    await write.run();
    try {
      for (const { tid, round } of open) await updateCatmap(env, tid, round, cats, false);
    } finally {
      await markPubs(env, open.map((o) => o.tid));
    }
  } finally {
    await markSet(env, sid);
  }
}

// DELETE /s/:secret/packet?packet=N — take a packet out of the set (one
// dropped on the wrong slot, or merged away in a repacketizing). Its
// versions are retired, not deleted: a mirror that played one still
// points at it, and its questions keep their plays.
async function retireSetPacket(url, env, s) {
  const packet = Number(url.searchParams.get('packet'));
  if (!Number.isInteger(packet) || packet < 1 || packet > 999) return err(env, 400, 'bad packet number');
  const open = await mirrorsOpenFor(env, s.id, packet, false);
  await env.DB.prepare(
    'UPDATE set_packets SET retired = 1 WHERE set_id = ?1 AND packet = ?2'
  ).bind(s.id, packet).run();
  await fanOut(env, s.id, open, env.DB.prepare(
    'DELETE FROM rounds WHERE (tournament_id, number) IN ' +
    "(SELECT j.value ->> 'tid', j.value ->> 'round' FROM json_each(?1) AS j) " +
    'AND served = 0 AND packet_r2_key LIKE ?2'
  ).bind(JSON.stringify(open), `${setPacketPrefix(s.id)}${packet}/%`), null);
  return json(env, { ok: true, mirrors: new Set(open.map((o) => o.tid)).size });
}

// POST /s/:secret/packet/status {packet, v, warnings?, checked?} — the
// parse review's verdict on one version: how many warnings the browser's
// check raised, and whether a person has signed the packet off (checked:
// true stamps now, false clears). Display state, nothing reads it.
async function setPacketStatus(request, env, s) {
  let body;
  try { body = await request.json(); } catch (e) { return err(env, 400, 'bad json'); }
  const packet = Number(body.packet);
  const version = Number(body.v);
  const sets = [];
  const binds = [];
  if (body.warnings !== undefined) {
    const n = Number(body.warnings);
    // -1: the browser could not read the packet's questions at all
    if (!Number.isInteger(n) || n < -1 || n > 9999) return err(env, 400, 'bad warnings');
    sets.push('warnings = ?'); binds.push(n);
  }
  if (body.checked !== undefined) { sets.push('checked = ?'); binds.push(body.checked ? Date.now() : null); }
  if (!sets.length) return err(env, 400, 'nothing to update');
  const out = await env.DB.prepare(
    `UPDATE set_packets SET ${sets.join(', ')} WHERE set_id = ? AND packet = ? AND version = ?`
  ).bind(...binds, s.id, packet, version).run();
  if (!out.meta.changes) return err(env, 404, 'no such packet');
  return json(env, { ok: true });
}

async function setPacketRow(env, sid, url) {
  const packet = Number(url.searchParams.get('packet'));
  const version = Number(url.searchParams.get('v'));
  if (!Number.isInteger(packet) || !Number.isInteger(version)) return null;
  const { results } = await env.DB.prepare(
    'SELECT r2_key, name FROM set_packets WHERE set_id = ?1 AND packet = ?2 AND version = ?3'
  ).bind(sid, packet, version).all();
  return results[0] || null;
}

// GET /s/:secret/file?packet=&v= — any version, decrypted. Also what the
// editor's own buzzpoints view reads: the link is the key, no password.
async function setPacketFile(url, env, s) {
  const row = await setPacketRow(env, s.id, url);
  const obj = row ? await env.DATA.get(row.r2_key) : null;
  if (!obj) return err(env, 404, 'no such packet');
  // parsed=1: the questions (the review, the editor's buzzpoints); else the file
  if (url.searchParams.get('parsed') === '1') return packetQuestionsResponse(env, obj, row.r2_key, s.ckey, row.name);
  return blobResponseDec(env, obj, s.ckey, row.name);
}

async function setTiebreakers(env, s) {
  const obj = await env.DATA.get(SET_TB_KEY(s.id));
  if (!obj) return err(env, 404, 'no tiebreakers');
  return blobResponseDec(env, obj, s.ckey, null);
}

/* ----- question identity: the ledger and the per-version question map ----- */

// GET /s/:secret/ledger — every question the set has held, with its text
// revisions: what the editor's browser matches a new upload against
// (app/engine/qmatch.js). Question text, so encrypted under the set's
// key and served to the set link alone. The Worker never parses it —
// a season's ledger is a megabyte, and the free tier's CPU budget is
// 10 ms — so the body is the blob's etag on the first line and the
// ledger's bytes after it (both empty when there is none), and the
// write below takes the same shape back. The etag lets that write
// refuse to overwrite a ledger someone else moved.
async function getLedger(env, s) {
  const obj = await env.DATA.get(setLedgerKey(s.id));
  const headers = new Headers(corsHeaders(env));
  headers.set('Content-Type', 'text/plain; charset=utf-8');
  headers.set('Cache-Control', 'no-store');
  if (!obj) return new Response('\n', { status: 200, headers });
  const buf = await readBlob(obj, s.ckey);
  return new Response(new Blob([obj.etag + '\n', buf]), { status: 200, headers });
}

// {error} or a cleaned question-map side: [[qid, rev] | null, ...]
function cleanQmapSide(list) {
  if (!Array.isArray(list) || list.length > MAX_QMAP) return { error: 'bad question map' };
  const out = [];
  for (const e of list) {
    if (e === null) { out.push(null); continue; }
    if (!Array.isArray(e) || e.length !== 2 || !e.every((n) => Number.isInteger(n) && n > 0 && n < 1e9)) {
      return { error: 'bad question map' };
    }
    out.push([e[0], e[1]]);
  }
  return { list: out };
}

// POST /s/:secret/qmap — record one version's question map together
// with the ledger it was matched into. Body: one line of JSON {packet,
// v, q: {t, b}, etag}, then the ledger's bytes, which are stored as they
// come (see getLedger). The ledger goes first and conditionally: two
// editors matching at once must not both extend the same ledger (the
// second would reuse question ids the first just handed out) — the
// loser gets 409, refetches, and matches again.
async function putQmap(request, env, s) {
  const raw = new Uint8Array(await request.arrayBuffer());
  if (raw.byteLength > MAX_LEDGER) return err(env, 413, 'ledger too large');
  const nl = raw.indexOf(10);
  let body;
  try { body = JSON.parse(new TextDecoder().decode(raw.subarray(0, nl < 0 ? raw.length : nl))); }
  catch (e) { return err(env, 400, 'bad json'); }
  const ledger = nl < 0 ? new Uint8Array(0) : raw.subarray(nl + 1);
  const row = await setPacketRow(env, s.id, new URL(
    `http://x/?packet=${Number(body.packet)}&v=${Number(body.v)}`));
  if (!row) return err(env, 404, 'no such packet');
  const t = cleanQmapSide(body.q && body.q.t);
  const b = cleanQmapSide(body.q && body.q.b);
  if (t.error || b.error) return err(env, 400, t.error || b.error);
  // an object, by its first and last bytes — the contents are the browser's
  if (ledger.byteLength < 2 || ledger[0] !== 123 || ledger[ledger.byteLength - 1] !== 125) return err(env, 400, 'bad ledger');

  // the category map is read before the ledger is written: one that
  // can't be read refuses the request with nothing written at all
  const catmap = await getSetCatmap(env, s.id);
  if (!catmap.map) {
    console.log('set catmap unreadable, question map refused', s.id);
    return err(env, 500, 'the set category map could not be read, so nothing was saved');
  }
  const onlyIf = body.etag ? { etagMatches: String(body.etag) } : { etagDoesNotMatch: '*' };
  let put = null;
  try {
    put = await putBlob(env, setLedgerKey(s.id), ledger, 'application/json', s.ckey, { onlyIf });
  } catch (e) { /* precondition failed */ }
  if (!put) return err(env, 409, 'ledger moved, match again');
  const saved = await updateSetCatmap(env, s.id, Number(body.packet), Number(body.v), { q: { t: t.list, b: b.list } }, catmap);
  // unreadable now means it was replaced since the read above
  if (saved === 'unreadable') return err(env, 500, 'the set category map could not be read, so the question map was not saved');
  if (saved !== 'ok') return err(env, 409, 'concurrent update, try again');
  // now that this version's questions are known: no site hears one twice
  const map = catmap.map;
  map.packets[String(Number(body.packet))] = { ...(map.packets[String(Number(body.packet))] || {}) };
  map.packets[String(Number(body.packet))][String(Number(body.v))] = {
    ...(map.packets[String(Number(body.packet))][String(Number(body.v))] || {}), q: { t: t.list, b: b.list } };
  const kept = await keepHeardRounds(env, s, Number(body.packet), Number(body.v), map);
  await markSet(env, s.id);
  return json(env, { ok: true, etag: put.etag, kept });
}

// The question ids a version's map holds (ids are one sequence across
// tossups and bonuses), or null when it has no map.
function versionIds(map, packet, version) {
  const e = ((map.packets || {})[String(packet)] || {})[String(version)];
  if (!e || !e.q) return null;
  return new Set([...(e.q.t || []), ...(e.q.b || [])].filter(Boolean).map((x) => x[0]));
}

// A fix reaches every site that has not opened its packet yet
// (mirrorsOpenFor), but packets trade questions: editors swap a question
// of packet 3 with one of packet 7 and upload both. A site that already
// played the old packet 3 has heard the question the new packet 7 now
// holds. Once the new version's questions are known (its question map,
// putQmap), each round just pointed at it, at a site that has heard one
// of them in a round handed to a room or played, goes back to the newest
// older version of the packet holding none of them (or, with none, to no
// packet). Answers [{site, round, version | null}] for the editor's notice.
async function keepHeardRounds(env, s, packet, version, map) {
  const ids = versionIds(map, packet, version);
  if (!ids || !ids.size) return [];
  const { results: rows } = await env.DB.prepare(
    'SELECT packet, version, r2_key, name, retired FROM set_packets WHERE set_id = ?1'
  ).bind(s.id).all();
  const self = rows.find((r) => r.packet === packet && r.version === version);
  if (!self || self.retired) return [];
  const played = "SELECT 1 FROM files f WHERE f.tournament_id = r.tournament_id AND f.kind IN ('qbj', 'combined') AND f.error IS NULL AND f.round = r.number";
  const { results: open } = await env.DB.prepare(
    // the site as the editors named it ("Ash U"), not its tournament's whole name
    'SELECT r.tournament_id AS tid, r.number AS round, COALESCE(m.name, t.name) AS site FROM rounds r ' +
    'JOIN tournaments t ON t.id = r.tournament_id JOIN set_mirrors m ON m.tournament_id = t.id AND m.set_id = ?2 ' +
    'WHERE r.packet_r2_key = ?1 AND r.served = 0 ' +
    `AND NOT EXISTS (${played})`
  ).bind(self.r2_key, s.id).all();
  if (!open.length) return [];
  const tids = [...new Set(open.map((o) => o.tid))];
  const { results: heardRows } = await env.DB.prepare(
    'SELECT r.tournament_id AS tid, r.number AS round, r.packet_r2_key AS key FROM rounds r ' +
    `WHERE r.tournament_id IN (SELECT value FROM json_each(?1)) AND (r.served = 1 OR EXISTS (${played}))`
  ).bind(JSON.stringify(tids)).all();
  const pvOf = new Map(rows.map((r) => [r.r2_key, r]));
  // per site: each question id heard, and the round it was heard in
  const heardBy = new Map();
  for (const h of heardRows) {
    const pv = pvOf.get(h.key);
    const got = pv && versionIds(map, pv.packet, pv.version);
    if (!got) continue;
    if (!heardBy.has(h.tid)) heardBy.set(h.tid, new Map());
    for (const id of got) if (!heardBy.get(h.tid).has(id)) heardBy.get(h.tid).set(id, h.round);
  }
  // where a question sits in the new version: {kind, pos}
  const q = map.packets[String(packet)][String(version)].q;
  const placeOf = (id) => {
    for (const kind of ['t', 'b']) {
      const i = (q[kind] || []).findIndex((e) => e && e[0] === id);
      if (i >= 0) return { kind, pos: i + 1 };
    }
    return null;
  }
  // older versions of this packet, newest first (the set's own, not a site's copy)
  const older = rows.filter((r) => r.packet === packet && r.version < version && r.r2_key.startsWith('s/'))
    .sort((x, y) => y.version - x.version);
  const kept = [];
  for (const o of open) {
    const heard = heardBy.get(o.tid);
    const first = heard ? [...ids].find((id) => heard.has(id)) : undefined;
    if (first === undefined) continue;
    const back = older.find((r) => {
      const v = versionIds(map, r.packet, r.version);
      return v && ![...v].some((id) => heard.has(id));
    }) || null;
    if (back) {
      await env.DB.prepare(
        'UPDATE rounds SET packet_r2_key = ?3, packet_name = ?4 WHERE tournament_id = ?1 AND number = ?2 AND served = 0'
      ).bind(o.tid, o.round, back.r2_key, back.name).run();
      await updateCatmap(env, o.tid, o.round, versionCats(map, packet, back.version), false);
    } else {
      await env.DB.prepare('DELETE FROM rounds WHERE tournament_id = ?1 AND number = ?2 AND served = 0').bind(o.tid, o.round).run();
      await updateCatmap(env, o.tid, o.round, null, false);
    }
    await markPub(env, o.tid);
    await env.DB.prepare('UPDATE set_mirrors SET state_dirty = 1 WHERE set_id = ?1 AND tournament_id = ?2').bind(s.id, o.tid).run();
    // which question it heard, where it sits now, and the round it was heard in
    kept.push({ site: o.site, round: o.round, version: back ? back.version : null, ...placeOf(first), heardIn: heard.get(first) });
  }
  return kept;
}

/* ----- mirrors and their invites ----- */

// {error} or the cleaned fields present in `body`.
function cleanMirrorFields(body) {
  const out = {};
  if (body.name !== undefined) {
    out.name = cleanName(body.name);
    if (!out.name) return { error: 'name required' };
  }
  if (body.slug !== undefined) {
    out.slug = cleanSlug(body.slug) || null;
    if (out.slug && slugNameError(out.slug, 'x')) return { error: slugNameError(out.slug, 'x').message };
  }
  if (body.host !== undefined) out.host = cleanName(body.host) || null;
  if (body.event_date !== undefined) {
    out.event_date = String(body.event_date || '').trim() || null;
    if (out.event_date && !/^\d{4}-\d{2}-\d{2}$/.test(out.event_date)) return { error: 'date must be YYYY-MM-DD' };
  }
  return out;
}

async function createMirror(request, env, s) {
  let body;
  try { body = await request.json(); } catch (e) { return err(env, 400, 'bad json'); }
  const f = cleanMirrorFields({ name: body.name, slug: body.slug, host: body.host, event_date: body.event_date });
  if (f.error) return err(env, 400, f.error);
  if (!f.name) return err(env, 400, 'name required');
  const { results } = await env.DB.prepare(
    'SELECT COUNT(*) AS n FROM set_mirrors WHERE set_id = ?1'
  ).bind(s.id).all();
  if (results[0].n >= MAX_SET_MIRRORS) return err(env, 403, 'mirror cap reached');

  const secret = randToken();
  const out = await env.DB.prepare(
    'INSERT INTO set_mirrors (set_id, name, slug, host, event_date, invite_secret, invite_wrap, invite_enc, created) ' +
    'VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)'
  ).bind(s.id, f.name, f.slug ?? null, f.host ?? null, f.event_date ?? null,
    await secretHash(secret), await wrapKey(secret, 'invite', s.ckey),
    await encField(s.ckey, secret), Date.now()).run();
  return json(env, { id: out.meta.last_row_id, name: f.name, invite: secret });
}

// POST /s/:secret/mirrors/:id — relabel, revoke an unused invite, or
// hide a mirror from the set-wide stats (a test run). Nothing here
// reaches into the mirror's tournament: that belongs to its TD.
async function updateMirror(request, env, s, mirrorId) {
  let body;
  try { body = await request.json(); } catch (e) { return err(env, 400, 'bad json'); }
  const { results } = await env.DB.prepare(
    'SELECT id, started, tournament_id FROM set_mirrors WHERE id = ?1 AND set_id = ?2'
  ).bind(mirrorId, s.id).all();
  if (!results.length) return err(env, 404, 'no such mirror');
  const f = cleanMirrorFields(body);
  if (f.error) return err(env, 400, f.error);
  if (body.revoked !== undefined) {
    if (results[0].tournament_id && body.revoked) return err(env, 409, 'already started');
    f.revoked = body.revoked ? 1 : 0;
  }
  if (body.hidden !== undefined) f.hidden = body.hidden ? 1 : 0;
  const cols = Object.keys(f);
  if (!cols.length) return err(env, 400, 'nothing to update');
  await env.DB.prepare(
    `UPDATE set_mirrors SET ${cols.map((c) => c + ' = ?').join(', ')} WHERE id = ?`
  ).bind(...cols.map((c) => f[c]), mirrorId).run();
  // hidden decides whether the set makes this mirror's games public, so
  // the cron must look at the mirror again (publish or retract)
  if (f.hidden !== undefined && results[0].tournament_id) await markPub(env, results[0].tournament_id);
  await markSet(env, s.id);
  return json(env, { ok: true });
}

// DELETE /s/:secret/mirrors/:id — take a site off the set. An invite
// nobody used goes altogether. A started site's tournament carries on as
// its TD's, but leaves the set's list, stats and archive (revoked and
// hidden). POST /s/:secret/mirrors/:id/renew — a new link for an unused
// invite, replacing it in place (the old link stops working). Answers the
// invite. A started site is removed and added again instead.
async function deleteMirror(env, s, mirrorId) {
  const m = await env.DB.prepare(
    'SELECT id, tournament_id, started FROM set_mirrors WHERE id = ?1 AND set_id = ?2 AND revoked = 0'
  ).bind(mirrorId, s.id).first();
  if (!m) return err(env, 404, 'no such mirror');
  if (m.tournament_id) {
    await env.DB.prepare('UPDATE set_mirrors SET revoked = 1, hidden = 1 WHERE id = ?1').bind(m.id).run();
    await markPub(env, m.tournament_id);
  } else {
    // a start in flight holds its claim; the row can't vanish under it
    const out = await env.DB.prepare(
      'DELETE FROM set_mirrors WHERE id = ?1 AND tournament_id IS NULL AND (started IS NULL OR started <= ?2)'
    ).bind(m.id, Date.now() - INVITE_CLAIM_TTL).run();
    if (!out.meta.changes) return err(env, 409, 'this invite is being used right now');
  }
  await markSet(env, s.id);
  return json(env, { ok: true });
}

async function renewMirror(env, s, mirrorId) {
  const m = await env.DB.prepare(
    'SELECT * FROM set_mirrors WHERE id = ?1 AND set_id = ?2 AND revoked = 0'
  ).bind(mirrorId, s.id).first();
  if (!m) return err(env, 404, 'no such mirror');
  if (m.tournament_id) return err(env, 409, 'already started');
  const secret = randToken();
  const out = await env.DB.prepare(
    'UPDATE set_mirrors SET invite_secret = ?2, invite_wrap = ?3, invite_enc = ?4, started = NULL ' +
    'WHERE id = ?1 AND tournament_id IS NULL AND (started IS NULL OR started <= ?5)'
  ).bind(m.id, await secretHash(secret), await wrapKey(secret, 'invite', s.ckey), await encField(s.ckey, secret),
    Date.now() - INVITE_CLAIM_TTL).run();
  if (!out.meta.changes) return err(env, 409, 'this invite is being used right now');
  return json(env, { id: m.id, name: m.name, invite: secret });
}

// Resolve an invite link. 404 for unknown and revoked alike; the set's
// own expiry closes its invites with it.
async function getInviteRow(env, secret) {
  const { results } = await env.DB.prepare(
    'SELECT m.*, s.name AS set_name, s.slug AS set_slug, s.settings AS set_settings, s.created AS set_created ' +
    'FROM set_mirrors m JOIN sets s ON s.id = m.set_id WHERE m.invite_secret = ?1 AND m.revoked = 0'
  ).bind(await secretHash(secret)).all();
  return results[0] || null;
}

// Used for good (its tournament is linked), or claimed moments ago by a
// start still in flight. A claim that never got its tournament — the
// Worker died in between — lapses, so the invite is not lost with it.
function inviteTaken(m) {
  return Boolean(m.tournament_id) || (m.started && m.started > Date.now() - INVITE_CLAIM_TTL);
}

async function getInvite(env, secret) {
  const m = await getInviteRow(env, secret);
  if (!m) return err(env, 404, 'bad link');
  if (Date.now() > m.set_created + SET_TTL) return err(env, 410, 'set closed');
  const { results } = await env.DB.prepare(
    'SELECT COUNT(*) AS n FROM set_packets WHERE set_id = ?1 AND retired = 0'
  ).bind(m.set_id).all();
  const ss = setSettingsObj(m.set_settings);
  return json(env, {
    set: m.set_name, name: m.name, slug: m.slug, host: m.host, event_date: m.event_date,
    tournament: inviteTournamentName(m),
    packets: results[0].n, started: inviteTaken(m) ? m.started : null,
    // what the set decides for its sites, shown before the TD commits
    locks: setLocks(ss), format: typeof ss.gameFormat === 'string' ? ss.gameFormat : null,
  });
}

// An invite, checked and claimed for one use: {error: Response} or {m,
// setKey, release}. The claim re-checks everything that could have
// changed since the row was read — a revoke, or another use, racing
// this one — so two clicks can't make (or join) two tournaments.
async function claimInvite(env, secret) {
  const m = await getInviteRow(env, secret);
  if (!m) return { error: err(env, 404, 'bad link') };
  if (Date.now() > m.set_created + SET_TTL) return { error: err(env, 410, 'set closed') };
  if (inviteTaken(m)) return { error: err(env, 409, 'this mirror has already been started') };
  const setKey = await unwrapKey(secret, 'invite', m.invite_wrap);
  const now = Date.now();
  const claim = await env.DB.prepare(
    'UPDATE set_mirrors SET started = ?2 WHERE id = ?1 AND revoked = 0 AND tournament_id IS NULL ' +
    'AND (started IS NULL OR started <= ?3)'
  ).bind(m.id, now, now - INVITE_CLAIM_TTL).run();
  if (!claim.meta.changes) return { error: err(env, 409, 'this mirror has already been started') };
  return {
    m, setKey, claimedAt: now,
    release: () => env.DB.prepare(
      'UPDATE set_mirrors SET started = NULL, tournament_id = NULL, mirror_key_enc = NULL WHERE id = ?1 AND started = ?2'
    ).bind(m.id, now).run(),
  };
}

// Tie a tournament to a claimed invite's mirror row, then give it the
// set's current packets: packet N on round N, wherever the tournament
// has nothing on that round yet and is not already using that packet.
// Returns the rounds it filled.
//
// Link first, THEN read the packets. From the link on, a packet the
// editor uploads reaches this mirror through mirrorsOpenFor; anything
// uploaded before it is in the read below. Either order is covered, and
// where both apply the upload's row wins (DO NOTHING here, an upsert
// there) — it is never the older version. mirror_key_enc is the
// mirror's content key under the set's: what lets the set's editors
// open this mirror's stored game files (setMirrorFile).
//
// The link holds only for the claim that authorized it: a claim that
// lapsed and was re-claimed by someone else, or an invite revoked while
// this start was in flight, links nothing (and the caller undoes its
// tournament).
async function linkMirror(env, m, setKey, tid, mirrorKey, claimedAt) {
  const linked = await env.DB.prepare(
    'UPDATE set_mirrors SET tournament_id = ?2, mirror_key_enc = ?3 ' +
    'WHERE id = ?1 AND tournament_id IS NULL AND revoked = 0 AND started = ?4'
  ).bind(m.id, tid, await encField(setKey, b64bytes(mirrorKey)), claimedAt).run();
  if (!linked.meta.changes) throw new Error('invite no longer valid');
  const [{ results: packets }, { results: have }] = await Promise.all([
    env.DB.prepare(
      'SELECT packet, version, r2_key, name FROM set_packets WHERE set_id = ?1 AND retired = 0'
    ).bind(m.set_id).all(),
    env.DB.prepare('SELECT number, packet_r2_key FROM rounds WHERE tournament_id = ?1').bind(tid).all(),
  ]);
  const taken = new Set(have.map((r) => r.number));
  const using = (p) => have.some((r) => r.packet_r2_key.startsWith(`${setPacketPrefix(m.set_id)}${p.packet}/`));
  const fill = packets.filter((p) => !taken.has(p.packet) && !using(p));
  if (fill.length) {
    await env.DB.batch(fill.map((p) => env.DB.prepare(
      'INSERT INTO rounds (tournament_id, number, packet_r2_key, packet_name) VALUES (?1, ?2, ?3, ?4) ' +
      'ON CONFLICT(tournament_id, number) DO NOTHING'
    ).bind(tid, p.packet, p.r2_key, p.name)));
  }
  return { packets, fill };
}

// Best effort after linkMirror: the filled rounds' categories, from the
// set's map into the mirror's, in one conditional write. A mirror works
// without it — the dashboard's own backfill (rebuildCatmap) rebuilds a
// missing or stale map from the packets.
async function fillMirrorCatmap(env, setId, tid, fill) {
  const catsObj = await env.DATA.get(setCatmapKey(setId));
  const setCats = catsObj ? await catsObj.json().catch(() => null) : null;
  const add = fill.map((p) => [String(p.packet), versionCats(setCats, p.packet, p.version)]).filter(([, c]) => c);
  if (!add.length) return;
  const key = `t/${tid}/catmap.json`;
  for (let attempt = 0; attempt < 4; attempt++) {
    const cur = await env.DATA.get(key);
    const map = (cur && await cur.json().catch(() => null)) || { rounds: {} };
    if (!map.rounds || typeof map.rounds !== 'object') map.rounds = {};
    for (const [round, cats] of add) map.rounds[round] = cats;
    const onlyIf = cur ? { etagMatches: cur.etag } : { etagDoesNotMatch: '*' };
    try {
      const put = await env.DATA.put(key, JSON.stringify(map), {
        httpMetadata: { contentType: 'application/json' },
        customMetadata: { v: cur ? (cur.customMetadata || {}).v || '1' : (catsObj.customMetadata || {}).v || '1' },
        onlyIf,
      });
      if (put) return;
    } catch (e) { /* precondition failed -> retry */ }
  }
}

// A name as a URL name: "2026 Terrapin Open @ USC" -> "2026-terrapin-open-usc"
// (admin.js slugFor, the home page's).
function slugOf(name) {
  return String(name).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
}
// The name a site's tournament gets: "<set> @ <site>" for a site added by
// its name alone (name = host), else the label an older invite carried.
function inviteTournamentName(m) {
  return cleanName(m.host && m.name === m.host ? `${m.set_name} @ ${m.host}` : m.name);
}

// POST /i/:secret — start the mirror: an ordinary tournament (the 72h
// clocks start now), prefilled from the set. Its name is the set editor's
// (inviteTournamentName), not the TD's; its URL name follows it, with -2,
// -3… when that one is taken.
async function startInvite(request, env, secret, ctx) {
  try { await request.json(); } catch (e) { /* nothing in the body is used */ }

  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const { results: quota } = await env.DB.prepare(
    'SELECT SUM(creator_ip = ?1) AS mine, COUNT(*) AS all_ips FROM tournaments WHERE created > ?2 AND set_id IS NOT NULL'
  ).bind(ip, Date.now() - 24 * 3600 * 1000).all();
  if ((quota[0].mine || 0) >= START_PER_IP_DAY || quota[0].all_ips >= START_GLOBAL_DAY) {
    return err(env, 429, 'creation limit reached, try again tomorrow');
  }

  const claimed = await claimInvite(env, secret);
  if (claimed.error) return claimed.error;
  const { m, setKey, release, claimedAt } = claimed;

  // settings are filled in below, once the packets are known
  const name = inviteTournamentName(m);
  let base = cleanSlug(m.slug) || slugOf(name);
  if (slugNameError(base, name)) base = 'site-' + randToken(8);
  let made = null;
  let slug = base;
  for (let i = 1; !made && i <= 20; i++) {
    slug = i === 1 ? base : `${base.slice(0, 40 - String(i).length - 1).replace(/-+$/, '')}-${i}`;
    if (slugNameError(slug, name)) continue;
    made = await insertTournament(env, { slug, name, settings: {}, ip, set: { id: m.set_id, key: setKey } });
  }
  if (!made) {
    await release();
    return err(env, 409, 'could not find a free URL name, try again');
  }
  let linked;
  try {
    linked = await linkMirror(env, m, setKey, made.id, made.rawKey, claimedAt);
    // The reader format is the set's; the round count is the editor's
    // planned one, or however far the packets go if that is further.
    // Never the set's buzzpoints config: that password is the editor's,
    // and a mirror's is its TD's to set.
    let setSettings = {};
    try { setSettings = JSON.parse(m.set_settings) || {}; } catch (e) { /* keep {} */ }
    const planned = Number(setSettings.rounds);
    const settings = {
      rounds: Math.max(1, Number.isInteger(planned) && planned <= 999 ? planned : 1,
        ...linked.packets.map((p) => p.packet)),
    };
    for (const k of ['gameFormat', 'formatOverrides']) {
      if (setSettings[k] !== undefined) settings[k] = setSettings[k];
    }
    // a new tournament breaks ties in the default order (stats.js DEFAULT_TIE_ORDER)
    settings.tieOrder = [...DEFAULT_TIE_ORDER];
    await env.DB.prepare('UPDATE tournaments SET settings = ?2 WHERE id = ?1')
      .bind(made.id, JSON.stringify(settings)).run();
  } catch (e) {
    // no rounds, no mirror: undo, and the invite can be started again
    await env.DB.prepare('DELETE FROM rounds WHERE tournament_id = ?1').bind(made.id).run();
    await env.DB.prepare('DELETE FROM tournaments WHERE id = ?1').bind(made.id).run();
    await release();
    return err(env, 500, 'could not start the mirror, try again');
  }
  try { await fillMirrorCatmap(env, m.set_id, made.id, linked.fill); } catch (e) {
    console.log('mirror category map incomplete for tournament', made.id, e.message);
  }
  await markPub(env, made.id);
  await markSet(env, m.set_id);
  alertCreated(env, ctx, { what: 'mirror of ' + m.set_name, name, slug, tid: made.id });
  return json(env, {
    id: made.id, slug, name, admin_secret: made.adminSecret,
    closes: made.created + SETUP_TTL, set: m.set_name, rounds: linked.fill.length,
  });
}

// POST /a/:secret/join {invite} — a TD who made their tournament before
// the invite reached them uses it on that tournament instead: it becomes
// the set's mirror as it stands. Its own packets stay where they are
// (the set only fills the rounds still empty), its games start counting
// for the set, and its clocks are the ones it already had.
async function joinSet(request, env, t) {
  let body;
  try { body = await request.json(); } catch (e) { return err(env, 400, 'bad json'); }
  const secret = String(body.invite || '').trim();
  if (!/^[a-z0-9]{10,40}$/.test(secret)) return err(env, 400, 'bad invite');
  if (t.set_id) return err(env, 409, 'this tournament already mirrors a set');
  // legacy (pre-encryption) tournaments have no key to hold the set's under
  if (!t.ckey) return err(env, 409, 'this tournament cannot join a set');

  const claimed = await claimInvite(env, secret);
  if (claimed.error) return claimed.error;
  const { m, setKey, release, claimedAt } = claimed;
  // Two joins racing on one tournament: the second finds set_id taken
  // and must not touch what the first did — so the join is claimed
  // first, and only a claim that stuck is ever rolled back.
  const keyEnc = await encField(t.ckey, b64bytes(setKey));
  const joined = await env.DB.prepare(
    'UPDATE tournaments SET set_id = ?2, set_key_enc = ?3 WHERE id = ?1 AND set_id IS NULL'
  ).bind(t.id, m.set_id, keyEnc).run();
  if (!joined.meta.changes) {
    await release();
    return err(env, 409, 'this tournament already mirrors a set');
  }
  let linked;
  try {
    linked = await linkMirror(env, m, setKey, t.id, t.ckey, claimedAt);
  } catch (e) {
    // rounds the link may have filled point at blobs this tournament
    // can no longer open once the key goes: they go with it
    await env.DB.prepare('DELETE FROM rounds WHERE tournament_id = ?1 AND packet_r2_key LIKE ?2')
      .bind(t.id, setPacketPrefix(m.set_id) + '%').run();
    await env.DB.prepare(
      'UPDATE tournaments SET set_id = NULL, set_key_enc = NULL WHERE id = ?1 AND set_key_enc = ?2'
    ).bind(t.id, keyEnc).run();
    await release();
    return err(env, 500, 'could not join the set, try again');
  }
  try { await fillMirrorCatmap(env, m.set_id, t.id, linked.fill); } catch (e) {
    console.log('mirror category map incomplete for tournament', t.id, e.message);
  }
  await markPub(env, t.id);
  await markSet(env, m.set_id);
  return json(env, { ok: true, set: m.set_name, rounds: linked.fill.length });
}

// POST /a/:secret/setpacket {round, packet} — the TD's choice of which
// of the set's packets a round reads (packet: null clears the round).
// Always the packet's current version. Refused once the round has a
// game: that game was read from what is there now.
async function chooseSetPacket(request, env, t) {
  if (!t.set_id) return err(env, 409, 'not a mirror of a set');
  let body;
  try { body = await request.json(); } catch (e) { return err(env, 400, 'bad json'); }
  const round = Number(body.round);
  if (!Number.isInteger(round) || round < 1 || round > 999) return err(env, 400, 'bad round');
  const { results: played } = await env.DB.prepare(
    "SELECT 1 AS ok FROM files WHERE tournament_id = ?1 AND round = ?2 AND kind IN ('qbj', 'combined') AND error IS NULL LIMIT 1"
  ).bind(t.id, round).all();
  if (played.length) return err(env, 409, 'round ' + round + ' already has games');

  if (body.packet === null) {
    await env.DB.prepare('DELETE FROM rounds WHERE tournament_id = ?1 AND number = ?2').bind(t.id, round).run();
    await updateCatmap(env, t.id, round, null);
    await markPub(env, t.id);
    return json(env, { round, packet: null });
  }
  const packet = Number(body.packet);
  const { results } = Number.isInteger(packet) ? await env.DB.prepare(
    'SELECT version, r2_key, name FROM set_packets WHERE set_id = ?1 AND packet = ?2 AND retired = 0'
  ).bind(t.set_id, packet).all() : { results: [] };
  if (!results.length) return err(env, 404, 'no such packet in the set');
  const p = results[0];
  // served resets with the packet: nobody has been handed THIS one here
  // — unless it is the one already there, whose pin stays
  await env.DB.prepare(
    'INSERT INTO rounds (tournament_id, number, packet_r2_key, packet_name) VALUES (?1, ?2, ?3, ?4) ' +
    'ON CONFLICT(tournament_id, number) DO UPDATE SET packet_name = ?4, ' +
    'served = CASE WHEN packet_r2_key = ?3 THEN served ELSE 0 END, packet_r2_key = ?3'
  ).bind(t.id, round, p.r2_key, p.name).run();
  const catsObj = await env.DATA.get(setCatmapKey(t.set_id));
  await updateCatmap(env, t.id, round,
    versionCats(catsObj ? await catsObj.json().catch(() => null) : null, packet, p.version));
  await markPub(env, t.id);
  return json(env, { round, packet, version: p.version });
}

/* ----- a mirror's stored game files, for the set's editors ----- */

// The mirror's content key, through the set's. null: not this set's
// mirror, or one from before mirrors handed their key over.
async function mirrorKeyFor(env, s, tid) {
  const { results } = Number.isInteger(tid) ? await env.DB.prepare(
    'SELECT mirror_key_enc FROM set_mirrors WHERE set_id = ?1 AND tournament_id = ?2'
  ).bind(s.id, tid).all() : { results: [] };
  if (!results.length || !results[0].mirror_key_enc) return null;
  return b64ToBytes(await decField(s.ckey, results[0].mirror_key_enc));
}


// GET /s/:secret/files?m=<tournament id> — that mirror's uploads, as the
// TD's own dashboard lists them.
async function setMirrorFiles(env, s, url) {
  const tid = Number(url.searchParams.get('m'));
  if (!(await mirrorKeyFor(env, s, tid))) return err(env, 404, 'no such mirror');
  const { results } = await env.DB.prepare(
    'SELECT f.id, f.round, f.kind, f.filename, f.size, f.error, f.created, b.room_name AS room ' +
    'FROM files f LEFT JOIN buckets b ON b.id = f.bucket_id WHERE f.tournament_id = ?1 AND f.gone IS NULL ORDER BY f.round, f.id'
  ).bind(tid).all();
  return json(env, { files: results });
}

// GET /s/:secret/gamefile?m=&id=&part=qbj|game — one of them, decrypted:
// the match qbj, or the MODAQ game file a reader upload carries.
async function setMirrorFile(env, s, url) {
  const tid = Number(url.searchParams.get('m'));
  const rawKey = await mirrorKeyFor(env, s, tid);
  if (!rawKey) return err(env, 404, 'no such mirror');
  const fileId = Number(url.searchParams.get('id'));
  const { results } = Number.isInteger(fileId) ? await env.DB.prepare(
    'SELECT r2_key, filename FROM files WHERE id = ?1 AND tournament_id = ?2'
  ).bind(fileId, tid).all() : { results: [] };
  const obj = results.length ? await env.DATA.get(results[0].r2_key) : null;
  if (!obj) return err(env, 404, 'no such file');
  const part = url.searchParams.get('part');
  const { results: tr } = part ? await env.DB.prepare('SELECT roster_r2_key FROM tournaments WHERE id = ?1').bind(tid).all() : { results: [] };
  return storedFileResponse(env, obj, rawKey, results[0].filename, part,
    tr.length ? await rosterNames(env, tr[0].roster_r2_key, rawKey) : null);
}

/* ----- the set's state blob and the routes that read the games ----- */

// The heavy half of the state for the mirrors a rebuild re-reads (rows
// with the tournament's id and settings), as a Map by tournament id: what
// each one's shards hold, which set packet + version each of its rounds
// ran ([packet, version], or null for a packet of the TD's own), which
// rounds every playing room has turned in, and its renames. D1 is read
// for all of them at once, so a rebuild makes the same few queries
// however many mirrors it re-reads; the R2 reads are per mirror.
async function mirrorStates(env, mirrors, packetOf) {
  const out = new Map();
  if (!mirrors.length) return out;
  const ids = JSON.stringify(mirrors.map((t) => t.id));
  const theirs = 'tournament_id IN (SELECT value FROM json_each(?1))';
  const [rounds, files, buckets] = await Promise.all([
    env.DB.prepare(`SELECT tournament_id, number, packet_r2_key FROM rounds WHERE ${theirs}`).bind(ids).all(),
    env.DB.prepare(
      `SELECT tournament_id, round, bucket_id, ${UNFINISHED_SQL} AS unfinished FROM files WHERE ${theirs} AND kind IN ('qbj', 'combined') AND error IS NULL`
    ).bind(ids).all(),
    env.DB.prepare(`SELECT tournament_id, id FROM buckets WHERE ${theirs}`).bind(ids).all(),
  ]);
  const byMirror = ({ results }) => {
    const by = new Map();
    for (const r of results) {
      if (!by.has(r.tournament_id)) by.set(r.tournament_id, []);
      by.get(r.tournament_id).push(r);
    }
    return (tid) => by.get(tid) || [];
  };
  const roundsOf = byMirror(rounds);
  const filesOf = byMirror(files);
  const bucketsOf = byMirror(buckets);
  for (const t of mirrors) {
    const [manifest, schedObj] = await Promise.all([
      readManifest(env, t.id),
      env.DATA.get(`t/${t.id}/schedule.json`),
    ]);
    const sched = schedObj ? await schedObj.json().catch(() => null) : null;
    out.set(t.id, {
      rounds: manifest.rounds,
      vmap: Object.fromEntries(roundsOf(t.id).map((r) => [r.number, packetOf.get(r.packet_r2_key) ?? null])),
      // the tournament's own rule (roundDone): the bye room plays no game
      done: doneRounds(filesOf(t.id), playingRooms(bucketsOf(t.id), t.settings).length, sched),
      names: await mirrorRenames(env, t.id),
    });
  }
  return out;
}

// A mirror's roster renames for the set page, which renames its games
// with them before counting them with the other mirrors' (setstats.js
// siteNames): {teams: {old: new}, players: {"team\nold": new}}, or null.
async function mirrorRenames(env, tid) {
  const map = await rosterNames(env, `t/${tid}/roster.qbj`, null);
  return map ? { teams: Object.fromEntries(map.teams), players: Object.fromEntries(map.players) } : null;
}

/**
 * Rebuild s/<sid>/state.json. Cron-only: one writer. Only the mirrors the
 * tick flagged (set_mirrors.state_dirty, set when the tick works on the
 * mirror's tournament) and mirrors the previous blob has never seen pay
 * for mirrorStates; everything else is carried forward, so a busy
 * Saturday costs D1 rows and R2 reads in proportion to the mirrors that
 * moved, not to the mirrors that exist, in the same few D1 queries
 * either way (Free allows 50 per invocation). The flags are claimed
 * before the work; `claimed` lists them for tickSets, which puts them
 * back when the rebuild fails.
 */
async function rebuildSetState(env, sid, claimed = []) {
  const [prevObj, mirrors, packets, catsObj] = await Promise.all([
    env.DATA.get(setStateKey(sid)),
    env.DB.prepare(
      'SELECT m.id AS mirror_id, m.state_dirty, m.name AS label, m.host, m.event_date, ' +
      't.id, t.slug, t.name, t.published, t.created, t.pub_snapshot, t.settings ' +
      'FROM set_mirrors m JOIN tournaments t ON t.id = m.tournament_id ' +
      'WHERE m.set_id = ?1 AND m.hidden = 0 ORDER BY m.id'
    ).bind(sid).all(),
    env.DB.prepare('SELECT packet, version, r2_key, retired FROM set_packets WHERE set_id = ?1').bind(sid).all(),
    env.DATA.get(setCatmapKey(sid)),
  ]);
  const prev = prevObj ? await prevObj.json().catch(() => null) : null;
  const prevBy = new Map(((prev && prev.mirrors) || []).map((m) => [m.id, m]));
  const packetOf = new Map(packets.results.map((p) => [p.r2_key, [p.packet, p.version]]));

  let cats = null;
  if (catsObj) {
    const parsed = await catsObj.json().catch(() => null);
    if (parsed && parsed.packets && Object.keys(parsed.packets).length) cats = catsObj.uploaded.getTime();
  }

  // Claim the flags before the work, like the tournament half: a flag
  // set by an overlapping tick while this one reads stays set. They are
  // listed before the UPDATE, which can land even when its answer doesn't.
  // (and, once, every mirror of a blob in an older shape: SET_STATE_V)
  const current = prev && prev.v === SET_STATE_V;
  const reread = mirrors.results.filter((t) => !current || !prevBy.get(t.id) || t.state_dirty);
  if (reread.length) {
    const ids = reread.map((t) => t.mirror_id);
    claimed.push(...ids);
    await env.DB.prepare('UPDATE set_mirrors SET state_dirty = 0 WHERE id IN (SELECT value FROM json_each(?1))')
      .bind(JSON.stringify(ids)).run();
  }
  const heavy = await mirrorStates(env, reread, packetOf);
  const out = [];
  for (const t of mirrors.results) {
    const old = prevBy.get(t.id);
    // (a mirror not re-read has an entry in the previous blob)
    const { rounds, vmap, done, names } = heavy.get(t.id) || old;
    // the snapshot descriptor is on the row, so it is always current
    let pub = null;
    try {
      const snap = env.SNAPSHOT_REPO && t.pub_snapshot ? JSON.parse(t.pub_snapshot) : null;
      if (snap && snap.sha) pub = { sha: snap.sha, rounds: snap.rounds || {} };
    } catch (e) { /* no usable snapshot */ }
    out.push({
      id: t.id, label: t.label, host: t.host, date: t.event_date,
      slug: t.slug, name: t.name, page: !!t.published, created: t.created,
      rounds, vmap, done, names, pub,
    });
  }
  await env.DATA.put(setStateKey(sid), JSON.stringify({
    v: SET_STATE_V, at: Date.now(), cats,
    packets: Object.fromEntries(packets.results.filter((p) => !p.retired).map((p) => [p.packet, p.version])),
    mirrors: out,
  }), { httpMetadata: { contentType: 'application/json' } });
}

// The second half of the tick: state blobs for flagged sets — by their
// own mutations, or by the first half having worked on one of their
// mirrors.
async function tickSets(env) {
  const { results } = await env.DB.prepare(
    'SELECT id FROM sets WHERE state_dirty = 1 ORDER BY id LIMIT 8'
  ).all();
  for (const s of results) {
    // claim before working, as the tournament half does
    await env.DB.prepare('UPDATE sets SET state_dirty = 0 WHERE id = ?1').bind(s.id).run();
    const claimed = [];
    try {
      await rebuildSetState(env, s.id, claimed);
    } catch (e) {
      console.log('set state failed for set', s.id, e.message);
      // the mirrors this rebuild claimed are stale again; the others are
      // still right in the blob it didn't replace
      if (claimed.length) {
        await env.DB.prepare('UPDATE set_mirrors SET state_dirty = 1 WHERE id IN (SELECT value FROM json_each(?1))')
          .bind(JSON.stringify(claimed)).run();
      }
      await markSet(env, s.id);
    }
  }
}

// The set page's state: the cron's blob plus what lives on the row. The
// same body serves the editor (always) and the public route (published).
async function setStateBody(env, s) {
  const obj = await env.DATA.get(setStateKey(s.id));
  const blob = (obj && await obj.json().catch(() => null)) || { at: null, cats: null, packets: {}, mirrors: [] };
  const buzz = buzzConfig(s);
  return {
    name: s.name, slug: s.slug,
    buzz: buzz ? buzz.mode : null,
    buzz_kdf: buzzKdf(buzz),
    buzz_v: buzz ? await buzzStamp(buzz) : null,
    // where mirrors[].pub shas resolve (see "public snapshots on GitHub")
    repo: env.SNAPSHOT_REPO || null,
    at: blob.at, cats: blob.cats, packets: blob.packets, mirrors: blob.mirrors,
  };
}

async function getPublishedSet(env, slug) {
  const { results } = await env.DB.prepare(
    'SELECT * FROM sets WHERE slug = ?1 AND published = 1'
  ).bind(slug).all();
  return results[0] || null;
}

async function pubSetState(env, slug) {
  const s = await getPublishedSet(env, slug);
  if (!s) return err(env, 404, 'not found');
  return json(env, await setStateBody(env, s), 200, PUB_CACHE_LIVE);
}

// One mirror's round shards, ?m=<tournament id>&n=3,4 — pubRounds for a
// mirror whose own page may be off. Hidden mirrors are not served.
async function setRounds(env, s, url, cacheSeconds) {
  const tid = Number(url.searchParams.get('m'));
  const { results } = Number.isInteger(tid) ? await env.DB.prepare(
    'SELECT 1 AS ok FROM set_mirrors WHERE set_id = ?1 AND tournament_id = ?2 AND hidden = 0'
  ).bind(s.id, tid).all() : { results: [] };
  if (!results.length) return err(env, 404, 'no such mirror');
  return streamRounds(env, tid, url, cacheSeconds);
}

async function pubSetRounds(env, slug, url) {
  const s = await getPublishedSet(env, slug);
  if (!s) return err(env, 404, 'not found');
  return setRounds(env, s, url, PUB_CACHE_LIVE);
}

async function setCats(env, s, cacheSeconds) {
  const obj = await env.DATA.get(setCatmapKey(s.id));
  if (!obj) return err(env, 404, 'no categories');
  return blobResponse(env, obj, null, cacheSeconds);
}

async function pubSetCats(env, slug) {
  const s = await getPublishedSet(env, slug);
  if (!s) return err(env, 404, 'not found');
  return setCats(env, s, PUB_CACHE_LIVE);
}

// Set-wide buzzpoint text: ?packet=&v=. Same gate as a tournament's, and
// the same played-rounds-only rule one level up — a version of a packet
// is served once some mirror has every room in for a round it ran it on.
async function pubSetQPacket(request, url, env, slug) {
  const limited = await buzzLimit(request, env, 'set:' + slug);
  if (limited) return limited;
  const s = await getPublishedSet(env, slug);
  if (!s) return err(env, 404, 'not found');
  const b = buzzConfig(s);
  if (!b) return err(env, 404, 'not found');
  const denied = await buzzGate(request, env, b);
  if (denied) return denied;
  const packet = Number(url.searchParams.get('packet'));
  const version = Number(url.searchParams.get('v'));
  if (!Number.isInteger(packet) || packet < 1 || !Number.isInteger(version)) return err(env, 400, 'bad packet');
  const stateObj = await env.DATA.get(setStateKey(s.id));
  const state = stateObj ? await stateObj.json().catch(() => null) : null;
  const played = ((state && state.mirrors) || []).some((m) => (m.done || []).some((round) => {
    const pv = (m.vmap || {})[round];
    return Array.isArray(pv) && pv[0] === packet && pv[1] === version;
  }));
  if (!played) return err(env, 403, 'not played yet');
  const row = await setPacketRow(env, s.id, url);
  const obj = row ? await env.DATA.get(row.r2_key) : null;
  if (!obj) return err(env, 404, 'no such packet');
  return gatedPacket(request, env, obj, row.r2_key, row.name, () => {
    if (!s.buzz_wrap) throw new Error('no wrap');
    return unwrapKey((request.headers.get('Authorization') || '').slice(5), 'buzz', s.buzz_wrap);
  }, (skey) => ({ skey }));
}

/* ---------- D1 + R2 meter (dev only) ----------
   `wrangler dev --var METER:1` counts the D1 rows every request and cron
   tick reads and writes, and the R2 operations by billing class — the
   units D1 and R2 bill — so tests/sim_usage.js, tests/sim_day.js and
   tests/e2e_usage.js can price a simulated day. GET /__meter reads the
   running totals, DELETE /__meter zeroes them. Without METER (every real
   deploy) env passes through untouched and /__meter is a 404. */
const meter = { queries: 0, rows_read: 0, rows_written: 0, r2_class_a: 0, r2_class_b: 0, r2_free: 0,
  // invocations of the Rebuild entrypoint: proves the cron's rebuilds go
  // through the binding (each its own invocation), not inline
  rebuild_invocations: 0,
  // invocations of the LivePublish entrypoint (qb-td-live deploys)
  live_invocations: 0 };
const METER_ZERO = { ...meter };
// R2's billing classes (developers.cloudflare.com/r2/pricing): writes and
// lists are Class A, reads and heads Class B, deletes free
const R2_CLASS = { put: 'r2_class_a', list: 'r2_class_a', createMultipartUpload: 'r2_class_a',
  get: 'r2_class_b', head: 'r2_class_b', delete: 'r2_free' };

function meterResult(res) {
  for (const r of Array.isArray(res) ? res : [res]) {
    if (!r || !r.meta) continue;
    meter.queries++;
    meter.rows_read += r.meta.rows_read || 0;
    meter.rows_written += r.meta.rows_written || 0;
  }
  return res;
}

function meterStmt(stmt) {
  return new Proxy(stmt, {
    get(target, key) {
      const v = target[key];
      if (typeof v !== 'function') return v;
      if (key === 'bind') return (...a) => meterStmt(v.apply(target, a));
      if (key === 'all' || key === 'run') return async (...a) => meterResult(await v.apply(target, a));
      return v.bind(target);
    },
  });
}

function metered(env) {
  if (!env.METER) return env;
  const db = new Proxy(env.DB, {
    get(target, key) {
      const v = target[key];
      if (key === 'prepare') return (...a) => meterStmt(v.apply(target, a));
      // statements handed to batch are our proxies: unwrap isn't needed,
      // D1 reads them through the proxy's forwarded fields
      if (key === 'batch') return async (stmts) => meterResult(await v.call(target, stmts));
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  const data = new Proxy(env.DATA, {
    get(target, key) {
      const v = target[key];
      if (typeof v !== 'function') return v;
      return (...a) => { if (R2_CLASS[key]) meter[R2_CLASS[key]]++; return v.apply(target, a); };
    },
  });
  return new Proxy(env, { get: (target, key) => (key === 'DB' ? db : key === 'DATA' ? data : target[key]) });
}

/* ---------- router ---------- */
async function route(request, env, ctx, url) {
  const path = url.pathname;
  const method = request.method;

  if (env.METER && path === '/__meter') {
    if (method === 'DELETE') Object.assign(meter, METER_ZERO);
    return new Response(JSON.stringify(meter), { headers: { 'Content-Type': 'application/json' } });
  }

  if (method === 'OPTIONS') {
    // X-Qbtd-Base: the stored copy a hub's schedule save edited
    // (putSchedule). Browsers read Allow-Headers only here, on the
    // preflight, so the other responses keep corsHeaders as it is.
    return new Response(null, { status: 204, headers: { ...corsHeaders(env),
      'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Qbtd-Base' } });
  }

  if (path === '/') return new Response('qb-td: tournament hub backend.', { status: 200 });

  // Moderator bucket routes — the secret is the credential.
  let m;
  if ((m = path.match(/^\/b\/([a-z0-9]{10,40})$/)) && method === 'GET') return bucketState(env, m[1], url);
  if ((m = path.match(/^\/b\/([a-z0-9]{10,40})\/load$/)) && method === 'GET') return bucketLoad(env, m[1], url);
  if ((m = path.match(/^\/b\/([a-z0-9]{10,40})\/upload$/)) && method === 'POST') return bucketUpload(request, url, env, m[1], ctx);
  if ((m = path.match(/^\/b\/([a-z0-9]{10,40})\/packet$/)) && method === 'GET') return bucketPacket(env, m[1], url, ctx);
  if ((m = path.match(/^\/b\/([a-z0-9]{10,40})\/start$/)) && method === 'POST') return bucketStartRound(env, m[1], url, ctx);
  if ((m = path.match(/^\/b\/([a-z0-9]{10,40})\/protests$/)) && method === 'POST') return bucketLiveProtests(request, url, env, m[1], ctx);
  if ((m = path.match(/^\/b\/([a-z0-9]{10,40})\/roster$/)) && method === 'GET') return bucketRoster(env, m[1], url);
  if ((m = path.match(/^\/b\/([a-z0-9]{10,40})\/schedule$/)) && method === 'GET') return bucketSchedule(env, m[1], url);
  if ((m = path.match(/^\/b\/([a-z0-9]{10,40})\/tiebreakers$/)) && method === 'GET') return bucketTiebreakers(env, m[1], url);
  if ((m = path.match(/^\/b\/([a-z0-9]{10,40})\/game$/)) && method === 'GET') return bucketGame(env, m[1], url);

  // Public stats routes — publish-gated inside.
  if (path === '/pub/directory' && method === 'GET') return pubDirectory(env);
  if ((m = path.match(/^\/pub\/([a-z0-9-]{3,40})$/)) && method === 'GET') return pubState(env, m[1], ctx, url.searchParams.get('fb'));
  if ((m = path.match(/^\/pub\/([a-z0-9-]{3,40})\/rounds$/)) && method === 'GET') return pubRounds(env, m[1], url);
  if ((m = path.match(/^\/pub\/([a-z0-9-]{3,40})\/qbj\/(\d+)$/)) && method === 'GET') return pubQbj(env, m[1], Number(m[2]));
  if ((m = path.match(/^\/pub\/([a-z0-9-]{3,40})\/roster$/)) && method === 'GET') return pubRoster(env, m[1]);
  if ((m = path.match(/^\/pub\/([a-z0-9-]{3,40})\/schedule$/)) && method === 'GET') return pubSchedule(env, m[1]);
  if ((m = path.match(/^\/pub\/([a-z0-9-]{3,40})\/qpacket$/)) && method === 'GET') return pubQPacket(request, url, env, m[1]);
  if ((m = path.match(/^\/pub\/([a-z0-9-]{3,40})\/qtiebreakers$/)) && method === 'GET') return pubQTiebreakers(request, url, env, m[1]);
  if ((m = path.match(/^\/pub\/([a-z0-9-]{3,40})\/unlock$/)) && method === 'GET') return pubUnlock(request, env, m[1], ctx);
  if ((m = path.match(/^\/pub\/([a-z0-9-]{3,40})\/cats$/)) && method === 'GET') return pubCats(env, m[1]);
  if ((m = path.match(/^\/pub\/([a-z0-9-]{3,40})\/buzzer$/)) && method === 'POST') return pubBuzzer(request, env, m[1]);

  // Public set routes — gated by the set's own publish flag inside.
  if ((m = path.match(/^\/pubset\/([a-z0-9-]{3,40})$/)) && method === 'GET') return pubSetState(env, m[1]);
  if ((m = path.match(/^\/pubset\/([a-z0-9-]{3,40})\/rounds$/)) && method === 'GET') return pubSetRounds(env, m[1], url);
  if ((m = path.match(/^\/pubset\/([a-z0-9-]{3,40})\/cats$/)) && method === 'GET') return pubSetCats(env, m[1]);
  if ((m = path.match(/^\/pubset\/([a-z0-9-]{3,40})\/qpacket$/)) && method === 'GET') return pubSetQPacket(request, url, env, m[1]);

  // Open (rate-limited) tournament creation; the response carries the
  // admin secret, shown to the TO exactly once by the dashboard.
  if (path === '/api/tournaments' && method === 'POST') return createTournament(request, env, ctx);
  if (path === '/api/sets' && method === 'POST') return createSet(request, env, ctx);
  if (path === '/api/feedback' && method === 'POST') return postFeedback(request, env);

  if ((m = path.match(/^\/go\/archive\/([a-z0-9-]{3,40})$/)) && method === 'GET') return goArchive(env, m[1]);

  // A mirror invite: read what it is, or start it (once).
  if ((m = path.match(/^\/i\/([a-z0-9]{10,40})$/)) && method === 'GET') return getInvite(env, m[1]);
  if ((m = path.match(/^\/i\/([a-z0-9]{10,40})$/)) && method === 'POST') return startInvite(request, env, m[1], ctx);

  // Set editor routes — the set link is the credential (SET_TTL).
  if ((m = path.match(/^\/s\/([a-z0-9]{10,40})(\/.*)?$/))) {
    const s = await getAdminSet(env, m[1]);
    if (!s) return err(env, 404, 'bad link');
    if (setClosed(s)) return err(env, 410, 'set closed');
    const sub = m[2] || '';
    let mm;
    if (sub === '' && method === 'GET') return getSet(env, s, ctx);
    if (sub === '' && method === 'POST') return updateSet(request, env, s);
    if (sub === '/rotate' && method === 'POST') return rotateSet(env, s);
    if (sub === '/packet' && method === 'POST') return uploadSetPacket(request, url, env, s);
    if (sub === '/packet' && method === 'DELETE') return retireSetPacket(url, env, s);
    if (sub === '/packet/status' && method === 'POST') return setPacketStatus(request, env, s);
    if (sub === '/ledger' && method === 'GET') return getLedger(env, s);
    if (sub === '/qmap' && method === 'POST') return putQmap(request, env, s);
    if (sub === '/files' && method === 'GET') return setMirrorFiles(env, s, url);
    if (sub === '/gamefile' && method === 'GET') return setMirrorFile(env, s, url);
    if (sub === '/file' && method === 'GET') return setPacketFile(url, env, s);
    if (sub === '/tiebreakers' && method === 'GET') return setTiebreakers(env, s);
    if (sub === '/tiebreakers' && method === 'POST') return bumpSetRev(env, s.id, await uploadTiebreakers(request, url, env, SET_TB_KEY(s.id), s.ckey));
    if (sub === '/tiebreakers' && method === 'DELETE') {
      const one = url.searchParams.get('id');
      return bumpSetRev(env, s.id, one ? await removeTiebreaker(env, SET_TB_KEY(s.id), s.ckey, one) : await clearSetTiebreakers(env, s));
    }
    if (sub === '/mirrors' && method === 'POST') return createMirror(request, env, s);
    if ((mm = sub.match(/^\/mirrors\/(\d+)$/)) && method === 'POST') return updateMirror(request, env, s, Number(mm[1]));
    if ((mm = sub.match(/^\/mirrors\/(\d+)$/)) && method === 'DELETE') return deleteMirror(env, s, Number(mm[1]));
    if ((mm = sub.match(/^\/mirrors\/(\d+)\/renew$/)) && method === 'POST') return renewMirror(env, s, Number(mm[1]));
    if (sub === '/state' && method === 'GET') return json(env, await setStateBody(env, s));
    if (sub === '/rounds' && method === 'GET') return setRounds(env, s, url, 0);
    if (sub === '/cats' && method === 'GET') return setCats(env, s, 0);
  }

  // Admin routes — the admin secret is the credential, and it expires.
  if ((m = path.match(/^\/a\/([a-z0-9]{10,40})(\/.*)?$/))) {
    const t = await getAdminTournament(env, m[1]);
    if (!t) return err(env, 404, 'bad link');
    if (adminClosed(t)) return err(env, 410, 'tournament closed');
    const res = await adminRoute(request, env, ctx, url, t, m[2] || '', method);
    // a TD's change reaches the tournament's other hub tabs at once
    if (res && method !== 'GET' && res.status < 300) liveTell(env, ctx, t.slug, t.settings, { k: 'rev' });
    if (res) return res;
  }

  return err(env, 404, 'not found');
}

// The admin routes for a tournament the link opened (route above); null
// when none matches.
async function adminRoute(request, env, ctx, url, t, sub, method) {
  let mm;
  if (sub === '' && method === 'GET') {
    // The Live Hub's refresh sends the rev of the detail it holds; when
    // nothing has moved (tournaments.rev, bumped by triggers — see
    // migrate-rev.sql) the answer is the admin lookup already paid for,
    // not the rooms + files + starts reads of a full detail.
    const held = url.searchParams.get('rev');
    if (held !== null && /^\d+$/.test(held) && Number(held) === t.rev) {
      // the public page mark rides along: the cron's columns don't move rev
      return json(env, { unchanged: true, rev: t.rev, pub_dirty: t.pub_dirty, pub_built: t.pub_built ?? null,
        live: liveMark(env, t) });
    }
    return getTournament(env, t, ctx);
  }
  if (sub === '' && method === 'POST') return updateTournament(request, env, t);
  if (sub === '/rotate' && method === 'POST') return rotateAdmin(env, t);
  if (sub === '/buckets' && method === 'POST') return createBucket(request, env, t);
  if ((mm = sub.match(/^\/buckets\/(\d+)$/)) && method === 'DELETE') return deleteBucket(env, t, Number(mm[1]));
  if ((mm = sub.match(/^\/buckets\/(\d+)$/)) && method === 'POST') return renameBucket(request, env, t, Number(mm[1]));
  if (sub === '/start' && method === 'POST') return startTournament(env, t, ctx);
  if (sub === '/tiebreakers' && method === 'GET') return adminTiebreakers(env, t);
  if (sub === '/tiebreakers' && method === 'POST') return bumpRev(env, t.id, await uploadTiebreakers(request, url, env, TB_KEY(t.id), t.ckey));
  if (sub === '/tiebreakers' && method === 'DELETE') {
    const one = url.searchParams.get('id');
    return bumpRev(env, t.id, one ? await removeTiebreaker(env, TB_KEY(t.id), t.ckey, one) : await deleteTiebreakers(env, TB_KEY(t.id)));
  }
  if (sub === '/packet' && method === 'POST') return uploadPacket(request, url, env, t);
  if (sub === '/packets/move' && method === 'POST') return movePacket(request, env, t);
  if (sub === '/packets/copy' && method === 'POST') return copyPacket(request, env, t);
  if (sub === '/packets/clear' && method === 'POST') return clearPacket(request, env, t);
  if (sub === '/buzzfiles' && method === 'POST') return remakeBuzzFiles(env, t);
  if (sub === '/roster' && method === 'POST') return uploadRoster(request, url, env, t);
  if (sub === '/schedule' && method === 'POST') return putSchedule(request, env, t);
  if (sub === '/schedule' && method === 'DELETE') return deleteSchedule(env, t);
  if (sub === '/file' && method === 'GET') return adminDownload(url, env, t);
  if (sub === '/games' && method === 'GET') return adminGames(url, env, t);
  if (sub === '/uploads' && method === 'GET') return adminUploads(url, env, t);
  if ((mm = sub.match(/^\/files\/(\d+)$/)) && method === 'DELETE') return deleteFile(env, t, Number(mm[1]));
  if ((mm = sub.match(/^\/files\/(\d+)$/)) && method === 'POST') return moveFile(request, env, t, Number(mm[1]));
  if (sub === '/bundle' && method === 'POST') return putBundle(request, env, t);
  if (sub === '/setpacket' && method === 'POST') return chooseSetPacket(request, env, t);
  if (sub === '/join' && method === 'POST') return joinSet(request, env, t);
  return null;
}

// A credential in a route's path, kept out of the logs.
const CRED_PATH = /^\/([absi])\/[a-z0-9]{10,40}/;
// What a route that threw answers: the error logged without the path's
// credential, and a JSON 500 with CORS headers, which the page can read.
// The router's boundary below, and each part of /b/:secret/load.
function routeFailed(env, method, path, e) {
  console.error('route failed:', method, path.replace(CRED_PATH, '/$1/…'), (e && e.stack) || e);
  return err(env, 500, 'Something went wrong on the server. Please try again.');
}

export default {
  async fetch(request, env, ctx) {
    env = metered(env);
    const url = new URL(request.url);
    try {
      return await route(request, env, ctx, url);
    } catch (e) {
      // An error thrown in a route (D1 or R2 failing, a key that won't
      // unwrap, a corrupt blob) would otherwise reach the page as
      // Cloudflare's own 500, which has no CORS headers, so the page could
      // only report a network failure.
      return routeFailed(env, request.method, url.pathname, e);
    }
  },

  // Cron (wrangler.toml [triggers]): rebuilds dirty tournaments' round
  // shards and, when configured, publishes them to the GitHub data repo.
  async scheduled(event, env, ctx) {
    // the hourly trigger is the directory's sweep, the auto-archive
    // wrap-up and the Discord board's look, the Monday one the usage
    // digest; everything else is the tick
    if (event.cron === ALERT_CRON) {
      ctx.waitUntil(dirSweep(metered(env)).catch((e) => console.log('directory sweep:', e.message)));
      ctx.waitUntil(alertWrapUps(env).then(() => refreshBoard(env)));
      ctx.waitUntil(pruneUploads(metered(env)).catch((e) => console.log('upload prune:', e.message)));
      return;
    }
    if (event.cron === DIGEST_CRON) { ctx.waitUntil(alertDigest(env)); return; }
    ctx.waitUntil(tickDirty(metered(env)));
  },
};
