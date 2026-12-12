// hubpeek.js — the Live Hub looks in on a room's game while it is read:
// pressing a live room's line opens its running scoresheet (by player, as
// the buzzer's Scoresheet shows it), who has the game open (the shared
// game's made-up names, share.js), and Follow in MODAQ, which opens the
// game itself in watch mode (read_main.js ?watch=1).
//
// TRIAL ?peek=inline (under the room's line, the default) | popup. A line
// in a column too narrow for the sheet (the pools' side-by-side groups)
// opens it in the popup either way.
//
// Everything here comes from the hub's live socket (live_client watchLive,
// role 'td'): each room's score with its sheet and game id, and the games
// edited in each room (LiveRoom g.live). Names are sealed with the game's
// key, which the hub can make: it has every room's link.
import { liveSheet, liveDetail } from '../engine/scoresheet.js';
import { sheetHtml } from './sheetview.js';
import { esc } from './api.js';
import { ICON, named } from './icons.js';
import { shareKey, unsealDevice, colorsFor, browserTag } from './share.js';
import { deviceId } from './buzzer_client.js';

const LOOK = new URLSearchParams(location.search).get('peek') === 'popup' ? 'popup' : 'inline';
const INLINE_MIN = 600; // px: a line narrower than this (a pool's column) opens the popup
const opened = { room: null };
const names = new Map(); // sealed name -> name ('' while it opens)
const mine = new Map();  // game id -> this browser's tag on it

/** ctx: { rooms(): [{id, room_name, secret}], scores(): Map room -> score,
    games(): Map room -> [{g, eds, who}], readLink(secret): url, round(): n } */
export function makePeek(ctx) {
  // the room's game being read: its live score (with its game id), else
  // the one game edited there
  const gameOf = (room) => {
    const s = ctx.scores().get(room) || null;
    const list = ctx.games().get(room) || [];
    const g = (s && s.g) || (list.length === 1 ? list[0].g : null);
    return { s, g, entry: list.find((x) => x.g === g) || null };
  };
  const live = (room) => { const { s, entry } = gameOf(room); return !!((s && s.sh && s.sh.length) || (entry && entry.eds)); };

  async function whoNames(room, g, entry) {
    const r = ctx.rooms().find((x) => x.id === room);
    if (!r || !entry) return [];
    const key = await shareKey(r.secret, g);
    if (!mine.has(g)) mine.set(g, await browserTag(deviceId(), g).catch(() => ''));
    const out = [];
    for (const w of entry.who || []) {
      if (w.v && w.v === mine.get(g)) { out.push('You'); continue; }
      if (!w.d) continue;
      if (!names.has(w.d)) names.set(w.d, (await unsealDevice(key, w.d)) || '');
      if (names.get(w.d)) out.push(names.get(w.d));
    }
    return out;
  }

  const sheetOf = (s) => {
    if (!s || !Array.isArray(s.sh) || !s.sh.length) return '<div class="muted">No questions yet.</div>';
    const of = s.of || 20;
    const detail = s.pl ? liveDetail(s.sh, s.pl, [s.a, s.b], of) : null;
    return `<div class="livesheet bzss${detail ? ' byplayer' : ''}">${sheetHtml(detail || liveSheet(s.sh, [s.a, s.b], of), of, { bonusHead: 'Bonuses' })}</div>`;
  };

  async function bodyHtml(room) {
    const { s, g, entry } = gameOf(room);
    const who = g ? await whoNames(room, g, entry) : [];
    const colours = colorsFor(who.filter((n) => n !== 'You'));
    const people = who.map((n) => `<span class="person"><span class="livedot c${n === 'You' ? 0 : colours.get(n)}" aria-hidden="true"></span>${esc(n)}</span>`).join('');
    return `${sheetOf(s)}
      <div class="peekfoot">${people ? `<span class="peekwho">${people}</span>` : ''}
        ${g ? `<button class="primary" data-peekopen="${room}">Follow in MODAQ</button>` : ''}</div>`;
  }

  function openGame(room) {
    const r = ctx.rooms().find((x) => x.id === room);
    const { g } = gameOf(room);
    if (!r || !g) return;
    // a hub pointed at other backends (local testing) sends the reader there too
    const here = new URLSearchParams(location.search);
    const extra = ['server', 'buzzerws'].filter((k) => here.get(k)).map((k) => `&${k}=${encodeURIComponent(here.get(k))}`).join('');
    window.open(ctx.readLink(r.secret) + '&g=' + encodeURIComponent(g) + '&watch=1' + extra, '_blank');
  }

  let drawing = 0;
  async function draw() {
    // the lines a room's game can be opened from
    for (const row of document.querySelectorAll('[data-peek]')) {
      const room = Number(row.dataset.peek);
      row.classList.toggle('peekable', live(room));
      row.classList.toggle('peeking', opened.room === room);
    }
    const n = ++drawing;
    const room = opened.room;
    const row = room != null && document.querySelector(`[data-peek="${room}"]`);
    if (room != null && (!row || !live(room))) { close(); return; }
    if (room == null) { removeAll(); return; }
    const html = await bodyHtml(room);
    if (n !== drawing || opened.room !== room) return; // a newer draw won
    const r = ctx.rooms().find((x) => x.id === room);
    if (LOOK === 'inline' && row.getBoundingClientRect().width >= INLINE_MIN) {
      const m = document.getElementById('peekmodal'); if (m) m.remove();
      let panel = document.getElementById('peekpanel');
      if (!panel || panel.previousElementSibling !== row) {
        if (panel) panel.remove();
        panel = document.createElement('div');
        panel.id = 'peekpanel';
        panel.className = 'peekpanel';
        row.after(panel);
      }
      panel.innerHTML = html;
    } else {
      const p = document.getElementById('peekpanel'); if (p) p.remove();
      let back = document.getElementById('peekmodal');
      if (!back) {
        back = document.createElement('div');
        back.id = 'peekmodal';
        back.className = 'modalback peekmodal';
        back.addEventListener('click', (e) => { if (e.target === back || e.target.closest('[data-peekclose]')) close(); });
        document.body.appendChild(back);
      }
      back.innerHTML = `<div class="modal" role="dialog" aria-modal="true" aria-labelledby="peekhead">
        <div class="peekhead"><h2 id="peekhead">${esc(r ? r.room_name : '')}${ctx.round() ? ' · Round ' + ctx.round() : ''}</h2>
          <button class="icon" data-peekclose ${named('Close')}>${ICON.close}</button></div>${html}</div>`;
    }
  }
  function removeAll() {
    const p = document.getElementById('peekpanel'); if (p) p.remove();
    const m = document.getElementById('peekmodal'); if (m) m.remove();
  }
  function close() { opened.room = null; removeAll(); for (const x of document.querySelectorAll('.peeking')) x.classList.remove('peeking'); }

  // a press on a live room's line (not on its own links and buttons)
  document.addEventListener('click', (e) => {
    const open = e.target.closest('[data-peekopen]');
    if (open) { openGame(Number(open.dataset.peekopen)); return; }
    const row = e.target.closest('[data-peek]');
    if (!row || e.target.closest('a, button, input, select, label, details')) return;
    const room = Number(row.dataset.peek);
    if (!live(room)) return;
    opened.room = opened.room === room ? null : room;
    if (opened.room == null) close(); else draw();
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && opened.room != null && document.getElementById('peekmodal')) close(); });
  return { draw };
}
