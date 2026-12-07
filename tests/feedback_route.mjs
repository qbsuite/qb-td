// feedback_route.mjs — the feedback form's route (home page, hubs, archive pages), POST
// /api/feedback (worker.js postFeedback), in process (tests/inproc_worker.mjs)
// with the webhook stubbed: what reaches Discord, what is refused before
// it, and that nothing the sender types can ping anyone.
// Run: node tests/feedback_route.mjs (part of npm test).

import { workerHarness } from './inproc_worker.mjs';

let failures = 0;
let passed = 0;
function ok(label, cond, detail) {
  if (cond) { passed++; console.log('  ok ' + label); return; }
  failures++;
  console.error('FAIL ' + label + (detail !== undefined ? '\n    ' + JSON.stringify(detail).slice(0, 400) : ''));
}

// the webhook: each POST recorded; `down` makes it answer 500
const HOOK = 'https://discord.test/api/webhooks/1/abc';
const posted = [];
let down = false;
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const u = String(input instanceof Request ? input.url : input);
  if (!u.startsWith(HOOK)) return realFetch(input, init);
  if (down) return new Response('no', { status: 500 });
  posted.push({ url: u, body: JSON.parse(init.body) });
  return new Response(JSON.stringify({ id: '123456789012345678' }), { headers: { 'Content-Type': 'application/json' } });
};

// the rate limiter: allows `room` more calls, and records each key
let room = Infinity;
const keys = [];
const LIMIT = { limit: async ({ key }) => { keys.push(key); return { success: room-- > 0 }; } };

const send = (w, json, headers = {}) => w.call('/api/feedback', { method: 'POST', json, headers });

{
  const w = await workerHarness(undefined, { FEEDBACK_WEBHOOK: HOOK, FEEDBACK_LIMIT: LIMIT });
  const r = await send(w, { kind: 'Bug', text: '  Room 3 opened the wrong packet @everyone  ', email: 'td@example.com' },
    { 'User-Agent': 'TestBrowser/1.0', 'CF-Connecting-IP': '203.0.113.9' });
  const b = posted[0]?.body;
  const e = b?.embeds?.[0];
  ok('a message is sent', r.status === 200 && r.body?.ok === true, r);
  ok('it goes to FEEDBACK_WEBHOOK', posted.length === 1 && posted[0].url.startsWith(HOOK + '?'), posted);
  ok('its title names the kind', e?.title === 'Feedback: Bug', e);
  ok('its text is trimmed', e?.description === 'Room 3 opened the wrong packet @everyone', e);
  ok('the email and browser are fields', JSON.stringify(e?.fields) === JSON.stringify([
    { name: 'Email', value: 'td@example.com', inline: true }, { name: 'Browser', value: 'TestBrowser/1.0', inline: false }]), e?.fields);
  ok('no mention pings', JSON.stringify(b?.allowed_mentions) === JSON.stringify({ parse: [] }), b);
  ok('the limit is per IP', keys[0] === 'fb:203.0.113.9', keys);
  ok('the CORS origin is set', r.headers['access-control-allow-origin'] === 'http://localhost', r.headers);

  posted.length = 0;
  await send(w, { kind: 'Question', text: 'How do I add a room?' });
  ok('no email, no email field', posted.length === 1 && !posted[0].body.embeds[0].fields.some((f) => f.name === 'Email'), posted);

  posted.length = 0;
  const hp = await send(w, { kind: 'Other', text: 'buy now', hp: 'filled' });
  ok('a filled honeypot is thanked and dropped', hp.status === 200 && posted.length === 0, { hp, posted });

  const bad = [
    ['an unknown kind', { kind: 'Spam', text: 'x' }, 'unknown kind'],
    ['no kind', { text: 'x' }, 'unknown kind'],
    ['a blank message', { kind: 'Bug', text: '   ' }, 'bad message length'],
    ['a message that is no string', { kind: 'Bug', text: 42 }, 'bad message length'],
    ['a message over 4000', { kind: 'Bug', text: 'x'.repeat(4001) }, 'bad message length'],
    ['an email that is no email', { kind: 'Bug', text: 'x', email: 'not an email' }, 'bad email'],
    ['an email over 200', { kind: 'Bug', text: 'x', email: 'a'.repeat(195) + '@b.com' }, 'bad email'],
  ];
  for (const [label, json, error] of bad) {
    posted.length = 0;
    const res = await send(w, json);
    ok('refused: ' + label, res.status === 400 && res.body?.error === error && posted.length === 0, res);
  }
  const notJson = await w.call('/api/feedback', { method: 'POST', body: '{', headers: { 'Content-Type': 'application/json' } });
  ok('refused: a body that is no JSON', notJson.status === 400, notJson);

  posted.length = 0;
  ok('4000 characters is allowed', (await send(w, { kind: 'Bug', text: 'y'.repeat(4000) })).status === 200 && posted.length === 1);

  room = 0;
  posted.length = 0;
  const limited = await send(w, { kind: 'Bug', text: 'again' });
  ok('over the limit: 429 and nothing sent', limited.status === 429 && posted.length === 0, limited);
  room = Infinity;

  down = true;
  const failed = await send(w, { kind: 'Bug', text: 'while Discord is down' });
  ok('a webhook that fails answers 502', failed.status === 502, failed);
  down = false;

  ok('GET is not a route', (await w.call('/api/feedback')).status === 404);
}

{
  posted.length = 0;
  const w = await workerHarness(undefined, { DISCORD_WEBHOOK: HOOK });
  const r = await send(w, { kind: 'Other', text: 'no FEEDBACK_WEBHOOK' });
  ok('without FEEDBACK_WEBHOOK it uses DISCORD_WEBHOOK', r.status === 200 && posted.length === 1, { r, posted });
}

{
  posted.length = 0;
  const w = await workerHarness();
  const r = await send(w, { kind: 'Bug', text: 'nowhere to send' });
  ok('no webhook at all: 503 and nothing sent', r.status === 503 && posted.length === 0, r);
}

globalThis.fetch = realFetch;
console.log(`${passed} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
