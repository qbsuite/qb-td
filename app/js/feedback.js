// feedback.js — the feedback form on the home page, a tournament's hub
// and the archive pages. The footer's "here" opens a dialog (kind,
// message, optional email) that posts to the Worker's /api/feedback,
// which hands it to Discord. Escape, Cancel or a click
// outside the dialog closes it; what was typed stays until it is sent.

import { API } from './api.js';

const KINDS = ['Bug', 'Feature request', 'Question', 'Other']; // worker.js FEEDBACK_KINDS
const $ = (id) => document.getElementById(id);

const back = document.createElement('div');
back.className = 'modalback fbmodal';
back.hidden = true;
back.innerHTML = `
  <form class="modal" id="fbform" role="dialog" aria-modal="true" aria-labelledby="fbtitle" novalidate>
    <h2 id="fbtitle">Feedback</h2>
    <label>Type<select id="fbkind">${KINDS.map((k) => `<option>${k}</option>`).join('')}</select></label>
    <label>Message<textarea id="fbtext" rows="7" maxlength="4000"></textarea></label>
    <label>Email (optional)<input id="fbemail" type="email" autocomplete="email" maxlength="200" spellcheck="false"></label>
    <input id="fbhp" class="fbhp" tabindex="-1" autocomplete="off" aria-hidden="true">
    <p class="fbsay" id="fbsay" hidden></p>
    <div class="row modalbtns">
      <button type="button" id="fbcancel">Cancel</button>
      <button type="submit" class="primary advance" id="fbsend">Send</button>
    </div>
  </form>`;
document.body.appendChild(back);

let opener = null;
function open() {
  opener = document.activeElement;
  $('fbsay').hidden = true;
  $('fbform').classList.remove('sent');
  $('fbcancel').textContent = 'Cancel';
  back.hidden = false;
  $('fbtext').focus();
}
function close() {
  back.hidden = true;
  if (opener && opener.focus) opener.focus();
}
function say(text, bad) {
  $('fbsay').textContent = text;
  $('fbsay').className = 'fbsay' + (bad ? ' bad' : '');
  $('fbsay').hidden = false;
}

$('fbopen').onclick = open;
$('fbcancel').onclick = close;
back.addEventListener('mousedown', (e) => { if (e.target === back) close(); });
// first, and kept from the page: on a hub, Escape also closes its own
// popovers and panels, which must stay as they are behind the dialog
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || back.hidden) return;
  e.preventDefault();
  e.stopPropagation();
  close();
}, true);
for (const id of ['fbtext', 'fbemail']) $(id).addEventListener('input', () => $(id).classList.remove('invalid'));

$('fbform').onsubmit = async (e) => {
  e.preventDefault();
  const text = $('fbtext').value.trim();
  const email = $('fbemail').value.trim();
  const badText = !text;
  const badEmail = !!email && !$('fbemail').checkValidity();
  $('fbtext').classList.toggle('invalid', badText);
  $('fbemail').classList.toggle('invalid', badEmail);
  if (badText || badEmail) { (badText ? $('fbtext') : $('fbemail')).focus(); return; }
  const send = $('fbsend');
  send.disabled = true;
  $('fbsay').hidden = true;
  try {
    const res = await fetch(API + '/api/feedback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: $('fbkind').value, text, email, hp: $('fbhp').value }),
    });
    if (res.status === 429) { say('Too many messages at once. Please wait a minute and try again.', true); return; }
    if (!res.ok) throw new Error(String(res.status));
    $('fbtext').value = '';
    $('fbemail').value = '';
    $('fbkind').selectedIndex = 0;
    $('fbform').classList.add('sent');
    $('fbcancel').textContent = 'Close';
    say('Thank you for your feedback.');
    $('fbcancel').focus();
  } catch (err) {
    say('Your feedback could not be sent. Please try again.', true);
  } finally {
    send.disabled = false;
  }
};
