// buzzer/worker.js — buzzer rooms for qb-td (Cloudflare Worker + one
// Durable Object per tournament room). Built like buzzin.live: buzzers are
// open until someone buzzes, the first buzz locks them, and the reader's
// Clear reopens them for everyone. MODAQ keeps the game; this keeps nothing.
//
// Cost shape (README "Potential: buzzer rooms"): the room stores nothing
// and sets no alarm, so it writes no rows. Who holds the buzz lives in
// memory and on the sockets' attachments, which survive hibernation for
// free. Billing is connections plus inbound frames at 20:1, so lag probes
// go out at most once every three minutes per phone, not on each clear.
//
//   GET /t/:slug/r/:room/ws?token=&name=&team=&dev=
//   (dev: the player's browser, a random id it keeps: see join)
//
// Who may join is the qb-td Worker's call: it checks a player's buzzer
// password (or a moderator's room link) and signs a join token
// (token.js); this Worker only checks the signature, so it keeps no
// database and never calls back. A moderator's token is what allows Clear.
// :room is the room's id in qb-td (its bucket id).
//
// Rooms close with the tournament: each token carries when the links
// close, a room sets one alarm for that moment (a single row written per
// room, not per message) and hangs up on everyone when it rings; after
// that no token opens it.
//
// Frames (JSON text):
//   player -> room : {t:'buzz'}  {t:'pong', n}
//   reader -> room : {t:'clear'}  {t:'allow', id}  let a waiting player in
//                    {t:'deny', id}   send a waiting player away
//                    {t:'remove', name, team}   take a player out of the room (they
//                         can come back: it is for players still in last round's room)
//   any -> Cloudflare : 'hb' (plain text), answered 'hb' without waking the
//                       room: a page that hears nothing back joins again
//   room -> all    : {t:'hello', id, you, players, buzz, list}   on joining
//                         (id: the start of the room's object id, to find
//                         it in Cloudflare's per-room figures)
//                    {t:'players', players}            someone came or went
//                    {t:'pending', name, team}    a buzz arrived: stop reading (sound).
//                         Whose press it was, so a page can tell the teams apart at
//                         once; who has it is still the buzz frame's to say
//                    {t:'buzz', name, team, rtt, list}   who has it (lag-equalized;
//                         rtt: that player's round trip in ms, as in players)
//                         and, as buzzin.live shows, everyone who has buzzed
//                         since the last Clear, in order: the first window's
//                         buzzes by press time, later ones as they arrive.
//                         Each of the list's {name, team, rtt, d}: d, how many ms
//                         after the first buzz it came (lag-equalized, 0 for the
//                         first, and the order behind the first is by d; the first
//                         also carries at, when it was)
//                    {t:'clear'}
//                    {t:'over'}   the tournament's links closed; the room hangs up
//   room -> one    : {t:'elsewhere'}  this player joined again; step aside
//                    {t:'taken'}      the name is in the room from another
//                         browser: this page waits, out of the room, for
//                         the moderator to let it in
//                    {t:'allowed'}    let in: join again (and get in)
//                    {t:'denied'}     sent away by the moderator: pick another name
//                    {t:'removed'}    taken out of the room by the moderator
//   room -> readers: {t:'waiting', list:[{id, name, team}]}  who waits to be let in
//                         (also on a reader's hello)
//                    {t:'rejoin'}     no heartbeat for a while; join again
//                         (the page hangs up, never the room: see retire())
//   room -> player : {t:'ping', n}
//
// Lag equalization is qb-scorekeeper's (rooms/worker.js): the first buzz
// opens a window as long as the slowest phone's round trip (capped), each
// buzz inside it is backdated by half its phone's round trip (capped), and
// the earliest wins. From Klaxon: the lowest round trip seen is the one
// used, so a phone can't earn credit by answering probes slowly now and
// then, and a few ms of slack absorb jitter on the buzz itself.

import { checkToken, signToken, PLAYER_TOKEN_MS, checkLiveToken, liveRoomName } from './token.js';

const CORS = { 'Access-Control-Allow-Origin': '*' };
const MAX_COMP_MS = 100;    // most a buzz is backdated
const SLACK_MS = 0;         // set by the lag variants on the mock (0 or 40)
const MAX_WINDOW_MS = 200;  // longest wait before the winner is named
const PING_EVERY_MS = 180000;
const RTT_SAMPLES = 8;
const MAX_SOCKETS = 60;
const MAX_LIST = 8;         // buzzes kept in order after the first

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    // This machine only, for the mockups (.dev.vars sets DEV_ISSUER, and the
    // address must be local, so a deployed Worker can never hand out tokens):
    // stands in for the qb-td Worker's token routes.
    //   GET /dev/token?slug=&role=player|reader&rooms=1,2&pw=
    if (env.DEV_ISSUER === '1' && ['localhost', '127.0.0.1'].includes(url.hostname) && url.pathname === '/dev/token') {
      const q = url.searchParams;
      const role = q.get('role') === 'reader' ? 'reader' : 'player';
      if (role === 'player' && q.get('pw') !== env.DEV_PASSWORD) return new Response('wrong password', { status: 403, headers: CORS });
      const closes = Number(q.get('closes')) || Date.now() + 72 * 3600 * 1000;
      const token = await signToken(env.BUZZER_SECRET, {
        slug: q.get('slug') || 'demo', role, rooms: (q.get('rooms') || '').split(',').filter(Boolean).map(Number),
        expires: role === 'reader' ? closes : Math.min(closes, Date.now() + PLAYER_TOKEN_MS), closes, region: q.get('region') || undefined,
      });
      return Response.json({ token }, { headers: CORS });
    }
    const lv = url.pathname.match(/^\/t\/([\w-]{1,60})\/live$/);
    if (lv) return liveJoin(request, env, lv[1], url);
    const m = url.pathname.match(/^\/t\/([\w-]{1,60})\/r\/(\d{1,6})\/ws$/);
    if (!m) return new Response('qb-td buzzer', { headers: CORS });
    const who = await checkToken(env.BUZZER_SECRET, url.searchParams.get('token'), { slug: m[1], room: Number(m[2]) });
    if (who.error) return new Response(who.error, { status: who.error === 'not configured' ? 500 : 403, headers: CORS });
    // A room lives where Cloudflare first creates it, for good, and without
    // a hint that is wherever its first visitor's connection happened to
    // enter (measured 11/16: a room that landed in London answered Chicago
    // in 100 ms, one in Chicago in 14). So the room is asked for in the
    // tournament's region: the TD's choice, signed into the token (eastern
    // North America unless they chose another). A hint only counts when a
    // room is first made, so another region is another room ('@weur');
    // 'v2:' made rooms from before the hint start over in the right place.
    const at = who.region === 'enam' ? '' : '@' + who.region;
    const stub = env.ROOMS.get(env.ROOMS.idFromName('v2:' + m[1] + '/' + m[2] + at), { locationHint: who.region });
    // the room trusts these headers: only this Worker can reach it
    const headers = new Headers(request.headers);
    headers.set('x-buzz-role', who.role);
    headers.set('x-buzz-closes', String(who.closes));
    headers.set('x-buzz-room', m[1] + '/' + m[2]);
    return stub.fetch(new Request(request, { headers }));
  },
};

const HANDOVER_MS = 5000; // a player who left: how long their name waits for their own reload
const STALE_MS = 90000; // heartbeats come every 5 s; a background tab may slow to one a minute

// Team and player names as long as qb-td allows them (worker.js MAX_NAME):
// pages find a game's live score, and the reader the buzzing player's row
// in MODAQ's menu, by the exact name, so a shorter cut loses both for a
// long team name ("Thomas Jefferson High School for Science and Technology
// (Alexandria, VA) A" is 79). Attachments that would pass their 2 KB are
// trimmed where they are saved (BuzzRoom.save, LiveRoom's sheet fallback).
const NAME_MAX = 120;
const nameMax = (v) => (typeof v === 'string' ? v.slice(0, NAME_MAX) : '');

export class BuzzRoom {
  constructor(ctx) {
    this.ctx = ctx;
    this.pending = null;     // buzzes inside the open window
    this.buzz = undefined;   // [{name, team}, ...] in order | null; recovered from attachments
    this.closes = undefined; // when the alarm is set for; read back once after a wake
    this.pins = new Map();   // name\nteam -> {dev, until}: the browser a moderator let in
    // Heartbeat: Cloudflare answers a page's 'hb' with 'hb' itself, without
    // waking the room and at no charge. A page that gets no answer knows its
    // connection is dead and joins again.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('hb', 'hb'));
  }

  // The room's own log: rare events only (a replaced or silent connection,
  // an error), by name and count. Never a token, a player or a team.
  log(ev, more = {}) { console.log(JSON.stringify({ ev, room: this.room || null, ...more })); }

  att(ws) { return ws.deserializeAttachment() || {}; }

  // A socket's attachment may hold 2,048 bytes. The held buzz list is the
  // only part that grows (eight long names), so its copy here is cut from
  // the end until it fits; the list in memory, and what players see, is whole.
  // After a sleep the room reads back the longest copy it finds.
  save(ws, a) {
    let bz = a.bz || null;
    for (;;) {
      try { ws.serializeAttachment(bz === a.bz ? a : { ...a, bz }); return; } catch (e) {
        if (!bz || !bz.length) return; // closing, or nothing left to cut
        bz = bz.slice(0, -1);
      }
    }
  }

  held() {
    if (this.buzz === undefined) {
      this.buzz = null;
      for (const ws of this.ctx.getWebSockets()) {
        const a = this.att(ws);
        if (a.bz && (!this.buzz || a.bz.length > this.buzz.length)) this.buzz = a.bz;
      }
    }
    return this.buzz;
  }

  hold(bz) {
    this.buzz = bz;
    for (const ws of this.ctx.getWebSockets()) {
      const a = this.att(ws);
      a.bz = bz;
      this.save(ws, a);
    }
  }

  // who waits to be let in under a name taken from another browser
  waiting(except = null) {
    return this.open('waiting').filter((ws) => ws !== except).map((ws) => {
      const a = this.att(ws);
      return { id: a.id, name: a.name, team: a.team };
    });
  }
  toReaders(obj) { for (const ws of this.open('reader')) this.send(ws, obj); }

  players(except = null) {
    return this.open('player').filter((ws) => ws !== except).map((ws) => {
      const a = this.att(ws);
      return { name: a.name, team: a.team, rtt: a.rtt ?? null };
    });
  }

  // sockets still open: one the room has closed stays in Cloudflare's list
  // until the other end answers, and must not count as a player
  open(tag) { return (tag ? this.ctx.getWebSockets(tag) : this.ctx.getWebSockets()).filter((ws) => ws.readyState === 1 && !this.att(ws).gone); }
  // Take a connection out of the room without hanging up on it. If its
  // page is still there, the frame tells it what to do and the page hangs
  // up itself; if the connection is dead, Cloudflare drops it in its own
  // time.
  retire(ws, why, code) {
    const a = this.att(ws);
    a.gone = 1;
    this.save(ws, a);
    this.send(ws, { t: why });
  }

  send(ws, obj) { try { ws.send(JSON.stringify(obj)); } catch (e) { /* closing */ } }
  // the room: its players and readers (not those waiting to be let in)
  all(obj, except = null) {
    const msg = JSON.stringify(obj);
    for (const ws of [...this.open('player'), ...this.open('reader')]) if (ws !== except) { try { ws.send(msg); } catch (e) { /* closing */ } }
  }

  ping(ws, force = false) {
    const a = this.att(ws);
    const now = Date.now();
    if (!force && now - (a.pingAt || 0) < PING_EVERY_MS) return;
    a.pingN = (a.pingN || 0) + 1;
    a.pingAt = now;
    this.save(ws, a);
    this.send(ws, { t: 'ping', n: a.pingN });
  }

  async fetch(request) {
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 });
    if (this.open().length >= MAX_SOCKETS) return new Response('room full', { status: 503 });
    const q = new URL(request.url).searchParams;
    this.room = request.headers.get('x-buzz-room') || this.room;
    return this.join(request, q);
  }

  async join(request, q) {
    const role = request.headers.get('x-buzz-role') === 'reader' ? 'reader' : 'player';
    await this.closeAt(Number(request.headers.get('x-buzz-closes')));
    const name = nameMax(q.get('name'));
    const team = nameMax(q.get('team'));
    if (role === 'player' && !name) return new Response('name needed', { status: 400 });
    const dev = role === 'player' ? String(q.get('dev') || '').slice(0, 40) : '';
    // The same player again. From the same browser (a reload, another tab)
    // the newer one stays. From another browser, the one in the room stays
    // while it's there: nobody joining under a name knocks its player out.
    // The newcomer waits instead, for the moderator to let it in (a lost
    // phone, a laptop swapped for another, someone who took the name
    // first). One that has gone quiet (a closed laptop, a lost network)
    // gives way, so a player can move to another device. A page from before
    // browsers said who they were (no dev) is the same browser, as always.
    if (role === 'player') {
      const now = Date.now();
      const key = name + '\n' + team;
      const pin = this.pins.get(key);
      if (pin && pin.until < now) this.pins.delete(key);
      const pinned = this.pins.get(key);
      const letIn = Boolean(dev && pinned && pinned.dev === dev);
      // let in for another browser: this one waits until that one is in
      let taken = Boolean(dev && pinned && pinned.dev !== dev);
      for (const ws of this.open('player')) {
        const a = this.att(ws);
        if (a.name !== name || a.team !== team || taken) continue;
        const beat = this.ctx.getWebSocketAutoResponseTimestamp(ws);
        const there = now - (beat ? beat.getTime() : (a.at || now)) < STALE_MS;
        if (!letIn && dev && a.dev && a.dev !== dev && there) { taken = true; continue; }
        this.log('replace', { age: now - (a.at || 0), state: ws.readyState, letIn });
        this.retire(ws, 'elsewhere', 4000);
      }
      if (taken) return this.wait(name, team, dev);
      if (letIn) this.pins.delete(key);
    }
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server, [role]);
    const bz = this.held();
    this.save(server, { role, name, team, dev, bz, at: Date.now(), room: this.room });
    this.send(server, { t: 'hello', id: this.ctx.id.toString().slice(0, 8), you: { role, name, team }, players: this.players(), buzz: bz ? bz[0] : null, list: bz || [],
      ...(role === 'reader' ? { waiting: this.waiting() } : {}) });
    if (role === 'player') {
      this.all({ t: 'players', players: this.players() }, server);
      this.ping(server, true);
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  // One alarm for the moment the tournament's links close. Set when the
  // first socket arrives and moved only if the TD's close time moved, so a
  // room writes a row once, not per message.
  async closeAt(closes) {
    if (!closes) return;
    if (this.closes === undefined) this.closes = (await this.ctx.storage.getAlarm()) ?? null;
    if (this.closes === closes) return;
    this.closes = closes;
    await this.ctx.storage.setAlarm(closes);
  }

  alarm() {
    this.closes = null;
    this.pending = null;
    this.buzz = null;
    // said in a frame as well as the close code: a client that is slow to
    // finish the close handshake still knows not to come back
    this.all({ t: 'over' });
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.close(4001, 'tournament closed'); } catch (e) { /* gone */ }
    }
  }

  resolve() {
    const cands = this.pending || [];
    this.pending = null;
    if (!cands.length) return;
    cands.sort((a, b) => a.adj - b.adj);
    const t0 = cands[0].adj;
    const list = [];
    for (const c of cands) {
      if (list.length < MAX_LIST && !list.some((x) => x.name === c.name && x.team === c.team)) list.push({ name: c.name, team: c.team, rtt: c.rtt, d: Math.round(c.adj - t0) });
    }
    list[0].at = t0;
    this.hold(list);
    this.all({ t: 'buzz', ...list[0], list });
  }

  window() {
    let w = 0;
    for (const ws of this.open('player')) {
      const r = this.att(ws).rtt;
      if (r != null) w = Math.max(w, Math.min(r, MAX_WINDOW_MS));
    }
    return w;
  }

  // A player turned away from a name in use: held outside the room (no buzz
  // reaches it, it can't buzz), listed to the readers until it is let in,
  // leaves, or goes quiet. One a browser: its own earlier wait gives way.
  wait(name, team, dev) {
    for (const ws of this.open('waiting')) {
      const a = this.att(ws);
      if (a.name === name && a.team === team && a.dev === dev) { a.gone = 1; this.save(ws, a); try { ws.close(4004, 'replaced'); } catch (e) { /* gone */ } }
    }
    this.log('taken', {});
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server, ['waiting']);
    this.save(server, { role: 'waiting', name, team, dev, id: crypto.randomUUID().slice(0, 8), at: Date.now(), room: this.room });
    this.send(server, { t: 'taken' });
    this.toReaders({ t: 'waiting', list: this.waiting() });
    return new Response(null, { status: 101, webSocket: client });
  }

  // A player who left: after a moment (their own reload comes back within
  // it), anyone waiting for their name gets it, the newest first, with no
  // moderator needed
  handOver(name, team) {
    if (this.open('player').some((ws) => { const a = this.att(ws); return a.name === name && a.team === team; })) return;
    const w = this.open('waiting').filter((ws) => { const a = this.att(ws); return a.name === name && a.team === team; })
      .sort((x, y) => (this.att(y).at || 0) - (this.att(x).at || 0))[0];
    if (!w) return;
    const b = this.att(w);
    this.pins.set(name + '\n' + team, { dev: b.dev, until: Date.now() + 60000 });
    this.log('handover', {});
    this.retire(w, 'allowed', 4005);
    this.toReaders({ t: 'waiting', list: this.waiting() });
  }

  // A connection can die without Cloudflare telling the room. Every page
  // sends a heartbeat every few seconds, so one that has been silent this
  // long is gone: hang up on it and take it off the list.
  sweep(except = null) {
    const now = Date.now();
    let gone = 0;
    for (const ws of this.open()) {
      if (ws === except) continue;
      const beat = this.ctx.getWebSocketAutoResponseTimestamp(ws);
      const last = beat ? beat.getTime() : (this.att(ws).at || now);
      if (now - last < STALE_MS) continue;
      this.retire(ws, 'rejoin', 4002);
      gone++;
    }
    if (gone) { this.log('sweep', { gone }); this.all({ t: 'players', players: this.players() }); this.toReaders({ t: 'waiting', list: this.waiting() }); }
  }

  webSocketMessage(ws, raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch (e) { return; }
    const a = this.att(ws);
    const now = Date.now();
    this.room = this.room || a.room;
    if (a.gone) return;
    this.sweep(ws);

    if (a.role === 'waiting') return;
    if (a.role === 'reader') {
      // let a waiting player in: their browser has the name for a minute,
      // as long as it takes to join again; the one in the room steps aside then
      if (msg.t === 'deny') {
        const w = this.open('waiting').find((x) => this.att(x).id === msg.id);
        if (!w) return;
        this.log('deny', {});
        this.retire(w, 'denied', 4006);
        this.toReaders({ t: 'waiting', list: this.waiting() });
        return;
      }
      // take a player out: each page of theirs in the room is told and
      // steps out, and can join again (it is for players still sitting in
      // last round's room, not a ban)
      if (msg.t === 'remove') {
        const name = nameMax(msg.name), team = nameMax(msg.team);
        let n = 0;
        for (const p of this.open('player')) {
          const b = this.att(p);
          if (b.name !== name || b.team !== team) continue;
          this.retire(p, 'removed', 4007);
          n++;
        }
        if (!n) return;
        this.pins.delete(name + '\n' + team);
        this.log('remove', { n });
        this.all({ t: 'players', players: this.players() });
        return;
      }
      if (msg.t === 'allow') {
        const w = this.open('waiting').find((x) => this.att(x).id === msg.id);
        if (!w) return;
        const b = this.att(w);
        this.pins.set(b.name + '\n' + b.team, { dev: b.dev, until: now + 60000 });
        this.log('allow', {});
        this.retire(w, 'allowed', 4005);
        this.toReaders({ t: 'waiting', list: this.waiting() });
        return;
      }
      if (msg.t !== 'clear') return;
      this.pending = null;
      this.hold(null);
      this.all({ t: 'clear' });
      for (const p of this.open('player')) this.ping(p);
      return;
    }

    if (msg.t === 'pong') {
      if (msg.n !== a.pingN || !a.pingAt) return;
      const rtt = now - a.pingAt;
      a.rtts = [...(a.rtts || []), rtt].slice(-RTT_SAMPLES);
      a.rtt = Math.min(...a.rtts);
      a.pingN = 0;
      this.save(ws, a);
      // a new arrival's first figure: the list sent when it joined had none
      if (a.rtts.length === 1) this.all({ t: 'players', players: this.players() });
      return;
    }
    if (msg.t !== 'buzz') return;
    const adj = now - Math.min((a.rtt ?? 0) / 2 + SLACK_MS, MAX_COMP_MS);
    const rtt = a.rtt ?? null;
    if (this.pending) { this.pending.push({ name: a.name, team: a.team, rtt, adj }); return; }
    const list = this.held();
    if (list) {
      // locked: the buzz still joins the order shown under the buzzer
      if (list.length >= MAX_LIST || list.some((x) => x.name === a.name && x.team === a.team)) return;
      // behind the first, in the order of their times (lag-equalized): a
      // slower connection's press can land after one it came before
      const late = [...list.slice(1), { name: a.name, team: a.team, rtt, ...(Number.isFinite(list[0].at) ? { d: Math.max(0, Math.round(adj - list[0].at)) } : {}) }];
      late.sort((x, y) => (x.d ?? Infinity) - (y.d ?? Infinity));
      const next = [list[0], ...late];
      this.hold(next);
      this.all({ t: 'buzz', ...next[0], list: next });
      return;
    }
    // No await between the check and the lock: one buzz opens the window.
    this.pending = [{ name: a.name, team: a.team, rtt, adj }];
    this.all({ t: 'pending', name: a.name, team: a.team });
    const w = this.window();
    if (w) setTimeout(() => this.resolve(), w); else this.resolve();
  }

  webSocketClose(ws, code, reason, wasClean) {
    const a = this.att(ws);
    this.room = this.room || a.room;
    // finish the close handshake: without the reply the other end waits,
    // then gives up and reports a broken connection
    if (code !== undefined) { try { ws.close(code === 1005 || code === 1006 ? 1000 : code, reason || ''); } catch (e) { /* already closed */ } }
    if (a.role === 'player' && !a.gone) {
      this.all({ t: 'players', players: this.players(ws) }, ws);
      if (this.open('waiting').length) setTimeout(() => this.handOver(a.name, a.team), HANDOVER_MS);
    }
    if (a.role === 'waiting' && !a.gone) this.toReaders({ t: 'waiting', list: this.waiting(ws) });
  }
  webSocketError(ws, err) {
    const a = this.att(ws);
    this.room = this.room || a.room;
    this.log('error', { msg: String(err && err.message || err), role: a.role });
    this.webSocketClose(ws);
  }
}

// ------------------------------------------------------------ live rooms
// One room per tournament that keeps qb-td's public page and Live Hub up
// to date, and carries each room's running score while a game is played
// (README "Live pages"). Simulated at size before it was built
// (qbtd-soak/livesim_1122): 628 sockets in one room, under 1 GB-s an hour.
//
//   GET /t/:slug/live?token=     (a live token: buzzer/token.js signLiveToken)
//
// Sockets, by tag: 'v' viewers, 't' the TD's hub, 's' a room's scorer
// (its reader page, one game at a time).
//   scorer -> room : {t:'score', round, a, b, sa, sb, tu, of, sh?, pl?}   at each new question and
//                    each tossup or bonus part marked; sh: the questions so far, by team
//                    (app/engine/scoresheet.js liveRows); pl: who played and who buzzed on
//                    each of them (livePlayers), for the buzzer's scoresheet by player
//                    {t:'done', round}                          the game was uploaded
//   any -> Cloudflare : 'hb' -> 'hb' (auto-response: never wakes the room)
//   room -> v, t   : {t:'hello', scores}   on joining: [{room, round, a, b, sa, sb, tu, of}]
//                    {t:'score', room, ...}   {t:'end', room, round}
//                    {t:'pub', at?}   a qb-td-live deploy carrying this tournament went out
//                                (at: its file's stamp, the file's own `at`)
//   room -> t      : {t:'rev', room?, round?}   something the hub shows moved
//                    its hello and scores also carry the game (g), and the hello `live`: {room: games}
//                    {t:'g.live', room, games: [{g, eds, who: [{d, v}]}]}   the games edited in a room now
//                                (pages came or went), so the TD can look in on one
//   room -> all    : {t:'over'}   the tournament's links closed
//   qb-td Worker -> room (its LIVEROOM binding, never the public URL):
//                    POST {k:'pub', at?} | {k:'rev', room?, round?}
//
// Shared games: a scorer's socket also carries the game it is editing, so
// two or more reader pages (a reader and a scorekeeper, a laptop taking
// over from another, the TD) edit one game at once. A game is a set of
// rows (m: who plays and how it stands, pk: the packet, gm: players and
// format, c0, c1, ...: one per question), each encrypted by the pages with
// a key from the room link (app/js/share.js), so the room only ever holds
// ciphertext. The room stamps each row with a rising number s and passes
// it on; the latest s wins.
//   scorer -> room : {t:'g.join', g, p, d, v, since, q, w}   edit game g as page p on device d (its name, sealed
//                                like a row: "Anonymous Axolotl"); v: a hash of its browser and the game, the
//                                same in each of its tabs; rows newer than since come back
//                    {t:'g.put', n, rows: [{k, v}], keep?}   rows changed here (keep: written at once,
//                                a page alone on its game sending them with its keep)
//                    {t:'g.keep', rows: [{k, s, v}]}   save the game (rows this page put since the last save)
//                    {t:'g.here', q, w}   the question this page is on, and its word
//                    {t:'g.list'}   the room's saved games
//   room -> scorer : {t:'g.doc', g, rows: [{k, s, v}], peers: [{id, q, w, d, v}]}
//                    {t:'g.ok', n, rows: [{k, s}]}   {t:'g.rows', rows}   another page's rows
//                    {t:'g.peer', id, q, w, d, v}   {t:'g.gone', id}
//                    {t:'g.games', games: [{g, s, v, at, up, eds, who?, sc?}]}   (v: the m row; up: last saved;
//                                who: [{d, v}] the devices on it now, a browser once; sc: its live score, else as last saved);
//                                sent again to a page that asked, whenever it changes
//                    {t:'g.no', g}   g is another room's game
//                    {t:'g.full', n}   put n refused: the game would be too big
// A put lives in memory; a keep writes the game's row (and its packet's,
// when that changed), so a page saves when it moves on to another
// question, when it is hidden, and at most every 60 s. Rows written are
// what shared games cost on the Free plan.
//
// Scores are only ever teams, players and points: no question text or
// categories, ever. The latest score of each room lives on its scorer's
// socket attachment (free, and kept through hibernation); a long game's
// sheet that won't fit the attachment's 2 KB is kept in memory instead,
// and comes back with the next question if the room slept. A scorer whose
// connection drops sends it all again on rejoining. Scores write no rows
// (shared games, below, are the room's only writes), and the room, like the
// buzzer rooms, never hangs up on a socket itself: closing on a dead peer
// is what kept buzzer rooms awake (billed) for minutes (11/16).
//
// Viewer joins are capped per tournament per UTC day (LIVE_DAILY_CAP,
// default 20,000): past it a viewer is refused with 503, and the page
// reads the free static file on a timer instead. The count lives in memory
// and is saved every 50 joins, so a room that slept forgets at most that many.

const LIVE_ROLE_TAG = { viewer: 'v', td: 't', scorer: 's' };
const LIVE_CAP = 20000;
const LIVE_SAVE_EVERY = 50;

async function liveJoin(request, env, slug, url) {
  if (request.headers.get('Upgrade') !== 'websocket') return new Response('expected websocket', { status: 426, headers: CORS });
  const who = await checkLiveToken(env.BUZZER_SECRET, url.searchParams.get('token'), { slug });
  if (who.error) return new Response(who.error, { status: who.error === 'not configured' ? 500 : 403, headers: CORS });
  const stub = env.LIVE.get(env.LIVE.idFromName(liveRoomName(slug, who.region)), { locationHint: who.region });
  // fresh headers: nothing the visitor sent reaches the room but the upgrade
  const headers = new Headers({ Upgrade: 'websocket' });
  for (const h of ['Sec-WebSocket-Key', 'Sec-WebSocket-Version', 'Sec-WebSocket-Extensions']) { const v = request.headers.get(h); if (v) headers.set(h, v); }
  headers.set('x-live-role', who.role);
  headers.set('x-live-closes', String(who.closes));
  if (who.role === 'scorer') headers.set('x-live-room', String(who.room));
  return stub.fetch(new Request('https://live/join', { headers }));
}

const int = (v, lo, hi) => { const n = Math.trunc(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : null; };
// A live sheet as scoresheet.js liveRows makes it, checked field by field
// (anything else is dropped): [n, a, b, bonusA, bonusB, scoreA, scoreB].
function liveRowsOf(sh) {
  if (!Array.isArray(sh) || sh.length > 60) return null;
  const pts = (v) => (v === null ? null : int(v, -999, 999));
  const bon = (v) => (typeof v === 'string' && /^[01?]{1,6}$/.test(v) ? v : null);
  const out = [];
  for (const r of sh) {
    if (!Array.isArray(r) || r.length !== 7) return null;
    const n = int(r[0], 1, 999); const sa = int(r[5], -9999, 99999); const sb = int(r[6], -9999, 99999);
    if (!n || sa === null || sb === null) return null;
    out.push([n, pts(r[1]), pts(r[2]), bon(r[3]), bon(r[4]), sa, sb]);
  }
  return out;
}

// Who played, beside a live sheet (scoresheet.js livePlayers), checked the
// same way: {p: [[name]] x2, l: [[[n, [index]]]] x2, w: [[a, b] per sh row]}.
const LIVE_PLAYERS = 30;
function livePlayersOf(pl, sh) {
  if (!sh || !pl || typeof pl !== 'object' || !Array.isArray(pl.p) || !Array.isArray(pl.l) || !Array.isArray(pl.w)) return null;
  if (pl.p.length !== 2 || pl.l.length !== 2 || pl.w.length !== sh.length) return null;
  const p = pl.p.map((t) => (Array.isArray(t) && t.length <= LIVE_PLAYERS && t.every((x) => typeof x === 'string' && x) ? t.map(nameMax) : null));
  if (!p[0] || !p[1]) return null;
  const at = (ti) => (v) => (Number.isInteger(v) && v >= 0 && v < p[ti].length ? v : null);
  const l = pl.l.map((t, ti) => (Array.isArray(t) && t.length <= 60 && t.every((x) => Array.isArray(x) && x.length === 2 && Array.isArray(x[1]) && x[1].length <= LIVE_PLAYERS)
    ? t.map(([n, on]) => [int(n, 1, 999) || 1, on.map(at(ti)).filter((k) => k !== null)]) : null));
  if (!l[0] || !l[1]) return null;
  const w = [];
  for (const r of pl.w) {
    if (!Array.isArray(r) || r.length !== 2) return null;
    w.push([at(0)(r[0]), at(1)(r[1])]);
  }
  return { p, l, w };
}

export class LiveRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sheets = new Map(); // room -> {[round]: {sh, pl}} too big for its attachment
    this.closes = undefined;
    this.day = null;      // UTC day the join count is for
    this.joins = null;    // viewer joins that day
    this.docs = new Map();  // shared game id -> {room, rows: {k: {s, v}}, pk, at, sc, saved: {k: s}}
    this.saves = new Map(); // game id -> {at, sc}: when it was last saved, and its score then
    this.index = new Map(); // room -> {g: {s, v, at}}: its saved games' m rows
    this.last = 0;          // the latest row stamp
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('hb', 'hb'));
  }

  att(ws) { try { return ws.deserializeAttachment() || {}; } catch (e) { return {}; } }
  // local measuring only (wrangler dev --var METER:1): what a frame or a
  // save costs, as lines in the dev log (qbtd-soak share sim)
  meter(kind, n = 1) { if (this.env.METER === '1') console.log(`meter ${kind} ${n}`); }
  open(tag) { return this.ctx.getWebSockets(tag).filter((ws) => ws.readyState === 1); }
  send(ws, obj) { try { ws.send(JSON.stringify(obj)); } catch (e) { /* closing */ } }
  fan(obj, tags = ['v', 't']) {
    const msg = JSON.stringify(obj);
    for (const tag of tags) for (const ws of this.open(tag)) { try { ws.send(msg); } catch (e) { /* closing */ } }
  }
  // each room's latest score (two pages editing one game both send it);
  // for the TD's hub, with the game it is (g), so the hub can open it
  scores(withGame = false) {
    const best = new Map();
    for (const ws of this.open('s')) {
      const a = this.att(ws);
      if (!a.score) continue;
      const was = best.get(a.room);
      if (!was || (a.sat || 0) > (was.sat || 0)) best.set(a.room, a);
    }
    return [...best.values()].map((a) => {
      const held = a.score.sh ? null : (this.sheets.get(a.room) || {})[a.score.round];
      return { room: a.room, ...a.score, ...(held || {}), ...(withGame && a.g ? { g: a.g } : {}) };
    });
  }
  // the games being edited in a room now, for the TD's hub: who is on each
  // (a browser once, its name sealed; the hub has the room's key)
  liveGames(room) {
    const games = new Map();
    const now = Date.now();
    for (const x of this.open('s')) {
      const b = this.att(x);
      if (!b.g || b.room !== room) continue;
      const hb = this.ctx.getWebSocketAutoResponseTimestamp(x);
      if (hb && now - hb.getTime() >= EDITOR_QUIET_MS) continue;
      const e = games.get(b.g) || { g: b.g, eds: 0, who: [] };
      e.eds++;
      if ((b.d || b.v) && !e.who.some((y) => (b.v ? y.v === b.v : y.d === b.d))) e.who.push(this.whoOf(b));
      games.set(b.g, e);
    }
    return [...games.values()];
  }
  allLive() {
    const rooms = new Set(this.open('s').map((x) => this.att(x)).filter((b) => b.g).map((b) => b.room));
    return Object.fromEntries([...rooms].map((r) => [r, this.liveGames(r)]));
  }
  // a page came to or left a game: the TD's hub hears who is on the room's games now
  tdLive(room) {
    const ts = this.open('t');
    if (!ts.length) return;
    const msg = JSON.stringify({ t: 'g.live', room, games: this.liveGames(room) });
    for (const x of ts) { try { x.send(msg); } catch (e) { /* closing */ } }
  }

  // the day's viewer joins, read back once after a sleep
  async countJoin() {
    const cap = Number(this.env.LIVE_DAILY_CAP) || LIVE_CAP;
    const day = new Date().toISOString().slice(0, 10);
    if (this.day !== day) {
      const saved = await this.ctx.storage.get('joins');
      this.day = day;
      this.joins = saved && saved.day === day ? saved.n : 0;
    }
    if (this.joins >= cap) return false;
    this.joins++;
    if (this.joins % LIVE_SAVE_EVERY === 0) await this.ctx.storage.put('joins', { day, n: this.joins });
    return true;
  }

  async closeAt(closes) {
    if (!closes) return;
    if (this.closes === undefined) this.closes = (await this.ctx.storage.getAlarm()) ?? null;
    if (this.closes === closes) return;
    this.closes = closes;
    await this.ctx.storage.setAlarm(closes);
  }

  async alarm() {
    this.closes = null;
    this.fan({ t: 'over' }, ['v', 't', 's']);
    for (const ws of this.ctx.getWebSockets()) { try { ws.close(4001, 'tournament closed'); } catch (e) { /* gone */ } }
    // the shared games go with the tournament
    this.docs.clear();
    this.index.clear();
    await this.ctx.storage.deleteAll();
  }

  async fetch(request) {
    // the qb-td Worker's notices (its LIVEROOM binding; the public route
    // above never sends a body or this path)
    if (new URL(request.url).pathname === '/notify') {
      const b = await request.json().catch(() => ({}));
      if (b.k === 'pub') this.fan({ t: 'pub', ...(Number.isSafeInteger(b.at) && b.at > 0 ? { at: b.at } : {}) });
      else if (b.k === 'rev') {
        const room = int(b.room, 0, 1e9); const round = int(b.round, 0, 999);
        // an upload ends that room's live score: the result is in the stats now
        if (b.upload && room) this.endScore(room, round);
        this.fan({ t: 'rev', ...(room ? { room } : {}), ...(round ? { round } : {}) }, ['t']);
      }
      return new Response(null, { status: 204 });
    }
    const role = request.headers.get('x-live-role');
    const tag = LIVE_ROLE_TAG[role];
    if (!tag) return new Response('bad role', { status: 400 });
    if (tag === 'v' && !(await this.countJoin())) return new Response('busy', { status: 503 });
    await this.closeAt(Number(request.headers.get('x-live-closes')));
    const room = tag === 's' ? int(request.headers.get('x-live-room'), 1, 1e9) : null;
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server, [tag]);
    server.serializeAttachment({ role: tag, room, at: Date.now() });
    if (tag === 'v') this.send(server, { t: 'hello', scores: this.scores() });
    if (tag === 't') this.send(server, { t: 'hello', scores: this.scores(true), live: this.allLive() });
    return new Response(null, { status: 101, webSocket: client });
  }

  endScore(room, round) {
    for (const ws of this.open('s')) {
      const a = this.att(ws);
      if (a.room === room && a.score && (!round || a.score.round === round)) { delete a.score; try { ws.serializeAttachment(a); } catch (e) { /* closing */ } }
    }
    this.sheets.delete(room);
    this.fan({ t: 'end', room, ...(round ? { round } : {}) });
  }

  webSocketMessage(ws, raw) {
    const a = this.att(ws);
    if (a.role !== 's' || typeof raw !== 'string') return;
    if (this.env.METER === '1') this.meter('in:' + ((/^\{"t":"([\w.]+)"/.exec(raw) || [])[1] || '?'), raw.length);
    if (raw.startsWith('{"t":"g.')) return raw.length <= GAME_MSG_MAX ? this.gameMessage(ws, a, raw) : undefined;
    if (raw.length > 8000) return;
    let m;
    try { m = JSON.parse(raw); } catch (e) { return; }
    if (m.t === 'done') { this.endScore(a.room, int(m.round, 1, 999)); return; }
    if (m.t !== 'score') return;
    const score = { round: int(m.round, 1, 999), a: nameMax(m.a), b: nameMax(m.b), sa: int(m.sa, -9999, 99999), sb: int(m.sb, -9999, 99999), tu: int(m.tu, 0, 999), of: int(m.of, 0, 999) };
    if (!score.round || score.sa === null || score.sb === null) return;
    const sh = liveRowsOf(m.sh);
    const pl = livePlayersOf(m.pl, sh);
    const sheet = sh ? { sh, ...(pl ? { pl } : {}) } : {};
    a.score = { ...score, ...sheet };
    a.sat = Date.now();
    this.sheets.delete(a.room);
    try { ws.serializeAttachment(a); } catch (e) {
      // too big with the sheet: the sheet waits in memory
      a.score = score;
      try { ws.serializeAttachment(a); } catch (e2) { return; }
      if (sh) this.sheets.set(a.room, { [score.round]: sheet });
    }
    this.fan({ t: 'score', room: a.room, ...score, ...sheet }, ['v']);
    this.fan({ t: 'score', room: a.room, ...score, ...sheet, ...(a.g ? { g: a.g } : {}) }, ['t']);
    if (a.g && this.watchers(a.room).length) return this.pushList(a.room);
  }

  webSocketClose(ws, code, reason) {
    // finish the close handshake (see BuzzRoom.webSocketClose)
    if (code !== undefined) { try { ws.close(code === 1005 || code === 1006 ? 1000 : code, reason || ''); } catch (e) { /* closed */ } }
    const a = this.att(ws);
    if (a.g && !a.gone) {
      a.gone = true; // an error and a close both come here
      try { ws.serializeAttachment(a); } catch (e) { /* closed */ }
      // (a page that rejoined on a new socket is still there)
      if (!this.editors(a.g, ws).some((x) => this.att(x).id === a.id)) this.toGame(a.g, { t: 'g.gone', id: a.id }, ws);
      this.tdLive(a.room);
      return this.pushList(a.room);
    }
  }
  webSocketError(ws) { this.webSocketClose(ws); }

  // ---------- shared games (see the header above)

  stamp() { this.last = Math.max(Date.now() * 100, this.last + 1); return this.last; }
  // the attachment, kept: a long sheet moves to memory when it won't fit
  keepAtt(ws, a) {
    try { ws.serializeAttachment(a); return; } catch (e) { /* too big */ }
    if (a.score && a.score.sh) {
      this.sheets.set(a.room, { [a.score.round]: { sh: a.score.sh, ...(a.score.pl ? { pl: a.score.pl } : {}) } });
      const { sh, pl, ...rest } = a.score;
      a.score = rest;
    }
    try { ws.serializeAttachment(a); } catch (e) { /* closing */ }
  }
  // a page's device as the others see it: its sealed name, and its browser's hash for the game
  whoOf(a) { return { ...(a.d ? { d: a.d } : {}), ...(a.v ? { v: a.v } : {}) }; }
  // the pages editing game g, but `except`; one whose heartbeat stopped
  // (a laptop asleep, a page frozen) is gone, though its socket isn't yet
  editors(g, except) {
    const now = Date.now();
    return this.open('s').filter((ws) => {
      if (ws === except || this.att(ws).g !== g) return false;
      const hb = this.ctx.getWebSocketAutoResponseTimestamp(ws);
      return !hb || now - hb.getTime() < EDITOR_QUIET_MS;
    });
  }
  toGame(g, obj, except) {
    const msg = JSON.stringify(obj);
    for (const ws of this.editors(g, except)) { try { ws.send(msg); } catch (e) { /* closing */ } }
  }
  peers(g, except) {
    const me = except ? this.att(except).id : null;
    const out = new Map();
    for (const ws of this.editors(g, except)) { const a = this.att(ws); if (a.id !== me) out.set(a.id, { id: a.id, q: a.q || 0, w: a.w ?? -1, ...this.whoOf(a) }); }
    return [...out.values()];
  }
  // game g as saved (or as this room has it in memory); null when there is none
  async doc(g) {
    if (this.docs.has(g)) return this.docs.get(g);
    const got = await this.ctx.storage.get(['g:' + g, 'p:' + g]);
    this.meter('read', 2);
    const d = got.get('g:' + g);
    if (!d) return null;
    const pk = got.get('p:' + g) || null;
    const doc = { room: d.room, rows: d.rows || {}, pk, at: d.at || 0, sc: d.sc || null, saved: { ...Object.fromEntries(Object.entries(d.rows || {}).map(([k, r]) => [k, r.s])), ...(pk ? { pk: pk.s } : {}) } };
    this.docs.set(g, doc);
    return doc;
  }
  rowsOf(doc) {
    return [...(doc.pk ? [{ k: 'pk', ...doc.pk }] : []), ...Object.entries(doc.rows).map(([k, r]) => ({ k, ...r }))];
  }
  setRow(doc, k, r) { if (k === 'pk') doc.pk = r; else doc.rows[k] = r; }
  getRow(doc, k) { return k === 'pk' ? doc.pk : doc.rows[k]; }
  docSize(doc) { let n = 0; for (const r of Object.values(doc.rows)) n += r.v.length; return n; }
  // the game's size (rows but the packet's) were these rows put in
  sizeWith(doc, rows) {
    let n = this.docSize(doc);
    for (const r of rows) { if (r.k === 'pk') continue; const had = doc.rows[r.k]; n += r.v.length - (had ? had.v.length : 0); }
    return n;
  }
  async roomIndex(room) {
    if (!this.index.has(room)) { this.index.set(room, (await this.ctx.storage.get('r:' + room)) || {}); this.meter('read', 1); }
    return this.index.get(room);
  }

  async gameMessage(ws, a, raw) {
    let m;
    try { m = JSON.parse(raw); } catch (e) { return; }
    if (!m || typeof m !== 'object') return;
    if (m.t === 'g.list') return this.gameList(ws, a);
    if (m.t === 'g.join') return this.gameJoin(ws, a, m);
    if (!a.g) return;
    if (m.t === 'g.here') {
      a.q = int(m.q, 0, 999) || 0; a.w = int(m.w, -1, 99999) ?? -1;
      this.keepAtt(ws, a);
      this.toGame(a.g, { t: 'g.peer', id: a.id, q: a.q, w: a.w, ...this.whoOf(a) }, ws);
      return;
    }
    if (m.t === 'g.put') return this.gamePut(ws, a, m);
    if (m.t === 'g.keep') return this.gameKeep(ws, a, m);
  }

  async gameJoin(ws, a, m) {
    const g = typeof m.g === 'string' && GAME_ID.test(m.g) ? m.g : null;
    if (!g) return;
    const doc = await this.doc(g);
    if (doc && doc.room !== a.room) { this.send(ws, { t: 'g.no', g }); return; }
    if (a.g && a.g !== g) this.toGame(a.g, { t: 'g.gone', id: a.id }, ws);
    // the page's own id, the same on each socket it opens
    a.id = typeof m.p === 'string' && /^[a-z0-9]{6,16}$/.test(m.p) ? m.p : a.id || crypto.randomUUID().slice(0, 8);
    a.g = g; a.q = int(m.q, 0, 999) || 0; a.w = int(m.w, -1, 99999) ?? -1;
    // the page's device as the pages name it, sealed with the game's key
    if (typeof m.d === 'string' && m.d.length <= DEVICE_MAX) a.d = m.d;
    // and its browser for this game (a hash, the same in each of its tabs)
    if (typeof m.v === 'string' && /^[\w-]{8,32}$/.test(m.v)) a.v = m.v;
    delete a.gone;
    this.keepAtt(ws, a);
    const since = Number(m.since) || 0;
    this.send(ws, { t: 'g.doc', g, rows: doc ? this.rowsOf(doc).filter((r) => r.s > since) : [], peers: this.peers(g, ws) });
    this.toGame(g, { t: 'g.peer', id: a.id, q: a.q, w: a.w, ...this.whoOf(a) }, ws);
    this.tdLive(a.room);
    await this.pushList(a.room);
  }

  // a row as a page sent it, or null
  rowOf(r, keep) {
    if (!r || typeof r.k !== 'string' || !GAME_KEY.test(r.k) || typeof r.v !== 'string') return null;
    if (r.v.length > (r.k === 'pk' ? PACKET_ROW_MAX : GAME_ROW_MAX)) return null;
    if (keep && !(Number.isSafeInteger(r.s) && r.s > 0 && r.s <= this.last)) return null;
    return keep ? { k: r.k, s: r.s, v: r.v } : { k: r.k, v: r.v };
  }

  async gamePut(ws, a, m) {
    if (!Array.isArray(m.rows) || m.rows.length > 1000) return;
    let doc = await this.doc(a.g);
    if (doc && doc.room !== a.room) return;
    if (!doc) { doc = { room: a.room, rows: {}, pk: null, saved: {} }; this.docs.set(a.g, doc); }
    const ins = m.rows.map((raw) => this.rowOf(raw, false)).filter(Boolean);
    // a put that would take the game past its size is refused whole, before
    // anything of it is kept, and the page told which (so it stops waiting)
    if (this.sizeWith(doc, ins) > GAME_DOC_MAX) { this.send(ws, { t: 'g.full', n: m.n }); return; }
    const rows = [];
    for (const r of ins) {
      const row = { s: this.stamp(), v: r.v };
      this.setRow(doc, r.k, row);
      rows.push({ k: r.k, ...row });
    }
    this.send(ws, { t: 'g.ok', n: m.n, rows: rows.map(({ k, s }) => ({ k, s })) });
    if (rows.length) this.toGame(a.g, { t: 'g.rows', rows }, ws);
    if (m.keep === true) await this.save(a.g, doc);
  }

  // Save the game: the page's rows go in where the room has nothing newer
  // (a room that slept since lost what it held in memory), and the game's
  // row is written, with its packet's when that changed.
  async gameKeep(ws, a, m) {
    if (!Array.isArray(m.rows) || m.rows.length > 1000) return;
    let doc = await this.doc(a.g);
    if (doc && doc.room !== a.room) return;
    if (!doc) { doc = { room: a.room, rows: {}, pk: null, saved: {} }; this.docs.set(a.g, doc); }
    const ins = m.rows.map((raw) => this.rowOf(raw, true)).filter((r) => { if (!r) return false; const had = this.getRow(doc, r.k); return !had || had.s < r.s; });
    if (this.sizeWith(doc, ins) > GAME_DOC_MAX) return;
    const back = [];
    for (const r of ins) { this.setRow(doc, r.k, { s: r.s, v: r.v }); back.push(r); }
    if (back.length) this.toGame(a.g, { t: 'g.rows', rows: back }, ws);
    await this.save(a.g, doc);
  }

  // the game's row written (and its packet's, and the room's list) where they changed since
  async save(g, doc) {
    const puts = {};
    const changed = (k) => { const r = this.getRow(doc, k); return r && doc.saved[k] !== r.s; };
    // its score as it is saved (public, as the live score is), for the room page
    doc.sc = this.liveScore(g) || doc.sc || null;
    if (Object.keys(doc.rows).some(changed)) puts['g:' + g] = { room: doc.room, rows: doc.rows, at: Date.now(), ...(doc.sc ? { sc: doc.sc } : {}) };
    if (changed('pk')) puts['p:' + g] = doc.pk;
    if (changed('m')) {
      const idx = await this.roomIndex(doc.room);
      idx[g] = { s: doc.rows.m.s, v: doc.rows.m.v, at: Date.now() };
      const ids = Object.keys(idx);
      if (ids.length > ROOM_GAMES_MAX) {
        ids.sort((x, y) => idx[x].at - idx[y].at);
        for (const id of ids.slice(0, ids.length - ROOM_GAMES_MAX)) delete idx[id];
      }
      puts['r:' + doc.room] = idx;
    }
    if (!Object.keys(puts).length) return;
    this.meter('write', Object.keys(puts).length);
    for (const [k, v] of Object.entries(puts)) this.meter('bytes:' + k[0], JSON.stringify(v).length);
    await this.ctx.storage.put(puts);
    if (puts['g:' + g]) { doc.at = puts['g:' + g].at; this.saves.set(g, { at: doc.at, sc: doc.sc }); }
    for (const k of ['pk', ...Object.keys(doc.rows)]) { const r = this.getRow(doc, k); if (r) doc.saved[k] = r.s; }
    await this.pushList(doc.room);
  }

  // game g's latest live score, from the pages on it
  liveScore(g) {
    let best = null, at = -1;
    for (const x of this.open('s')) {
      const b = this.att(x);
      if (b.g !== g || !b.score || (b.sat || 0) <= at) continue;
      at = b.sat || 0;
      best = { round: b.score.round, a: b.score.a, b: b.score.b, sa: b.score.sa, sb: b.score.sb, tu: b.score.tu, of: b.score.of };
    }
    return best;
  }

  // the room pages of a room (sockets that asked for its list and edit no game)
  watchers(room) { return this.open('s').filter((x) => { const b = this.att(x); return b.lists && !b.g && b.room === room; }); }
  // a room page's list changed (a page came or went, a game was saved, a
  // score moved): sent again to the room pages open now
  async pushList(room) {
    const ws = this.watchers(room);
    if (!ws.length) return;
    const msg = JSON.stringify({ t: 'g.games', games: await this.listFor(room) });
    for (const x of ws) { try { x.send(msg); } catch (e) { /* closing */ } }
  }

  // the room's saved games, with how many pages edit each now, on what
  // devices, its score (live, else as last saved), and when it was last
  // saved (read from the games' rows, one each, the first time)
  async gameList(ws, a) {
    a.lists = true;
    this.keepAtt(ws, a);
    this.send(ws, { t: 'g.games', games: await this.listFor(a.room) });
  }
  async listFor(room) {
    const idx = await this.roomIndex(room);
    const want = Object.keys(idx).filter((g) => !this.saves.has(g)).map((g) => 'g:' + g);
    for (let i = 0; i < want.length; i += 128) {
      const got = await this.ctx.storage.get(want.slice(i, i + 128));
      this.meter('read', Math.min(128, want.length - i));
      for (const k of want.slice(i, i + 128)) { const d = got.get(k); this.saves.set(k.slice(2), { at: (d && d.at) || 0, sc: (d && d.sc) || null }); }
    }
    const live = new Map();
    const now = Date.now();
    for (const x of this.open('s')) {
      const b = this.att(x);
      if (!b.g || b.room !== room) continue;
      const hb = this.ctx.getWebSocketAutoResponseTimestamp(x);
      if (hb && now - hb.getTime() >= EDITOR_QUIET_MS) continue;
      const l = live.get(b.g) || { eds: 0, sc: null, sat: 0, who: [] };
      l.eds++;
      // one entry a browser: its tabs are one person
      if ((b.d || b.v) && !l.who.some((x) => (b.v ? x.v === b.v : x.d === b.d))) l.who.push(this.whoOf(b));
      if (b.score && (b.sat || 0) > l.sat) { l.sat = b.sat; l.sc = { round: b.score.round, a: b.score.a, b: b.score.b, sa: b.score.sa, sb: b.score.sb, tu: b.score.tu, of: b.score.of }; }
      live.set(b.g, l);
    }
    return Object.entries(idx).map(([g, r]) => {
      const l = live.get(g);
      const sv = this.saves.get(g) || {};
      const sc = (l && l.sc) || sv.sc || null;
      return { g, s: r.s, v: r.v, at: r.at, up: sv.at || r.at, eds: l ? l.eds : 0, ...(l && l.who.length ? { who: l.who } : {}), ...(sc ? { sc } : {}) };
    });
  }
}

const GAME_ID = /^[a-z0-9]{4,24}$/;
const GAME_KEY = /^(m|pk|gm|c\d{1,2})$/; // a game has about 25 questions; 100 rows at most
const GAME_MSG_MAX = 1200000;     // a frame: the packet's row, with room to spare
const PACKET_ROW_MAX = 1100000;
const GAME_ROW_MAX = 16 * 1024;   // any other row (a question's is a few KB)
const GAME_DOC_MAX = 1700 * 1024; // all of a game's rows but the packet's: more than 103 full rows, so never reached
                                  // by rows of the right names; within the 2 MB a stored value may be
const ROOM_GAMES_MAX = 100;
const EDITOR_QUIET_MS = 20000;    // pages send a heartbeat every 5 s
const DEVICE_MAX = 200;           // a sealed device name
