// reportframe.js — the YellowFruit-style stat report (engine/report.js,
// six interlinked pages) shown inside one page: all six bodies in one
// srcdoc iframe, one visible at a time, the report's own cross-page links
// (`teamdetail.html#Team`) turned into hash navigation inside the frame.
// The report's stylesheet stays inside the frame, where it can't touch
// the surrounding page.
//
// The frame is sandboxed without allow-same-origin: the report is built
// from the names games were uploaded with, so anything that slips into it
// runs in an origin of its own, away from the links this site saves in
// the browser. The frame and the page talk only by postMessage (height,
// place, back).

import { comfortY } from './place.js';

const FILES = ['standings', 'individuals', 'games', 'teamdetail', 'playerdetail', 'rounds'];

function bodyOf(html) {
  const m = /<body[^>]*>([\s\S]*)<\/body>/i.exec(html);
  return m ? m[1] : html;
}

function styleOf(html) {
  const m = /<style>[\s\S]*?<\/style>/i.exec(html);
  return m ? m[0] : '';
}

const PAGE_NAMES = { standings: 'Standings', individuals: 'Individuals', games: 'Scoreboard',
  teamdetail: 'Team Detail', playerdetail: 'Player Detail', rounds: 'Round Report' };

// JSON for inside an inline <script>: no "</script>" can end it early
const scriptJson = (v) => JSON.stringify(v).replace(/</g, '\\u003c');

/** buildReport()'s pages -> the srcdoc of a frame that shows them. */
export function reportSrcdoc(pages, { start = null, sorts = null } = {}) {
  const sections = pages.map((page) => {
    const pg = page.name.replace(/\.html$/, '');
    let body = bodyOf(page.text).replace(/<style>[\s\S]*?<\/style>/i, '');
    // anchors and links become frame-local. The report's markup is
    // YellowFruit's, attributes unquoted: id=X -> id="<page>-X" (the top
    // anchor is written id=#top), HREF=other.html#X -> href="#other-X",
    // HREF=other.html -> href="#other-top".
    body = body.replace(/\bid=#?([^\s>]+)/g, (_, id) => `id="${pg}-${id}"`);
    body = body.replace(/\bHREF=([a-z]+)\.html(?:#([^\s>]*))?/g, (_, file, anchor) =>
      `href="#${file}-${anchor || 'top'}"`);
    return `<section id="page-${pg}" hidden>${body}</section>`;
  });
  // Links are followed by hand, never by the browser: a srcdoc document's
  // base URL is its parent's, so letting "#teamdetail-X" navigate would
  // load the surrounding page inside the frame.
  // The parent does the scrolling, not the frame: the frame is resized to
  // each page's height, so a scroll made inside it before the resize is
  // undone by it, and a target further down than the previous page was
  // tall would land off screen. The frame reports where the target is
  // (`y`, from the top of its document) and the parent scrolls there once
  // the frame is its new size. `go` is set for clicks only, so loading
  // the tab never moves the page.
  // A followed link marks where it landed: a bar down the target's whole
  // section (a team with its games and players, a player's game log, a
  // game's box score), and when it came from another page, a link next to
  // its heading back there. Each link followed is an entry in the
  // browser's history, kept by the page (pubview.js "Back and Forward"):
  // the frame tells it where a link went (nav), the link back is the
  // browser's Back, and Back or Forward hands the frame the entry to show
  // again (qbtdGo), its mark and its link back included.
  // The page can't look inside the sandboxed frame, so the frame tells it
  // where the reader is (reportPlace): the page shown, the anchor a
  // followed link marked, and each anchor's distance from the frame's top,
  // sent again whenever a resize or scroll could move them.
  // Standings and Individuals sort by a number column (one YF sets right
  // aligned) when its header is clicked, as the New layout's tables do
  // (newstats.js sortTables): highest first, then lowest, then YF's own
  // order. The pick goes to the page, which hands it back to the next
  // frame, so a redraw keeps it.
  const script = `
    var sorts = ${scriptJson(sorts ? Object.fromEntries([...sorts].filter(([k]) => k.indexOf('yf-') === 0)) : {})};
    var files = ${JSON.stringify(FILES)};
    var names = ${JSON.stringify(PAGE_NAMES)};
    names.schedule = 'Schedule';
    var current = '';
    var startAt = ${scriptJson(start || null)};
    var marked = null; // {el, box, back}: undone on the next click
    var from = null;   // the page the one shown was reached from by a link (a files key, or schedule), for its link back
    function pageOf(hash) {
      return files.filter(function (f) { return hash === f + '-top' || hash.indexOf(f + '-') === 0; })[0] || files[0];
    }
    // what a reader sees for an anchor: the anchor itself, or for an empty
    // anchor div (a game's, which carries YF's 30px of space above the box
    // score) the element after it
    function visible(el) {
      return el && !el.textContent.trim() && el.nextElementSibling ? el.nextElementSibling : el;
    }
    function unmark() {
      if (!marked) return;
      var box = marked.box;
      while (box.firstChild) box.parentNode.insertBefore(box.firstChild, box);
      box.remove();
      if (marked.back) marked.back.remove();
      marked = null;
    }
    // the section: from what the reader sees of the anchor up to the next
    // anchor, in one box
    function mark(el, pg) {
      unmark();
      if (!el || /-top$/.test(el.id)) return;
      var start = visible(el);
      var box = document.createElement('div');
      box.className = 'qt-mark';
      start.parentNode.insertBefore(box, start);
      var n = start;
      do { var next = n.nextElementSibling; box.appendChild(n); n = next; } while (n && !n.id);
      var back = null;
      if (from && names[from]) {
        back = document.createElement('a');
        back.href = '#';
        back.className = 'qt-back';
        back.textContent = '\u2190 Back to ' + names[from];
        back.addEventListener('click', function (e) {
          e.preventDefault();
          e.stopPropagation();
          parent.postMessage({ qbtdReport: 'back' }, '*');
        });
        start.appendChild(back);
      }
      marked = { el: el, box: box, back: back };
    }
    // how: 'go', a followed link (marks where it lands); 'at', a place
    // opened (marks it when \`keep\`, else none); '', the page as it is.
    // Both 'go' and 'at' ask the page to bring the place into view.
    function show(hash, how, keep) {
      current = hash;
      var pg = pageOf(hash);
      files.forEach(function (f) { document.getElementById('page-' + f).hidden = f !== pg; });
      if (pg === 'games') sizeGames();
      window.scrollTo(0, 0);
      var el = hash ? document.getElementById(hash) : null;
      if (how === 'go') mark(el, pg);
      else if (how === 'at') mark(keep ? el : null, pg);
      // what the page brings into view: the marked section when it is the
      // one shown, else the element itself; a page's top as is
      var shown = marked && marked.box && marked.el === el ? marked.box : el;
      var r = shown ? shown.getBoundingClientRect() : null;
      parent.postMessage({ qbtdReport: 'height', height: pageHeight(), shown: true,
        y: r ? r.top : 0, h: r ? r.height : 0, top: !el || /-top$/.test(el.id || ''), go: !!how }, '*');
      shownOnce = true;
      tellPlace();
    }
    // The Scoreboard lays out a game only as it nears the screen (the
    // content-visibility rule below): with scoresheets it holds tens of
    // thousands of cells, and laying them all out made it slow to open.
    // Until a game is drawn it holds the space it is expected to take: a
    // few games are laid out here to measure the height of a table row,
    // and each game gets its rows' worth, so the frame's height, and the
    // place a link lands on, come out as they will be. Once drawn, a game
    // keeps its real height (contain-intrinsic-size: auto).
    var sized = false;
    function sizeGames() {
      if (sized) return;
      sized = true;
      var games = [].slice.call(document.querySelectorAll('#page-games .cslay, #page-games .boxScoreTable'))
        .filter(function (el) { return !el.parentNode.closest('.cslay'); });
      // Two columns' worth: the box score (.csleft, or a game without a
      // scoresheet) and the scoresheet beside it. Each is its rows times a
      // row's height, measured on a few games; a game is as tall as its
      // taller column, or both together when the frame is too narrow to
      // set them side by side.
      var rowsIn = function (el) { return el ? el.querySelectorAll('tr, .sxsubs > div').length : 0; };
      var parts = function (el) {
        return el.classList.contains('cslay') ? [el.querySelector('.csleft'), el.querySelector('.sxwrap')] : [el, null];
      };
      var per = [0, 0];
      var cnt = [0, 0];
      var beside = true;
      games.slice(0, 6).forEach(function (el) {
        el.style.contentVisibility = 'visible';
        var p = parts(el);
        p.forEach(function (x, k) {
          if (!x || !rowsIn(x)) return;
          per[k] += x.getBoundingClientRect().height;
          cnt[k] += rowsIn(x);
        });
        if (p[1]) beside = p[1].getBoundingClientRect().top - p[0].getBoundingClientRect().top < 4;
        el.style.contentVisibility = '';
      });
      var rowH = [cnt[0] ? per[0] / cnt[0] : 0, cnt[1] ? per[1] / cnt[1] : 0];
      if (!rowH[0]) return;
      games.forEach(function (el) {
        var p = parts(el);
        var h = p.map(function (x, k) { return rowsIn(x) * (rowH[k] || rowH[0]); });
        el.style.setProperty('--qtH', Math.round(beside ? Math.max(h[0], h[1]) : h[0] + h[1]) + 'px');
      });
    }
    // The height of the page shown: the root element's, which is its
    // content, margins and all. Not the document's scrollHeight, which
    // never reads less than the frame's own height, so after a long page
    // (the Scoreboard) a short one kept the long one's height, blank below.
    function pageHeight() {
      return Math.ceil(document.documentElement.getBoundingClientRect().height);
    }
    // as games are drawn their real heights replace the estimates: the
    // frame is sized to its page again
    var shownOnce = false;
    if (window.ResizeObserver) {
      new ResizeObserver(function () {
        if (shownOnce) parent.postMessage({ qbtdReport: 'height', height: pageHeight() }, '*');
      }).observe(document.body);
    }
    function tellPlace() {
      var sec = document.getElementById('page-' + pageOf(current));
      if (sec.hidden) return; // no page shown yet
      var bar = sec.querySelector('.qt-mark');
      var own = bar && (bar.querySelector('[id]') || bar.previousElementSibling);
      var anchors = [];
      sec.querySelectorAll('[id]').forEach(function (el) {
        if (!/-top$/.test(el.id)) anchors.push([el.id, el.getBoundingClientRect().top]);
      });
      parent.postMessage({ qbtdReport: 'place', page: pageOf(current),
        marked: own && own.id && !/-top$/.test(own.id) ? own.id : null, from: from, anchors: anchors }, '*');
    }
    // browsers fire these at most once a frame, so the place goes out at once
    window.addEventListener('resize', tellPlace);
    window.addEventListener('scroll', tellPlace);
    document.addEventListener('click', function (e) {
      var a = e.target.closest ? e.target.closest('a[href^="#"]') : null;
      if (!a || a.classList.contains('qt-back')) return;
      e.preventDefault();
      var hash = a.getAttribute('href').slice(1);
      var top = /-top$/.test(hash);
      // a link to another page leads back to it; a page's own link, or one
      // within the page, has the browser's Back alone
      from = top || pageOf(hash) === pageOf(current) ? null : pageOf(current);
      parent.postMessage({ qbtdReport: 'nav', page: pageOf(hash), at: top ? null : hash, from: from }, '*');
      show(hash, 'go');
    });
    // Back or Forward to one of the report's entries: its page, its mark
    // and its link back, as it was (the page scrolls to where it was)
    window.addEventListener('message', function (e) {
      var g = e.source === parent && e.data && e.data.qbtdGo;
      if (!g || files.indexOf(g.page) < 0) return;
      var el = typeof g.at === 'string' && pageOf(g.at) === g.page ? document.getElementById(g.at) : null;
      whenSized(function () {
        from = typeof g.from === 'string' && names[g.from] ? g.from : null;
        show(el ? g.at : g.page + '-top', 'at', !!el);
      });
    });
    // Sandboxed, the frame is laid out in a process of its own and can get
    // here before its first layout, when each width and height reads as
    // nothing. Then the first page waits for the frame's first animation
    // frame (it runs before anything is drawn) or, still unsized, for a
    // resize; otherwise it's shown at once, as an unsandboxed frame would.
    var waiting = null; // what waits for the layout, in order
    function laidOut() { return document.body.getBoundingClientRect().width > 0; }
    function whenSized(fn) {
      if (waiting) { waiting.push(fn); return; }
      if (laidOut()) { fn(); return; }
      waiting = [fn];
      (function check() {
        requestAnimationFrame(function () {
          if (laidOut()) {
            var run = waiting;
            waiting = null;
            run.forEach(function (f) { f(); });
            return;
          }
          window.addEventListener('resize', function sized() {
            window.removeEventListener('resize', sized);
            check();
          });
        });
      })();
    }
    function num(td) {
      var n = parseFloat((td ? td.textContent : '').replace(/[%,]/g, ''));
      return isNaN(n) ? null : n;
    }
    ['standings', 'individuals'].forEach(function (pg) {
      var key = 'yf-' + pg;
      var tables = [];
      document.getElementById('page-' + pg).querySelectorAll('table').forEach(function (table) {
        var head = table.rows[0];
        if (!head || head.querySelector('a') || table.rows.length < 3) return; // the page links
        var rows = [].slice.call(table.rows, 1);
        rows.forEach(function (r, i) { r.setAttribute('data-ord', i); });
        // the pick names its column by header: a stage's table has a Rank
        // column the All Games one doesn't
        var label = function (td) { return td.textContent.trim(); };
        var colOf = function (p) {
          var c = -1;
          if (p) [].forEach.call(head.cells, function (td, i) { if (td.getAttribute('align') === 'right' && label(td) === p.head) c = i; });
          return c;
        };
        // YF orders Individuals by PP20TUH (PP<n>TUH): that column has the
        // arrow until another is picked; Standings' order is no one column
        var own = null;
        if (pg === 'individuals') {
          [].forEach.call(head.cells, function (td) { if (/^PP\\d+TUH$/.test(label(td))) own = { head: label(td), dir: 'desc' }; });
        }
        var apply = function () {
          var pick = sorts[key];
          var col = colOf(pick);
          var ordered = rows.slice().sort(function (a, b) {
            var oa = +a.getAttribute('data-ord');
            var ob = +b.getAttribute('data-ord');
            if (col < 0) return oa - ob;
            var x = num(a.cells[col]);
            var y = num(b.cells[col]);
            if (x === y) return oa - ob;
            if (x === null) return 1;
            if (y === null) return -1;
            return pick.dir === 'desc' ? y - x : x - y;
          });
          var now = [].slice.call(table.rows, 1);
          if (ordered.some(function (r, i) { return r !== now[i]; })) ordered.forEach(function (r) { r.parentNode.appendChild(r); });
          var shown = col >= 0 ? pick : own;
          var at = col >= 0 ? col : colOf(own);
          [].forEach.call(head.cells, function (td, i) {
            if (at === i) td.setAttribute('aria-sort', shown.dir === 'desc' ? 'descending' : 'ascending');
            else td.removeAttribute('aria-sort');
          });
        };
        [].forEach.call(head.cells, function (td) {
          if (td.getAttribute('align') !== 'right') return;
          var name = label(td);
          var btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'qt-sort';
          while (td.firstChild) btn.appendChild(td.firstChild);
          td.appendChild(btn);
          btn.addEventListener('click', function () {
            var pick = sorts[key] || own;
            if (!pick || pick.head !== name) sorts[key] = { head: name, dir: 'desc' };
            else if (pick.dir === 'desc') sorts[key] = { head: name, dir: 'asc' };
            else delete sorts[key];
            tables.forEach(function (f) { f(); });
            parent.postMessage({ qbtdReport: 'sort', key: key, pick: sorts[key] || null }, '*');
            tellPlace();
          });
        });
        tables.push(apply);
        apply();
      });
    });
    window.addEventListener('load', function () { whenSized(function () { show(current, ''); }); });
    // opened at a place: the other layout's (the same page, scrolled to
    // the same team, player, game or round when there is one), a game
    // from the schedule, or a history entry; \`from\` gives it its link back
    if (startAt && typeof startAt.from === 'string' && names[startAt.from]) from = startAt.from;
    whenSized(function () {
      if (startAt && startAt.anchor && document.getElementById(startAt.anchor)) {
        show(startAt.anchor, 'at', !!startAt.marked); // its bar, carried over
      } else show(startAt && startAt.page ? startAt.page + '-top' : '', '');
    });`;
  // Dark mode lives HERE, never in engine/report.js. The report YF writes
  // is a white page, and the files a TD downloads must stay exactly that —
  // byte-identical to YellowFruit's own (tools/yf_parity.mjs), and legible
  // when they are hosted or printed. This stylesheet is only ever added to
  // the in-page copy, on top of YF's, so the tab can follow the reader's
  // theme while the export stays the report everyone else expects.
  // Overrides are only the rules YF sets a colour in (its stylesheet is
  // reproduced rule for rule above), plus the defaults a white page gets
  // for free: canvas, text and links.
  const dark = `
    @media (prefers-color-scheme: dark) {
      html{color-scheme:dark}
      body{background:#232326;color:#e4e4e7}
      a{color:#8fb0f5}
      a:visited{color:#b9a4f5}
      tr:nth-child(even){background-color:#2c2c31}
      .scoreboardRoundHeader{background-color:#232326}
      .pseudoTFoot{border-top-color:#4d4d55;background-color:#232326 !important}
      .floatingTOC{background-color:#2c2c31;box-shadow:none}
      .inlineDivider{background-color:#4d4d55}
    }`;
  // the mark's colours, light and dark.
  // A game's two team tables, side by side: names stay on one line, so
  // the two tables' rows line up (a name that wrapped pushed one table's
  // rows down), and a screen too narrow for both scrolls them sideways.
  // The scroll has to be the box's own: content-visibility (below) clips
  // whatever runs past it, so on a phone the second team was cut off with
  // nothing to scroll. On a phone the row of page links wraps, where it
  // ran past the frame's edge.
  const marks = `
    :root{--qtBar:#1d4ed8}
    @media (prefers-color-scheme: dark){:root{--qtBar:#7aa2f7}}
    .qt-mark{border-left:4px solid var(--qtBar);padding-left:4px;margin-left:-8px}
    .qt-back{font-size:14px;font-weight:normal;margin-left:14px;white-space:nowrap}
    .qt-sort{font:inherit;color:inherit;background:none;border:0;padding:0;margin:0;cursor:pointer;text-align:inherit}
    #page-games .cslay,#page-games .boxScoreTable:not(.csleft>.boxScoreTable){content-visibility:auto;contain-intrinsic-block-size:auto var(--qtH,480px)}
    #page-games .boxScoreTable:not(.csleft>.boxScoreTable){overflow-x:auto}
    #page-games .boxScoreTable:not(.csleft>.boxScoreTable) td:first-child{white-space:nowrap}
    @media (max-width:480px){section>table:first-child tr{display:flex;flex-wrap:wrap}}
    .qt-sort:hover,[aria-sort] .qt-sort{color:var(--qtBar)}
    [aria-sort=descending] .qt-sort::after{content:" \\25BE"}
    [aria-sort=ascending] .qt-sort::after{content:" \\25B4"}`;
  return `<!doctype html><html><head><meta charset="utf-8">${styleOf(pages[0].text)}
    <style>body{margin:0 8px 8px;background:#fff}
    .floatingTOC{position:static;box-shadow:none;margin:8px 0}
    .html-rpt-hide-in-yft-app{display:none}${marks}${dark}</style></head>
    <body>${sections.join('\n')}<script>${script}</script></body></html>`;
}

// each mounted frame's last place message (reportPlace, reportEntry)
const places = new WeakMap();

// where a link may say the reader came from: a report page, or the schedule
const fromOf = (v) => (FILES.includes(v) || v === 'schedule' ? v : null);

// A place message, checked: it comes from the sandboxed report, so only
// a known page and string ids with numeric offsets are kept.
function cleanPlace(d) {
  if (!FILES.includes(d.page) || !Array.isArray(d.anchors)) return null;
  const anchors = d.anchors.filter((a) => Array.isArray(a) && typeof a[0] === 'string' && Number.isFinite(a[1]));
  const at = { page: d.page, marked: typeof d.marked === 'string' ? d.marked : null, anchors };
  if (fromOf(d.from)) at.from = d.from;
  return at;
}

/** Mount the report in `box`; the frame grows to its content. */
// opts.start: {page, anchor, marked, from} to open at (reportPlace from the
// other layout, a game from the schedule, a history entry); `from` (a
// report page, or 'schedule') gives it a link back, which calls opts.onBack.
// opts.y: where to scroll the page once the start place is shown, instead
// of bringing the place into view (a history entry's own scroll).
// opts.onNav({page, at, from}): the reader followed a link in the frame.
// Returns { unmount, go(place, y) }: go shows a place in the frame already
// mounted, as opts.start would, and is false when the frame hasn't said
// anything yet (it may not be listening: mount another).
export function mountReport(box, pages, opts = {}) {
  // transparent, not white: the frame's own document paints its background
  // (light or dark), so a dark reader gets no white flash before it loads.
  // Scripts only: its links are followed by its own script, and the one
  // link that would open a window (YF's credit line) is hidden here.
  box.innerHTML = '<iframe class="report" title="stat report" sandbox="allow-scripts"'
    + ' style="width:100%;border:0;min-height:60vh;background:transparent"></iframe>';
  const frame = box.querySelector('iframe');
  frame.srcdoc = reportSrcdoc(pages, opts);
  let heard = false;
  let restoreY = Number.isFinite(opts.y) ? opts.y : null;
  const onMessage = (e) => {
    if (e.source !== frame.contentWindow || !e.data) return;
    heard = true;
    const d = e.data;
    if (d.qbtdReport === 'back' && opts.onBack) opts.onBack();
    if (d.qbtdReport === 'nav' && opts.onNav && FILES.includes(d.page)) {
      opts.onNav({ page: d.page, at: typeof d.at === 'string' ? d.at : null, from: fromOf(d.from) });
    }
    // a sorted column, kept for the next frame (opts.sorts)
    if (d.qbtdReport === 'sort' && opts.sorts && /^yf-(standings|individuals)$/.test(d.key)) {
      const p = d.pick;
      if (p && typeof p.head === 'string' && p.head.length <= 40 && (p.dir === 'desc' || p.dir === 'asc')) {
        opts.sorts.set(d.key, { head: p.head, dir: p.dir });
      }
      else opts.sorts.delete(d.key);
    }
    if (d.qbtdReport === 'place') {
      const at = cleanPlace(d);
      if (at) places.set(frame, at);
    }
    if (d.qbtdReport === 'height') {
      frame.style.height = Math.max(400, d.height + 16) + 'px';
      // a history entry: the page back where it was
      if (d.shown && restoreY !== null) { window.scrollTo(0, restoreY); restoreY = null; return; }
      // a followed link: bring its target into view a little above the
      // middle (place.js), or the page's top to the top
      if (d.go) {
        const y = frame.getBoundingClientRect().top + window.scrollY + (Number(d.y) || 0);
        window.scrollTo(0, d.top ? Math.max(0, y - 8) : comfortY(y, Number(d.h) || 0));
      }
    }
  };
  window.addEventListener('message', onMessage);
  return {
    unmount: () => window.removeEventListener('message', onMessage),
    go(place, y) {
      if (!heard || !frame.contentWindow) return false;
      restoreY = Number.isFinite(y) ? y : null;
      frame.contentWindow.postMessage({ qbtdGo: { page: place.page, at: place.anchor || null, from: place.from || null } }, '*');
      return true;
    },
  };
}

/** The history entry of a mounted report: the page shown, the section a
    followed link marked (or null), the page that link came from (or
    null); null before the frame has said. */
export function reportEntry(box) {
  const frame = box && box.querySelector('iframe.report');
  const at = frame && places.get(frame);
  return at ? { page: at.page, marked: at.marked, from: at.from || null } : null;
}

/** Where the reader is in a mounted report: its page, and the anchor (a
    team, player, game or round) nearest above the top of the screen, or
    null. Read from what the frame last said (its place message). With
    `from` when the page was reached by a link from another, so a redraw
    keeps its link back. */
export function reportPlace(box) {
  const frame = box && box.querySelector('iframe.report');
  const at = frame && places.get(frame);
  if (!at) return null;
  const back = at.from ? { from: at.from } : {};
  // a section marked by a followed link is what the reader is on, even
  // when the page can't scroll it to the top
  if (at.marked) return { page: at.page, anchor: at.marked, marked: true, ...back };
  const top = frame.getBoundingClientRect().top;
  let anchor = null;
  for (const [id, y] of at.anchors) {
    if (top + y > 80) break;
    anchor = id;
  }
  return { page: at.page, anchor, ...back };
}
