// setadmin.js — the set editor's dashboard (set.html). Same no-login idiom
// as the TO dashboard: the set link (set.html?a=<secret>, minted at
// creation, good for two years) is the only credential, and sets this device
// created or opened are remembered in localStorage.
//
// Laid out like a tournament's hub (hub.css), with four tabs. Packets is
// the set itself — uploaded once, and every upload of a packet is a new
// version, so a fix reaches the sites that have not opened it while the
// ones that have stay pinned to what they heard. Each upload is also
// matched, here in the browser, against every question the set has held
// (qmatch.js), so buzzpoints follow a question through rewording and
// repacketizing. Sites is one row per site: an invite link to send its TD
// until they use it (starting a tournament on the usual 72h clock, or
// joining one they already made), then the tournament's progress and its
// game files; a site can be deleted or given a new invite. Stats is
// setview.js — combined stats, category stats and buzzpoints across the
// sites, read through the set link, so it needs no password. Settings
// holds what the sites' TDs may not change (the locks, three ways each:
// TD picks / On / Off), the buzzpoints passwords that open the sites'
// player pages, the set's MODAQ settings, and link rotation.

import { API, pub, esc, download } from './api.js';
import { exampleSheetHtml } from './sheetview.js';
import { renderPacketsUi, stagedBlob, tbSplitNote } from './packetsui.js';
import { formatHtml, wireFormat } from './formatui.js';
import { mountSetView } from './setview.js';
import { readPacket } from './buzzview.js';
import { makeZip } from '../engine/zip.js';
import { packetQuestions, matchPacket, assignQuestion, checkLedger, questionName } from '../engine/qmatch.js';
import { setChanges, setVersions, rowsAsOf } from '../engine/setchanges.js';
import { checkPacket } from '../engine/packetcheck.js';

const $ = (id) => document.getElementById(id);
const view = $('view');
const msg = $('msg');
const setSecret = new URLSearchParams(location.search).get('a') || '';

// the notice pinned to the bottom of the window (hub.css #msg), as on the
// hub: a plain one goes after a few seconds, a failure stays until clicked
let sayTimer = null;
function say(text, bad = false) {
  clearTimeout(sayTimer);
  msg.textContent = text || '';
  msg.className = text ? (bad ? 'bad show' : 'show') : '';
  if (text && !bad) sayTimer = setTimeout(() => { msg.className = ''; }, 4000);
}
msg.onclick = () => { clearTimeout(sayTimer); msg.className = ''; };

function pageDir() {
  return location.href.split(/[?#]/)[0].replace(/set\.html$/, '').replace(/\/$/, '');
}
const setAdminLink = (secret) => pageDir() + '/set.html?a=' + secret;
const inviteLink = (secret) => pageDir() + '/index.html?i=' + secret;
const setPageLink = (slug) => pageDir() + '/s.html?s=' + slug;
const mirrorPageLink = (slug) => pageDir() + '/t.html?t=' + slug;

async function copy(text, label) {
  await navigator.clipboard.writeText(text);
  say('Copied ' + label);
}

/* ---------- this device's set list (localStorage) ---------- */

const LINKS_KEY = 'qbtdSetLinks';

function savedLinks() {
  try {
    const list = JSON.parse(localStorage.getItem(LINKS_KEY));
    return Array.isArray(list) ? list : [];
  } catch (e) { return []; }
}
function saveLink(entry) {
  const list = savedLinks().filter((e) => e.slug !== entry.slug);
  list.unshift(entry);
  localStorage.setItem(LINKS_KEY, JSON.stringify(list.slice(0, 30)));
}

function showLinkModal(link, closes, onDone) {
  $('modallink').textContent = link;
  $('linkmodal').hidden = false;
  $('modalcopy').onclick = () => copy(link, 'set link');
  $('modalok').onclick = () => {
    $('linkmodal').hidden = true;
    onDone();
  };
}

// The set list lives on the home page now (admin.js showList)
function showList() {
  location.replace('index.html');
}

/* ---------- set detail: state that survives re-renders ---------- */

let detail = null;     // cached /s/:secret response
let tbPool = null;     // the set's tiebreaker pool blob, or null
let tab = 'packets';   // 'packets' | 'sites' | 'stats' | 'settings'
let fmtOpen = false;
let statsView = null;  // the mounted setview, kept across tab switches
const staged = [];     // packets staged from a zip or loose files (packetsui.js)
const S = '/s/' + setSecret;

async function showDetail() {
  try {
    detail = await pub(S);
  } catch (e) {
    say(e.message === 'set closed' ? 'Set closed (set links work for two years)' : e.message, true);
    view.innerHTML = '<div class="row"><a href="set.html">All sets</a></div>';
    return;
  }
  const s = detail.set;
  saveLink({ secret: setSecret, slug: s.slug, name: s.name, closes: s.closes });
  tbPool = null;
  if (detail.tiebreakers) {
    try { tbPool = await pub(S + '/tiebreakers'); } catch (e) { /* listed as empty */ }
  }
  try { setCats = await pub(S + '/cats', { cache: 'no-cache' }); } catch (e) { setCats = null; }
  // the ledger names the questions in the Changes grid: only when some packet has a version to compare with
  changesLedger = null;
  if (detail.packets.some((p) => p.version > 1)) {
    loadLedger().then((x) => { changesLedger = x.ledger || null; if (tab === 'packets') fillChanges(); }).catch(() => {});
  }
  render();
  // just made on the home page: the save-this-link note, once
  if (new URLSearchParams(location.search).get('new')) {
    history.replaceState(null, '', setAdminLink(setSecret));
    showLinkModal(setAdminLink(setSecret), s.closes, () => {});
  }
}

function settingsOf(s) {
  try { return JSON.parse(s.settings) || {}; } catch (e) { return {}; }
}

// A save sends the whole settings object, so the cached copy is kept in
// step with it: the next save, from any tab, starts from this one and
// does not write an earlier value back (the mirror-buzzpoints lock).
async function saveSettings(next, extra) {
  await pub(S, { method: 'POST', json: { settings: next, ...extra } });
  detail.set.settings = JSON.stringify(next);
}

const shortDate = (ms) => new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });

function render() {
  if (!detail) return;
  const scrollWas = window.scrollY;
  const s = detail.set;
  const started = detail.mirrors.filter((m) => m.tournament).length;
  view.innerHTML = `
    <div class="hubhead">
      <div class="hubtitle"><h1>${esc(s.name)}</h1><span class="muted">Set &middot; open until ${esc(shortDate(s.closes))}</span>
        <span class="mono muted slug">${esc(s.slug)}</span></div>
      <nav class="hubnav">
        ${[['packets', 'Packets'], ['sites', `Sites <span class="muted">${started}/${detail.mirrors.length}</span>`],
          ['stats', 'Stats'], ['settings', 'Settings']].map(([key, label]) =>
          `<button class="hubtab ${tab === key ? 'on' : ''}" data-settab="${key}">${label}</button>`).join('')}
      </nav>
    </div>
    <div id="setbody" class="setbody" style="margin-top:18px"></div>
    <div id="setstats" ${tab === 'stats' ? '' : 'hidden'}></div>`;
  view.querySelectorAll('[data-settab]').forEach((b) => {
    b.onclick = () => { tab = b.dataset.settab; render(); };
  });
  if (tab === 'packets') renderPackets();
  else if (tab === 'sites') renderSites();
  else if (tab === 'settings') renderSettings();
  else renderStats();
  window.scrollTo(0, scrollWas);
}

/* ---------- Packets ---------- */

let setCats = null;    // the set's category map: which versions carry a question map
let changesLedger = null; // the set's ledger, for the Changes grid's question names
let changesPick = null;   // the packet the Changes grid lists
let changesVer = null;    // the set version the grid shows (null: the newest)

// Bytes of a packet -> the normalized packet. JSON directly, docx through
// YAPP — the same path the buzzpoints tab reads packets by.
const parsePacket = (bytes, label) => readPacket(new Response(bytes), label);

// A stored version's questions: a .docx comes as the Worker's kept parse
async function fetchPacketBytes(packet, v) {
  const res = await fetch(`${API}${S}/file?packet=${packet}&v=${v}&parsed=1`);
  if (!res.ok) throw new Error('could not read the packet');
  return res.arrayBuffer();
}


// The ledger, as the Worker hands it over: its etag on the first line,
// its JSON after (worker.js getLedger — the Worker never parses it).
// One that is stored but can't be read here is never taken for an empty
// one (it comes back as `false`): the next match would overwrite it and
// hand its question ids out again.
async function loadLedger() {
  const text = await (await pub(S + '/ledger', { cache: 'no-cache' })).text();
  const nl = text.indexOf('\n');
  const etag = nl > 0 ? text.slice(0, nl) : null;
  if (!etag) return { etag: null, ledger: null };
  let ledger = false;
  try { ledger = JSON.parse(text.slice(nl + 1)) ?? false; } catch (e) { /* not a ledger */ }
  return { etag, ledger };
}

// the ledger a match or a reassignment extends: one it can't use refuses
async function fetchLedger() {
  const got = await loadLedger();
  checkLedger(got.ledger);
  return got;
}

// One version's entry in the set's category map, fetched afresh (an upload
// has just written it); setCats follows. null when there is none.
async function catsFor(packet, v) {
  try {
    setCats = await pub(S + '/cats', { cache: 'no-cache' });
    return (((setCats || {}).packets || {})[packet] || {})[v] || null;
  } catch (e) { return null; }
}

// Record one version's question map with the ledger it was matched into
// (same shape back: one line of JSON, then the ledger).
function putQmap(packet, v, q, ledger, etag) {
  return pub(S + '/qmap', { method: 'POST',
    body: JSON.stringify({ packet, v, q, etag }) + '\n' + JSON.stringify(ledger) });
}

// Match one stored version into the set's ledger and record its question
// map. The ledger write is conditional: if another editor matched in
// between, refetch and match again against what they left.
async function matchVersion(packet, v, questions, current) {
  for (let attempt = 0; ; attempt++) {
    const { etag, ledger } = await fetchLedger();
    const m = matchPacket(ledger, packet, questions, current);
    try {
      // kept: the sites the Worker left on an older version, having heard one of these questions
      const out = await putQmap(packet, v, m.q, m.ledger, etag);
      return { ...m, kept: (out && out.kept) || [] };
    } catch (e) {
      if (attempt >= 3 || !/ledger moved|concurrent/.test(e.message)) throw e;
    }
  }
}

// Questions this upload moved in from another packet whose current version
// still holds them (half of a swap), named as editors know them:
// "Warning: Mitochondria (Science) is in packet 7"
function stillHeld(m, packet, questions) {
  const by = new Map();
  for (const r of m.report || []) {
    if (!r.from || r.from[0] === packet) continue;
    const cur = detail.packets.find((p) => p.packet === r.from[0] && !p.retired);
    const q = cur && ((((setCats || {}).packets || {})[cur.packet] || {})[cur.version] || {}).q;
    if (!q || !(q[r.kind] || []).some((e) => e && e[0] === r.id)) continue;
    if (!by.has(cur.packet)) by.set(cur.packet, []);
    by.get(cur.packet).push(questionName((questions[r.kind] || [])[r.pos - 1]));
  }
  return [...by].map(([p, names]) => `Warning: ${names.join(', ')} ${names.length === 1 ? 'is' : 'are'} in packet ${p}`);
}

// What a version's questions are relative to the one before it, read off
// the two question maps (the ledger is not needed for this).
function versionNote(p) {
  const q = (((setCats || {}).packets || {})[p.packet] || {})[p.version];
  if (!q || !q.q) return null;
  const n = (q.q.t || []).length + (q.q.b || []).length;
  const before = (((setCats || {}).packets || {})[p.packet] || {})[p.version - 1];
  if (!before || !before.q) return n + ' questions';
  const was = new Map();
  for (const kind of ['t', 'b']) (before.q[kind] || []).forEach((e) => { if (e) was.set(kind + e[0], e[1]); });
  let reworded = 0;
  let added = 0;
  for (const kind of ['t', 'b']) {
    for (const e of q.q[kind] || []) {
      if (!e) continue;
      if (!was.has(kind + e[0])) added++;
      else if (was.get(kind + e[0]) !== e[1]) reworded++;
      was.delete(kind + e[0]);
    }
  }
  const parts = [n + ' questions'];
  if (reworded) parts.push(reworded + ' reworded');
  if (added) parts.push(added + ' not in v' + (p.version - 1));
  if (was.size) parts.push(was.size + ' of v' + (p.version - 1) + ' gone');
  return parts.join(', ');
}

function renderPackets() {
  const settings = settingsOf(detail.set);
  const current = detail.packets.filter((p) => !p.retired);
  const live = detail.mirrors.filter((m) => m.tournament && Date.now() < m.tournament.final).length;
  renderPacketsUi($('setbody'), {
    staged,
    slotLabel: 'Packets',
    slotName: 'Packet',
    // a staged file named for a packet past the last slot makes room for it (a new set has one)
    slots: Math.max(Number(settings.rounds) || 1, ...current.map((p) => p.packet), ...staged.map((x) => Math.min(99, x.guess || 0))),
    // a packet whose questions could not be read (warnings -1), or that
    // the parse check flagged, is red, and says so beside its name
    rounds: current.map((p) => ({
      number: p.packet,
      name: p.name,
      href: `${API}${S}/file?packet=${p.packet}&v=${p.version}`,
      warn: p.warnings === -1 || p.warnings > 0,
      note: p.warnings === -1 ? '<span class="bad">Could not be parsed</span>'
        : p.warnings > 0 ? `<button class="linkbtn bad" data-warnings="${p.packet}:${p.version}">${p.warnings} parse warning${p.warnings === 1 ? '' : 's'}</button>` : '',
    })),
    // Remove last never drops a slot that holds a packet
    minSlots: Math.max(1, ...current.map((p) => p.packet)),
    setSlots: (n) => saveSettings({ ...settingsOf(detail.set), rounds: n }),
    uploadPacket: async (st, packet) => {
      // a packet that cannot be read is still uploaded, but it is said up
      // front that it will stand alone; a .docx is read from the parse the
      // upload kept, so YAPP sees it once
      const out = await pub(`${S}/packet?packet=${packet}&name=${encodeURIComponent(st.name)}`,
        { method: 'POST', body: stagedBlob(st) });
      let parsed = null;
      try {
        parsed = /\.docx$/i.test(st.name)
          ? await parsePacket(await fetchPacketBytes(packet, out.version), st.name)
          : await parsePacket(st.data, st.name);
      } catch (e) { /* reported below */ }
      if (!parsed) {
        try { await pub(`${S}/packet/status`, { method: 'POST', json: { packet, v: out.version, warnings: -1 } }); }
        catch (e) { /* display state only */ }
        say(`Packet ${packet} could not be parsed`, true);
        return true;
      }
      // the parse check's warnings show beside the packet; matching it
      // against the rest of the set lets buzzpoints follow its questions
      const review = checkPacket(parsed);
      try { await pub(`${S}/packet/status`, { method: 'POST', json: { packet, v: out.version, warnings: review.count } }); }
      catch (e) { /* display state only */ }
      try {
        const questions = packetQuestions(parsed, await catsFor(packet, out.version));
        const m = await matchVersion(packet, out.version, questions, true);
        const more = stillHeld(m, packet, questions);
        say((review.count ? `Packet ${packet} uploaded with ${review.count} parse warning${review.count === 1 ? '' : 's'}`
          : `Packet ${packet} uploaded`) + (more.length ? '. ' + more.join('. ') : ''), review.count > 0 || more.length > 0);
      } catch (e) {
        say(`Packet ${packet} uploaded; matching failed (${e.message})`, true);
      }
      return true;
    },
    uploadTb: async (name, data) => {
      try {
        const out = await pub(`${S}/tiebreakers?name=${encodeURIComponent(name)}`,
          { method: 'POST', body: new Blob([data], { type: 'application/json' }) });
        say(tbSplitNote(name, out.added));
        return true;
      } catch (e) { say(e.message, true); return false; }
    },
    clearTb: () => pub(S + '/tiebreakers', { method: 'DELETE' }),
    removeTb: (id) => pub(S + '/tiebreakers?id=' + encodeURIComponent(id), { method: 'DELETE' }),
    pool: tbPool,
    showUses: false,
    packetsNote: '',
    // taking a packet out of the set altogether (one on the wrong slot, or
    // emptied by a repacketizing), under the packets
    afterPackets: `<div id="pkwarnings" class="pkwarnings" hidden></div><div id="pkchanges"></div>` + (current.length ? `
      <div class="row" style="margin-top:8px">
        <label class="muted">Remove packet
          <select id="rmround">${current.map((p) => `<option>${p.packet}</option>`).join('')}</select>
        </label>
        <button id="rmbtn" class="small">Remove from set</button>
      </div>` : ''),
    tbTitle: 'Extras',
    tbNote: '',
    say, rerender: render, refresh: showDetail,
  });
  const box = $('setbody');
  fillChanges();
  // a packet's parse warnings, listed under the packets on demand
  box.querySelectorAll('[data-warnings]').forEach((b) => {
    b.onclick = async () => {
      const [packet, v] = b.dataset.warnings.split(':').map(Number);
      const out = $('pkwarnings');
      out.hidden = false;
      out.textContent = 'Reading the packet…';
      try {
        const r = checkPacket(await parsePacket(await fetchPacketBytes(packet, v), 'packet ' + packet));
        const lines = [...r.warnings.map((w) => ['', w]),
          ...r.tossups.flatMap((q) => q.warnings.map((w) => ['T' + q.n, w])),
          ...r.bonuses.flatMap((q) => q.warnings.map((w) => ['B' + q.n, w]))];
        out.innerHTML = `<h3>Packet ${packet} parse warnings</h3><ul>${lines.map(([at, w]) =>
          `<li>${at ? `<b>${at}</b> ` : ''}${esc(w)}</li>`).join('')}</ul>`;
      } catch (e) { out.textContent = e.message; }
    };
  });
  if ($('rmbtn')) {
    $('rmbtn').onclick = async () => {
      const packet = Number($('rmround').value);
      if (!confirm(`Remove packet ${packet} from the set?`)) return;
      try {
        await pub(`${S}/packet?packet=${packet}`, { method: 'DELETE' });
        say('Packet ' + packet + ' removed');
        showDetail();
      } catch (e) { say(e.message, true); }
    };
  }
}

/* ---------- Changes: what each packet's last upload changed ----------
   The whole set as a grid (packets across, question numbers down), each
   spot marked by what the packet's newest version did to it against the
   version before (setchanges.js); a packet picked lists its questions by
   answer and category. A new question with the answer of one that left
   the set asks whether it is that one. */
const CH = { same: '', first: '', reworded: 'chg', moved: 'mov', new: 'new' };
const chText = (x) => (x.status === 'reworded' ? 'reworded'
  : x.status === 'moved' ? (x.from[0] === x.p ? `moved from ${x.kind === 't' ? 'tossup' : 'bonus'} ${x.from[1]}` : `moved from packet ${x.from[0]}`)
    : x.status === 'new' ? (x.maybe ? 'new · maybe ' + x.maybe.label : 'new') : '');
function fillChanges() {
  const box = $('pkchanges');
  if (!box || !changesLedger) return;
  // the set's versions: v1, then one per upload; the grid shows one, marked with what that upload changed
  const versions = setVersions(detail.packets);
  if (versions.length < 2) { box.innerHTML = ''; return; }
  const ver = versions.find((x) => x.n === changesVer) || versions[versions.length - 1];
  const c = setChanges(rowsAsOf(detail.packets, ver.at), setCats, changesLedger);
  // versions whose questions were never matched have nothing to show
  if (!c.packets.length) { box.innerHTML = ''; return; }
  for (const r of c.packets) {
    for (const kind of ['t', 'b']) for (const x of r[kind]) {
      x.p = r.p; x.kind = kind;
      // only the packet this version uploaded is marked (v1: none)
      if (ver.n === 1 || !ver.packets.includes(r.p)) { x.status = 'same'; delete x.maybe; }
    }
  }
  if (ver.n > 1 && (changesPick === null || !c.packets.some((r) => r.p === changesPick))) changesPick = ver.packets[0];
  if (!c.packets.some((r) => r.p === changesPick)) changesPick = c.packets[0] && c.packets[0].p;
  changesVer = ver.n;
  const grid = (kind) => {
    const n = Math.max(0, ...c.packets.map((r) => r[kind].length));
    return `<table class="chgrid"><tr><th></th>${c.packets.map((r) => `<th class="p${r.p === changesPick ? ' on' : ''}" data-chp="${r.p}" title="Packet ${r.p}">P${r.p}</th>`).join('')}</tr>
      ${Array.from({ length: n }, (_, i) => `<tr><th class="q">${kind === 't' ? 'T' : 'B'}${i + 1}</th>${c.packets.map((r) => {
        const x = r[kind][i];
        if (!x) return '<td class="none"></td>';
        return `<td class="${CH[x.status] ? 'c-' + CH[x.status] : ''}" data-chp="${r.p}" title="${esc(`Packet ${r.p} · ${kind === 't' ? 'tossup' : 'bonus'} ${i + 1}: ${x.label}${chText(x) ? ' · ' + chText(x) : ''}`)}"></td>`;
      }).join('')}</tr>`).join('')}</table>`;
  };
  const pick = c.packets.find((r) => r.p === changesPick);
  // only what changed: the grid shows the rest
  const rows = ['t', 'b'].flatMap((kind) => pick[kind].filter((x) => CH[x.status]).map((x) => `<tr class="r-${CH[x.status]}">
    <td class="n">${kind === 't' ? 'T' : 'B'}${x.pos}</td><td>${esc(x.label)}</td>
    <td class="s">${esc(chText(x))}${x.maybe ? ` <button class="small" data-same="${pick.p}:${pick.v}:${kind}:${x.pos}:${x.maybe.id}">Same question</button>` : ''}</td></tr>`));
  const left = ver.n > 1 && ver.packets.includes(pick.p) ? c.left.filter((x) => x.from[0] === pick.p) : [];
  // what waits on the editor anywhere in the set now: a new question that may be one that left
  const now = setChanges(detail.packets, setCats, changesLedger);
  const toCheck = now.packets.flatMap((r) => ['t', 'b'].flatMap((kind) => r[kind].filter((x) => x.maybe).map((x) => ({ p: r.p, kind, pos: x.pos }))));
  const verLabel = (x) => (x.n === 1 ? 'v1' : `v${x.n} · P${x.packets[0]}`);
  box.innerHTML = `<h2>Changes</h2>
    <div class="chvers"><span class="muted">Set version</span> ${versions.map((x) => `<button class="small${x === ver ? ' on' : ''}" data-chv="${x.n}" title="${esc(new Date(x.at).toLocaleString())}">${verLabel(x)}</button>`).join('')}</div>
    ${toCheck.length ? `<div class="chcheck"><b>To check:</b> ${toCheck.map((x) => `<button class="small" data-chgo="${x.p}">P${x.p} ${x.kind === 't' ? 'T' : 'B'}${x.pos}</button>`).join(' ')}</div>` : ''}
    <div class="chlegend muted"><span><i class="sw"></i>unchanged</span><span><i class="sw c-chg"></i>reworded</span><span><i class="sw c-mov"></i>moved</span><span><i class="sw c-new"></i>new to the set</span></div>
    <div class="chgrids"><div><div class="muted">Tossups</div>${grid('t')}</div><div><div class="muted">Bonuses</div>${grid('b')}</div></div>
    <h3>Packet ${pick.p}${pick.prev ? ` <span class="muted">v${pick.v} against v${pick.prev}</span>` : ''}</h3>
    ${left.length ? `<div class="muted">Left the set: ${left.map((x) => esc(x.label)).join(', ')}</div>` : ''}
    ${rows.length ? `<table class="chlist">${rows.join('')}</table>` : '<div class="muted">No changes</div>'}`;
  box.querySelectorAll('[data-chp]').forEach((el) => { el.onclick = () => { changesPick = Number(el.dataset.chp); fillChanges(); }; });
  box.querySelectorAll('[data-chv]').forEach((el) => { el.onclick = () => { changesVer = Number(el.dataset.chv); changesPick = null; fillChanges(); }; });
  // a To check item: the version that last changed its packet, with that packet listed
  box.querySelectorAll('[data-chgo]').forEach((el) => {
    el.onclick = () => {
      const p = Number(el.dataset.chgo);
      const v = [...versions].reverse().find((x) => x.n > 1 && x.packets.includes(p));
      changesVer = v ? v.n : null;
      changesPick = p;
      fillChanges();
    };
  });
  box.querySelectorAll('[data-same]').forEach((b) => {
    b.onclick = async () => {
      const [packet, v, kind, pos, target] = b.dataset.same.split(':');
      try {
        // the question at that spot IS the one that left: the same edit the old override made
        const parsed = await parsePacket(await fetchPacketBytes(Number(packet), Number(v)), 'packet ' + packet);
        const questions = packetQuestions(parsed, await catsFor(Number(packet), Number(v)));
        for (let attempt = 0; ; attempt++) {
          const { etag, ledger: fresh } = await fetchLedger();
          const q = ((((setCats || {}).packets || {})[packet] || {})[v] || {}).q || null;
          const a = assignQuestion(fresh, Number(packet), questions, q, kind, Number(pos), Number(target), true);
          try { await putQmap(Number(packet), Number(v), a.q, a.ledger, etag); break; }
          catch (e) { if (attempt >= 3 || !/ledger moved|concurrent/.test(e.message)) throw e; }
        }
        say(`${questionName(questions[kind][Number(pos) - 1])} linked`);
        await showDetail();
      } catch (e) { say(e.message, true); }
    };
  });
}

/* ---------- Sites ---------- */

const dayLabel = (ymd) => (ymd ? new Date(ymd + 'T12:00:00').toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '');

function siteStatus(m) {
  if (m.tournament) {
    const t = m.tournament;
    // running until its last room link dies, not just its admin link:
    // that is how long games can still arrive and a packet fix still lands
    const open = Date.now() < t.final;
    const word = !open ? 'Finished' : t.started ? 'Running' : 'Setting up';
    return `<span class="${open && t.started ? 'ok' : ''}">${word}</span>
      <span class="muted">&middot; ${t.started ? `round ${t.current_round} &middot; ` : ''}${t.games} game${t.games === 1 ? '' : 's'}</span>`;
  }
  return '<span class="muted">Invite not used</span>';
}

const hasGameFiles = (m) => m.tournament && m.files && m.tournament.games;

// One site's game files into `entries`, under `prefix`: the match .qbj
// and, for games read in qb-td's reader, the MODAQ game file beside it —
// the same two files per game the site's own director can download.
// Answers how many could not be read.
async function collectSiteFiles(m, prefix, entries) {
  const tid = m.tournament.id;
  const { files } = await pub(`${S}/files?m=${tid}`);
  const seen = new Set();
  const add = (round, filename, data) => {
    const name = `${prefix}round-${round}/${filename}`;
    if (seen.has(name)) return; // newest first: a re-exported game keeps its latest upload
    seen.add(name);
    entries.push({ name, data });
  };
  let failed = 0;
  for (const f of [...files].reverse()) {
    if (f.error || f.kind === 'other') continue;
    try {
      // MODAQ's own files, under the site's current names (worker.js
      // storedFileResponse), as its director downloads them
      const text = async (part) => {
        const got = await pub(`${S}/gamefile?m=${tid}&id=${f.id}${part ? '&part=' + part : ''}`);
        return got instanceof Response ? got.text() : JSON.stringify(got, null, 2);
      };
      if (f.kind === 'combined') {
        add(f.round, f.filename.replace(/\.qbtd\.json$/i, '.qbj'), await text('qbj'));
        add(f.round, f.filename.replace(/\.qbtd\.json$/i, '_Game.json'), await text('game'));
      } else add(f.round, f.filename, await text(f.kind === 'qbj' || f.kind === 'game' ? f.kind : null));
    } catch (e) { failed++; }
  }
  return failed;
}

// One site's files, or (m null) every site's, a folder each
async function downloadGameFiles(m) {
  const entries = [];
  let failed = 0;
  const sites = m ? [m] : detail.mirrors.filter(hasGameFiles);
  const folder = (x) => (x.name || x.tournament.slug).replace(/[\\/:*?"<>|]+/g, '-').trim() + '/';
  for (const x of sites) failed += await collectSiteFiles(x, m ? '' : folder(x), entries);
  if (!entries.length) { say('No game files yet', true); return; }
  download((m ? m.tournament.slug : detail.set.slug) + '-games.zip', makeZip(entries), 'application/zip');
  say(entries.length + ' files' + (failed ? ` (${failed} could not be read)` : ''));
}

function wireDownloads(box) {
  box.querySelectorAll('[data-files]').forEach((b) => {
    b.onclick = async () => {
      b.disabled = true;
      try {
        say('Collecting game files…');
        const id = b.dataset.files;
        await downloadGameFiles(id === 'all' ? null : detail.mirrors.find((m) => m.id === Number(id)));
      } catch (e) { say(e.message, true); }
      b.disabled = false;
    };
  });
}

function renderSites() {
  const any = detail.mirrors.some(hasGameFiles);
  $('setbody').innerHTML = `
    <div class="row" style="margin-bottom:14px">
      <input id="msite" placeholder="Site" size="18" autocomplete="off">
      <input id="mdate" type="date" title="Date">
      <button id="madd" class="primary">Create invite</button>
      <span class="spacer" style="flex:1"></span>
      ${any ? '<button data-files="all">Download all game files</button>' : ''}
    </div>
    ${detail.mirrors.length ? `<div class="tablewrap"><table class="sitestable">
      <tr><th class="name">Site</th><th>Date</th><th class="name">Tournament</th><th class="name">Status</th><th></th></tr>
      ${detail.mirrors.map((m) => `<tr class="${m.hidden ? 'muted' : ''}">
        <td class="name"><b>${esc(m.name)}</b></td>
        <td>${esc(dayLabel(m.event_date))}</td>
        <td class="name">${m.tournament
          ? (m.tournament.published ? `<a href="${esc(mirrorPageLink(m.tournament.slug))}" target="_blank">${esc(m.tournament.name)}</a>` : esc(m.tournament.name))
          : `<span class="muted">${esc(m.host && m.name === m.host ? `${detail.set.name} @ ${m.host}` : m.name)}</span>`}</td>
        <td class="name">${siteStatus(m)}${m.hidden ? ' <span class="muted">&middot; hidden from stats</span>' : ''}</td>
        <td style="text-align:right">${m.tournament
          ? `${hasGameFiles(m) ? `<button class="small" data-files="${m.id}">Game files</button> ` : ''}${
              m.hidden ? `<button class="small" data-show="${m.id}">Show in stats</button> ` : ''}
             <button class="small" data-del="${m.id}">Remove</button>`
          : `<button class="small" data-copy="${esc(m.invite || '')}">Copy invite</button>
             <button class="small" data-renew="${m.id}">New link</button>
             <button class="small" data-del="${m.id}">Delete</button>`}</td>
      </tr>`).join('')}
    </table></div>` : ''}`;

  $('madd').onclick = async () => {
    const site = $('msite').value.trim();
    if (!site) { say('Enter a site', true); return; }
    try {
      const out = await pub(S + '/mirrors', { method: 'POST', json: {
        name: site, host: site, event_date: $('mdate').value,
      } });
      await copy(inviteLink(out.invite), 'invite link for ' + out.name).catch(() => say('Invite created'));
      showDetail();
    } catch (e) { say(e.message, true); }
  };
  const box = $('setbody');
  wireDownloads(box);
  const byId = (id) => detail.mirrors.find((m) => m.id === Number(id));
  box.querySelectorAll('[data-copy]').forEach((b) => {
    b.onclick = () => copy(inviteLink(b.dataset.copy), 'invite link');
  });
  box.querySelectorAll('[data-renew]').forEach((b) => {
    b.onclick = async () => {
      const m = byId(b.dataset.renew);
      if (!confirm(`Make a new invite link for ${m.name}? The current link will stop working.`)) return;
      try {
        const out = await pub(`${S}/mirrors/${m.id}/renew`, { method: 'POST' });
        await copy(inviteLink(out.invite), 'invite link for ' + out.name).catch(() => say('Invite created'));
        showDetail();
      } catch (e) { say(e.message, true); }
    };
  });
  box.querySelectorAll('[data-del]').forEach((b) => {
    b.onclick = async () => {
      const m = byId(b.dataset.del);
      if (!confirm(m.tournament
        ? `Remove ${m.name} from the set? ${m.tournament.name} keeps running, but its games will no longer count in the set's stats or archive.`
        : `Delete the invite for ${m.name}?`)) return;
      try {
        await pub(`${S}/mirrors/${m.id}`, { method: 'DELETE' });
        say(m.tournament ? m.name + ' removed' : m.name + ' deleted');
        showDetail();
      } catch (e) { say(e.message, true); }
    };
  });
  box.querySelectorAll('[data-show]').forEach((b) => {
    b.onclick = async () => {
      try {
        await pub(`${S}/mirrors/${b.dataset.show}`, { method: 'POST', json: { hidden: false } });
        showDetail();
      } catch (e) { say(e.message, true); }
    };
  });
}

/* ---------- Stats ---------- */

// The editor's source for setview.js: the /s routes, which serve the same
// bodies as /pubset whether or not the set is public, and the packet
// route itself for buzzpoint text — no password, the link is the key.
const statsSource = {
  gated: false,
  state: () => pub(S + '/state', { cache: 'no-cache' }),
  rounds: (mirrorId, q) => pub(`${S}/rounds?m=${mirrorId}&n=${q}`),
  cats: () => pub(S + '/cats', { cache: 'no-cache' }),
  packet: async (packet, v) => readPacket(await pub(`${S}/file?packet=${packet}&v=${v}&parsed=1`), 'packet ' + packet),
  mirrorLink: (m) => (m.page ? mirrorPageLink(m.slug) : ''),
};

function renderStats() {
  const any = detail.mirrors.some(hasGameFiles);
  $('setbody').innerHTML = `
    <div class="row" style="margin:0 0 10px">
      <span class="spacer" style="flex:1"></span>
      ${any ? '<button data-files="all">Download all game files</button>' : ''}
      <button id="statsrefresh">Refresh</button>
    </div>`;
  wireDownloads($('setbody'));
  // render() rebuilt the container, so the view is mounted afresh into it
  statsView = mountSetView($('setstats'), statsSource);
  $('statsrefresh').onclick = () => statsView.refresh();
}

/* ---------- Settings ---------- */

// what the sites' TDs may not change (worker.js setLocks), in the TD
// hub's order: category stats, then the two behind the TD's password
const LOCK_OPEN = [['catStats', 'Category stats']];
const LOCK_PW = [['buzz', 'Buzzpoints'], ['sheets', 'Detailed scoresheets']];
const LOCK_ROWS = [...LOCK_OPEN, ...LOCK_PW];
function locksOf(settings) {
  const l = { ...(settings.locks || {}) };
  if (settings.lockMirrorBuzz && !l.buzz) l.buzz = 'off';
  delete l.statsOpen;
  return l;
}
// the same words the TD hub warns with before its own No password
const CLEAR_WARNING = 'Anyone with the player link will see buzzpoints and detailed scoresheets, and buzzpoints show the '
  + 'questions of finished rounds. Please only choose this once the question set is clear.';
let showExample = false;

function renderSettings() {
  const s = detail.set;
  const settings = settingsOf(s);
  // what a change builds on: the settings as last saved, not as drawn
  const current = () => settingsOf(detail.set);
  const locks = locksOf(settings);
  const cleared = settings.clear === true;
  const row = ([k, label]) => `<tr><td>${label}${k === 'sheets'
    ? ` <button class="infobtn" id="sheetsinfo" aria-expanded="${showExample}" title="What is a detailed scoresheet?">i</button>` : ''}</td>
    <td><div class="seg" role="group" aria-label="${label}">
      ${[['', 'TD picks'], ['on', 'On'], ['off', 'Off']].map(([v, l]) =>
        `<button data-lock="${k}" data-v="${v}" class="${(locks[k] || '') === v ? 'on' : ''}" aria-pressed="${(locks[k] || '') === v}">${l}</button>`).join('')}
    </div></td></tr>`;
  const box = $('setbody');
  box.innerHTML = `
    <h2>Tournament settings</h2>
    <table class="locktable">${LOCK_OPEN.map(row).join('')}</table>
    <h3 class="lockgroup">Password-protected stats</h3>
    <table class="locktable">${LOCK_PW.map(row).join('')}</table>
    <div id="sheetsex" class="sheetex" ${showExample ? '' : 'hidden'}>
      <p>A detailed scoresheet lists the tossups of a game in order. It shows who buzzed and for how many points, which
        bonus parts each team got, the category, and the score after each tossup. A hatched column means that
        player was out of the game. Here is a short example.</p>
      ${showExample ? exampleSheetHtml() : ''}
    </div>

    <table class="locktable" style="margin-top:18px"><tr><td>Set is clear</td><td>
      <div class="seg" role="group" aria-label="Set is clear">
        <button data-clear="0" class="${cleared ? '' : 'on'}" aria-pressed="${!cleared}">No</button>
        <button data-clear="1" class="${cleared ? 'on' : ''}" aria-pressed="${cleared}">Yes</button>
      </div>${cleared ? ' <span class="warntext">Passwords are off on all sites.</span>' : ''}</td></tr></table>

    <h2>MODAQ settings</h2>
    ${formatHtml(settings, fmtOpen, { unset: 'TD picks' })}

    ${s.published ? `<h2>Public set page</h2>
    <div class="row">
      <label class="row"><input type="checkbox" id="pub" checked> Public page</label>
      <a class="mono" href="${esc(setPageLink(s.slug))}" target="_blank">${esc(setPageLink(s.slug))}</a>
    </div>` : ''}

    <h2>Set link</h2>
    <div class="row">
      <span class="muted">Open until ${esc(shortDate(s.closes))}</span>
      <button id="rotate" class="small">New set link</button>
    </div>`;

  wireFormat(box, {
    settings: current, save: saveSettings, say, refresh: showDetail,
    onToggle: (open) => { fmtOpen = open; },
  });
  box.querySelectorAll('[data-lock]').forEach((b) => {
    b.onclick = async () => {
      const k = b.dataset.lock;
      const v = b.dataset.v;
      const next = { ...current() };
      const l = locksOf(next);
      if (v) l[k] = v; else delete l[k];
      delete next.lockMirrorBuzz;
      if (Object.keys(l).length) next.locks = l; else delete next.locks;
      try {
        await saveSettings(next);
        const label = LOCK_ROWS.find((r) => r[0] === k)[1];
        say(`${label}: ${v === 'on' ? 'On' : v === 'off' ? 'Off' : 'TD picks'}`);
        render();
      } catch (e) { say(e.message, true); }
    };
  });
  $('sheetsinfo').onclick = () => { showExample = !showExample; renderSettings(); };
  const setClear = async (on) => {
    const next = { ...current() };
    if (on) next.clear = true; else delete next.clear;
    try {
      await saveSettings(next);
      say(on ? 'Set is clear: passwords are off on all sites' : 'Set is not clear: passwords are back on');
      render();
    } catch (e) { say(e.message, true); }
  };
  // Yes asks first, with the TD hub's warning; No goes straight back
  box.querySelectorAll('[data-clear]').forEach((b) => {
    b.onclick = () => {
      const on = b.dataset.clear === '1';
      if (on === cleared) return;
      if (on && !confirm('Mark the set as clear on all sites?\n\n' + CLEAR_WARNING)) return;
      setClear(on);
    };
  });
  if ($('pub')) {
    $('pub').onchange = async () => {
      try {
        await pub(S, { method: 'POST', json: { published: $('pub').checked } });
        say($('pub').checked ? 'Set page is public' : 'Set page is private');
        showDetail();
      } catch (e) { say(e.message, true); }
    };
  }
  $('rotate').onclick = async () => {
    if (!confirm('Make a new set link? The current one stops working for everyone who has it. '
      + 'Invites and running mirrors are not affected.')) return;
    try {
      const out = await pub(S + '/rotate', { method: 'POST' });
      saveLink({ secret: out.admin_secret, slug: s.slug, name: s.name, closes: s.closes });
      showLinkModal(setAdminLink(out.admin_secret), s.closes, () => {
        location.href = setAdminLink(out.admin_secret);
      });
    } catch (e) { say(e.message, true); }
  };
}

/* ---------- boot ---------- */

if (setSecret) showDetail();
else showList();
