// e2e_alerts.js — the new-activity alerts (worker.js "new-activity
// alerts") end to end against a locally running Worker.
//
// The dev Worker has to be pointed at this suite's own sink, which only
// exists while this file is running — as the webhook, and as Cloudflare's
// analytics API for the usage digest:
//   worker/.dev.vars:  DISCORD_WEBHOOK=http://127.0.0.1:8798/hook
//                      CF_API_TOKEN=e2e-token
//                      CF_API_BASE=http://127.0.0.1:8798/cf
//   cd worker && npx wrangler dev --local --port 8799 --test-scheduled
// then: node tests/e2e_alerts.js
// QBTD_HOOK_PORT=<port> puts the sink on another port (the two URLs in
// .dev.vars name the same one). Run it a second time against a Worker that
// also has ARCHIVE_TOKEN=e2e-archive and GITHUB_API_BASE=
// http://127.0.0.1:8798/gh, with QBTD_AUTO_ARCHIVE=1: the wrap-up then
// opens the archive issue itself for a set's site, and only for one.
//
// The sink plays Discord's side of a webhook: a POST creates a message
// and answers its id, and a PATCH or DELETE on that id edits or removes
// it. So what the suite checks is what the channel would look like.
//
// What it pins down: tournaments post no messages of their own, only the
// board, which is posted afresh (the old one deleted) when one is created,
// started or finished, says what moved above itself and in a card at its
// top, and keeps that through a silent edit; sims are a count, changed by
// an edit; a tournament leaving the board unfinished leaves by an edit;
// games coming in announce nothing; a new question set gets a message of
// its own; the hourly wrap-up archives a set's site once; the Monday
// digest reports the week's usage against the Free plan's limits, and
// says so when Cloudflare refuses a section; no credential ever leaves
// the Worker; and a webhook that is refusing connections cannot fail the
// request it rode on.

import { createServer } from 'node:http';
import { BASE, call, d1exec, d1row, ok, summary } from './e2e_lib.js';

const HOOK_PORT = Number(process.env.QBTD_HOOK_PORT || 8798);

const channel = new Map();   // message id -> its current body
const log = [];              // every call the Worker made: { method, id, body }
// The board (worker.js "The board") shares the channel; its traffic is
// kept apart from the other messages'. A move posts a new board and
// deletes the one before; anything else edits it.
const issues = [];           // archive issues the Worker opened
const AUTO = process.env.QBTD_AUTO_ARCHIVE === '1';
const board = new Map();
let lastBoard = null;          // the board as last posted or edited
const boardLog = [];
const isBoard = (body) => Boolean(body && Array.isArray(body.embeds)
  && body.embeds.some((e) => /^Setting up \(/.test(e.title || '')));
let nextId = 100000;
const sink = createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    let body = null;
    try { body = raw ? JSON.parse(raw) : null; } catch (e) { body = { unparsed: raw }; }
    if (req.url === '/cf/graphql') { cloudflare(req, res, body); return; }
    // GitHub's issues API, for auto-archiving (ARCHIVE_TOKEN)
    if (req.method === 'POST' && /^\/gh\/repos\/[\w.-]+\/[\w.-]+\/issues$/.test(req.url)) {
      issues.push({ url: req.url, auth: req.headers.authorization, body });
      res.writeHead(201, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ html_url: 'https://github.com' + req.url.slice(10) + '/' + issues.length }));
      return;
    }
    const m = /^\/hook(?:\/messages\/(\d+))?(?:\?.*)?$/.exec(req.url);
    const id = m && m[1];
    // (a DELETE of a message the channel never had: a board from an earlier run)
    if (m && (board.has(id) || isBoard(body) || (req.method === 'DELETE' && id && !channel.has(id)))) {
      boardLog.push({ method: req.method, id: id || null });
      if (req.method === 'DELETE') {
        board.delete(id);
        res.writeHead(204).end();
      } else if (id && !board.has(id)) {
        res.writeHead(404).end();
      } else if (req.method === 'POST') {
        const made = String(nextId++);
        board.set(made, body);
        lastBoard = made;
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id: made }));
      } else {
        board.set(id, body);
        lastBoard = id;
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id }));
      }
      return;
    }
    log.push({ method: req.method, id: id || null, body, url: req.url });
    if (!m) { res.writeHead(404).end(); return; }
    if (req.method === 'POST' && !id) {
      const made = String(nextId++);
      channel.set(made, body);
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id: made }));
    } else if (id && !channel.has(id)) {
      res.writeHead(404).end();
    } else if (req.method === 'PATCH') {
      channel.set(id, body);
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id }));
    } else if (req.method === 'DELETE') {
      channel.delete(id);
      res.writeHead(204).end();
    } else {
      res.writeHead(405).end();
    }
  });
});
await new Promise((resolve) => sink.listen(HOOK_PORT, '127.0.0.1', resolve));

// Cloudflare's GraphQL Analytics API, as far as the digest uses it: each
// query names one dataset, and gets a week of rows for it.
const cf = { calls: [], refuseD1: false };
function cloudflare(req, res, body) {
  const q = String(body && body.query);
  cf.calls.push({ auth: req.headers.authorization, query: q });
  const account = {};
  if (q.includes('workersInvocationsAdaptive')) {
    account.w = [
      { sum: { requests: 1200 }, dimensions: { date: '2026-01-05' } },
      { sum: { requests: 300 }, dimensions: { date: '2026-01-05' } },   // a second script, same day
      { sum: { requests: 45000 }, dimensions: { date: '2026-01-06' } },
    ];
  }
  if (q.includes('d1AnalyticsAdaptiveGroups')) {
    if (cf.refuseD1) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ data: null, errors: [{ message: 'not authorized for that account' }] }));
      return;
    }
    account.d = [
      { sum: { rowsRead: 250000, rowsWritten: 900 }, dimensions: { date: '2026-01-05' } },
      { sum: { rowsRead: 1000000, rowsWritten: 100 }, dimensions: { date: '2026-01-06' } },
    ];
  }
  if (q.includes('r2OperationsAdaptiveGroups')) {
    account.ops = [
      { sum: { requests: 2000 }, dimensions: { actionType: 'PutObject' } },
      { sum: { requests: 500 }, dimensions: { actionType: 'ListObjects' } },
      { sum: { requests: 30000 }, dimensions: { actionType: 'GetObject' } },
      { sum: { requests: 70 }, dimensions: { actionType: 'DeleteObject' } },   // free
    ];
    account.store = [
      { max: { payloadSize: 120e6, metadataSize: 3e6 }, dimensions: { bucketName: 'qb-td-data', date: '2026-01-06' } },
      { max: { payloadSize: 90e6, metadataSize: 2e6 }, dimensions: { bucketName: 'qb-td-data', date: '2026-01-05' } },
    ];
  }
  res.writeHead(200, { 'Content-Type': 'application/json' })
    .end(JSON.stringify({ data: { viewer: { accounts: [account] } }, errors: null }));
}

// Alerts ride on ctx.waitUntil: they are sent just after the response the
// caller already has, so an assertion waits for the sink to settle rather
// than reading it the instant the fetch resolves.
async function until(cond, ms = 5000) {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 50));
  return cond();
}
// Nothing more arrived in the window an alert would have arrived in.
async function quiet(ms = 1500) {
  const before = log.length + boardLog.length;
  await new Promise((resolve) => setTimeout(resolve, ms));
  return log.length + boardLog.length === before;
}
const embed = (id) => (channel.get(id) && channel.get(id).embeds && channel.get(id).embeds[0]) || {};
const status = (id) => String(embed(id).description || '').split('\n')[0];
const titles = () => [...channel.keys()].map((id) => embed(id).title + ' / ' + status(id));
// The hourly trigger, as wrangler dev --test-scheduled exposes it.
async function hourly() {
  const res = await fetch(BASE + '/__scheduled?cron=' + encodeURIComponent('0 * * * *'));
  if (!res.ok) throw new Error('cron trigger failed (' + res.status + ')');
  await res.text();
}
const DAY = 24 * 3600 * 1000;

// The board as last posted or edited: its cards ("▶ Started") and
// sections ("Running (2)") by title.
const boardNow = () => board.get(lastBoard) || { embeds: [] };
const boardEmbed = (prefix) => boardNow().embeds.find((e) => String(e.title).startsWith(prefix)) || {};
const section = (prefix) => String(boardEmbed(prefix).description || '');
const cards = () => boardNow().embeds.filter((e) => String(e.title).startsWith('▶ ')).map((e) => e.title);
const boardPosts = () => boardLog.filter((c) => c.method === 'POST').length;
const boardEdits = () => boardLog.filter((c) => c.method === 'PATCH').length;
const simCount = () => Number((/^Sims \((\d+)\)$/.exec(boardEmbed('Sims (').title || '') || [])[1]);

const MATCH = JSON.stringify({
  tossups_read: 20, _round: 1,
  match_teams: [
    { team: { name: 'Alpha' }, bonus_points: 30,
      match_players: [{ player: { name: 'Ann' }, tossups_heard: 20,
        answer_counts: [{ number: 3, answer: { value: 10 } }] }] },
    { team: { name: 'Beta' }, bonus_points: 0,
      match_players: [{ player: { name: 'Bob' }, tossups_heard: 20,
        answer_counts: [{ number: 1, answer: { value: 10 } }] }] },
  ],
});

// Other suites leave closed (backdated) tournaments behind on a shared
// local database, and the hourly run would archive them. Retire whatever
// is already there, as the migration does for a production database.
d1exec('UPDATE tournaments SET wrapped = 1');

/* ----- created ----- */

// a board to start from: the very first one marks nothing
await hourly();
await quiet();

const slug = 'alert-' + Math.random().toString(36).slice(2, 8);
let r = await call('/api/tournaments', { method: 'POST', json: { name: 'Alert E2E', slug } });
ok('create tournament', r.status === 200 && r.body.admin_secret.length >= 10, r.body);
const A = '/a/' + r.body.admin_secret;
const adminSecret = r.body.admin_secret;
const tid = r.body.id;

ok('creation posts the board, the tournament under Setting up',
  await until(() => board.size === 1 && section('Setting up').includes('Alert E2E')), boardLog);
ok('and no message of its own', await quiet() && channel.size === 0, titles());
ok('above the board, what changed', /^\*\*New:\*\* Alert E2E$/m.test(boardNow().content || ''), boardNow().content);
ok('and a card for it at the top, its line as in the list', boardNow().embeds[0].title === '▶ New'
  && section('▶ New') === section('Setting up').split('\n').find((l) => l.includes('Alert E2E')), boardNow().embeds);
ok('linking the public page', section('▶ New').includes('/t.html?t=' + slug + ')'), section('▶ New'));
ok('the tournament has no message id', d1row(`SELECT alert_msg FROM tournaments WHERE id = ${tid}`).alert_msg === null);

/* ----- rooms ----- */

r = await call(A + '/buckets', { method: 'POST', json: { room_name: 'Room 1' } });
ok('create bucket', r.status === 200 && r.body.secret.length >= 10, r.body);
const room1 = r.body.secret;
r = await call(A + '/buckets', { method: 'POST', json: { room_name: 'Room 2' } });
const room2 = r.body.secret;
ok('adding rooms does not alert', await quiet(), boardLog);

/* ----- started ----- */

// Discord notifies on a post, not an edit: starting posts the board afresh
let posted = boardPosts();
r = await call(A + '/start', { method: 'POST' });
ok('start the tournament', r.status === 200, r.body);
ok('starting posts the board again, the old one deleted: the tournament under Running',
  await until(() => boardPosts() === posted + 1 && board.size === 1 && section('Running').includes('Alert E2E')
    && !section('Setting up').includes('Alert E2E')), boardLog);
ok('above it, what changed', /^\*\*Started:\*\* Alert E2E$/m.test(boardNow().content || ''), boardNow().content);
ok('and only that is carded', cards().join() === '▶ Started' && section('▶ Started').includes('Alert E2E'), cards());
ok('the lists themselves are unmarked', !boardNow().embeds.filter((e) => !e.title.startsWith('▶')).some((e) => e.description.includes('▶')), boardNow().embeds);
ok('still no message of its own', channel.size === 0, titles());
r = await call(A + '/start', { method: 'POST' });
ok('a second start is refused and does not alert', r.status === 409 && (await quiet()), [r.status, boardLog.length]);

// the TD's own page is not told about the operator's bookkeeping
r = await call(A);
ok('the admin route does not expose the alert columns',
  r.status === 200 && !('alert_msg' in r.body.tournament) && !('wrapped' in r.body.tournament),
  Object.keys(r.body.tournament || {}));

/* ----- games are not news ----- */

const [u1, u2] = await Promise.all([
  call(`/b/${room1}/upload?round=1&name=Round_1_Alpha_Beta.qbj`, { method: 'POST', body: MATCH }),
  call(`/b/${room2}/upload?round=1&name=Round_1_Alpha_Beta.qbj`, { method: 'POST', body: MATCH }),
]);
ok('both rooms upload fine', u1.status === 200 && u2.status === 200, [u1.status, u2.status]);
ok('uploads do not alert', await quiet(), boardLog);

/* ----- sims are counted, quietly ----- */

{
  const sims = simCount();
  const posts = boardPosts();
  const edits = boardEdits();
  const keep = boardNow().content;
  const s = await call('/api/tournaments', { method: 'POST', json: { name: 'Sim E2E', slug: 'qbtd-sim-' + Math.random().toString(36).slice(2, 8) } });
  ok('a sim starts', s.status === 200, s.body);
  ok('the board counts it, by an edit, which does not notify',
    await until(() => simCount() === sims + 1) && boardPosts() === posts && boardEdits() === edits + 1, boardLog);
  ok('a sim is never listed', !JSON.stringify(boardNow()).includes('Sim E2E'), boardNow());
  ok('the edit keeps what the board was posted for', boardNow().content === keep && cards().join() === '▶ Started', [boardNow().content, cards()]);
}

/* ----- finished ----- */

// games coming in are not news to the board either
const boardCalls = boardLog.length;
await hourly();
ok('an hour with no tournament moving leaves the board alone', await quiet() && boardLog.length === boardCalls, boardLog);

// its 72 hours ran out an hour ago
posted = boardPosts();
d1exec(`UPDATE tournaments SET started = ${Date.now() - 3 * DAY - 3600 * 1000} WHERE id = ${tid}`);
await hourly();
ok('the hourly look posts the board: the tournament under Finished, with its games',
  await until(() => boardPosts() === posted + 1 && section('Finished').includes('Alert E2E') && section('Finished').includes('2 games')), boardNow());
ok('what changed, above it and carded', /^\*\*Finished:\*\* Alert E2E$/m.test(boardNow().content || '') && cards().join() === '▶ Finished', [boardNow().content, cards()]);
ok('beside it, the Archive link', section('▶ Finished').includes('/go/archive/' + slug + ')'), section('▶ Finished'));
ok('no message of its own', channel.size === 0, titles());
ok('a tournament outside a set is never archived without a person', issues.length === 0, issues);
await hourly();
ok('a second hourly run says nothing more', await quiet(), boardLog);

// never started: its setup week ran out, and that is not news — it leaves
// the board by an edit
const slugU = 'alert-' + Math.random().toString(36).slice(2, 8);
r = await call('/api/tournaments', { method: 'POST', json: { name: 'Unused E2E', slug: slugU } });
const tidU = r.body.id;
const secretU = r.body.admin_secret;
ok('a second tournament reposts the board', await until(() => section('▶ New').includes('Unused E2E')), cards());
posted = boardPosts();
let edited = boardEdits();
d1exec(`UPDATE tournaments SET created = ${Date.now() - 8 * DAY} WHERE id = ${tidU}`);
await hourly();
ok('an unused tournament leaves the board by an edit, which does not notify',
  await until(() => boardEdits() === edited + 1) && boardPosts() === posted && !section('Setting up').includes('Unused E2E'), boardLog);
// it was what the board was posted for: its card and the line above go with it
ok('and takes its card with it', !boardNow().content && cards().length === 0, [boardNow().content, cards()]);

// a tournament that closed long ago is off the board altogether
const slugO = 'alert-' + Math.random().toString(36).slice(2, 8);
r = await call('/api/tournaments', { method: 'POST', json: { name: 'Old E2E', slug: slugO } });
const tidO = r.body.id;
const secretO = r.body.admin_secret;
await call('/a/' + secretO + '/start', { method: 'POST' });
await until(() => section('Running').includes('Old E2E'));
posted = boardPosts();
d1exec(`UPDATE tournaments SET created = ${Date.now() - 40 * DAY}, started = ${Date.now() - 30 * DAY} WHERE id = ${tidO}`);
await hourly();
ok('a tournament closed weeks ago leaves quietly, never shown finished',
  await until(() => !section('Running').includes('Old E2E')) && boardPosts() === posted && !section('Finished').includes('Old E2E'), boardNow());

/* ----- a question set: a message of its own ----- */

{
  const setSlug = 'alert-set-' + Math.random().toString(36).slice(2, 8);
  const sr = await call('/api/sets', { method: 'POST', json: { name: 'Alert Set', slug: setSlug } });
  ok('a new set posts its own message', await until(() => titles().includes('Alert Set / Status: New set')), titles());
  const setMsg = [...channel.keys()].find((id) => embed(id).title === 'Alert Set');
  ok('naming its slug', embed(setMsg).description === 'Status: New set\n`' + setSlug + '`', embed(setMsg));

  /* ----- a set's site: archived without asking, once ARCHIVE_TOKEN is set ----- */

  const SS = '/s/' + sr.body.admin_secret;
  const inv = await call(`${SS}/mirrors`, { method: 'POST', json: { name: 'Elm Hall', host: 'Elm Hall' } });
  const started = await call('/i/' + inv.body.invite, { method: 'POST', json: {} });
  ok('a set\'s site starts', started.status === 200 && started.body.name === 'Alert Set @ Elm Hall', started.body);
  ok('it is on the board, not in a message of its own',
    await until(() => section('▶ New').includes('Alert Set \\@ Elm Hall')) && channel.size === 1, titles());
  const SA = '/a/' + started.body.admin_secret;
  const room = (await call(SA + '/buckets', { method: 'POST', json: { room_name: 'Room 1' } })).body.secret;
  await call(SA + '/start', { method: 'POST' });
  await call(`/b/${room}/upload?round=1&name=Round_1_Alpha_Beta.qbj`, { method: 'POST', body: MATCH });
  d1exec(`UPDATE tournaments SET started = ${Date.now() - 3 * DAY - 3600 * 1000} WHERE id = ${started.body.id}`);
  const had = issues.length;
  await hourly();
  await until(() => section('▶ Finished').includes('Alert Set \\@ Elm Hall'));
  if (AUTO) {
    ok('the wrap-up opens the site\'s archive issue itself', await until(() => issues.length === had + 1)
      && issues[issues.length - 1].auth === 'Bearer e2e-archive' && issues[issues.length - 1].body.title === 'Archive Alert Set @ Elm Hall'
      && issues[issues.length - 1].body.body.split('\n').slice(2, 5).join('|') === 'host: Elm Hall|set: Alert Set|site: Elm Hall', issues);
    ok('the board says it is archived', /Alert Set \\@ Elm Hall.* · auto-archived/.test(section('Finished')), section('Finished'));
    ok('the site is marked wrapped, so it is archived once',
      d1row(`SELECT wrapped FROM tournaments WHERE id = ${started.body.id}`).wrapped === 1);
    await hourly();
    ok('a second hourly run opens no second issue', await quiet() && issues.length === had + 1, issues);
  } else {
    ok('without ARCHIVE_TOKEN nothing is archived', issues.length === had, issues);
    ok('and the board has an Archive link', /Alert Set \\@ Elm Hall.*\[Archive\]\([^)]*\/go\/archive\//.test(section('Finished')), section('Finished'));
    const go = await fetch(`${BASE}/go/archive/${started.body.slug}`, { redirect: 'manual' });
    const to = go.headers.get('location') || '';
    ok('which goes on to the pre-filled issue', go.status === 302 && to.startsWith('https://github.com/qbsuite/qb-td/issues/new?')
      && new URL(to).searchParams.get('body').includes('site: Elm Hall'), [go.status, to.slice(0, 80)]);
    ok('a tournament without a public page has no such link', (await fetch(`${BASE}/go/archive/no-such-slug`, { redirect: 'manual' })).status === 404);
  }
}

/* ----- the Monday usage digest ----- */

async function monday() {
  const res = await fetch(BASE + '/__scheduled?cron=' + encodeURIComponent('0 15 * * MON'));
  if (!res.ok) throw new Error('cron trigger failed (' + res.status + ')');
  await res.text();
}
const digests = () => [...channel.keys()].filter((id) => String(embed(id).title).startsWith('Usage, '));
{
  const before = digests().length;
  await monday();
  ok('the digest posts one message', await until(() => digests().length === before + 1), titles());
  const d = embed(digests().pop());
  const text = d.description || '';
  ok('it is titled with the week it covers', /^Usage, \d{4}-\d\d-\d\d to \d{4}-\d\d-\d\d$/.test(d.title), d.title);
  ok('it leads with a status', text.split('\n')[0] === 'Status: Worth watching', text);
  ok('Worker requests: the week, and the busiest day against the daily limit',
    text.includes('**Worker requests:** 46,500 this week, busiest day 45,000 (45.0% of 100,000 a day)'), text);
  ok('D1 rows read', text.includes('**D1 rows read:** 1,250,000 this week, busiest day 1,000,000 (20.0% of 5,000,000 a day)'), text);
  ok('D1 rows written', text.includes('**D1 rows written:** 1,000 this week, busiest day 900 (0.9% of 100,000 a day)'), text);
  ok('R2 storage is each bucket at its newest day', text.includes('**R2 storage:** 123.0 MB (1.2% of 10 GB)'), text);
  ok('R2 operations by class, deletes not counted',
    text.includes('writes 2,500 (0.3% of 1,000,000 a month), reads 30,000 (0.3% of 10,000,000 a month)'), text);
  ok('the token went to Cloudflare as a bearer, and only there',
    cf.calls.length === 3 && cf.calls.every((x) => x.auth === 'Bearer e2e-token')
      && !JSON.stringify(log).includes('e2e-token'), cf.calls.map((x) => x.auth));
  ok('each query covers the last seven full days',
    cf.calls.every((x) => /date_geq:"\d{4}-\d\d-\d\d", date_leq:"\d{4}-\d\d-\d\d"/.test(x.query)), cf.calls[0].query);

  // a section Cloudflare refuses is named, and the rest still arrives
  cf.refuseD1 = true;
  await monday();
  ok('a refused section does not sink the digest', await until(() => digests().length === before + 2), titles());
  const text2 = embed(digests().pop()).description || '';
  ok('it says which section, and why',
    text2.includes('**D1:** unavailable (not authorized for that account)') && text2.includes('**Worker requests:** 46,500'), text2);
  cf.refuseD1 = false;
}

/* ----- what must never go out ----- */

const sent = JSON.stringify([log, [...board.values()]]);
ok('no admin secret in any alert',
  !sent.includes(adminSecret) && !sent.includes(secretU) && !sent.includes(secretO));
ok('no room secret in any alert', !sent.includes(room1) && !sent.includes(room2));

/* ----- a webhook that is down ----- */

// The board is a nicety; the tournament it rode on is not. With nothing
// listening, creation, start, upload and the hourly run must all still work.
await new Promise((resolve) => sink.close(resolve));
const slug2 = 'alert-' + Math.random().toString(36).slice(2, 8);
r = await call('/api/tournaments', { method: 'POST', json: { name: 'Sink Down', slug: slug2 } });
ok('creation survives a dead webhook', r.status === 200 && r.body.id > 0, r.body);
const tid2 = r.body.id;
const A2 = '/a/' + r.body.admin_secret;
r = await call(A2 + '/start', { method: 'POST' });
ok('starting survives a dead webhook', r.status === 200 && r.body.started > 0, r.body);
r = await call(A2 + '/buckets', { method: 'POST', json: { room_name: 'Room 1' } });
r = await call(`/b/${r.body.secret}/upload?round=1&name=Round_1_Alpha_Beta.qbj`,
  { method: 'POST', body: MATCH });
ok('upload survives a dead webhook', r.status === 200 && r.body.error === null, r.body);
d1exec(`UPDATE tournaments SET started = ${Date.now() - 3 * DAY - 3600 * 1000} WHERE id = ${tid2}`);
await hourly();
ok('the hourly run survives a dead webhook', (await fetch(BASE + '/pub/nope')).status === 404);
await monday();
ok('the digest survives a dead webhook and a dead Cloudflare', (await fetch(BASE + '/pub/nope')).status === 404);
ok('the ordinary tick still runs', (await fetch(BASE + '/__scheduled')).ok);

summary('alerts e2e');
