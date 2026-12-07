// e2e_sets.js — end-to-end test of question sets against a locally
// running Worker (same setup as e2e_worker.js, migrate-sets.sql applied):
//   node tests/e2e_sets.js
//
// Editor -> invite -> mirror TD -> moderator -> set-wide reads: a set's
// packets uploaded once, a mirror started from an invite (or an existing
// tournament joined to the set) and running on them — on the rounds its
// TD chooses — a mid-season packet fix reaching only the rounds not yet
// opened, question maps following questions across versions, and the
// games (and game files) coming back through the set routes. Last, a set
// at 20 mirrors: its packet changes reach each one, and (on a metered
// Worker) cost the same D1 queries as at 2.

import { buzzSettings, buzzToken } from '../app/js/buzzkey.js';
import { BASE, storedCred, d1row, d1exec, r2get, r2put, call, fetchRetry, maxAge, tick, ok, summary } from './e2e_lib.js';

const packet = (marker, category) => JSON.stringify({
  tossups: [
    { question: `For ten points, ${marker} one.`, answer: '<b><u>First</u></b>', category, subcategory: 'American' },
    { question: `For ten points, ${marker} two.`, answer: '<b><u>Second</u></b>', category: 'Science', subcategory: 'Physics' },
  ],
  bonuses: [
    { leadin: `${marker} bonus`, parts: ['a', 'b', 'c'], answers: ['x', 'y', 'z'], values: [10, 10, 10], category },
  ],
});

const game = (round, a, b) => JSON.stringify({
  tossups_read: 20, _round: round,
  match_teams: [
    { team: { name: a }, bonus_points: 20,
      match_players: [{ player: { name: 'Ann' }, tossups_heard: 20,
        answer_counts: [{ number: 2, answer: { value: 10 } }] }] },
    { team: { name: b }, bonus_points: 0,
      match_players: [{ player: { name: 'Bob' }, tossups_heard: 20,
        answer_counts: [{ number: 1, answer: { value: 10 } }] }] },
  ],
});

const text = async (path, headers) => {
  const res = await fetch(BASE + path, { headers });
  return { status: res.status, body: await res.text() };
};
const rnd = () => Math.random().toString(36).slice(2, 8);

// Every run of this suite starts a few mirrors from one IP, and the
// Worker caps those per IP per day (START_PER_IP_DAY): earlier runs'
// mirrors are handed to another IP so the cap counts only this run.
d1exec("UPDATE tournaments SET creator_ip = 'earlier-run' WHERE set_id IS NOT NULL");

/* ---------- the set ---------- */

let r = await call('/s/abcdefghjkmnpqrstuvw');
ok('bad set link 404', r.status === 404);

const setSlug = 'e2e-set-' + rnd();
r = await call('/api/sets', { method: 'POST', json: { name: 'E2E Set', slug: setSlug } });
ok('create set', r.status === 200 && r.body.admin_secret.length >= 10, r.body);
ok('set link lives two years', r.body.closes > Date.now() + 729 * 24 * 3600 * 1000
  && r.body.closes < Date.now() + 731 * 24 * 3600 * 1000, r.body.closes);
const setSecret = r.body.admin_secret;
const sid = r.body.id;
let S = '/s/' + setSecret;

r = await call('/api/sets', { method: 'POST', json: { name: 'dupe', slug: setSlug } });
ok('duplicate set slug rejected', r.status === 409);
r = await call('/api/sets', { method: 'POST', json: { name: 'x', slug: 'No Good' } });
ok('bad set slug rejected', r.status === 400);
// the home page sends no URL name: it comes from the name, -2 when taken
{
  const nm = 'E2E Auto ' + rnd();
  const base = nm.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  r = await call('/api/sets', { method: 'POST', json: { name: nm } });
  ok('a set with no URL name gets one from its name', r.status === 200 && r.body.slug === base, r.body);
  r = await call('/api/sets', { method: 'POST', json: { name: nm } });
  ok('the same name again moves on to -2', r.status === 200 && r.body.slug === base + '-2', r.body);
  r = await call('/api/sets', { method: 'POST', json: { name: '' } });
  ok('still no set without a name', r.status === 400 && r.body.error === 'name required', r.body);
  // these two don't count against the run's daily set limit
  d1exec("UPDATE sets SET creator_ip = 'earlier-run' WHERE name LIKE 'E2E Auto %'");
}

r = await call(S);
ok('set detail', r.status === 200 && r.body.set.slug === setSlug && r.body.packets.length === 0, r.body);
ok('set detail omits credentials', r.body.set.admin_secret === undefined
  && r.body.set.admin_wrap === undefined && r.body.set.creator_ip === undefined, r.body.set);
ok('set credential stored hashed',
  d1row(`SELECT admin_secret FROM sets WHERE id = ${sid}`).admin_secret === storedCred(setSecret));

// packets: every upload is a version
r = await call(`${S}/packet?packet=1&name=Round1.json`, { method: 'POST', body: packet('SETSECRET-R1V1', 'History') });
ok('upload set packet', r.status === 200 && r.body.version === 1 && r.body.mirrors === 0, r.body);
r = await call(`${S}/packet?packet=2&name=Round2.json`, { method: 'POST', body: packet('SETSECRET-R2V1', 'Literature') });
ok('upload second round', r.status === 200 && r.body.version === 1, r.body);
r = await call(`${S}/packet?packet=0&name=x.json`, { method: 'POST', body: '{}' });
ok('bad round rejected', r.status === 400);

const r1v1 = d1row(`SELECT r2_key FROM set_packets WHERE set_id = ${sid} AND packet = 1 AND version = 1`).r2_key;
ok('set packets live under the set prefix', r1v1.startsWith(`s/${sid}/packet/1/v1-`), r1v1);
ok('set packet encrypted at rest', !r2get(r1v1).toString('latin1').includes('SETSECRET'));
{
  const dl = await text(`${S}/file?packet=1&v=1`);
  ok('editor downloads a packet version', dl.status === 200 && dl.body.includes('SETSECRET-R1V1'), dl.status);
  const none = await text(`${S}/file?packet=1&v=9`);
  ok('unknown version 404', none.status === 404);
}
r = await call(`${S}/packet/status`, { method: 'POST', json: { packet: 1, v: 1, warnings: 2 } });
ok('record a parse review', r.status === 200, r.body);
r = await call(`${S}/packet/status`, { method: 'POST', json: { packet: 1, v: 1, checked: true } });
r = await call(S);
ok('packets carry their review state',
  r.body.packets[0].warnings === 2 && typeof r.body.packets[0].checked === 'number' && r.body.packets[1].checked === null, r.body.packets);
r = await call(`${S}/packet/status`, { method: 'POST', json: { packet: 9, v: 1, checked: true } });
ok('a review needs its packet', r.status === 404);
r = await call(`${S}/cats`);
ok('set category map keyed by round and version', r.status === 200
  && r.body.packets['1']['1'].t[0].c === 'History' && r.body.packets['2']['1'].b[0].c === 'Literature', r.body);

// question identity: a version's question map rides in the (public,
// text-free) category map; the ledger it was matched against is question
// text, kept under the set's key
r = await call(S + '/ledger');
ok('no ledger yet', r.status === 200 && r.body === '\n', JSON.stringify(r.body));
const ledger1 = { v: 1, seq: 3, questions: { 1: { kind: 't', revs: [{ text: 'LEDGERSECRET one' }] } } };
const qmapBody = (meta, ledger) => JSON.stringify(meta) + '\n' + JSON.stringify(ledger);
r = await call(S + '/qmap', { method: 'POST', body: qmapBody({ packet: 1, v: 1, q: { t: [[1, 1], [2, 1]], b: [[3, 1]] }, etag: null }, ledger1) });
ok('record a question map', r.status === 200 && typeof r.body.etag === 'string', r.body);
const ledgerEtag = r.body.etag;
r = await call(S + '/qmap', { method: 'POST', body: qmapBody({ packet: 1, v: 1, q: { t: [], b: [] }, etag: null }, ledger1) });
ok('a stale ledger is refused', r.status === 409, r.body);
r = await call(S + '/qmap', { method: 'POST', body: qmapBody({ packet: 1, v: 1, q: { t: [[1, 'x']], b: [] }, etag: ledgerEtag }, ledger1) });
ok('a malformed question map is refused', r.status === 400, r.body);
r = await call(S + '/qmap', { method: 'POST', body: qmapBody({ packet: 1, v: 1, q: { t: [], b: [] }, etag: ledgerEtag }, 'nope') });
ok('a ledger that is not an object is refused', r.status === 400, r.body);
r = await call(S + '/qmap', { method: 'POST', body: qmapBody({ packet: 9, v: 1, q: { t: [], b: [] }, etag: ledgerEtag }, ledger1) });
ok('a question map needs its packet', r.status === 404, r.body);
r = await call(S + '/ledger');
ok('ledger reads back through the set link, etag first',
  r.body.split('\n')[0] === ledgerEtag && JSON.parse(r.body.slice(r.body.indexOf('\n') + 1)).seq === 3, r.body);
ok('ledger encrypted at rest', !r2get(`s/${sid}/ledger.json`).toString('latin1').includes('LEDGERSECRET'));
r = await call(`${S}/cats`);
ok('question map sits beside the categories', JSON.stringify(r.body.packets['1']['1'].q) === JSON.stringify({ t: [[1, 1], [2, 1]], b: [[3, 1]] })
  && r.body.packets['1']['1'].t[0].c === 'History', r.body.packets['1']);

// tiebreakers + reader format ride into every mirror
r = await call(`${S}/tiebreakers?name=tb.json`, { method: 'POST', body: packet('SETSECRET-TB', 'History') });
ok('set tiebreaker pool', r.status === 200 && r.body.tossups === 2 && r.body.bonuses === 1, r.body);
r = await call(S, { method: 'POST', json: { settings: { gameFormat: 'acf' } } });
ok('set settings saved', r.status === 200, r.body);

/* ---------- invite -> mirror ---------- */

r = await call(`${S}/mirrors`, { method: 'POST', json: { name: '', host: 'Nowhere' } });
ok('mirror needs a name', r.status === 400);
r = await call(`${S}/mirrors`, { method: 'POST', json: { name: 'Stanford mirror', event_date: '10/12' } });
ok('mirror date must be ISO', r.status === 400, r.body);
const mirrorSlug = 'e2e-mirror-' + rnd();
r = await call(`${S}/mirrors`, { method: 'POST',
  json: { name: 'Stanford mirror', slug: mirrorSlug, host: 'Stanford', event_date: '2026-10-12' } });
ok('create mirror invite', r.status === 200 && r.body.invite.length >= 10, r.body);
const invite = r.body.invite;
const mirrorId = r.body.id;

ok('invite stored hashed', d1row(`SELECT invite_secret FROM set_mirrors WHERE id = ${mirrorId}`)
  .invite_secret === storedCred(invite));
r = await call(S);
ok('editor can read the invite back', r.body.mirrors[0].invite === invite && r.body.mirrors[0].tournament === null, r.body.mirrors);

r = await call('/i/abcdefghjkmnpqrstuvw');
ok('bad invite 404', r.status === 404);
r = await call('/i/' + invite);
ok('invite describes the mirror', r.status === 200 && r.body.set === 'E2E Set' && r.body.name === 'Stanford mirror'
  && r.body.slug === mirrorSlug && r.body.packets === 2 && r.body.started === null, r.body);

// the TD names nothing: the site's label and the URL name the editor gave it
r = await call('/i/' + invite, { method: 'POST', json: { name: 'ignored', slug: 'x' } });
ok('start the mirror', r.status === 200 && r.body.admin_secret.length >= 10 && r.body.rounds === 2
  && r.body.name === 'Stanford mirror' && r.body.slug === mirrorSlug, r.body);
ok('a created mirror is an ordinary tournament: a week of setup',
  r.body.closes > Date.now() + (7 * 24 - 1) * 3600 * 1000 && r.body.closes < Date.now() + (7 * 24 + 1) * 3600 * 1000);
const A = '/a/' + r.body.admin_secret;
const tid = r.body.id;
// ...and its rooms serve nothing until its TD presses Start
r = await call(A + '/start', { method: 'POST' });
ok('start the mirror tournament', r.status === 200 && r.body.closes === r.body.started + 72 * 3600 * 1000, r.body);
const mirrorStarted = r.body.started;
// a mirror starts public like any tournament; this one's TD turns its page off
ok('a mirror starts public', (await call(A)).body.tournament.published === 1);
await call(A, { method: 'POST', json: { published: false } });

r = await call('/i/' + invite, { method: 'POST', json: { name: 'again', slug: mirrorSlug + '-2' } });
ok('an invite starts once', r.status === 409, r.body);
r = await call(S);
ok('editor sees the started mirror', r.body.mirrors[0].invite === null
  && r.body.mirrors[0].tournament.slug === mirrorSlug && r.body.mirrors[0].tournament.games === 0, r.body.mirrors);

// the mirror's dashboard: rounds prefilled, format copied, keys not leaked
r = await call(A);
ok('mirror knows its set', r.status === 200 && r.body.tournament.set.name === 'E2E Set'
  && r.body.tournament.set.slug === setSlug, r.body.tournament);
ok('mirror rounds prefilled from the set', r.body.rounds.length === 2
  && r.body.rounds[0].packet_r2_key === r1v1 && r.body.rounds[0].packet_name === 'Round1.json', r.body.rounds);
{
  const settings = JSON.parse(r.body.tournament.settings);
  ok('mirror settings prefilled', settings.rounds === 2 && settings.gameFormat === 'acf', settings);
  ok('set buzz config never copied', settings.buzz === undefined);
}
ok('mirror detail omits key material', r.body.tournament.set_key_enc === undefined
  && r.body.tournament.skey === undefined && r.body.tournament.ckey === undefined);
ok('mirror sees the set\'s packets to choose from', r.body.set_packets.length === 2
  && r.body.set_packets[0].packet === 1 && r.body.set_packets[0].r2_key === r1v1, r.body.set_packets);

{
  const dl = await text(`${A}/file?key=${encodeURIComponent(r1v1)}`);
  ok('mirror TD downloads a set packet', dl.status === 200 && dl.body.includes('SETSECRET-R1V1'), dl.status);
  const other = await text(`${A}/file?key=${encodeURIComponent(`s/${sid + 999}/packet/1/v1-aaaaaa/Round1.json`)}`);
  ok("another set's prefix is refused", other.status === 403);
  const unref = await text(`${A}/file?key=${encodeURIComponent(`s/${sid}/packet/9/v1-aaaaaa/x.json`)}`);
  ok('an unreferenced set key is refused', unref.status === 403);
}

// a room reads the set's packet through its own link
r = await call(A + '/buckets', { method: 'POST', json: { room_name: 'Room 1' } });
const room = r.body.secret;
// ...beside the bye room the hub gives a tournament with rooms (admin.js
// ensureByeRoom). It plays no game, so with no schedule a round is done
// once Room 1 turns it in — on the set page as on the mirror's own.
{
  const bye = (await call(A + '/buckets', { method: 'POST', json: { room_name: 'Bye Room' } })).body;
  const before = JSON.parse((await call(A)).body.tournament.settings || '{}');
  r = await call(A, { method: 'POST', json: { settings: { ...before, byeRoom: bye.id } } });
  ok('mirror gets its bye room', r.status === 200, r.body);
}
{
  const p1 = await text(`/b/${room}/packet?round=1`);
  ok('room reads the set packet', p1.status === 200 && p1.body.includes('SETSECRET-R1V1'), p1.status);
  const p2 = await text(`/b/${room}/packet?round=2`);
  ok('future set rounds stay locked', p2.status === 403);
  // the reader's one-request start answers as the four routes do (bucketLoad)
  const load = await (await fetch(`${BASE}/b/${room}/load`)).json();
  const loadDiffs = [];
  for (const sub of ['', '/schedule', '/roster', '/tiebreakers']) {
    const one = await fetch(`${BASE}/b/${room}${sub}`);
    const want = { s: one.status, t: one.headers.get('content-type') || '', b: await one.text() };
    if (JSON.stringify(load[sub]) !== JSON.stringify(want)) loadDiffs.push({ sub, have: load[sub], want });
  }
  ok('a mirror room\'s one-request start = its four routes', !loadDiffs.length, loadDiffs);
  const tb = await call(`/b/${room}/tiebreakers`);
  ok('rooms read the set\'s backup questions, ids set apart', tb.status === 200
    && tb.body.tossups.length === 2 && tb.body.tossups[0].id === 'S-TU1' && tb.body.tossups[0].set === true
    && tb.body.tossups[0].question.includes('SETSECRET-TB') && tb.body.uses.length === 0, tb.body);
}
// the pool is read live: what the editors add later reaches a running mirror
const mirrorStamp = async () => (await call(A)).body.tb_stamp;
const st0 = await mirrorStamp();
ok('mirror tb_stamp: the set\'s pool, none of its own', /^-\|./.test(st0) && !st0.endsWith('|-'), st0);
r = await call(`${S}/tiebreakers?name=tb2.json`, { method: 'POST', body: packet('SETSECRET-TB2', 'History') });
ok('editors add backup questions mid-season', r.status === 200 && r.body.tossups === 4, r.body);
const st1 = await mirrorStamp();
ok('mirror tb_stamp moves when the editors add questions', st1 !== st0 && st1.startsWith('-|'), [st0, st1]);
// ...and the TD's own pool sits after it, its ids untouched
r = await call(`${A}/tiebreakers?name=own-tb.json`, { method: 'POST', body: packet('TD-TB', 'History') });
ok('TD adds their own backup questions', r.status === 200 && r.body.tossups === 2, r.body);
const st2 = await mirrorStamp();
ok('mirror tb_stamp moves when the TD adds their own', st2 !== st1 && !st2.startsWith('-|') && st2.endsWith(st1.slice(1)), [st1, st2]);
r = await call(`${A}/tiebreakers`);
ok('TD dashboard sees both pools merged', r.status === 200
  && r.body.tossups.map((q) => q.id).join() === 'S-TU1,S-TU2,S-TU3,S-TU4,TU1,TU2', r.body.tossups.map((q) => q.id));

/* ---------- games come back ---------- */

r = await call(`/b/${room}/upload?name=r1.qbtd.json&round=1`, { method: 'POST', body: JSON.stringify({
  qbj: JSON.parse(game(1, 'Alpha', 'Beta')), game: { marker: 'MODAQSTATE' }, tb: { used: ['S-TU3', 'TU2', 'nope'] } }) });
ok('room uploads a game', r.status === 200 && !r.body.error, r.body);
const gameFileId = r.body.id;
await tick();
{
  const tb = await call(`/b/${room}/tiebreakers`);
  ok('usage log covers set and own questions alike',
    tb.body.uses.map((u) => u.q).sort().join() === 'S-TU3,TU2', tb.body.uses);
}

// the editors can open a mirror's stored game files — MODAQ's included
r = await call(`${S}/files?m=${tid}`);
ok('editor lists a mirror\'s uploads', r.status === 200 && r.body.files.length === 1
  && r.body.files[0].id === gameFileId && r.body.files[0].room === 'Room 1', r.body);
{
  const g = await text(`${S}/gamefile?m=${tid}&id=${gameFileId}&part=game`);
  ok('editor downloads the MODAQ game file', g.status === 200 && g.body.includes('MODAQSTATE'), g.status);
  const qb = await text(`${S}/gamefile?m=${tid}&id=${gameFileId}&part=qbj`);
  ok('editor downloads the match qbj', qb.status === 200 && qb.body.includes('Alpha') && !qb.body.includes('MODAQSTATE'), qb.status);
  const other = await text(`${S}/gamefile?m=${tid + 9999}&id=${gameFileId}&part=game`);
  ok('files of a tournament outside the set are refused', other.status === 404);
}
ok('the mirror\'s key is held under the set\'s, not in the clear',
  !/^[A-Za-z0-9+/=]{44}$/.test(d1row(`SELECT mirror_key_enc FROM set_mirrors WHERE id = ${mirrorId}`).mirror_key_enc));

r = await call(S + '/state');
ok('set state lists the mirror', r.status === 200 && r.body.mirrors.length === 1
  && r.body.mirrors[0].id === tid && r.body.mirrors[0].label === 'Stanford mirror'
  && r.body.mirrors[0].host === 'Stanford' && r.body.mirrors[0].date === '2026-10-12', r.body);
ok('an unpublished mirror still materializes for its set',
  r.body.mirrors[0].rounds['1'] !== undefined && r.body.mirrors[0].page === false, r.body.mirrors[0]);
ok('state pins packet versions per mirror',
  JSON.stringify(r.body.mirrors[0].vmap) === JSON.stringify({ 1: [1, 1], 2: [2, 1] }), r.body.mirrors[0].vmap);
ok('state reports finished rounds, the bye room not waited on', JSON.stringify(r.body.mirrors[0].done) === '[1]', r.body.mirrors[0].done);
ok('state carries current packet versions', JSON.stringify(r.body.packets) === JSON.stringify({ 1: 1, 2: 1 }), r.body.packets);
ok('state carries the category stamp', typeof r.body.cats === 'number');
ok('state: no roster, no renames', r.body.mirrors[0].names === null, r.body.mirrors[0].names);

// the mirror's TD renames a player (Ann is Annie now): the set page renames
// that mirror's games with it (setstats.js siteNames), and its files follow
r = await call(`${A}/roster?name=roster.qbj`, { method: 'POST', body: JSON.stringify({ objects: [{ type: 'Tournament', registrations: [
  { name: 'Alpha', teams: [{ name: 'Alpha', players: [{ name: 'Annie', _formerNames: ['Ann'] }] }] },
  { name: 'Beta', teams: [{ name: 'Beta', players: [{ name: 'Bob' }] }] }] }] }) });
ok('mirror roster renames a player', r.status === 200, r.body);
// the tick works in the background: wait for its set state, so the
// checks after this one start from a quiet queue
await tick();
for (let i = 0; i < 40; i++) {
  r = await call(S + '/state');
  if (r.body.mirrors[0].names) break;
  await new Promise((res) => setTimeout(res, 250));
}
ok('state carries the mirror\'s renames', JSON.stringify(r.body.mirrors[0].names)
  === JSON.stringify({ teams: {}, players: { 'Alpha\nAnn': 'Annie' } }), r.body.mirrors[0].names);
{
  const qb = await text(`${S}/gamefile?m=${tid}&id=${gameFileId}&part=qbj`);
  ok('editor downloads the match qbj under the new name', qb.body.includes('"Annie"') && !qb.body.includes('"Ann"'), qb.body.slice(0, 300));
}

r = await call(`${S}/rounds?m=${tid}&n=1`);
ok('editor reads a mirror\'s games', r.status === 200 && r.body.rounds.length === 1
  && r.body.rounds[0].entries.length === 1 && r.body.rounds[0].entries[0].qbj.match_teams.length === 2, r.body);
r = await call(`${S}/rounds?m=${tid + 9999}&n=1`);
ok('a tournament outside the set is refused', r.status === 404);

// public set page: the set's own flag, not the mirror's
r = await call('/pubset/' + setSlug);
ok('unpublished set 404', r.status === 404);
r = await call(S, { method: 'POST', json: { published: true } });
ok('publish set', r.status === 200);
r = await call('/pubset/' + setSlug);
ok('public set state', r.status === 200 && r.body.name === 'E2E Set' && r.body.mirrors.length === 1
  && r.body.buzz === null, r.body);
ok('public set state is cacheable', maxAge(r.cache) === 60, r.cache);
r = await call(`/pubset/${setSlug}/rounds?m=${tid}&n=1`);
ok('public set serves an unpublished mirror\'s games', r.status === 200 && r.body.rounds[0].entries.length === 1, r.body);
r = await call(`/pubset/${setSlug}/cats`);
ok('public set category map', r.status === 200 && r.body.packets['1']['1'].t.length === 2
  && r.body.packets['1']['1'].q.t.length === 2);
r = await call('/pub/' + mirrorSlug);
ok('the mirror\'s own page stays its TD\'s call', r.status === 404);

/* ---------- a mid-season fix ---------- */

r = await call(`${S}/packet?packet=1&name=Round1-fixed.json`, { method: 'POST', body: packet('SETSECRET-R1V2', 'History') });
ok('a played round is not re-pointed', r.status === 200 && r.body.version === 2 && r.body.mirrors === 0, r.body);
r = await call(`${S}/packet?packet=2&name=Round2-fixed.json`, { method: 'POST', body: packet('SETSECRET-R2V2', 'Geography') });
ok('an unplayed round follows the fix', r.body.version === 2 && r.body.mirrors === 1, r.body);
r = await call(`${S}/packet?packet=3&name=Round3.json`, { method: 'POST', body: packet('SETSECRET-R3V1', 'Trash') });
ok('a new round reaches live mirrors', r.body.version === 1 && r.body.mirrors === 1, r.body);
await call(`${S}/packet?packet=4&name=Round4.json`, { method: 'POST', body: packet('SETSECRET-R4V1', 'Trash') });

r = await call(A);
{
  const by = Object.fromEntries(r.body.rounds.map((x) => [x.number, x]));
  ok('mirror keeps the version it played', by[1].packet_r2_key === r1v1, by[1]);
  ok('mirror picked up round 2 v2', by[2].packet_name === 'Round2-fixed.json', by[2]);
  ok('mirror picked up round 3', by[3] && by[3].packet_name === 'Round3.json', by[3]);
}
await call(A, { method: 'POST', json: { current_round: 2 } });
{
  const p2 = await text(`/b/${room}/packet?round=2`);
  ok('room now reads the fixed round', p2.body.includes('SETSECRET-R2V2'), p2.status);
}
// ...and from that moment the round is pinned: a moderator is reading v2,
// so a further fix must not put other rooms of this site on different text
r = await call(`${S}/packet?packet=2&name=Round2-again.json`, { method: 'POST', body: packet('SETSECRET-R2V3', 'Mythology') });
ok('a round a room is already reading is not re-pointed', r.body.version === 3 && r.body.mirrors === 0, r.body);
{
  const p2 = await text(`/b/${room}/packet?round=2`);
  ok('the site stays on the version it started the round with', p2.body.includes('SETSECRET-R2V2'), p2.status);
}
await call(A, { method: 'POST', json: { published: true } });
await tick();
r = await call(`/pub/${mirrorSlug}/cats`);
ok('mirror category map follows the fix', r.status === 200 && r.body.rounds['2'].t[0].c === 'Geography'
  && r.body.rounds['3'].t[0].c === 'Trash' && r.body.rounds['1'].t[0].c === 'History', r.body);

// which round reads which packet is the TD's call
r = await call(`${A}/setpacket`, { method: 'POST', json: { round: 6, packet: 3 } });
ok('TD puts a set packet on another round', r.status === 200 && r.body.version === 1, r.body);
r = await call(`${A}/setpacket`, { method: 'POST', json: { round: 1, packet: 3 } });
ok('a round with games keeps its packet', r.status === 409, r.body);
r = await call(`${A}/setpacket`, { method: 'POST', json: { round: 7, packet: 99 } });
ok('only the set\'s packets can be chosen', r.status === 404, r.body);
r = await call(A);
ok('the chosen round points at the set\'s packet',
  r.body.rounds.find((x) => x.number === 6).packet_r2_key === r.body.rounds.find((x) => x.number === 3).packet_r2_key, r.body.rounds);

// a site plays the set's packets: a fix is the editors' to upload
r = await call(`${A}/packet?round=3&name=Own3.json`, { method: 'POST', body: packet('TD-OWN', 'History') });
ok('a site\'s TD cannot upload a packet of their own', r.status === 403, r.body);
r = await call(`${S}/packet?packet=3&name=Round3-v2.json`, { method: 'POST', body: packet('SETSECRET-R3V2', 'Trash') });
ok('a fix follows the packet to each round it is on', r.body.version === 2 && r.body.mirrors === 1, r.body);
r = await call(A);
ok('rounds 3 and 6 both took the fix',
  r.body.rounds.find((x) => x.number === 6).packet_name === 'Round3-v2.json'
  && r.body.rounds.find((x) => x.number === 3).packet_name === 'Round3-v2.json', r.body.rounds);
r = await call(`${A}/setpacket`, { method: 'POST', json: { round: 6, packet: null } });
ok('TD clears a round', r.status === 200, r.body);
r = await call(A);
ok('cleared round is gone', !r.body.rounds.some((x) => x.number === 6), r.body.rounds);

// retiring a round takes it out of mirrors that have not reached it...
r = await call(`${S}/packet?packet=4`, { method: 'DELETE' });
ok('retire a round', r.status === 200 && r.body.mirrors === 1, r.body);
r = await call(A);
ok('retired round leaves the mirror', !r.body.rounds.some((x) => x.number === 4), r.body.rounds);
// ...but not out of one whose rooms are already reading it
r = await call(`${S}/packet?packet=2`, { method: 'DELETE' });
ok('retiring a round in play leaves that mirror alone', r.status === 200 && r.body.mirrors === 0, r.body);
r = await call(A);
ok('the round in play keeps its packet', r.body.rounds.some((x) => x.number === 2 && x.packet_name === 'Round2-fixed.json'), r.body.rounds);
r = await call(S);
ok('retired versions are kept, flagged',
  r.body.packets.filter((x) => x.packet === 2).length === 3
  && r.body.packets.filter((x) => x.packet === 2).every((x) => x.retired === 1), r.body.packets);
ok('editor sees how long each mirror can still change',
  r.body.mirrors[0].tournament.final === mirrorStarted + 72 * 3600 * 1000
  && r.body.mirrors[0].tournament.started === mirrorStarted, r.body.mirrors[0].tournament);
await tick();
r = await call(S + '/state');
ok('state follows: played pin, pinned fix, the fix on round 3, retired rounds',
  JSON.stringify(r.body.mirrors[0].vmap) === JSON.stringify({ 1: [1, 1], 2: [2, 2], 3: [3, 2] })
  && JSON.stringify(r.body.packets) === JSON.stringify({ 1: 2, 3: 2 }), r.body);
ok('state sees the mirror\'s page go public', r.body.mirrors[0].page === true);

/* ---------- buzzpoints text ---------- */

{
  const cred = await buzzSettings('setpw');
  const tok = await buzzToken('setpw', cred);
  r = await call(S, { method: 'POST', json: { settings: { gameFormat: 'acf', buzz: cred }, buzz_token: tok } });
  ok('set buzz password', r.status === 200, r.body);
  r = await call('/pubset/' + setSlug);
  ok('public set advertises the gate, not the hash', r.body.buzz === 'password'
    && r.body.buzz_kdf.salt === cred.salt && JSON.stringify(r.body).indexOf(cred.hash) === -1, r.body);

  const q = `/pubset/${setSlug}/qpacket`;
  const noauth = await text(`${q}?packet=1&v=1`);
  ok('set qpacket needs the password', noauth.status === 401);
  const wrong = await text(`${q}?packet=1&v=1`, { Authorization: 'Buzz ' + await buzzToken('nope', cred) });
  ok('set qpacket rejects a wrong password', wrong.status === 401);
  const right = await text(`${q}?packet=1&v=1`, { Authorization: 'Buzz ' + tok });
  ok('set qpacket serves the version a mirror played', right.status === 200 && right.body.includes('SETSECRET-R1V1'), right.status);
  const unplayed = await text(`${q}?packet=1&v=2`, { Authorization: 'Buzz ' + tok });
  ok('an unplayed version stays locked', unplayed.status === 403, unplayed.status);
  const future = await text(`${q}?packet=3&v=2`, { Authorization: 'Buzz ' + tok });
  ok('an unplayed round stays locked', future.status === 403, future.status);

  // the mirror's own buzzpoints: its TD's password opens the SET's packet
  const mcred = await buzzSettings('mirrorpw');
  const mtok = await buzzToken('mirrorpw', mcred);
  // (the rest of its settings kept, as the hub saves them: the bye room)
  const kept = JSON.parse((await call(A)).body.tournament.settings || '{}');
  await call(A, { method: 'POST', json: { settings: { ...kept, rounds: 3, buzz: mcred }, buzz_token: mtok } });
  const mq = await text(`/pub/${mirrorSlug}/qpacket?round=1`, { Authorization: 'Buzz ' + mtok });
  ok('mirror buzzpoints decrypt the set packet', mq.status === 200 && mq.body.includes('SETSECRET-R1V1'), mq.status);
  const cross = await text(`${q}?packet=1&v=1`, { Authorization: 'Buzz ' + mtok });
  ok('a mirror password does not open the set', cross.status === 401);

  // the editors can switch their mirrors' own buzzpoints off altogether
  r = await call(S, { method: 'POST', json: { settings: { gameFormat: 'acf', buzz: cred, lockMirrorBuzz: true } } });
  ok('lock mirror buzzpoints', r.status === 200);
  const locked = await text(`/pub/${mirrorSlug}/qpacket?round=1`, { Authorization: 'Buzz ' + mtok });
  ok('a locked mirror serves no question text', locked.status === 404, locked.status);
  r = await call('/pub/' + mirrorSlug);
  ok('a locked mirror\'s page shows no buzzpoints tab', r.status === 200 && r.body.buzz === null && r.body.packet_rounds.length === 0, r.body);
  r = await call(A);
  ok('the mirror\'s dashboard is told', r.body.tournament.set.lock_buzz === true, r.body.tournament.set);
  const still = await text(`${q}?packet=1&v=1`, { Authorization: 'Buzz ' + tok });
  ok('the set\'s own buzzpoints are unaffected', still.status === 200);
  // the cron's rebuild of the mirror (its TD saves a setting) writes the
  // prebuilt public state under the lock too
  const mtid = d1row(`SELECT id FROM tournaments WHERE slug = '${mirrorSlug}'`).id;
  const builtBuzz = () => JSON.parse(r2get(`t/${mtid}/pubstate.json`).toString()).buzz;
  const kept2 = JSON.parse((await call(A)).body.tournament.settings || '{}');
  await call(A, { method: 'POST', json: { settings: kept2 } });
  await tick();
  ok('a locked mirror\'s rebuilt public state has no buzzpoints', builtBuzz() === null, builtBuzz());
  r = await call('/pub/' + mirrorSlug);
  ok('… and its page shows none after the rebuild', r.status === 200 && r.body.buzz === null, r.body.buzz);
  await call(S, { method: 'POST', json: { settings: { gameFormat: 'acf', buzz: cred } } });
  const unlocked = await text(`/pub/${mirrorSlug}/qpacket?round=1`, { Authorization: 'Buzz ' + mtok });
  ok('unlocking restores them', unlocked.status === 200, unlocked.status);
  await call(A, { method: 'POST', json: { settings: kept2 } });
  await tick();
  ok('an unlocked mirror\'s rebuilt public state has its buzzpoints again', Boolean(builtBuzz()), builtBuzz());
}

/* ---------- the set's locks, MODAQ settings and buzzpoints passwords ---------- */

{
  const setNow = async () => JSON.parse((await call(S)).body.set.settings || '{}');
  const saveSet = async (patch) => call(S, { method: 'POST', json: { settings: { ...(await setNow()), ...patch } } });
  const tdSettings = async () => JSON.parse((await call(A)).body.tournament.settings || '{}');
  const pubState = async () => { await tick(); return (await call('/pub/' + mirrorSlug)).body; };
  await call(A, { method: 'POST', json: { published: true } });

  // MODAQ settings: the set's go into its open mirrors, and stay
  r = await saveSet({ gameFormat: 'pace' });
  ok('set format saved', r.status === 200, r.body);
  ok('set format pushed into its open mirror', (await tdSettings()).gameFormat === 'pace');
  r = await call(A);
  ok('the mirror\'s dashboard is told the format is the set\'s', r.body.tournament.set.format === true, r.body.tournament.set);
  await call(A, { method: 'POST', json: { settings: { ...(await tdSettings()), gameFormat: 'acf' } } });
  ok('a TD\'s own format change keeps the set\'s', (await tdSettings()).gameFormat === 'pace');

  // buzzpoints locked on: still behind the TD's own password
  const tdKey = (await tdSettings()).buzz;
  const tdTok = await buzzToken('mirrorpw', tdKey);
  const unlock = (tok) => call(`/pub/${mirrorSlug}/unlock`, tok ? { headers: { Authorization: 'Buzz ' + tok } } : {});
  await call(A, { method: 'POST', json: { settings: { ...(await tdSettings()), buzz: { ...tdKey, mode: 'off' } } } });
  let st = await pubState();
  ok('the TD\'s own buzzpoints off: none on the page', st.buzz === null, st.buzz);
  r = await saveSet({ locks: { buzz: 'on' } });
  ok('lock buzzpoints on', r.status === 200);
  st = await pubState();
  ok('locked on, buzzpoints show behind the TD\'s password', st.buzz === 'password' && st.buzz_kdf.salt === tdKey.salt, st.buzz_kdf);
  r = await unlock(tdTok);
  ok('the TD\'s password unlocks them', r.status === 200 && typeof r.body.key === 'string', r.body);
  const mq = await text(`/pub/${mirrorSlug}/qpacket?round=1`, { Authorization: 'Buzz ' + tdTok });
  ok('and opens the played packet', mq.status === 200 && mq.body.includes('SETSECRET-R1V1'), mq.status);
  ok('a wrong password is refused', (await unlock(await buzzToken('nope', tdKey))).status === 401);

  // a site's TD can't switch the password off: only the set clears it
  await call(A, { method: 'POST', json: { settings: { ...(await tdSettings()), statsOpen: true } } });
  st = await pubState();
  ok('the TD\'s own No password does nothing on a set\'s site', st.buzz === 'password', st.buzz);

  // Set is clear: open on every site, through the set's own copy
  r = await saveSet({ clear: true });
  ok('set open key kept', !!r2get(`s/${sid}/open-key.json`));
  st = await pubState();
  ok('Set is clear opens the site', st.buzz === 'open', st.buzz);
  const oq = await text(`/pub/${mirrorSlug}/qpacket?round=1`);
  ok('and its played packet, with no password', oq.status === 200 && oq.body.includes('SETSECRET-R1V1'), oq.status);
  r = await saveSet({ clear: false });
  ok('the open copy goes with it', (() => { try { r2get(`s/${sid}/open-key.json`); return false; } catch (e) { return true; } })());
  ok('closed again', (await text(`/pub/${mirrorSlug}/qpacket?round=1`)).status === 401);
  await call(A, { method: 'POST', json: { settings: { ...(await tdSettings()), statsOpen: false, buzz: { ...tdKey, mode: 'password' } } } });

  // scoresheets locked on, the TD's password holding them
  r = await saveSet({ locks: { sheets: 'on' } });
  st = await pubState();
  ok('scoresheets locked on show behind the TD\'s password', st.scoresheets === true, st.scoresheets);

  // put the set back as the rest of the run had it
  const back = await setNow();
  delete back.locks;
  delete back.clear;
  await call(S, { method: 'POST', json: { settings: { ...back, gameFormat: 'acf' } } });
  await call(A, { method: 'POST', json: { published: false } });

  // sites: a new link, removing a started one, deleting an unused one
  r = await call(`${S}/mirrors`, { method: 'POST', json: { name: 'Toronto', host: 'Toronto', event_date: '2026-11-07' } });
  const sTor = r.body;
  r = await call(`${S}/mirrors/${sTor.id}/renew`, { method: 'POST' });
  ok('a new link for an unused invite', r.status === 200 && r.body.id === sTor.id && r.body.invite !== sTor.invite, r.body);
  ok('the old link stops working', (await call('/i/' + sTor.invite)).status === 404);
  const torInvite = r.body.invite;
  r = await call('/i/' + torInvite);
  ok('the new one works, with the set\'s choices and the tournament\'s name', r.status === 200 && r.body.format === 'acf'
    && r.body.locks && r.body.host === 'Toronto' && r.body.tournament === 'E2E Set @ Toronto', r.body);
  // the name is the set editor's, whatever the TD sends; the URL name
  // follows it, and moves on when it is taken
  await call('/api/tournaments', { method: 'POST', json: { name: 'Squatter', slug: 'e2e-set-toronto' } });
  r = await call('/i/' + torInvite, { method: 'POST', json: { name: 'Mine', slug: 'my-own-slug' } });
  ok('a site starts under the set\'s name', r.status === 200 && r.body.name === 'E2E Set @ Toronto', r.body);
  ok('its URL name follows the name, past one already taken', /^e2e-set-toronto-\d+$/.test(r.body.slug), r.body.slug);
  const torTid = r.body.id;
  r = await call(`${S}/mirrors/${sTor.id}/renew`, { method: 'POST' });
  ok('a started site gets no new link', r.status === 409, r.body);
  r = await call(`${S}/mirrors/${sTor.id}`, { method: 'DELETE' });
  ok('remove a started site', r.status === 200);
  r = await call(S);
  ok('it leaves the list', !r.body.mirrors.some((m) => m.id === sTor.id), r.body.mirrors);
  ok('and the set\'s stats', d1row(`SELECT hidden FROM set_mirrors WHERE id = ${sTor.id}`).hidden === 1);
  ok('its tournament carries on', d1row(`SELECT id FROM tournaments WHERE id = ${torTid}`).id === torTid);
  r = await call(`${S}/mirrors`, { method: 'POST', json: { name: 'Toronto', host: 'Toronto' } });
  const torNew = r.body.id;
  r = await call(`${S}/mirrors/${torNew}`, { method: 'DELETE' });
  ok('delete an unused invite', r.status === 200 && !d1row(`SELECT id FROM set_mirrors WHERE id = ${torNew}`));
  r = await call(`${S}/mirrors/${torNew}`, { method: 'DELETE' });
  ok('a deleted invite is gone', r.status === 404);
}

/* ---------- a tournament that already exists joins the set ---------- */

{
  const jslug = 'e2e-joined-' + rnd();
  r = await call('/api/tournaments', { method: 'POST', json: { name: 'Made Earlier', slug: jslug } });
  const J = '/a/' + r.body.admin_secret;
  const jid = r.body.id;
  await call(`${J}/packet?round=1&name=Mine.json`, { method: 'POST', body: packet('JOINER-OWN', 'History') });
  r = await call(`${J}/setpacket`, { method: 'POST', json: { round: 2, packet: 1 } });
  ok('only a mirror can choose set packets', r.status === 409, r.body);
  r = await call(`${S}/mirrors`, { method: 'POST', json: { name: 'Joined mirror', host: 'Late U' } });
  const jinvite = r.body.invite;

  r = await call(`${J}/join`, { method: 'POST', json: { invite: 'abcdefghjkmnpqrstuvw' } });
  ok('joining needs a real invite', r.status === 404, r.body);
  r = await call(`${J}/join`, { method: 'POST', json: { invite: jinvite } });
  ok('an existing tournament joins the set', r.status === 200 && r.body.set === 'E2E Set', r.body);
  r = await call(J);
  ok('joined tournament is a mirror now', r.body.tournament.set && r.body.tournament.set.slug === setSlug, r.body.tournament);
  {
    const by = Object.fromEntries(r.body.rounds.map((x) => [x.number, x]));
    ok('its own packet stays, the set fills the empty rounds',
      by[1].packet_name === 'Mine.json' && by[3] && by[3].packet_r2_key.startsWith(`s/${sid}/packet/3/`)
      && !by[2], by); // packet 2 is retired by now; packet 1 stays off round 1
  }
  r = await call(`${J}/setpacket`, { method: 'POST', json: { round: 2, packet: 1 } });
  ok('and it can place the set\'s packets like any mirror', r.status === 200, r.body);
  r = await call(J + '/buckets', { method: 'POST', json: { room_name: 'J1' } });
  const jroom = r.body.secret;
  await call(J + '/start', { method: 'POST' });
  {
    const p2 = await text(`/b/${jroom}/packet?round=1`);
    ok('its rooms still read its own round 1', p2.body.includes('JOINER-OWN'), p2.status);
  }
  r = await call(`${J}/join`, { method: 'POST', json: { invite: jinvite } });
  ok('a tournament joins once', r.status === 409, r.body);
  r = await call('/i/' + jinvite, { method: 'POST', json: { name: 'x', slug: 'e2e-reuse-' + rnd() } });
  ok('a used invite cannot also start a mirror', r.status === 409, r.body);
  r = await call(S);
  ok('editor sees the joined mirror', r.body.mirrors.some((x) => x.tournament && x.tournament.id === jid && x.files === 1), r.body.mirrors);
  r = await call(`${S}/files?m=${jid}`);
  ok('and can reach its files', r.status === 200 && Array.isArray(r.body.files), r.body);
}

/* ---------- a site's TD places the set's packets ---------- */

// A site's TD puts the set's packets where they like: moves them between
// rounds, onto a tiebreaker slot, a packet twice; a fix follows it there.
{
  r = await call(`${S}/mirrors`, { method: 'POST', json: { name: 'Elm', host: 'Elm' } });
  r = await call('/i/' + r.body.invite, { method: 'POST', json: {} });
  const E = '/a/' + r.body.admin_secret;
  const cur = (await call(S)).body.packets.filter((p) => !p.retired).map((p) => p.packet).sort((x, y) => x - y);
  const [pA, pB] = cur;
  // the rounds the site starts with are the set's packet numbers
  const keyOf = async (n) => ((await call(E)).body.rounds.find((x) => x.number === n) || {}).packet_r2_key || null;
  const k2 = await keyOf(pB);
  r = await call(E + '/packets/move', { method: 'POST', json: { from: pB, to: 50 } });
  ok('a set\'s site moves a packet to another round', r.status === 200 && (await keyOf(50)) === k2 && (await keyOf(pB)) === null, r.body);
  r = await call(E + '/setpacket', { method: 'POST', json: { round: 901, packet: pB } });
  ok('and puts a set packet on a tiebreaker slot', r.status === 200 && (await keyOf(901)) === k2, r.body);
  r = await call(E + '/setpacket', { method: 'POST', json: { round: 60, packet: pB } });
  ok('and the same packet on a second round', r.status === 200 && (await keyOf(60)) === k2);
  r = await call(`${S}/packet?packet=${pB}&name=Moved.json`, { method: 'POST', body: packet('SETSECRET-R2MOVED', 'History') });
  const k2b = (await keyOf(50));
  ok('a fix the editors upload follows the packet to each place it sits', k2b !== k2 && (await keyOf(60)) === k2b && (await keyOf(901)) === k2b, [k2, k2b]);
  // any of the set's packets can be read (the hub's chips put it in Extras)
  await call(E + '/setpacket', { method: 'POST', json: { round: pA, packet: null } });
  const k1 = d1row(`SELECT r2_key FROM set_packets WHERE set_id = ${sid} AND packet = ${pA} AND retired = 0`).r2_key;
  const dl = await text(`${E}/file?key=${encodeURIComponent(k1)}&parsed=1`);
  ok('a set packet on no round of the site still reads, as questions', dl.status === 200 && dl.body.includes('"tossups"'), dl.status);
  const other = await text(`${E}/file?key=${encodeURIComponent('s/999999/packet/1/v1-x/x.json')}`);
  ok('another set\'s packet does not', other.status === 403, other.status);
}

/* ---------- packets that trade questions: no site hears one twice ---------- */

// Editors swap a question of packet 3 with one of packet 7 and upload the
// new packet 7. A site that already played the old packet 3 has heard the
// question the new packet 7 holds: it stays on the old packet 7. A site
// that has played neither takes the new one.
{
  d1exec("UPDATE sets SET creator_ip = 'earlier-run'");
  r = await call('/api/sets', { method: 'POST', json: { name: 'E2E Swap ' + rnd() } });
  const W = '/s/' + r.body.admin_secret;
  await call(`${W}/packet?packet=3&name=P3.json`, { method: 'POST', body: packet('SWAP-THREE', 'History') });
  await call(`${W}/packet?packet=7&name=P7.json`, { method: 'POST', body: packet('SWAP-SEVEN', 'History') });
  let etag = null;
  const qmap = async (p, v, t, b) => {
    const res = await call(W + '/qmap', { method: 'POST', body: JSON.stringify({ packet: p, v, q: { t, b }, etag }) + '\n' + JSON.stringify({ v: 1, seq: 9, questions: {} }) });
    if (res.status === 200) etag = res.body.etag;
    return res;
  };
  await qmap(3, 1, [[1, 1], [2, 1]], [[3, 1]]);
  await qmap(7, 1, [[4, 1], [5, 1]], [[6, 1]]);
  const site = async (nm) => {
    const inv = await call(`${W}/mirrors`, { method: 'POST', json: { name: nm, host: nm } });
    const made = await call('/i/' + inv.body.invite, { method: 'POST', json: {} });
    const A = '/a/' + made.body.admin_secret;
    return { A, id: (await call(A)).body.tournament.id };
  };
  const played3 = await site('Oak');
  const fresh = await site('Elm');
  const keyOf = async (t, n) => ((await call(t.A)).body.rounds.find((x) => x.number === n) || {}).packet_r2_key || null;
  const p7v1 = await keyOf(fresh, 7);
  // Oak's rooms have been handed round 3
  d1exec(`UPDATE rounds SET served = 1 WHERE tournament_id = ${played3.id} AND number = 3`);
  // the new packet 7: tossup 1 is packet 3's tossup 1 (id 1)
  r = await call(`${W}/packet?packet=7&name=P7b.json`, { method: 'POST', body: packet('SWAP-SEVEN-B', 'History') });
  const p7v2 = await keyOf(fresh, 7);
  ok('a new packet 7 reaches the sites that have not opened it', p7v2 && p7v2 !== p7v1 && (await keyOf(played3, 7)) === p7v2, [p7v1, p7v2]);
  r = await qmap(7, 2, [[1, 1], [5, 1]], [[6, 1]]);
  ok('once its questions are known, the site that heard one of them is named', r.status === 200 && r.body.kept.length === 1
    && r.body.kept[0].site === 'Oak' && r.body.kept[0].round === 7 && r.body.kept[0].version === 1
    && r.body.kept[0].kind === 't' && r.body.kept[0].pos === 1 && r.body.kept[0].heardIn === 3, r.body);
  ok('and stays on the old packet 7', (await keyOf(played3, 7)) === p7v1);
  ok('a site that has heard none of them keeps the new one', (await keyOf(fresh, 7)) === p7v2);
  // a later fix of packet 7 (same questions) leaves Oak where it is
  r = await call(`${W}/packet?packet=7&name=P7c.json`, { method: 'POST', body: packet('SWAP-SEVEN-C', 'History') });
  r = await qmap(7, 3, [[1, 1], [5, 2]], [[6, 1]]);
  ok('a later fix of the new packet 7 puts it back on the old one again', r.body.kept.length === 1 && (await keyOf(played3, 7)) === p7v1, r.body);
}

/* ---------- a packet in halves on two rounds (packets/copy) ---------- */

// Any tournament: right-click splits a packet, and its other half goes on
// another round or tiebreaker slot, the same blob read twice. A packet
// uploaded onto one of those rounds later leaves the other one alone.
{
  r = await call('/api/tournaments', { method: 'POST', json: { name: 'Halves', slug: 'e2e-set-halves' } });
  const H = '/a/' + r.body.admin_secret;
  const keyOf = async (n) => { const b = (await call(H)).body; return ([...b.rounds, ...(b.tbRounds || [])].find((x) => x.number === n) || {}).packet_r2_key || null; };
  await call(`${H}/packet?round=3&name=Half.json`, { method: 'POST', body: packet('HALVES-ONE', 'Science') });
  const k = await keyOf(3);
  r = await call(H + '/packets/copy', { method: 'POST', json: { from: 3, to: 4 } });
  ok('a packet copies onto a second round, the same blob', r.status === 200 && (await keyOf(4)) === k && (await keyOf(3)) === k, r.body);
  r = await call(H + '/packets/copy', { method: 'POST', json: { from: 3, to: 902 } });
  ok('and onto a tiebreaker slot', r.status === 200 && (await keyOf(902)) === k, r.body);
  r = await call(H + '/packets/copy', { method: 'POST', json: { from: 7, to: 8 } });
  ok('a round with no packet copies nothing', r.status === 404, r.status);
  r = await call(H + '/packets/copy', { method: 'POST', json: { from: 3, to: 3 } });
  ok('nor onto itself', r.status === 400, r.status);
  // the same file name uploaded on round 3 again: round 4 keeps what it read
  const before = (await text(`${H}/file?key=${encodeURIComponent(k)}`)).body;
  await call(`${H}/packet?round=3&name=Half.json`, { method: 'POST', body: packet('HALVES-TWO', 'History') });
  const k3 = await keyOf(3);
  ok('a new upload on round 3 goes beside the shared file', k3 !== k && (await keyOf(4)) === k, [k, k3]);
  ok('and round 4 still reads the first file', (await text(`${H}/file?key=${encodeURIComponent(k)}`)).body === before);
  // a packet off its row (the hub's Remove from…, or a drag back to the chips)
  r = await call(H + '/packets/clear', { method: 'POST', json: { round: 4 } });
  ok('a round\'s packet comes off', r.status === 200 && (await keyOf(4)) === null && (await keyOf(902)) === k, r.body);
  ok('and its file stays for the round still reading it', (await text(`${H}/file?key=${encodeURIComponent(k)}`)).status === 200);
  r = await call(H + '/packets/clear', { method: 'POST', json: { round: 902 } });
  ok('a tiebreaker slot\'s too', r.status === 200 && (await keyOf(902)) === null, r.body);
  r = await call(H + '/packets/clear', { method: 'POST', json: { round: 0 } });
  ok('a bad round is refused', r.status === 400, r.status);
}

/* ---------- hiding, revoking, rotating, expiry ---------- */

r = await call(`${S}/mirrors/${mirrorId}`, { method: 'POST', json: { hidden: true } });
ok('hide a mirror', r.status === 200);
// the set's rebuild can wait a tick behind the sites the run queued before it
for (let i = 0; i < 3; i++) {
  await tick();
  r = await call('/pubset/' + setSlug);
  if (!r.body.mirrors.some((m) => m.id === tid)) break;
}
ok('hidden mirror leaves the set page', !r.body.mirrors.some((m) => m.id === tid), r.body.mirrors);
r = await call(`/pubset/${setSlug}/rounds?m=${tid}&n=1`);
ok('hidden mirror\'s games are not served', r.status === 404);
await call(`${S}/mirrors/${mirrorId}`, { method: 'POST', json: { hidden: false } });
// as above: the rebuild can wait a tick behind the sites queued before it
for (let i = 0; i < 3; i++) {
  await tick();
  r = await call('/pubset/' + setSlug);
  if ((r.body.mirrors.find((m) => m.id === tid) || { rounds: {} }).rounds['1'] !== undefined) break;
}
ok('unhidden mirror returns with its state',
  (r.body.mirrors.find((m) => m.id === tid) || { rounds: {} }).rounds['1'] !== undefined, r.body.mirrors);

r = await call(`${S}/mirrors/${mirrorId}`, { method: 'POST', json: { revoked: true } });
ok('a started mirror cannot be revoked', r.status === 409);
r = await call(`${S}/mirrors`, { method: 'POST', json: { name: 'Second mirror' } });
const invite2 = r.body.invite;
r = await call(`${S}/mirrors/${r.body.id}`, { method: 'POST', json: { revoked: true } });
ok('revoke an invite', r.status === 200);
r = await call('/i/' + invite2);
ok('revoked invite 404', r.status === 404);
r = await call('/i/' + invite2, { method: 'POST', json: { name: 'x', slug: 'e2e-revoked-' + rnd() } });
ok('revoked invite cannot start', r.status === 404);

r = await call(`${S}/mirrors`, { method: 'POST', json: { name: 'Third mirror' } });
const invite3 = r.body.invite;

// A start that claimed the invite and then died before its tournament
// existed must not strand the invite: the claim lapses.
r = await call(`${S}/mirrors`, { method: 'POST', json: { name: 'Stuck mirror' } });
const stuck = r.body;
d1exec(`UPDATE set_mirrors SET started = ${Date.now()} WHERE id = ${stuck.id}`);
r = await call('/i/' + stuck.invite, { method: 'POST', json: { name: 'Stuck', slug: 'e2e-stuck-' + rnd() } });
ok('a fresh claim blocks a second start', r.status === 409, r.body);
d1exec(`UPDATE set_mirrors SET started = ${Date.now() - 10 * 60 * 1000} WHERE id = ${stuck.id}`);
r = await call('/i/' + stuck.invite);
ok('a lapsed claim reads as not started', r.status === 200 && r.body.started === null, r.body);
r = await call(S);
ok('editor still sees a stranded invite', r.body.mirrors.find((x) => x.id === stuck.id).invite === stuck.invite);
r = await call('/i/' + stuck.invite, { method: 'POST', json: { name: 'Stuck', slug: 'e2e-stuck-' + rnd() } });
ok('a lapsed claim can be started again', r.status === 200 && r.body.rounds === 2, r.body);

r = await call(S + '/rotate', { method: 'POST' });
ok('rotate set link', r.status === 200 && r.body.admin_secret !== setSecret, r.body);
ok('old set link dead', (await call(S)).status === 404);
S = '/s/' + r.body.admin_secret;
{
  const dl = await text(`${S}/file?packet=1&v=2`);
  ok('new set link still opens the packets', dl.status === 200 && dl.body.includes('SETSECRET-R1V2'), dl.status);
}
r = await call('/i/' + invite3);
ok('invites survive a set link rotation', r.status === 200 && r.body.packets === 2, r.body);

d1exec(`UPDATE sets SET created = 1 WHERE id = ${sid}`);
r = await call(S);
ok('expired set link 410', r.status === 410 && r.body.error === 'set closed', r.body);
r = await call('/i/' + invite3, { method: 'POST', json: { name: 'late', slug: 'e2e-late-' + rnd() } });
ok('invites close with their set', r.status === 410, r.body);
r = await call('/pubset/' + setSlug);
ok('published set page survives the link', r.status === 200 && r.body.mirrors.length >= 1);
{
  const p1 = await text(`/b/${room}/packet?round=1`);
  ok('a running mirror outlives the set link', p1.status === 200 && p1.body.includes('SETSECRET-R1V1'), p1.status);
}

/* ---------- many mirrors: D1 queries flat in the mirror count ---------- */

// A packet change reaches each open mirror round in the editor's own
// request, and the set's state re-reads each mirror that moved in one
// cron tick. Cloudflare's Free plan allows 50 D1 queries per invocation,
// so neither may grow with the mirrors: a set of 2 and the same set at 20
// make the same number. The counts need the dev meter (wrangler dev
// --var METER:1); without it only the fan-out itself is checked.
{
  const meterOn = (await fetchRetry(BASE + '/__meter')).ok;
  const meter = async () => (await (await fetchRetry(BASE + '/__meter')).json()).queries;
  // the tick finishes in the background: wait until the meter stops moving
  const settle = async () => {
    if (!meterOn) return new Promise((res) => setTimeout(res, 1500));
    let last = await meter();
    for (let still = 0; still < 4;) {
      await new Promise((res) => setTimeout(res, 200));
      const now = await meter();
      still = now === last ? still + 1 : 0;
      last = now;
    }
  };
  // D1 queries made by fn's requests (and the background work they start)
  const counted = async (fn) => {
    if (!meterOn) return { out: await fn(), queries: null };
    await settle();
    await fetchRetry(BASE + '/__meter', { method: 'DELETE' });
    const out = await fn();
    await settle();
    return { out, queries: await meter() };
  };

  // this block's own set and mirrors, out of the daily creation caps
  d1exec("UPDATE tournaments SET creator_ip = 'earlier-run' WHERE set_id IS NOT NULL");
  r = await call('/api/sets', { method: 'POST', json: { name: 'E2E Many Mirrors', slug: 'e2e-many-' + rnd() } });
  const F = '/s/' + r.body.admin_secret;
  const fsid = r.body.id;
  await call(`${F}/packet?packet=1&name=Many1.json`, { method: 'POST', body: packet('MANY-R1V1', 'History') });
  const mirrorIds = [];
  const addMirrors = async (n) => {
    for (let i = 0; i < n; i++) {
      const inv = (await call(`${F}/mirrors`, { method: 'POST', json: { name: 'Many ' + mirrorIds.length } })).body.invite;
      const started = await call('/i/' + inv, { method: 'POST', json: { name: 'Many ' + mirrorIds.length, slug: 'e2e-many-m-' + rnd() } });
      if (started.status !== 200) throw new Error('mirror start failed: ' + JSON.stringify(started.body));
      mirrorIds.push(started.body.id);
    }
  };
  // the tick until nothing of this set is left to do
  const drain = async () => {
    for (let i = 0; i < 20; i++) {
      await tick();
      await settle();
      const left = d1row(`SELECT (SELECT COUNT(*) FROM tournaments WHERE set_id = ${fsid} AND pub_dirty = 1) `
        + `+ (SELECT state_dirty FROM sets WHERE id = ${fsid}) AS n`).n;
      if (!left) return;
    }
    throw new Error('the tick never caught up');
  };
  // ...then every mirror flagged as moved: the set-state rebuild re-reads
  // all of them in one tick
  const rebuildAll = async () => {
    await drain();
    d1exec(`UPDATE set_mirrors SET state_dirty = 1 WHERE set_id = ${fsid}`);
    d1exec(`UPDATE sets SET state_dirty = 1 WHERE id = ${fsid}`);
    return counted(tick);
  };
  const onVersion = (round, packetNo, v) => d1row(
    `SELECT COUNT(*) AS n FROM rounds WHERE number = ${round} AND served = 0 AND packet_r2_key LIKE 's/${fsid}/packet/${packetNo}/v${v}-%' `
    + `AND tournament_id IN (SELECT tournament_id FROM set_mirrors WHERE set_id = ${fsid})`).n;

  // each size: a fix to packet 1, a brand-new packet (offered to the
  // mirrors with nothing on its round) and its removal, then the tick
  const run = async (n, newPacket, fixV) => {
    await drain();
    const fix = await counted(() => call(`${F}/packet?packet=1&name=Many1-fix.json`, { method: 'POST', body: packet('MANY-R1-FIX', 'History') }));
    ok(`${n} mirrors: a fix reaches each one`, fix.out.status === 200 && fix.out.body.mirrors === n
      && onVersion(1, 1, fixV) === n, fix.out.body);
    // ...each waiting from its own moment, so the tick takes them in the
    // fan-out's order, as when each mirror was flagged on its own
    const flagged = d1row(`SELECT COUNT(*) AS n, COUNT(DISTINCT pub_dirty_at) AS at FROM tournaments WHERE set_id = ${fsid} AND pub_dirty = 1`);
    ok(`${n} mirrors: each one is flagged for the tick, in order`, flagged.n === n && flagged.at === n, flagged);
    const add = await counted(() => call(`${F}/packet?packet=${newPacket}&name=Many${newPacket}.json`, { method: 'POST', body: packet('MANY-NEW', 'Trash') }));
    ok(`${n} mirrors: a new packet reaches each one`, add.out.status === 200 && add.out.body.mirrors === n
      && onVersion(newPacket, newPacket, 1) === n, add.out.body);
    const drop = await counted(() => call(`${F}/packet?packet=${newPacket}`, { method: 'DELETE' }));
    ok(`${n} mirrors: a removal reaches each one`, drop.out.status === 200
      && drop.out.body.mirrors === n && onVersion(newPacket, newPacket, 1) === 0, drop.out.body);
    const state = await rebuildAll();
    const listed = (body) => body.mirrors.length === n && body.mirrors.every((m) => m.vmap['1'] && m.vmap['1'][1] === fixV);
    let st;
    for (let i = 0; i < 40; i++) {
      st = await call(F + '/state');
      if (listed(st.body)) break;
      await new Promise((res) => setTimeout(res, 250));
    }
    ok(`${n} mirrors: the set state lists each one`, listed(st.body), st.body.mirrors.map((m) => m.vmap));
    return { fix: fix.queries, add: add.queries, drop: drop.queries, state: state.queries };
  };

  await addMirrors(2);
  const small = await run(2, 2, 2);
  await addMirrors(18);
  const large = await run(20, 3, 3);
  if (meterOn) {
    console.log('  D1 queries, 2 mirrors -> 20 mirrors:', JSON.stringify(small), '->', JSON.stringify(large));
    for (const k of ['fix', 'add', 'drop', 'state']) {
      ok(`D1 queries for ${k === 'state' ? 'the set-state tick' : 'a packet ' + k} do not grow with the mirrors`
        + ` (${small[k]} -> ${large[k]})`, small[k] === large[k] && large[k] < 50, { small, large });
    }
  } else {
    console.log('  skip D1 counts per set request: start wrangler dev with --var METER:1');
  }
  // out of the daily caps for the next run, as the set above is
  d1exec(`UPDATE tournaments SET created = created - 2 * 86400000 WHERE set_id = ${fsid}`);
  d1exec(`UPDATE sets SET created = 1 WHERE id = ${fsid}`);
}

/* ---------- a category map that can't be read is left as it is ----------
   Its question maps are the editors' work and exist nowhere else: no
   writer replaces a map it can't read with one holding only its own
   version. A map that reads is rebuilt as before, question maps kept. */

{
  r = await call('/api/sets', { method: 'POST', json: { name: 'Unreadable', slug: 'e2e-unread-' + rnd() } });
  const U = '/s/' + r.body.admin_secret;
  const usid = r.body.id;
  const key = `s/${usid}/catmap.json`;
  await call(`${U}/packet?packet=1&name=One.json`, { method: 'POST', body: packet('UNREAD-1', 'History') });
  r = await call(U + '/qmap', { method: 'POST', body: qmapBody({ packet: 1, v: 1, q: { t: [[1, 1], [2, 1]], b: [[3, 1]] }, etag: null }, ledger1) });
  const etag = r.body.etag;
  // a dashboard load rebuilds a map an older parser wrote (no version
  // mark here): categories recomputed, the question map carried over
  r2put(key, JSON.stringify({ packets: { 1: { 1: { q: { t: [[1, 1], [2, 1]], b: [[3, 1]] } } } } }));
  await call(U);
  const rebuilt = await (async () => {
    for (let i = 0; i < 40; i++) {
      const m = JSON.parse(r2get(key).toString());
      if (m.packets['1']['1'].t) return m;
      await new Promise((res) => setTimeout(res, 250));
    }
    return null;
  })();
  ok('a readable category map is rebuilt with its question maps',
    rebuilt && rebuilt.packets['1']['1'].t[0].c === 'History' && rebuilt.packets['1']['1'].q.t[1][0] === 2, rebuilt);

  r2put(key, '{"packets": not json');
  const ledgerBefore = (await call(U + '/ledger')).body;
  r = await call(U + '/qmap', { method: 'POST', body: qmapBody({ packet: 1, v: 1, q: { t: [[1, 1], [2, 1]], b: [[3, 1]] }, etag },
    { ...ledger1, seq: 4 }) });
  ok('a question map is refused over a category map that can\'t be read', r.status === 500
    && /could not be read, so nothing was saved/.test(r.body.error), r.body);
  ok('and its ledger is not written either', (await call(U + '/ledger')).body === ledgerBefore
    && ledgerBefore.startsWith(etag + '\n'));
  r = await call(`${U}/packet?packet=2&name=Two.json`, { method: 'POST', body: packet('UNREAD-2', 'Literature') });
  ok('an upload still goes through', r.status === 200 && r.body.version === 1, r.body);
  await call(U); // and asks for a rebuild, which must not run
  await new Promise((res) => setTimeout(res, 1500));
  ok('the unreadable map is left as it is', r2get(key).toString() === '{"packets": not json');
}

summary('set e2e');
