#!/usr/bin/env node
// ui_buzzer_demo.mjs — the demo tournament's buzzer (buzzer_demo.js, the
// room played in the page by stand-ins) and the player's Custom colours,
// in headless Chrome on the static app alone: the demo makes no requests,
// and this checks it doesn't. The room runs 8x fast here
// (localStorage qbtdBuzzerDemoSpeed).
//
//   node tests/ui_buzzer_demo.mjs      (pages on 9674; QBTD_PAGES_PORT moves it)

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openChrome, staticServer, until } from './cdp_lib.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const P = Number(process.env.QBTD_PAGES_PORT || 9674);
const pages = await staticServer(path.join(ROOT, 'app'), P);
const BASE = pages.url;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0, failed = 0;
const ok = (name, cond, extra) => {
  if (cond) { passed++; console.log('  ok  ', name); } else { failed++; console.log('  FAIL', name, extra === undefined ? '' : JSON.stringify(extra).slice(0, 400)); }
};

const c = await openChrome(['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1']);
await c.S('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
await c.goto(`${BASE}/tutorials.html`);
await c.js(`localStorage.clear(), localStorage.setItem('qbtdBuzzerDemoSpeed', '8'), true`);
await c.goto(`${BASE}/tutorials.html`);
const href = await c.js(`[...document.querySelectorAll('#demo ~ a.arow')].map((a) => [a.querySelector('b').textContent, a.getAttribute('href')])`);
ok('Tutorials: the example tournament lists Buzzer, linking to the demo\'s buzzer', href.some(([b, h]) => b === 'Buzzer' && h === 't.html?t=demo&buzzer'), href);
ok('with its line', await c.js(`[...document.querySelectorAll('#demo ~ a.arow')].some((a) => a.querySelector('span').textContent === 'Players can try the buzzer and play with buzz settings (color, volume, sound, etc).')`));

const fromReq = c.requests.length; // the demo's requests start here (Tutorials shows video thumbnails)
await c.goto(`${BASE}/t.html?t=demo&buzzer`);
await c.waitJs(`!!document.querySelector('.bzsheet:not([hidden]) #bzwho')`, 'the name step', 15000).catch(() => null);
ok('the link opens on the buzzer, at "who are you" (no password)', await c.js(`!!document.querySelector('.bzsheet:not([hidden]) #bzwho') && !document.querySelector('#bzpw')`));
await c.click('#bzwho');
await c.js(`(() => { const o = [...document.querySelectorAll('#bzwho-list [role="option"]')].find((li) => li.textContent === 'Ada'); o.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })); return true; })()`);
await c.waitJs(`(document.querySelector('.bzbtn') || {}).textContent?.includes('Buzz')`, 'in the room', 10000).catch(() => null);
const room = await c.js(`({ room: document.querySelector('#bzroomsel option:checked').textContent, me: document.querySelector('.bzme').textContent,
  teams: [...document.querySelectorAll('.bzcols b')].map((b) => b.textContent), line: document.querySelector('.bzscore')?.textContent.replace(/\\s+/g, ' ').trim() })`);
ok('Ada of Stanford lands in Room A with Stanford and Berkeley', room.room === 'Room A' && room.me === 'Ada · Stanford' && room.teams.join() === 'Stanford,Berkeley', room);
ok('the score line starts the game at 0–0, Cycle 1 of 20', /Stanford\s*0\s*–\s*0\s*Berkeley/.test(room.line) && room.line.endsWith('Cycle 1 of 20'), room.line);
ok('the demo\'s game has a scoresheet: the line opens it, a Scoresheet tab after Room', await c.js(`document.querySelector('.bzscore').tagName === 'BUTTON'
  && [...document.querySelectorAll('.bztabs [role=tab]')].map((t) => t.textContent).join() === 'Room,Scoresheet,Schedule,Settings'`));
// by default nobody else buzzes: watch the order for anyone but Ada while cycles go by
ok('"Simulate other buzzes" sits over the room\'s top line, not ticked', await c.js(`(() => { const b = document.querySelector('[data-bzsim]'); return !!b && !b.checked && b.closest('label').textContent.trim() === 'Simulate other buzzes'
  && b.getBoundingClientRect().bottom <= document.querySelector('.bztop').getBoundingClientRect().top && !document.querySelector('.bzpane [data-bzsim]'); })()`));
await c.js(`(() => { window.__others = []; new MutationObserver(() => { for (const b of document.querySelectorAll('.bzorder li b')) if (b.textContent !== 'Ada') window.__others.push(b.textContent); })
  .observe(document.querySelector('.bzp'), { subtree: true, childList: true }); return true; })()`);
const quiet = await c.waitJs(`(() => { const m = /Cycle (\\d+) of 20/.exec(document.querySelector('.bzscore')?.textContent || ''); return m && Number(m[1]) >= 4 ? Number(m[1]) : null; })()`, 'dead cycles', 20000).catch(() => null);
ok('unticked, nobody else buzzes; dead tossups move the cycle on', quiet >= 4 && !(await c.js(`window.__others.length`)), { quiet, others: await c.js(`window.__others`) });

// Ada buzzes first: Buzzed, at the top of the order
const before = await c.js(`document.querySelector('.bzscore').textContent.replace(/\\s+/g, ' ').trim()`);
await c.S('Input.dispatchKeyEvent', { type: 'keyDown', code: 'Space', key: ' ', windowsVirtualKeyCode: 32 });
await c.S('Input.dispatchKeyEvent', { type: 'keyUp', code: 'Space', key: ' ', windowsVirtualKeyCode: 32 });
const mine = await c.waitJs(`(() => { const o = document.querySelector('.bzorder li b'); return o && o.textContent === 'Ada' && document.querySelector('.bzbtn').textContent.includes('Buzzed') ? true : null; })()`, 'Ada\'s buzz', 4000).catch(() => false);
ok('Space buzzes: Buzzed, Ada first in the order', mine);
// judged: cleared, then the next cycle (or the other team's go)
const after = await c.waitJs(`(() => { const l = document.querySelector('.bzscore')?.textContent || ''; return !document.querySelector('.bzorder') && document.querySelector('.bzbtn').textContent.includes('Buzz') && !document.querySelector('.bzbtn').textContent.includes('Buzzed') ? l.replace(/\\s+/g, ' ').trim() : null; })()`, 'the ruling', 6000).catch(() => null);
ok('the stand-in moderator rules and clears; the score or the cycle moves', after && after !== before, { before, after });
// ticked: the stand-ins buzz, and Ada is locked out until the clear
await c.js(`(() => { const b = document.querySelector('[data-bzsim]'); b.click(); return true; })()`);
ok('ticking it is remembered', await c.js(`localStorage.getItem('qbtdBuzzerDemoOthers') === '1' && document.querySelector('[data-bzsim]').checked`));
const locked = await c.waitJs(`(() => { const o = document.querySelector('.bzorder li b'); return o && o.textContent !== 'Ada' && document.querySelector('.bzbtn').textContent.includes('Locked') ? o.textContent : null; })()`, 'a stand-in\'s buzz', 15000).catch(() => null);
ok('a stand-in buzzes: Locked, their name first', !!locked, locked);
const cyc = await c.waitJs(`(() => { const m = /Cycle (\\d+) of 20/.exec(document.querySelector('.bzscore')?.textContent || ''); return m && Number(m[1]) >= ${quiet + 3} ? Number(m[1]) : null; })()`, 'cycles going by', 25000).catch(() => null);
ok('the game goes on by itself, cycle after cycle', cyc >= quiet + 3, cyc);
// the Scoresheet keeps up: a row a cycle, ending on the score line's score
await c.click('.bzscore');
// (read when the line and the sheet agree on the cycle: the room moves on at 8x)
const sheet = await c.waitJs(`(() => { const p = document.querySelector('.bzpane.ss'); const l = document.querySelector('.bzscore'); if (!p || !l) return null;
  const num = (x) => x.replace(/[()]/g, '').replace('\u2212', '-');
  const m = /Cycle (\\d+) of/.exec(l.textContent); if (!m) return null; const cyc = Number(m[1]);
  if (p.querySelectorAll('tbody tr').length !== cyc) return null;
  return { sel: document.querySelector('.bztabs [aria-selected=true]').textContent, rows: p.querySelectorAll('tbody tr').length, cyc,
    heads: [...p.querySelectorAll('th.tn')].map((x) => x.textContent).join(), total: num(p.querySelector('tfoot .qs').textContent),
    line: num(document.querySelector('.bzscore .n.a').textContent + '\u2013' + document.querySelector('.bzscore .n.b').textContent),
    marks: p.querySelectorAll('tbody td.pl b').length }; })()`, 'the Scoresheet', 8000).catch(() => null);
ok('the line opens the Scoresheet: Stanford and Berkeley, a row a cycle, the score line\'s score at the bottom, the buzzes marked',
  sheet && sheet.sel === 'Scoresheet' && sheet.heads === 'Stanford,Berkeley' && sheet.rows === sheet.cyc && sheet.total === sheet.line && sheet.marks >= 2, sheet);
await c.click('.bztabs [data-tab="Room"]');

// Custom colours: three pickers, the button takes them at once, kept on reload
await c.click('.bztabs [data-tab="Settings"]');
await c.js(`(() => { const s = document.querySelector('[data-bzcolors]'); s.value = 'Custom'; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
const pickers = await c.js(`[...document.querySelectorAll('.bzcustom label')].map((l) => l.textContent.trim() + '=' + l.querySelector('input').value)`);
ok('Colors: Custom shows Buzz, Buzzed and Locked pickers, starting from the default colours', pickers.join() === 'Buzz=#16a34a,Buzzed=#d0263b,Locked=#4b5170', pickers);
await c.js(`(() => { const i = document.querySelector('[data-bzc="open"]'); i.focus(); i.value = '#f5d90a'; i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
const look = await c.js(`(() => { const r = getComputedStyle(document.documentElement); return { bz: r.getPropertyValue('--bz').trim(), ink: r.getPropertyValue('--bz-fg').trim(), dots: getComputedStyle(document.querySelector('.bzdots .d-open')).backgroundColor, fab: getComputedStyle(document.querySelector('.bzfab')).backgroundColor }; })()`);
ok('picking a colour shows at once, with dark words on a light colour, the dots and the corner button too', look.bz === '#f5d90a' && look.ink === '#1a1a1a' && look.dots === 'rgb(245, 217, 10)' && look.fab === 'rgb(245, 217, 10)', look);
// a room event while picking leaves the picker where it is
await c.js(`window.__pick = document.querySelector('[data-bzc="open"]'), true`);
await sleep(4000); // several room events at 8x
ok('the open picker survives the room\'s events (not redrawn under the player)', await c.js(`window.__pick === document.querySelector('[data-bzc="open"]') && document.activeElement === window.__pick`));
await c.js(`document.activeElement.blur(), true`);
await c.js(`(() => { const i = document.querySelector('[data-bzc="lock"]'); i.value = '#111827'; i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
ok('a dark colour gets white words', await c.js(`getComputedStyle(document.documentElement).getPropertyValue('--bz-lock-fg').trim() === '#fff'`));
await c.goto(`${BASE}/t.html?t=demo&buzzer`);
await c.waitJs(`(document.querySelector('.bzbtn') || {}).textContent?.includes('Buzz')`, 'back in the room', 10000).catch(() => null);
const kept = await c.js(`({ bz: getComputedStyle(document.documentElement).getPropertyValue('--bz').trim(), fab: getComputedStyle(document.querySelector('.bzfab')).backgroundColor, me: document.querySelector('.bzme')?.textContent })`);
ok('after a reload: the same player, the custom colours still on', kept.me === 'Ada · Stanford' && kept.bz === '#f5d90a' && kept.fab === 'rgb(245, 217, 10)', kept);
// a window opened over the page (a game's scoresheet) covers the Buzzer
// button too, dimmed with the page, so the button can't sit over Box score
await c.click('.bzsheet .bzclose');
await c.waitJs(`!!document.querySelector('#schedout .gl[data-game][tabindex]')`, 'a played game on the schedule', 10000).catch(() => null);
await c.click('#schedout .gl[data-game][tabindex]');
await c.waitJs(`!!document.querySelector('#livesheet [data-boxscore]')`, 'the scoresheet', 10000).catch(() => null);
const fabHit = await c.js(`(() => { const f = document.querySelector('.bzfab').getBoundingClientRect();
  const at = document.elementFromPoint(f.x + f.width / 2, f.y + f.height / 2); return [!!document.querySelector('#livesheet'), !!at.closest('.bzfab'), at.className]; })()`);
ok('a scoresheet over the page covers the Buzzer button', fabHit[0] && !fabHit[1], fabHit);
await c.js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })), true`);
const demoReqs = c.requests.slice(fromReq);
// back to a preset takes the custom colours off
await c.click('.bztabs [data-tab="Settings"]');
await c.js(`(() => { const s = document.querySelector('[data-bzcolors]'); s.value = 'Green, red, grey'; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
ok('picking a preset again drops the custom colours (and hides the pickers)', await c.js(`getComputedStyle(document.documentElement).getPropertyValue('--bz').trim() === '#16a34a' && !document.querySelector('.bzcustom')`));
ok('the custom colours are kept for next time', await c.js(`JSON.parse(localStorage.getItem('qbtdBuzzerCustom')).open === '#f5d90a'`));

// the demo's moderator page doesn't forget who the player is
await c.goto(`${BASE}/read.html?b=demo`);
await sleep(1500);
ok('opening the demo\'s moderator page keeps the player\'s demo buzzer', await c.js(`JSON.parse(localStorage.getItem('qbtdBuzzerDemo') || '{}').name === 'Ada'`));
// Reset demo data forgets it
await c.goto(`${BASE}/tutorials.html`);
await c.click('#demoreset');
await sleep(500);
ok('Reset demo data forgets who the player was, but keeps their buzzer settings', await c.js(`!localStorage.getItem('qbtdBuzzerDemo') && !!localStorage.getItem('qbtdBuzzerCustom')`));

// (the Tutorials page, opened above for Reset demo data, shows its videos'
// YouTube thumbnails, loaded lazily as they scroll into view: not the demo's)
const outside = demoReqs.filter((r) => !r.url.startsWith(BASE) && !r.url.startsWith('data:') && !r.url.startsWith('blob:')
  && !r.url.startsWith('https://i.ytimg.com/vi/'));
ok('the demo asks nothing of any server', !outside.length, outside.map((r) => r.url));
ok('no page errors', !c.errors.length, c.errors);

if (process.env.SHOTS) {
  const { writeFileSync } = await import('node:fs');
  await c.goto(`${BASE}/t.html?t=demo&buzzer`);
  await c.waitJs(`!!document.querySelector('.bzsheet:not([hidden]) #bzwho')`, 'name step', 10000);
  await c.click('#bzwho');
  await c.js(`(() => { const o = [...document.querySelectorAll('#bzwho-list [role="option"]')].find((li) => li.textContent === 'Ada'); o.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })); return true; })()`);
  await c.waitJs(`(document.querySelector('.bzbtn') || {}).textContent?.includes('Buzz')`, 'room', 10000);
  for (const size of ['phone', 'laptop']) {
    await c.S('Emulation.setDeviceMetricsOverride', size === 'phone' ? { width: 390, height: 844, deviceScaleFactor: 1, mobile: true } : { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await sleep(300);
    writeFileSync(path.join(process.env.SHOTS, `demo-room-${size}.png`), Buffer.from((await c.S('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  }
  await c.S('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await c.click('.bztabs [data-tab="Settings"]');
  await c.js(`(() => { const s = document.querySelector('[data-bzcolors]'); s.value = 'Custom'; s.dispatchEvent(new Event('change', { bubbles: true }));
    for (const [k, v] of [['open', '#7c3aed'], ['mine', '#f59e0b'], ['lock', '#64748b']]) { const i = document.querySelector('[data-bzc="' + k + '"]'); i.value = v; i.dispatchEvent(new Event('input', { bubbles: true })); } return true; })()`);
  for (const size of ['phone', 'laptop']) {
    await c.S('Emulation.setDeviceMetricsOverride', size === 'phone' ? { width: 390, height: 844, deviceScaleFactor: 1, mobile: true } : { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    for (const scheme of ['light', 'dark']) {
      await c.S('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
      await sleep(300);
      writeFileSync(path.join(process.env.SHOTS, `demo-custom-${size}-${scheme}.png`), Buffer.from((await c.S('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
    }
  }
  await c.S('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
  await c.goto(`${BASE}/tutorials.html`);
  await c.S('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await c.js(`document.getElementById('demo').scrollIntoView(), true`);
  writeFileSync(path.join(process.env.SHOTS, 'tutorials-demo.png'), Buffer.from((await c.S('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
}

c.close();
pages.server.close();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
