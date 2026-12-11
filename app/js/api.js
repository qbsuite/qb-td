// api.js — Worker base URL + fetch helper shared by the qb-td pages.
// Point a page at another backend with ?server=... or localStorage
// qbtdServer (same convention as qb-scorekeeper). There is no login:
// admin, bucket, and public routes are all keyed by link secrets.

const qs = new URLSearchParams(location.search);
const PROD_API = 'https://qb-td.denisliu10.workers.dev';
// The production pages take no override: a shared link carrying ?server=
// or ?live= would otherwise show another host's data on the origin that
// holds this device's saved admin and set links. Pages served from
// anywhere else (local tests, a self-hosted copy) keep both overrides.
const PROD_PAGES = location.origin === 'https://qbsuite.github.io';
const override = (param, key) => (PROD_PAGES ? null : qs.get(param) || localStorage[key]);
export const API = override('server', 'qbtdServer') || PROD_API;

// Where the public page reads each tournament's state file (worker.js
// "public state on qb-td-live"): a files-only Worker, free to read. Only
// for the production backend unless ?live= (or localStorage qbtdLive)
// names one — a test or self-hosted backend must never read production's
// files. ?live=off turns it off. null means: ask the Worker, as before.
const liveOpt = override('live', 'qbtdLive');
export const LIVE = liveOpt === 'off' ? null
  : liveOpt || (API === PROD_API ? 'https://qb-td-live.denisliu10.workers.dev' : null);

// The demo tournament (demo.html): the 'demo' slug/admin id and the
// 'demo'/'demo-b' bucket secrets are its reserved names, and every pub()
// call is served in-browser from the committed fixture by demo.js — the
// pages themselves run unchanged.
const DEMO = qs.get('t') === 'demo' || qs.get('a') === 'demo'
  || ['demo', 'demo-b'].includes(qs.get('b'));
let demoModule = null;

// A frozen snapshot of /pub responses, keyed by path. Set by the archive
// page (archive.html) so the real public page code runs with no Worker
// behind it; every other page leaves this null and hits the API.
let frozen = null;

/** Serve pub() from an in-memory {path: response} map instead of the
    network. Call before importing the page module that reads it. */
export function useFrozenData(map) {
  frozen = map;
}

/** Answers fetched ahead in one batch (the reader's /b/:secret/load):
    {path: {s: status, t: content type, b: body text}}. pub(path) takes
    its answer from here once, within PRELOAD_MS, exactly as the network
    would have given it; any later call, or an unlisted one, fetches. */
const PRELOAD_MS = 30 * 1000;
const preloaded = new Map();
export function preload(map) {
  const until = Date.now() + PRELOAD_MS;
  for (const [path, res] of Object.entries(map)) preloaded.set(path, { ...res, until });
}

/** True when pub() answers from local data (demo fixture or an archive
    capture) rather than the network. Pages must then ignore any GitHub
    snapshot pointers riding in that data — the frozen copy is already
    the complete source, and the snapshot repo may have moved on. */
export function usingStaticData() {
  return DEMO || frozen !== null;
}

/** True on an archived tournament's page: the data is final, so nothing
    on it is "now". (The demo is static data too, but plays a live one.) */
export function usingArchive() {
  return frozen !== null;
}

/** The directory: the tournaments running on this instance and the ones
    that have (worker.js "the directory"), as { v, t: [{ n, s, d, c, live,
    past }] }. With LIVE it is a static file there and never the Worker's
    business — a missing file is an empty list, not a reason to ask — so a
    view of the home page costs the Worker nothing. Without LIVE (a test or
    self-hosted backend) the Worker's /pub/directory serves it. Never
    throws: the list is a nicety on every page that shows it. */
export async function directory() {
  try {
    const res = await fetch(LIVE ? LIVE + '/directory.json' : API + '/pub/directory');
    if (!res.ok) return { v: 1, t: [] };
    const out = await res.json();
    return out && Array.isArray(out.t) ? out : { v: 1, t: [] };
  } catch (e) {
    return { v: 1, t: [] };
  }
}

/** JSON call to any Worker route. Throws Error(message) on failure, with
    the HTTP status as .status when the Worker answered. Pass opts.json to
    send a JSON body. Non-JSON responses (blobs) return the raw Response. */
export async function pub(path, opts = {}) {
  if (DEMO) {
    // Resolved against the page URL at runtime (every page lives in app/),
    // NOT a static './demo.js': the specifier must stay non-literal so
    // esbuild leaves it out of read.bundle.js — the fixture inside demo.js
    // is far too big to ride along with MODAQ.
    if (!demoModule) demoModule = await import(new URL('js/demo.js', document.baseURI).href);
    return demoModule.demoPub(path, opts);
  }
  if (frozen) {
    // A frozen page is read-only: unknown paths fail the way a missing
    // blob does, so callers take their existing "not published" branch.
    if (!Object.prototype.hasOwnProperty.call(frozen, path)) {
      throw new Error('not available in this archived copy');
    }
    return frozen[path];
  }
  if (opts.json !== undefined) {
    opts = {
      ...opts,
      headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
      body: JSON.stringify(opts.json),
    };
  }
  const early = !opts.method && !opts.body && preloaded.get(path);
  if (early) preloaded.delete(path);
  const res = early && Date.now() < early.until
    ? new Response(early.b, { status: early.s, headers: early.t ? { 'Content-Type': early.t } : {} })
    : await fetch(API + path, opts);
  const failed = (message) => Object.assign(new Error(message), { status: res.status });
  const ct = res.headers.get('Content-Type') || '';
  if (!ct.includes('application/json')) {
    if (!res.ok) throw failed('request failed (' + res.status + ')');
    return res;
  }
  const data = await res.json();
  if (!res.ok) throw failed(data.error || 'request failed (' + res.status + ')');
  return data;
}

// A shared code typed into a page (the buzzer's, the stats'): a text field
// that shows what's typed, never a password field, which browsers and
// password managers take for the site's login and offer to save. The data-
// attributes keep 1Password, LastPass, Bitwarden and Dashlane off it too.
export const CODE_FIELD = 'type="text" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false"'
  + ' data-1p-ignore data-lpignore="true" data-bwignore data-form-type="other"';

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

export function fmtBytes(n) {
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1048576).toFixed(1) + ' MB';
}

export function download(filename, data, type = 'application/octet-stream') {
  const blob = data instanceof Blob ? data : new Blob([data], { type });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
