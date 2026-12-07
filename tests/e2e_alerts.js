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
// What it pins down: a tournament has one message, which follows it from
// New to Started to Finished (each step a fresh post, the old one
// deleted); games coming in announce nothing; the hourly wrap-up
// summarizes a closed tournament once and quietly relabels one that was
// never started; the Monday digest reports the week's usage against the
// Free plan's limits, and says so when Cloudflare refuses a section; no
// credential ever leaves the Worker; and a webhook that is refusing
// connections cannot fail the request it rode on.

import { createServer } from 'node:http';
import { BASE, call, d1exec, d1row, ok, summary } from './e2e_lib.js';

const HOOK_PORT = Number(process.env.QBTD_HOOK_PORT || 8798);

const channel = new Map();   // message id -> its current body
const log = [];              // every call the Worker made: { method, id, body }
// The board (worker.js "The board") shares the channel; its traffic is
// kept apart from the alerts'. Each change posts a new board and deletes
// the one before.
const issues = [];           // archive issues the Worker opened
const AUTO = process.env.QBTD_AUTO_ARCHIVE === '1';
const board = new Map();
let lastBoard = null;          // the board as last posted or edited
const boardLog = [];
const isBoard = (body) => Boolean(body && Array.isArray(body.embeds) && body.embeds.length === 4
  && /^Setting up \(/.test(body.embeds[0].title || ''));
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
  const before = log.length;
  await new Promise((resolve) => setTimeout(resolve, ms));
  return log.length === before;
}
const embed = (id) => (channel.get(id) && channel.get(id).embeds && channel.get(id).embeds[0]) || {};
const buttonUrls = (id) => ((channel.get(id) && channel.get(id).components) || []).flatMap((r) => r.components.map((c) => c.url));
const status = (id) => String(embed(id).description || '').split('\n')[0];
const titles = () => [...channel.keys()].map((id) => embed(id).title + ' / ' + status(id));
const posts = () => log.filter((c) => c.method === 'POST').length;
const msgOf = (tid) => d1row(`SELECT alert_msg FROM tournaments WHERE id = ${tid}`).alert_msg;
// The hourly trigger, as wrangler dev --test-scheduled exposes it.
async function hourly() {
  const res = await fetch(BASE + '/__scheduled?cron=' + encodeURIComponent('0 * * * *'));
  if (!res.ok) throw new Error('cron trigger failed (' + res.status + ')');
  await res.text();
}
const DAY = 24 * 3600 * 1000;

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
// local database, and the hourly run would summarize them into this
// suite's channel. Retire whatever is already there, as the migration
// does for a production database.
d1exec('UPDATE tournaments SET wrapped = 1');

/* ----- created ----- */

const slug = 'alert-' + Math.random().toString(36).slice(2, 8);
let r = await call('/api/tournaments', { method: 'POST', json: { name: 'Alert E2E', slug } });
ok('create tournament', r.status === 200 && r.body.admin_secret.length >= 10, r.body);
const A = '/a/' + r.body.admin_secret;
const adminSecret = r.body.admin_secret;
const tid = r.body.id;

ok('creation posts one message', (await until(() => channel.size === 1)) && posts() === 1, titles());
const created = [...channel.keys()][0];
ok('its title is the tournament name', embed(created).title === 'Alert E2E', titles());
ok('then its status', status(created) === 'Status: New tournament', embed(created));
ok('then a button to the public page',
  buttonUrls(created)[0].endsWith('/t.html?t=' + slug), channel.get(created));
ok('the post asked for the message back, and to keep its buttons',
  log[0].url.includes('wait=true') && log[0].url.includes('with_components=true'), log[0].url);
ok('the message id is remembered', await until(() => msgOf(tid) === created), msgOf(tid));
const boardNow = () => board.get(lastBoard) || { embeds: [] };
const boardSection = (i) => String((boardNow().embeds[i] || {}).description || '');
ok('the board is posted beside it, the tournament under Setting up',
  await until(() => board.size === 1 && boardSection(0).includes('Alert E2E')), boardLog);

/* ----- rooms ----- */

r = await call(A + '/buckets', { method: 'POST', json: { room_name: 'Room 1' } });
ok('create bucket', r.status === 200 && r.body.secret.length >= 10, r.body);
const room1 = r.body.secret;
r = await call(A + '/buckets', { method: 'POST', json: { room_name: 'Room 2' } });
const room2 = r.body.secret;
ok('adding rooms does not alert', await quiet(), log.length);

/* ----- started ----- */

// created and started are different news: starting posts afresh (Discord
// notifies on a post, not an edit) and takes the "New" message away
r = await call(A + '/start', { method: 'POST' });
ok('start the tournament', r.status === 200, r.body);
ok('starting posts a new message', await until(() => posts() === 2), log.map((c) => c.method));
ok('the channel still has one message for it',
  (await until(() => channel.size === 1 && !channel.has(created))), [...channel.keys()]);
const startedMsg = [...channel.keys()][0];
ok('it says the tournament started',
  embed(startedMsg).title === 'Alert E2E' && status(startedMsg) === 'Status: Started', titles());
ok('with the public page button under it',
  buttonUrls(startedMsg)[0].endsWith('/t.html?t=' + slug), channel.get(startedMsg));
ok('the new message id is remembered', await until(() => msgOf(tid) === startedMsg), msgOf(tid));
ok('the board is posted again, the old one deleted: the tournament under Running',
  await until(() => board.size === 1 && boardSection(1).includes('Alert E2E') && !boardSection(0).includes('Alert E2E')), boardLog);
ok('above it, what changed; on its line, a mark', /^\*\*Started:\*\* Alert E2E$/m.test(boardNow().content || '')
  && boardSection(1).split('\n').find((l) => l.includes('Alert E2E')).startsWith('**▶** '), [boardNow().content, boardSection(1)]);
r = await call(A + '/start', { method: 'POST' });
ok('a second start is refused and does not alert', r.status === 409 && (await quiet()), [r.status, log.length]);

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
ok('uploads do not alert', await quiet(), log.length);

/* ----- the wrap-up ----- */

// games coming in are not news to the board either
const boardCalls = boardLog.length;
await hourly();
ok('a running tournament is not wrapped up', await quiet(), titles());
ok('an hour with no tournament moving leaves the board alone', boardLog.length === boardCalls, boardLog);

// its 72 hours ran out an hour ago
d1exec(`UPDATE tournaments SET started = ${Date.now() - 3 * DAY - 3600 * 1000} WHERE id = ${tid}`);
await hourly();
ok('the wrap-up posts a new message', await until(() => posts() === 3), log.map((c) => c.method));
ok('and it is again the only one', await until(() => channel.size === 1 && !channel.has(startedMsg)), [...channel.keys()]);
const done = [...channel.keys()][0];
ok('it says the tournament finished',
  embed(done).title === 'Alert E2E' && status(done) === 'Status: Finished', titles());
ok('the board moves it to Finished, and says so', await until(() => boardSection(2).includes('Alert E2E') && boardSection(2).includes('2 games')
  && /\*\*Finished:\*\* Alert E2E/.test(boardNow().content || '')), boardNow());
ok('it counts rooms, games and rounds',
  embed(done).description.includes('2 rooms, 2 games, 1 round'), embed(done).description);
ok('it says how to archive it',
  embed(done).description.includes('node tools/archive.mjs add ' + slug)
    || buttonUrls(done).some((u) => u.includes(encodeURIComponent('slug: ' + slug))), channel.get(done));
ok('a tournament outside a set is never archived without a person', issues.length === 0, issues);
ok('the tournament is marked wrapped',
  d1row(`SELECT wrapped FROM tournaments WHERE id = ${tid}`).wrapped === 1);
await hourly();
ok('a second hourly run says nothing more', await quiet(), titles());

// never started: its setup week ran out, and that is not news — the "New"
// message is relabelled where it stands
const slugU = 'alert-' + Math.random().toString(36).slice(2, 8);
r = await call('/api/tournaments', { method: 'POST', json: { name: 'Unused E2E', slug: slugU } });
const tidU = r.body.id;
const secretU = r.body.admin_secret;
ok('a second tournament gets its own message', await until(() => channel.size === 2), titles());
const unusedMsg = [...channel.keys()].find((id) => id !== done);
const before = posts();
d1exec(`UPDATE tournaments SET created = ${Date.now() - 8 * DAY} WHERE id = ${tidU}`);
await hourly();
ok('an unused tournament is relabelled in place',
  (await until(() => status(unusedMsg) === 'Status: Never started')) && posts() === before
    && embed(unusedMsg).title === 'Unused E2E',
  titles());
ok('by an edit, which does not notify', log[log.length - 1].method === 'PATCH', log[log.length - 1].method);

// a tournament that closed long ago is left alone (the webhook was off, or
// the row predates the columns): no backlog on the day alerts go on
const slugO = 'alert-' + Math.random().toString(36).slice(2, 8);
r = await call('/api/tournaments', { method: 'POST', json: { name: 'Old E2E', slug: slugO } });
const tidO = r.body.id;
const secretO = r.body.admin_secret;
await until(() => channel.size === 3);
await call('/a/' + secretO + '/start', { method: 'POST' });
await until(() => titles().includes('Old E2E / Status: Started'));
d1exec(`UPDATE tournaments SET created = ${Date.now() - 40 * DAY}, started = ${Date.now() - 30 * DAY} WHERE id = ${tidO}`);
await hourly();
ok('a tournament closed weeks ago is not summarized',
  (await quiet()) && titles().includes('Old E2E / Status: Started'), titles());

/* ----- a set's site: archived without asking, once ARCHIVE_TOKEN is set ----- */

{
  const sr = await call('/api/sets', { method: 'POST', json: { name: 'Alert Set', slug: 'alert-set-' + Math.random().toString(36).slice(2, 8) } });
  const SS = '/s/' + sr.body.admin_secret;
  const inv = await call(`${SS}/mirrors`, { method: 'POST', json: { name: 'Elm Hall', host: 'Elm Hall' } });
  const started = await call('/i/' + inv.body.invite, { method: 'POST', json: {} });
  ok('a set\'s site starts', started.status === 200 && started.body.name === 'Alert Set @ Elm Hall', started.body);
  const SA = '/a/' + started.body.admin_secret;
  const room = (await call(SA + '/buckets', { method: 'POST', json: { room_name: 'Room 1' } })).body.secret;
  await call(SA + '/start', { method: 'POST' });
  await call(`/b/${room}/upload?round=1&name=Round_1_Alpha_Beta.qbj`, { method: 'POST', body: MATCH });
  d1exec(`UPDATE tournaments SET started = ${Date.now() - 3 * DAY - 3600 * 1000} WHERE id = ${started.body.id}`);
  const had = issues.length;
  await hourly();
  const siteMsg = () => [...channel.keys()].find((id) => embed(id).title === 'Alert Set @ Elm Hall' && /Finished/.test(status(id)));
  await until(() => siteMsg());
  if (AUTO) {
    ok('the wrap-up opens the site\'s archive issue itself', issues.length === had + 1
      && issues[issues.length - 1].auth === 'Bearer e2e-archive' && issues[issues.length - 1].body.title === 'Archive Alert Set @ Elm Hall'
      && issues[issues.length - 1].body.body.split('\n').slice(2, 5).join('|') === 'host: Elm Hall|set: Alert Set|site: Elm Hall', issues);
    ok('and its alert says so, linking to it', status(siteMsg()) === 'Status: Finished, archiving'
      && buttonUrls(siteMsg()).some((u) => u.endsWith('/issues/' + issues.length)), channel.get(siteMsg()));
    ok('the board says it is archived', await until(() => /Alert Set \\@ Elm Hall.* · auto-archived/.test(boardSection(2))), boardSection(2));
  } else {
    ok('without ARCHIVE_TOKEN a set\'s site gets the Archive it button', issues.length === had
      && buttonUrls(siteMsg()).some((u) => u.includes(encodeURIComponent('set: Alert Set'))), channel.get(siteMsg()));
    ok('and an Archive link on the board', await until(() => /Alert Set \\@ Elm Hall.*\[Archive\]\([^)]*\/go\/archive\//.test(boardSection(2))), boardSection(2));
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

const sent = JSON.stringify(log);
ok('no admin secret in any alert',
  !sent.includes(adminSecret) && !sent.includes(secretU) && !sent.includes(secretO));
ok('no room secret in any alert', !sent.includes(room1) && !sent.includes(room2));

/* ----- a webhook that is down ----- */

// The alert is a nicety; the tournament it rode on is not. With nothing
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
ok('the hourly run survives a dead webhook',
  await until(() => d1row(`SELECT wrapped FROM tournaments WHERE id = ${tid2}`).wrapped === 1));
await monday();
ok('the digest survives a dead webhook and a dead Cloudflare', (await fetch(BASE + '/pub/nope')).status === 404);
ok('the ordinary tick still runs', (await fetch(BASE + '/__scheduled')).ok);

summary('alerts e2e');
