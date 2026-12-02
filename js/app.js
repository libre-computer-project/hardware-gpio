/* Libre Computer GPIO Pinout — frontend logic. */
"use strict";

import { boardNotice, mountShell, noteAsked, resolveBoard, setBoardLinks, showHiddenFlag, token } from "./lc-kit.js";
/* The classes, the mux rules and the pin table are js/pinout.js: pure, so
   tools/render.mjs draws each board's static page with the same functions. */
import {
  CLASS_INFO, MAIN_HEADER_POSITIONS, STATUS_LABEL, boardPageHtml, esc, funcClass,
  headerPositions, isAnalog, muxClasses, primaryClass, statusNote,
} from "./pinout.js";

/* The site's root: the page may be the home page or a board's own page one
   directory down (<id>/index.html, tools/render.mjs), so the data is found
   from this module, not from the document. */
const SITE = new URL("../", import.meta.url);

/* A class's colour, from the stylesheet. It used to be a hex literal beside
   each label in CLASS_INFO, duplicating the --c-* token of the same name -- the CSS
   even carried "see CLASS_INFO.poe in js/app.js" beside one of them, which is
   a comment you only write when two files hold one fact. Now the token is the
   fact, which is also what makes the palette theme-aware: the light and dark
   values are one pair in one place, and a page repainted in the other theme
   asks again and gets the other one.

   The reasoning behind the values -- the voltage ramp's lightness ordering,
   PoE's depth, the CIE Lab spacings that keep adjacent classes apart -- stays
   with the classes in js/pinout.js, because it is about what the classes
   mean. */
const classColor = (c) => token(`--c-${c in CLASS_INFO ? c : "misc"}`);

const selectEl = document.getElementById("board-select");
const searchEl = document.getElementById("search");
const diagramEl = document.getElementById("diagram");
const detailEl = document.getElementById("pin-detail");
const legendEl = document.getElementById("legend");
const tooltipEl = document.getElementById("tooltip");
const sheetCloseEl = document.getElementById("sheet-close");

/* The board a generated page is for: <id>/index.html, written by
   tools/render.mjs, says so on its body (data-board). Null on the home page. */
const pageBoard = () => document.body.dataset.board || null;

let boardIndex = [];       /* every board in data/boards.json */
let visibleBoards = [];    /* the ones this visitor may pick */
let showHidden = false;
let board = null;
let classFilter = null;   /* legend click: show only pins offering this class */
/* What the header rails are labelled with. null = the SoC pad name; otherwise
   the mux name each pin takes for the focused class or function, so the
   diagram reads as the bus rather than as a list of pad numbers. */
let labelFocus = null;    /* {cls} | {func} */
let resizeTimer = 0;

async function init() {
  mountShell();
  try {
    boardIndex = (await fetchJSON("data/boards.json")).boards;
  } catch (e) {
    diagramEl.innerHTML =
      '<p class="muted">Could not load board data. Serve this directory over HTTP ' +
      "(e.g. <code>python3 -m http.server</code>) — <code>file://</code> blocks fetch().</p>";
    return;
  }
  const params = new URLSearchParams(location.search);
  showHidden = ["1", "true", "yes"].includes((params.get("hidden") || "").toLowerCase());
  visibleBoards = boardIndex.filter((b) => showHidden || !b.hidden);
  buildSelect();
  markHiddenMode();
  /* The static pin table is for a reader that runs no script; with the
     drawing up it gives way where the page has no room for it (style.css). */
  document.body.classList.add("app-ready");
  // the board asked for here, else the one the previous tool was asked for,
  // else the board this page is for
  const wanted = params.get("asked") || params.get("board") || pageBoard();
  const { id: found, how } = resolveBoard(wanted, visibleBoards.map((b) => b.id));
  const initial = visibleBoards.find((b) => b.id === found) ||
    visibleBoards.find((b) => b.id === "aml-s905x-cc") || visibleBoards[0];
  /* A query string cannot 404 -- index.html exists, so ?board=<anything>
     is a 200 on any host. Falling back silently therefore showed a DIFFERENT
     board's pinout to someone who asked for a specific one, which is worse
     than an error page: the pins look authoritative and belong to the wrong
     board. Say so instead. */
  if (wanted && initial.id !== wanted) {
    const onlyHidden = boardIndex.some((b) => b.id === wanted);
    reportUnknownBoard(wanted, initial, how, onlyHidden);
  }
  noteAsked(wanted, initial.id);
  selectEl.value = initial.id;
  selectEl.addEventListener("change", () => {
    if (goToBoardPage(selectEl.value)) return;
    noteAsked(null, null);  // a board picked here is the one asked for now
    document.getElementById("board-notice")?.remove();  // and "showing X" is past
    loadBoard(selectEl.value);
  });
  searchEl.addEventListener("input", applySearch);
  /* pointerover/-out rather than mouseover/-out, so the handler can see what
     the pointer WAS -- a touch synthesises a mouseover the tooltip has no way
     to tell from a real one. See onPinOver. */
  diagramEl.addEventListener("pointerover", onPinOver);
  diagramEl.addEventListener("pointerout", onPinOut);
  diagramEl.addEventListener("click", onPinClick);
  diagramEl.addEventListener("keydown", onPinKey);
  legendEl.addEventListener("click", onLegendClick);
  legendEl.addEventListener("keydown", onLegendKey);
  document.addEventListener("keydown", onEscape);
  detailEl.addEventListener("click", onDetailClick);
  sheetCloseEl.addEventListener("click", closeDetail);
  /* The board view's fit depends on the window, and it has to be able to come
     BACK when the window grows again -- so this re-tests rather than only
     giving up. Re-testing instead of re-rendering keeps the selected pin, the
     search and the relabel exactly where they were. */
  addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(fitBoardView, 120);
  });
  /* Class colours reach the page as inline styles on the pin bands and the
     legend swatches, so a stylesheet swapping the tokens underneath cannot
     repaint them -- they hold a resolved value from the theme they were built
     in. Re-render on a theme change; the search and the relabel survive a
     render, and the selected pin is put back here (render closes the
     detail). */
  document.addEventListener("themechange", () => {
    if (!board) return;
    /* render() rebuilds the pins and the detail, so the selection, the
       diagram's Tab stop and the focus (a pin, or a mux chip in the detail)
       are noted first and put back on the new elements */
    const rail = (n) => n && findPin(n.dataset.h, n.dataset.pin);
    const sel = rail(diagramEl.querySelector(".pin.selected"));
    const stop = rail(diagramEl.querySelector('.pin[tabindex="0"]'));
    const active = document.activeElement;
    const focusPin = active?.matches(".pin") ? rail(active) : null;
    const focusChip = active?.matches(".func-chip") ? active.dataset.func : null;
    const railOf = (at) => at && [...pinCells(at.header.id, at.pin.pin)].find((n) => n.matches(".pin"));
    render();
    if (sel) selectPin(sel.header, sel.pin);
    setRovingStop(railOf(stop) || railOf(sel));
    if (focusPin) railOf(focusPin)?.focus();
    else if (focusChip) detailEl.querySelector(`.func-chip[data-func="${CSS.escape(focusChip)}"]`)?.focus();
  });
  await loadBoard(initial.id);
}

/* On a board's own page, another board is its own page: go there, with the
   other parameters (?embed=, ?theme=, ?hidden=) and without board/asked. A
   board listed only under ?hidden=1 has no page, so it opens in the home
   page's ?board= view. True when navigating. */
function goToBoardPage(id) {
  const here = pageBoard();
  if (!here || id === here) return false;
  const entry = boardIndex.find((b) => b.id === id);
  const url = new URL(entry && entry.hidden ? "./" : `${encodeURIComponent(id)}/`, SITE);
  url.search = location.search;
  url.searchParams.delete("board");
  url.searchParams.delete("asked");
  if (entry && entry.hidden) url.searchParams.set("board", id);
  location.assign(url);
  return true;
}

function fetchJSON(url) {
  return fetch(new URL(url, SITE)).then((r) => {
    if (!r.ok) throw new Error(url + ": HTTP " + r.status);
    return r.json();
  });
}

function buildSelect() {
  const vendors = [...new Set(visibleBoards.map((b) => b.vendor))];
  for (const vendor of vendors) {
    const group = document.createElement("optgroup");
    group.label = vendor;
    for (const b of visibleBoards.filter((b) => b.vendor === vendor)) {
      const opt = document.createElement("option");
      opt.value = b.id;
      opt.textContent = `${b.name} (${b.model})` +
        (STATUS_LABEL[b.status] ? ` — ${STATUS_LABEL[b.status]}` : "");
      group.appendChild(opt);
    }
    selectEl.appendChild(group);
  }
}

/* Say so, loudly, when the picker is showing boards nobody can buy yet. */
function markHiddenMode() {
  if (!showHidden) return;
  showHiddenFlag(boardIndex.filter((b) => b.hidden).length,
    "?hidden=1 — pre-production and unannounced boards, and other " +
    "makers' reference boards, are listed");
}

function reportUnknownBoard(wanted, shown, how, onlyHidden) {
  const note = document.createElement("p");
  note.id = "board-notice";
  note.className = "lc-notice";  // (the kit's, as on the layout and power tools)
  note.setAttribute("role", "status");
  note.textContent = boardNotice(wanted, shown.name, how, onlyHidden);
  if (onlyHidden) {
    note.title = "Append &hidden=1 to list pre-production, unannounced and " +
      "reference boards";
  }
  document.getElementById("legend-bar").before(note);
}

async function loadBoard(id) {
  board = await fetchJSON(`data/${id}.json`);
  searchEl.value = "";
  classFilter = null;
  /* The relabel goes too. It is a focus on THIS board's buses, and the control
     that set it does not survive the switch -- the legend re-renders with
     nothing active, and the detail pane's chips are gone with the pane -- so a
     relabel that outlived the board left the rails reading I2C_SDA_AO with
     nothing on screen saying why, and the legend entry that looked like the way
     out re-armed the filter instead of clearing it. */
  labelFocus = null;
  render();
  syncPinTable();
  setBoardLinks(id);
  const url = new URL(location.href);
  /* A board's own page names its board in the path; the address carries
     ?board= only when it shows another one. */
  if (id === pageBoard()) url.searchParams.delete("board");
  else url.searchParams.set("board", id);
  history.replaceState(null, "", url);
}

/* The page's plain-HTML pin table (section#pin-table, drawn by
   tools/render.mjs with the same boardPageHtml) follows the board shown, so it
   never names one board under another's drawing. It carries data-board for the
   board it holds; a board's own page that never changes board is left as
   rendered. */
function syncPinTable() {
  const sec = document.getElementById("pin-table");
  if (!sec || sec.dataset.board === board.id) return;
  sec.innerHTML = boardPageHtml(board);
  sec.dataset.board = board.id;
}

/* ---- board view ----

   Where the connectors are drawn, when the board file says where they ARE.

   `layout` carries each header's pad bounding box in millimetres, measured off
   that board's own CAD export (tools/pcb_layout.py). What it does NOT support
   is drawing the headers to scale: a 40-pin header is two rails of pad names
   wide, which is hundreds of pixels for a connector 2.5 mm across, so a
   to-scale board would either be unreadable or the size of a wall. So the
   millimetres decide the ARRANGEMENT and nothing else — which header is left
   of which, which is above which — and the note beside the drawing says so
   rather than letting the frame imply a scale it does not have.

   The arrangement is a grid rather than free positioning because free
   positioning of blocks whose size has nothing to do with the board's is just
   overlap by another name. Tracks come from the connectors' own spans: two
   headers share a column when their x ranges overlap (so a run of overlapping
   connectors is one column, and a gap is a column boundary), and the same
   along y. That is a fact about the board, not a threshold someone tuned. */

/* Connected runs of overlapping [lo, hi] spans, in order. Returns, per input
   index, which run it fell in. */
function spanTracks(spans) {
  const order = spans.map((s, i) => i).sort((a, b) => spans[a][0] - spans[b][0]);
  const track = new Array(spans.length);
  let n = -1;
  let end = -Infinity;
  for (const i of order) {
    if (spans[i][0] > end) n += 1;      /* clear of everything so far: new track */
    track[i] = n;
    end = Math.max(end, spans[i][1]);
  }
  return { track, count: n + 1 };
}

/* null unless the board file places EVERY header. A board view missing one
   connector reads as a board that does not have it — the generator refuses to
   emit a partial layout for the same reason, and this is the second half of
   that guarantee: data that arrives incomplete anyway falls back rather than
   drawing most of a board. */
function measuredGrid() {
  const lay = board.layout;
  if (!lay || !lay.headers || !lay.board) return null;
  const ids = board.headers.map((h) => h.id);
  if (!ids.every((id) => lay.headers[id])) return null;

  /* Two frame changes, and only one of them is a fact.
     +y is up in the CAD data (that is the frame the board was laid out in) and
     down on a screen, so the vertical span is flipped here rather than in the
     data — that one is forced.
     `orient` is the other, and is a CHOICE the data cannot make: a CAD frame
     fixes the connectors relative to each other and never says which edge the
     reader holds towards them, so 0 and 180 are both faithful. The board file
     carries the choice and its own provenance beside it (layout.orient_source)
     rather than this file assuming one. 180 is a rotation, so it mirrors both
     axes; the millimetres it reads are untouched. */
  const flip = lay.orient === 180;
  const xs = ids.map((id) => {
    const h = lay.headers[id];
    return flip ? [lay.board.w - h.x2, lay.board.w - h.x1] : [h.x1, h.x2];
  });
  const ys = ids.map((id) => {
    const h = lay.headers[id];
    return flip ? [h.y1, h.y2] : [lay.board.h - h.y2, lay.board.h - h.y1];
  });
  const cols = spanTracks(xs);
  const rows = spanTracks(ys);
  const at = new Map();
  ids.forEach((id, i) => at.set(id,
    { col: cols.track[i], row: rows.track[i], span: 1 }));
  return { at, cols: cols.count, rows: rows.count, kind: "measured",
           source: lay.source + (flip ? " · " + lay.orient_source : ""),
           board: lay.board };
}

/* The arrangement a board's OWNER specified. Read from a different key than
   `layout` on purpose: it is a different claim — how to group the connectors,
   from someone holding the board, rather than where they are — and the note
   beside the drawing says which one is on screen.

   The require-every-header rule above does NOT apply here, and its absence is
   the point. A measured layout missing a header is data that failed; an
   authored one missing a header is a direction that did not cover it, which
   the generator refuses to paper over with an invented cell. Those fall to a
   row of their own at the bottom, after everything the direction did place.

   `overrides` is set when the board ALSO carries a measurement, i.e. when this
   arrangement is drawn in place of one. It changes nothing about the grid and
   everything about the note: a drawing that departs from the board's own CAD
   data has to say so, or the reader takes the departure for the board. */
function authoredGrid() {
  const arr = board.arrangement;
  if (!arr || !arr.cells) return null;
  const at = new Map();
  let cols = 0;
  let rows = 0;
  for (const h of board.headers) {
    const c = arr.cells[h.id];
    if (!c) continue;
    at.set(h.id, { col: c[0], row: c[1], span: c[2] || 1 });
    cols = Math.max(cols, c[0] + (c[2] || 1));
    rows = Math.max(rows, c[1] + 1);
  }
  if (!at.size) return null;
  /* One row each, so an unplaced connector never reads as sharing a position
     with another — the thing a shared cell means everywhere else here. */
  for (const h of board.headers) {
    if (!at.has(h.id)) at.set(h.id, { col: 0, row: rows++, span: cols });
  }
  const measured = board.layout && board.layout.source;
  return { at, cols, rows, kind: "authored",
           overrides: Boolean(measured),
           /* Both citations, because both are load-bearing now: what is drawn,
              and what was measured and is not being drawn. */
           source: arr.source + (measured ? " · Measurement not drawn: " + measured : "") };
}

/* The board owner's rule for boards built around the 40-pin header.
   In one sentence: **where every other connector on the board, stacked one
   above another, is still shorter than the 40-pin header is tall, they are
   drawn in a single column beside it.**

   That is a statement about the only resource the drawing is short of. A 40-pin
   header is 20 pin rows tall and about two rails of pad names wide; the other
   connectors on these boards are 3 to 8 pins, one or two rows apiece. Beside the
   40-pin header there is therefore a column-shaped hole roughly 20 rows deep
   that the drawing is already paying for, and the whole question is whether the
   rest of the board fits in it. Where it does, the column is free — the diagram
   gets no taller and no other block gets narrower — and the alternative is
   leaving that hole empty while the small connectors queue up underneath. Where
   it does not, the rule declines and the packed layout, which can wrap into as
   many columns as the window gives it, keeps the board.

   Height is the test rather than the header count because height is what is
   actually being spent. The count version of this rule — "a 40-pin header and
   exactly one other" — fired on six boards and could not say why seven was six
   plus one exception; it stopped at two connectors and left La Frite needing a
   per-board arrangement to do what the same reasoning already implied. It is
   also why there is no minimum size on the "other" connectors: a 3-pin header
   in the right column reads sparse, but it reads sparse in the packed layout
   too, with the whole right half of the diagram empty behind it.

   ONE column, not two or a grid. A second right-hand column costs width, and
   width is what the pad names are competing for (see the min-width note in the
   board-view CSS); depth beside the 40-pin header costs nothing until it runs
   out, at which point the rule stops rather than spending the scarce axis. The
   small connectors stack in the order the page already lists them — the wiring
   map's, after the 40-pin hoist — because inventing a different order here
   would be a claim about the board, and this rule has none to make.

   Still a rule about a SHAPE of board, so it is still deliberately NOT a key in
   the board file. `layout` is millimetres off THIS board's export and
   `arrangement` is a direction naming THIS board's connectors; a rule read off
   the header list is neither, and serialising it into nine board files beside
   Renegade Elite's one arrangement would make a computed default
   indistinguishable from nine directions somebody gave. Its only input is the
   header list the file already carries, so it is computed here.

   Owner, 2026-08-08, in three parts: "when it's just 40P header and one other
   header. make use of the right side space and put the other header on the
   right side."; "for La Frite, 2J2 and 9J5 should be one on top of another to
   make better use of the space."; and "das frite, le potato, sweet potato all
   need this fix. we need to improve heuristics rather than hard code." */
/* MAIN_HEADER_POSITIONS and headerPositions (positions, not map rows) are in
   js/pinout.js, which the pin table shares. A connector's height in pin rows:
   a dual-row header draws two pads per row, which is the whole reason a
   40-pin connector is the SHORT way round and has room beside it. */
function headerRows(h) {
  const n = headerPositions(h);
  return h.rows === 2 ? Math.ceil(n / 2) : n;
}

function ruleGrid() {
  const main = board.headers.find(
    (h) => headerPositions(h) === MAIN_HEADER_POSITIONS);
  if (!main) return null;
  const others = board.headers.filter((h) => h !== main);
  if (!others.length) return null;
  /* Strict: equal heights would fill the column exactly in pin rows and then
     overrun it by the titles and gaps the stacked blocks also carry. */
  if (others.reduce((n, h) => n + headerRows(h), 0) >= headerRows(main)) {
    return null;
  }
  const at = new Map([[main.id, { col: 0, row: 0, span: 1 }]]);
  /* One shared cell, which is how the measured path already draws connectors at
     one position: the cell is a flex column, so they stack inside it. Separate
     grid ROWS would not stack them — row 0's height is set by the 40-pin
     header, so the second connector would land far below the first, which is
     the empty space this rule exists to remove. */
  for (const h of others) at.set(h.id, { col: 1, row: 0, span: 1 });
  const measured = board.layout && board.layout.source;
  return { at, cols: 2, rows: 1, kind: "rule",
           overrides: Boolean(measured),
           source: 'Layout rule from the board owner, 2026-08-08: "when it\'s '
                 + 'just 40P header and one other header. make use of the right '
                 + 'side space and put the other header on the right side", '
                 + 'and, of La Frite\'s two: "2J2 and 9J5 should be one on top '
                 + 'of another to make better use of the space" — generalised '
                 + 'at the owner\'s direction ("we need to improve heuristics '
                 + 'rather than hard code") to every board whose other '
                 + 'connectors, stacked, are shorter than its 40-pin header. It '
                 + 'is read off this board\'s header list, so it is not a '
                 + 'statement about where any connector sits on this PCB'
                 + (measured ? ' — and this board IS measured: ' + measured
                             + '. That measurement is unchanged in its data; it '
                             + 'is simply not what is drawn' : '') };
}

/* Most specific statement about the DRAWING, first — which is not the same
   axis as most specific statement about the board, and the difference is the
   whole of this chain.

   It first read measured || authored || rule, on the reasoning that a
   millimetre beats an opinion. La Frite falsified that: the page is a pinout,
   nothing on it is to scale, and what an arrangement decides is which connector
   to read next and how much width each gets — a question about the drawing,
   which a coordinate does not answer. A coordinate answers where the copper is.
   So a direction moved above a measurement, and the measurement stayed in the
   file, cited, undrawn.

   The rule now sits above the measurement too, for the same reason plus one
   the La Frite case could not show. It is the owner's direction as well — the
   same person, generalised at their instruction from the boards they named —
   and it answers the same drawing question. What it adds is that it is
   answered UNIFORMLY: La Frite is measured and Das Frite is not, Le Potato is
   measured and Sweet Potato and Das Potato are not, and those pairs are the
   same product at different revisions. Under measured-first they would be drawn
   differently from each other — three columns for La Frite against a stacked
   two for Das Frite, one tall column for Le Potato against two for the others —
   with the difference tracking nothing about the product and everything about
   which board happened to have a CAD export we could read. A reader comparing
   revisions would read that as a change to the hardware.

   The cost is real and is stated rather than hidden: no board in the tree is
   drawn from its measurement today, because both measured boards carry a 40-pin
   header the rule covers. measuredGrid is the fallback for a board the rule
   does not reach — one with no 40-pin header, or whose other connectors do not
   fit beside it — and Renegade Elite is that shape but carries a direction of
   its own. The measurements are not deleted, edited or downgraded: they stay in
   the board files, they are what the note and its hover cite as not-drawn, and
   they are the reason the page can say the drawing departs from the board at
   all.

   Order of the three: a direction naming THIS board's connectors, then the
   owner's rule for boards of its shape, then the board's own millimetres. */
function boardGrid() {
  return authoredGrid() || ruleGrid() || measuredGrid();
}

/* Whether this board's arrangement is currently drawn. The class is the whole
   switch — `.board-cell { display: contents }` outside it hands the header
   blocks back to the packed layout — so giving up is one line. */
let boardViewWanted = false;

/* The board view is worth having only while it FITS. Its column count is the
   board's, not the window's, so unlike the packed layout it cannot reflow: on
   a narrow desktop the tracks are squeezed until the pad names ellipse, and a
   pad label cut in half is worse than a header drawn in the wrong order —
   the name is the thing the page exists to tell you. So the arrangement is
   drawn, measured, and dropped if it cost anything.
   (Measured on this board at 900x600: 40 of 40 labels on 7J1 ellipsed, which
   is what this rule now catches.) */
function fitBoardView() {
  if (!boardViewWanted) return;
  diagramEl.classList.add("board-view");
  const overflows = diagramEl.scrollWidth > diagramEl.clientWidth + 1;
  const clipped = overflows || Array.prototype.some.call(
    diagramEl.querySelectorAll(".pin-label"),
    (l) => l.scrollWidth > l.clientWidth + 1);
  diagramEl.classList.toggle("board-view", !clipped);
}

/* The note is where the kinds of arrangement are told apart, and it is not
   optional for any of them: a reader is entitled to assume a drawing that
   looks like a board WAS one, and "measured off the PCB", "how the person who
   makes it says to group these connectors" and "how this page draws any board
   shaped like this one" are three different promises. So the sentence differs,
   not just the hover — and the weakest of them does not call itself a board
   view at all, because it says nothing about the board.

   A drawing that DEPARTS from a measurement the board carries is the sentence
   that most needs writing, and either of the two undrawn-measurement cases can
   be in it — a direction for the board (La Frite, before the rule generalised)
   or the rule for its shape (La Frite and Le Potato now). A reader who is not
   told will read the departure as the board: that 2J2 sits above 9J5 when the
   DXF puts them 39 mm apart, or that Le Potato's three small connectors are to
   the right of 7J1 when the gerbers put all four in one column. So those
   sentences do not call themselves a board view, and they state the
   disagreement outright rather than leaving it to the hover — which carries
   the citation for the measurement that is not being drawn. */
const BOARD_NOTE = {
  measured: (g) =>
    `Board view — headers arranged by their measured position on the ` +
    `${g.board.w} × ${g.board.h} mm PCB. Arrangement, not scale.`,
  authored: (g) => (g.overrides
    ? "Grouped as the board's maker directs, NOT as measured — this board's " +
      "own CAD export places these connectors differently, and that " +
      "measurement is kept in its data. Not a position on the PCB."
    : "Board view — headers arranged as the board's maker specifies. " +
      "Not measured from the PCB."),
  rule: (g) => (g.overrides
    ? "Side by side as the board's maker asks for boards built around a " +
      "40-pin header, NOT as measured — this board's own CAD export places " +
      "these connectors differently, and that measurement is kept in its " +
      "data. Not a position on the PCB."
    : "Side by side — the 40-pin header, and every other connector on this " +
      "board stacked in the space beside it, the way the board's maker asks " +
      "for boards of this shape. Not a position on the PCB, and not a " +
      "direction about this board."),
};

function boardNote(grid) {
  const el = document.createElement("p");
  el.className = "board-note";
  el.textContent = BOARD_NOTE[grid.kind](grid);
  /* Same treatment as the electrical section's citation: the source belongs
     one hover away, not taking a second line on every board. */
  el.title = "Source: " + grid.source;
  return el;
}

/* ---- rendering ---- */

function render() {
  diagramEl.innerHTML = "";
  const grid = boardGrid();
  boardViewWanted = Boolean(grid);
  diagramEl.classList.toggle("board-view", boardViewWanted);
  diagramEl.style.gridTemplateColumns = grid ? `repeat(${grid.cols}, auto)` : "";

  /* The status banner sits in its own slot above the diagram and the panel,
     never inside #diagram. In the one-page frame the packed layout is a
     COLUMN wrap, where a full-width item takes a whole column's height:
     the banner filled the first column and pushed every connector to the
     right (the compute modules, which have no 40-pin header and so no
     board view, and any bannered board whose board view does not fit). */
  const slot = document.getElementById("board-flag-slot");
  slot.innerHTML = "";
  slot.hidden = true;
  const entry = boardIndex.find((b) => b.id === board.id);
  const status = board.status || (entry && entry.status);
  const note = statusNote(board, status);
  if (note) {
    const flag = document.createElement("div");
    flag.className = "board-flag";
    flag.textContent = note;
    slot.appendChild(flag);
    slot.hidden = false;
  }

  /* The note comes first in the board view and is placed explicitly, so the
     connector rows can start below it with no empty track in between. */
  let rowBase = 0;
  if (grid) {
    const note = boardNote(grid);
    note.style.gridRow = String(++rowBase);
    diagramEl.appendChild(note);
  }

  /* In board view the grid CELL is what gets positioned, not the header block:
     two connectors can share a cell (they overlap on both axes) and two grid
     items in one cell are drawn on top of each other. */
  const cells = new Map();
  const cellFor = (headerId) => {
    if (!grid) return diagramEl;
    const at = grid.at.get(headerId);
    const key = `${at.col}/${at.row}`;
    let cell = cells.get(key);
    if (!cell) {
      cell = document.createElement("div");
      cell.className = "board-cell";
      cell.style.gridColumn = at.span > 1
        ? `${at.col + 1} / span ${at.span}` : String(at.col + 1);
      cell.style.gridRow = String(at.row + 1 + rowBase);
      cells.set(key, cell);
      diagramEl.appendChild(cell);
    }
    return cell;
  };

  for (const header of board.headers) {
    const block = document.createElement("div");
    block.className = "header-block";
    const title = document.createElement("h2");
    /* Count header positions, not rows: a pin wired to two SoC lines has two
       rows but is still one pin on the connector. Same count the layout rule
       reads, so the title and the rule cannot disagree about "40-pin". */
    title.textContent = header.id + " · " + headerPositions(header) + " pins";
    block.appendChild(title);
    /* Geometry comes from the data, which takes it from the board's connector
       footprint. It is not inferrable from the pin count: Le Potato's 2J3 has
       8 pins in one row, and guessing "even count means two rails" drew it as
       a 2x4 that does not exist. */
    const highest = Math.max(...header.pins.map((p) => p.pin));
    block.appendChild(header.rows === 2
      ? renderDual(header, highest)
      : renderStrip(header));
    cellFor(header.id).appendChild(block);
  }
  renderLegend();
  fitBoardView();
  renderDetailPlaceholder();
  applySearch();
  applyFilter();
  setRovingStop(diagramEl.querySelector(".pin"));
}

/* Physical layout: odd pins on the left rail, even pins on the right,
   pin numbers down the middle — the way the header sits on the board. */
function renderDual(header, highest) {
  const grid = document.createElement("div");
  grid.className = "pin-grid-dual";
  const body = document.createElement("div");
  body.className = "connector-body";
  grid.appendChild(body);

  const byPin = new Map();
  for (const p of header.pins) {
    if (!byPin.has(p.pin)) byPin.set(p.pin, []);
    byPin.get(p.pin).push(p);
  }

  /* One cell per header position; a position with two SoC lines stacks them. */
  const cell = (entries, side) => {
    if (!entries || !entries.length) return blankEl();
    if (entries.length === 1) return pinEl(entries[0], header, side);
    const stack = document.createElement("div");
    stack.className = "pin-stack side-" + side;
    for (const p of entries) stack.appendChild(pinEl(p, header, side));
    return stack;
  };

  /* A compute module's second connector is numbered 101-200, so the rails
     start at the connector's own first odd pin, not at 1. */
  const lowest = Math.min(...header.pins.map((p) => p.pin));
  for (let n = lowest - ((lowest + 1) % 2); n <= highest; n += 2) {
    const left = byPin.get(n);
    const right = byPin.get(n + 1);
    grid.appendChild(cell(left, "left"));
    grid.appendChild(left ? padEl(left[0], header, "left") : blankEl());
    grid.appendChild(right ? padEl(right[0], header, "right") : blankEl());
    grid.appendChild(cell(right, "right"));
  }
  return grid;
}

function renderStrip(header) {
  const grid = document.createElement("div");
  grid.className = "pin-grid-strip";
  for (const p of header.pins) {
    grid.appendChild(padEl(p, header, "left"));
    grid.appendChild(pinEl(p, header, "right"));
  }
  return grid;
}

function blankEl() {
  const el = document.createElement("span");
  el.className = "pin-blank";
  return el;
}

/* The numbered pad in the connector body. */
function padEl(p, header, side) {
  const el = document.createElement("span");
  el.className = "pin-pad side-" + side + (p.pin === 1 ? " first" : "");
  el.dataset.h = header.id;
  el.dataset.pin = p.pin;
  el.dataset.cls = primaryClass(p);
  if (isAnalog(p)) el.dataset.analog = "1";
  el.textContent = p.pin;
  return el;
}

/* A pin's spoken name. The arrows cross from one header to the next, so on a
   board with several the header is part of the name ("J22 pin 3"). */
function pinLabel(headerId, num, name) {
  return `${board.headers.length > 1 ? `${headerId} pin` : "Pin"} ${num}, ${name}`;
}

/* The name rail either side of the connector: SoC name + mux square. */
function pinEl(p, header, side) {
  const el = document.createElement("div");
  el.className = "pin side-" + side;
  el.dataset.h = header.id;
  el.dataset.pin = p.pin;
  el.dataset.name = p.name;
  el.dataset.cls = primaryClass(p);
  /* The pin's own colour, for the narrowest phones, where the mux tile gives
     way to an edge in this colour (see the 340px block in style.css). */
  el.style.setProperty("--pin-color",
    classColor(primaryClass(p) in CLASS_INFO ? primaryClass(p) : "gpio"));
  if (isAnalog(p)) el.dataset.analog = "1";
  /* The keyboard's way in: the name rail is a button that opens the pin's
     detail (Enter or Space, onPinKey). The diagram is ONE Tab stop -- the
     arrow keys move between pins (roving tabindex, setRovingStop) -- so the
     pin detail after it is not 54 Tabs away. The numbered pad stays
     pointer-only. */
  el.tabIndex = -1;
  el.setAttribute("role", "button");
  el.setAttribute("aria-expanded", "false");
  // the keyboard hint, on the pin itself: a reader announces the focused
  // element's description, not its section's
  el.setAttribute("aria-describedby", "pin-keys");
  el.setAttribute("aria-label", pinLabel(header.id, p.pin, focusedFunc(p) || p.name));
  const label = document.createElement("span");
  label.className = "pin-label";
  label.textContent = focusedFunc(p) || p.name;
  if (focusedFunc(p)) el.classList.add("relabelled");
  const square = muxSquare(p, side);
  if (side === "left") el.append(label, square);
  else el.append(square, label);
  return el;
}

/* Half a square, split across the pin's axis: the half facing the connector
   is the board's own colour for that pin, the far half is one strip per OTHER
   mux the pad can be switched to -- the near half already stands for the
   primary, so repeating it there would spend width saying the same thing.
   `side` is which rail the tile sits on, so the primary half always ends up
   nearest the numbered pad. */
function muxSquare(p, side) {
  const box = document.createElement("span");
  box.className = "mux-square near-" + (side === "left" ? "right" : "left");
  const primary = primaryClass(p);
  const classes = muxClasses(p).filter((c) => c !== primary);

  const alts = document.createElement("span");
  alts.className = "mux-alts";
  alts.dataset.n = classes.length;
  for (const c of classes) {
    const strip = document.createElement("span");
    strip.className = "mux-strip";
    strip.dataset.cls = c;
    strip.style.background = classColor(c);
    alts.appendChild(strip);
  }

  const near = document.createElement("span");
  near.className = "mux-primary";
  near.dataset.cls = primary;
  near.style.background = classColor(primary in CLASS_INFO ? primary : "gpio");

  /* Nothing left to show beside the primary (power, ground, a pad whose only
     function is GPIO) -- one solid colour. */
  if (!classes.length) box.classList.add("solid");
  /* GPIO is not a primary the way I2C or SPI is -- it is what every one of
     these pads already does, so spending half the tile on it says nothing
     while halving the room the alternates get to say something. A pad whose
     ONLY function is GPIO keeps its solid green: there the colour IS the
     answer. */
  if (primary === "gpio" && classes.length) {
    box.classList.add("alts-only");
    box.append(alts);
    return box;
  }
  box.append(alts, near);
  return box;
}

function renderLegend() {
  legendEl.innerHTML = "";
  const present = new Set();
  for (const h of board.headers)
    for (const p of h.pins)
      for (const c of muxClasses(p)) present.add(c);
  for (const [cls, info] of Object.entries(CLASS_INFO)) {
    if (!present.has(cls)) continue;
    /* A filter toggle: a button saying whether it is on, and one Tab stop for
       the row (Left/Right move along it, onLegendKey) */
    const item = document.createElement("button");
    item.type = "button";
    item.className = "legend-item" + (classFilter === cls ? " active" : "");
    item.setAttribute("aria-pressed", String(classFilter === cls));
    item.tabIndex = -1;
    item.dataset.cls = cls;
    item.title = "Show only pins that can mux to " + info.label;
    const sw = document.createElement("span");
    sw.className = "legend-swatch";
    sw.style.background = classColor(cls);
    const text = document.createElement("span");
    /* The row is one line of equal columns, so the visible text is the
       short form where one exists; the full name stays in the title, so
       nothing is lost -- PDM / DMIC is still one hover away. */
    text.textContent = info.short || info.label;
    item.append(sw, text);
    legendEl.appendChild(item);
  }
  setRovingStop(legendEl.querySelector(".legend-item.active") || legendEl.querySelector(".legend-item"));
}

/* ---- keyboard: one Tab stop per group, arrows inside it ---- */

/* Make `el` its group's one Tab stop (the diagram's pins, the legend row). */
function setRovingStop(el) {
  if (!el) return;
  const group = el.closest("#diagram, #legend");
  for (const o of group.querySelectorAll('[tabindex="0"]')) if (o !== el) o.tabIndex = -1;
  el.tabIndex = 0;
}

function moveTo(el) {
  if (!el) return;
  setRovingStop(el);
  el.focus();
}

/* The control nearest `from` in an arrow's direction, by where they sit on
   screen: the header's own geometry (odd pins left, even right, a two-row
   header, a strip, the board view) is the map the arrows follow. */
function nearestInDirection(items, from, key) {
  const dir = { ArrowRight: [1, 0], ArrowLeft: [-1, 0], ArrowDown: [0, 1], ArrowUp: [0, -1] }[key];
  const mid = (el) => {
    const r = el.getBoundingClientRect();
    return [r.left + r.width / 2, r.top + r.height / 2];
  };
  const [x0, y0] = mid(from);
  let best = null;
  let bestScore = Infinity;
  for (const el of items) {
    if (el === from) continue;
    const [x, y] = mid(el);
    const along = (x - x0) * dir[0] + (y - y0) * dir[1];
    if (along <= 1) continue;
    const across = Math.abs((x - x0) * dir[1] + (y - y0) * dir[0]);
    /* only what lies that way (a 45-degree cone): with nothing there, the
       key does nothing, rather than jumping to a header a screen away */
    if (across > along) continue;
    const score = along + 3 * across;
    if (score < bestScore) {
      best = el;
      bestScore = score;
    }
  }
  return best;
}

/* Arrows, Home and End within a group; true when the key was one of them.
   `ends` is what Home and End jump along (a pin's own header). */
function roveKey(e, items, ends = items) {
  // Alt+Left is the browser's Back, Ctrl+Home the page's top: not ours
  if (e.altKey || e.ctrlKey || e.metaKey) return false;
  const from = e.target;
  if (e.key === "Home") moveTo(ends[0]);
  else if (e.key === "End") moveTo(ends[ends.length - 1]);
  else if (e.key.startsWith("Arrow")) moveTo(nearestInDirection(items, from, e.key));
  else return false;
  e.preventDefault();
  return true;
}

/* The legend is a list, wrapped onto lines on a phone: the arrows step
   through it in order (Right/Down next, Left/Up previous) rather than by
   screen position, which a wrap would strand. */
function onLegendKey(e) {
  if (!e.target.matches(".legend-item")) return;
  const items = [...legendEl.querySelectorAll(".legend-item")];
  const i = items.indexOf(e.target);
  const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
  if (step && !(e.altKey || e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    moveTo(items[i + step]);
  } else {
    roveKey(e, items);
  }
}

/* Escape puts the pin detail away and returns to the pin it was for. */
function onEscape(e) {
  if (e.key !== "Escape") return;
  // in the search box or the board picker, Escape is theirs (clear, dismiss)
  if (e.target.closest("input, select, textarea")) return;
  const sel = diagramEl.querySelector(".pin.selected");
  if (!sel) return;
  e.preventDefault();
  closeDetail();
  moveTo(sel);
}

function renderDetailPlaceholder() {
  /* Nothing is selected, so the pane is back to being a pane: on a narrow
     screen `pin-open` is what lifts it into a sheet over the drawing. Cleared
     here rather than at each call site, because every route back to the
     placeholder -- deselect, Close, a board switch, a legend re-render --
     comes through this function. */
  document.body.classList.remove("pin-open");
  detailEl.innerHTML =
    '<p class="muted">The half of each square facing the connector is the ' +
    "board's colour for that pin (yellow I2C, blue SPI, green GPIO); the far " +
    "half carries one strip per other mux the pad can reach. Hover a pin " +
    "for its mux list, select it for the full pinmux, or select a legend " +
    "entry to filter. By keyboard: Tab to the pins, the arrow keys move " +
    "between them, Enter opens one and Escape closes it.</p>";
}

function clearSelection() {
  diagramEl.querySelectorAll(".selected").forEach((n) => n.classList.remove("selected"));
  diagramEl.querySelectorAll('[aria-expanded="true"]').forEach((n) => n.setAttribute("aria-expanded", "false"));
}

function selectPin(header, pin) {
  pinCells(header.id, pin.pin).forEach((n) => {
    n.classList.add("selected");
    if (n.hasAttribute("aria-expanded")) n.setAttribute("aria-expanded", "true");
  });
  renderDetail(header, pin);
}

function closeDetail() {
  /* the sheet's Close: focus goes back to the pin it was opened from, not to
     the page (the button it was on is about to be hidden) */
  const sel = diagramEl.querySelector(".pin.selected");
  const fromSheet = detailEl.parentElement.contains(document.activeElement);
  clearSelection();
  renderDetailPlaceholder();
  if (sel && fromSheet) moveTo(sel);
}

/* ---- pin lookup + events ---- */

function findPin(headerId, pinNum) {
  const header = board.headers.find((h) => h.id === headerId);
  if (!header) return null;
  const pin = header.pins.find((p) => p.pin === Number(pinNum));
  return pin ? { header, pin } : null;
}

function pinCells(headerId, pinNum) {
  return diagramEl.querySelectorAll(
    `[data-h="${CSS.escape(headerId)}"][data-pin="${CSS.escape(String(pinNum))}"]`);
}

function onPinOver(e) {
  /* A tap raises the pointer's over event and then never a matching out, so on
     touch this tooltip would open on the first pin and stay there, parked over
     the sheet the same tap just raised. Nothing is lost by dropping it: the
     tooltip's facts -- the pad name, the mux list and the groups -- are all in
     the detail pane the tap opens.

     Keyed on the pointer that raised the event, not on a media query: a
     desktop seat with no mouse attached matches `(hover: none)` too (measured
     on this project's own Wayland test seat, maxTouchPoints 0), and it would
     have lost the tooltip for a machine that can hover perfectly well. Pen is
     left alone -- it hovers. */
  if (e.pointerType === "touch") return;
  const el = e.target.closest("[data-pin]");
  if (!el) return;
  const found = findPin(el.dataset.h, el.dataset.pin);
  if (!found) return;
  const { header, pin } = found;
  highlightClass(el.dataset.cls);
  pinCells(header.id, pin.pin).forEach((n) => n.classList.add("hover"));
  const muxes = muxClasses(pin)
    .map((c) => (CLASS_INFO[c] || CLASS_INFO.misc).label).join(" · ");
  tooltipEl.textContent =
    `${header.id} pin ${pin.pin} · ${pin.name}` +
    (isAnalog(pin) ? "\nanalog pad — not a digital GPIO" : "") +
    (pin.type === "gpio"
      ? `\nmux: ${pin.funcs.join(" / ")}\ngroups: ${muxes}`
      : "");
  tooltipEl.hidden = false;
  const r = el.getBoundingClientRect();
  const below = r.bottom + 6;
  tooltipEl.style.left =
    Math.min(Math.max(8, r.left), innerWidth - tooltipEl.offsetWidth - 8) + "px";
  tooltipEl.style.top =
    (below + tooltipEl.offsetHeight > innerHeight ? r.top - tooltipEl.offsetHeight - 6 : below) + "px";
}

function onPinOut(e) {
  if (!e.target.closest("[data-pin]")) return;
  clearHighlight();
  tooltipEl.hidden = true;
}

/* On a pin: Enter or Space does what a click does; the arrows, Home and End
   move between pins. Opening one into the phone's bottom sheet takes focus to
   the sheet's Close, so the detail is the next thing read, not 50 pins on. */
function onPinKey(e) {
  if (!e.target.matches('.pin[role="button"]')) return;
  const rails = '.pin[role="button"]';
  if (roveKey(e, [...diagramEl.querySelectorAll(rails)],
    [...e.target.closest(".header-block").querySelectorAll(rails)])) return;
  if (e.key !== "Enter" && e.key !== " ") return;
  e.preventDefault();
  onPinClick(e);
  // the sheet layout only, where Close is shown (pin-open is set at every width)
  if (document.body.classList.contains("pin-open") && sheetCloseEl.offsetParent) sheetCloseEl.focus();
}

function onPinClick(e) {
  const el = e.target.closest("[data-pin]");
  if (!el) return;
  const found = findPin(el.dataset.h, el.dataset.pin);
  if (!found) return;
  /* Clicking the selected pin again closes the pane. Selecting is how you open
     it, so the same gesture is how you put it away -- otherwise the only route
     back to the placeholder is a reload.

     Asked of the DOM rather than of a remembered pin: a legend filter or a
     board switch re-renders the diagram and drops .selected, and a variable
     that outlived that would make the next click on that pin CLOSE a pane
     that was never open. */
  const wasSelected = el.classList.contains("selected");
  /* the pin (its name rail, also when its pad was clicked) becomes the
     diagram's Tab stop, so Tab back into the diagram lands where you were */
  const rail = el.matches(".pin") ? el : [...pinCells(found.header.id, found.pin.pin)].find((n) => n.matches(".pin"));
  setRovingStop(rail);
  clearSelection();
  if (wasSelected) {
    renderDetailPlaceholder();
    return;
  }
  selectPin(found.header, found.pin);
  /* The sheet takes the bottom of the screen, so a pin tapped down there ends
     up underneath it. scroll-margin-bottom in the stylesheet is what the
     "nearest" edge is measured against, so this lifts the pin clear of the
     sheet and leaves a pin already above it alone. */
  if (document.body.classList.contains("pin-open"))
    el.scrollIntoView({ block: "nearest", behavior: "smooth" });
}

function onLegendClick(e) {
  const item = e.target.closest(".legend-item");
  if (!item) return;
  classFilter = classFilter === item.dataset.cls ? null : item.dataset.cls;
  labelFocus = classFilter ? { cls: classFilter } : null;
  setRovingStop(item);
  for (const el of legendEl.querySelectorAll(".legend-item")) {
    el.classList.toggle("active", el.dataset.cls === classFilter);
    el.setAttribute("aria-pressed", String(el.dataset.cls === classFilter));
  }
  applyFilter();
  applyLabels();
  syncChips();
}

/* Click a function in the detail panel to see where else that exact mux
   lands -- pin 3 says I2C_SDA_AO, not GPIOAO_5. */
function onDetailClick(e) {
  const chip = e.target.closest(".func-chip");
  if (!chip) return;
  const func = chip.dataset.func;
  labelFocus = labelFocus && labelFocus.func === func ? null : { func };
  syncChips();
  applyLabels();
}

/* A mux chip is pressed while the diagram is relabelled by its function;
   a legend entry replaces that focus, so both routes come through here. */
function syncChips() {
  detailEl.querySelectorAll(".func-chip").forEach((c) =>
    c.setAttribute("aria-pressed", String(c.dataset.func === labelFocus?.func)));
}

/* The mux name this pin takes under the current focus, or null. */
function focusedFunc(pin) {
  if (!labelFocus || pin.type !== "gpio") return null;
  if (labelFocus.func) {
    return pin.funcs.find((f) => f === labelFocus.func) || null;
  }
  return pin.funcs.find((f) => funcClass(f) === labelFocus.cls) || null;
}

function applyLabels() {
  for (const el of diagramEl.querySelectorAll(".pin")) {
    const found = findPin(el.dataset.h, el.dataset.pin);
    if (!found) continue;
    /* A pin number with two SoC lines has two tiles; label each from its own
       row, matched by the pad name the tile was built with. */
    const rows = board.headers
      .find((h) => h.id === el.dataset.h).pins
      .filter((p) => p.pin === found.pin.pin);
    const pin = rows.find((p) => p.name === el.dataset.name) || found.pin;
    const label = el.querySelector(".pin-label");
    const func = focusedFunc(pin);
    label.textContent = func || pin.name;
    el.setAttribute("aria-label", pinLabel(el.dataset.h, pin.pin, func || pin.name));
    el.classList.toggle("relabelled", Boolean(func));
  }
}

function highlightClass(cls) {
  /* Plain GPIO is most of the header -- lighting all of it says nothing. */
  if (!cls || cls === "gpio") return;
  diagramEl.querySelectorAll(`[data-cls="${CSS.escape(cls)}"]`)
    .forEach((n) => n.classList.add("hl"));
}

function clearHighlight() {
  diagramEl.querySelectorAll(".hl, .hover")
    .forEach((n) => n.classList.remove("hl", "hover"));
}

/* ---- detail panel ---- */

function renderDetail(header, p) {
  const info = CLASS_INFO[primaryClass(p)] || CLASS_INFO.gpio;
  const rows = [];
  rows.push(["SoC function", p.name]);
  /* What the board calls the pin (the map's Ref): the schematic net, and on a
     compute module the parts between the connector and the ball ("FAN_PWM
     (via R183 22R)"). It was carried in the data and never shown -- only used
     to highlight a mux chip -- so the most board-specific fact on the page
     was invisible. Skipped when it only repeats the SoC name. */
  if (p.ref && p.ref !== p.name) rows.push(["Board signal", p.ref]);
  /* Which buses the pad can reach, spelled out. It is the one thing the
     tooltip said that nothing else did, and the tooltip needs a cursor --
     on a phone the colours in the mux chips were the only trace of it. */
  if (p.type === "gpio") {
    rows.push(["Groups", muxClasses(p)
      .map((c) => (CLASS_INFO[c] || CLASS_INFO.misc).label).join(" · ")]);
  }
  if (p.chip !== null) {
    rows.push(["GPIO (libgpiod)", `gpiochip${p.chip} line ${p.line}`]);
    if (p.sysfs !== null) rows.push(["Legacy sysfs", `/sys/class/gpio/gpio${p.sysfs}`]);
  }
  /* A position the board ties to two SoC balls carries the second here. Both
     have to be configured to use the pin, so both get a row rather than the
     pane implying the first one is the whole story. */
  /* The second entry need not be a GPIO: a compute module's pin 111 is GPIOX_19
     and the CVBS DAC output, and a fixed function has no gpiochip line -- it
     printed "gpiochipundefined line undefined" before this check. */
  for (const a of p.also || []) {
    if (a.chip !== undefined && a.chip !== null) {
      rows.push([`GPIO (${a.name})`, `gpiochip${a.chip} line ${a.line}`]);
      if (a.sysfs !== undefined && a.sysfs !== null)
        rows.push([`Legacy sysfs (${a.name})`, `/sys/class/gpio/gpio${a.sysfs}`]);
    }
    if (a.ref && a.ref !== a.name) rows.push([`Board signal (${a.name})`, a.ref]);
  }
  rows.push(["SoC pad (BGA)", p.pad]);

  /* Same fallback as `info` above, deliberately: a pin whose data carries a
     class this table does not know still gets GPIO's colour beside GPIO's
     label, rather than a grey badge over a green word. */
  const primary = primaryClass(p) in CLASS_INFO ? primaryClass(p) : "gpio";
  let html = `<h3><span class="cls-badge" style="background:${classColor(primary)}"></span>` +
    `${esc(header.id)} pin ${esc(p.pin)} <span class="muted" style="font-size:13px;font-weight:400">${esc(info.label)}</span></h3>`;
  html += "<table>";
  /* What the pin can BE comes before what it currently IS. The mux chips are
     the reason to open this pane -- and they are the clickable control that
     relabels the header -- so burying them under four rows of identifiers put
     the answer below the question. */
  /* A position with no functions at all -- an NC pad, whose Desc is the map's
     "-" -- gets no Muxes row rather than an empty one. An empty control reads
     as "we failed to load them"; no row reads as "there are none", which is
     the true statement about a pad wired to nothing. */
  if (p.funcs.length) html += `<tr><th>Muxes</th><td><div class="lc-chips">` +
    p.funcs.map((f) => {
      const c = funcClass(f);
      const color = classColor(c);
      const pressed = !!labelFocus && labelFocus.func === f;
      return `<button type="button" class="lc-chip func-chip${f === p.ref ? " ref" : ""}" ` +
        `aria-pressed="${pressed}" data-func="${esc(f)}" title="Label the header with this mux">` +
        `<span class="chip-dot" style="background:${color}"></span>${esc(f)}</button>`;
    }).join("") +
    `</div></td></tr>`;
  for (const [k, v] of rows) html += `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`;
  html += "</table>";

  if (Array.isArray(p.muxes) && p.muxes.length) {
    /* On a position the board ties to two SoC balls, which ball a function
       belongs to is the one thing the table cannot be read without: the seven
       here split across two lines, and [2:0] vs [5:3] only says so to someone
       who already knows. The column appears only on those pins -- everywhere
       else it would repeat the pin's own name on every row. */
    const tied = p.muxes.some((m) => m.owner);
    html += '<table class="mux-table"><tr><th>Function</th>' +
      (tied ? "<th>Line</th>" : "") + "<th>Group</th>" +
      "<th>Register</th><th>Field</th><th>Write</th></tr>";
    for (const m of p.muxes) {
      /* Bit field as the datasheet writes it: high:low, not bit:width. */
      const lo = m.bit;
      const hi = lo + (m.width || 1) - 1;
      const field = hi === lo ? `[${lo}]` : `[${hi}:${lo}]`;
      /* An em dash, never the string "undefined". Both of these columns are
         genuinely absent on an entry the vendor's own mux table supplied rather
         than the kernel driver: `group` is a pinctrl concept and a datasheet
         row has none, and one Amlogic AO function (GXL REMOTE_OUTPUT) is
         published with a register NAME and no address. esc() stringifies
         whatever it is given, so a missing key printed as the word
         "undefined" -- in a register column, on a page people wire hardware
         from. Where the extract has the name and not the address, show the
         name: it is what the datasheet calls the register. */
      html += `<tr><td>${esc(m.name)}</td>` +
        (tied ? `<td>${esc(m.owner || "")}</td>` : "") +
        `<td>${esc(m.group || "—")}</td>` +
        `<td>${esc(m.reg || m.register || "—")}</td><td>${esc(field)}</td>` +
        `<td>${m.value !== undefined ? esc(m.value) : "—"}</td></tr>`;
      /* A mux the kernel states where the SoC's book does not (or states
         differently) carries its classification and citations: shown under the
         row, never hidden -- the reader decides whether to trust it. */
      if (m.flag) {
        html += `<tr class="mux-flag"><td colspan="${tied ? 6 : 5}">${esc(m.flag)}</td></tr>`;
      }
    }
    html += "</table>";
  }

  /* Commands before characteristics. Someone opening a pin wants to drive it;
     the reset state, drive strength and VCCIO domain are what they check when
     it does not behave, or before wiring something that cares. Putting the
     electrical table first pushed the two lines people actually copy below a
     table they mostly scroll past. */
  if (p.chip !== null) {
    html += `<pre class="usage"># inspect
gpioinfo gpiochip${esc(p.chip)}

# drive as output (libgpiod)
gpioset gpiochip${esc(p.chip)} ${esc(p.line)}=1</pre>`;
  }
  html += renderPower(p);
  html += renderElectrical(p);
  detailEl.innerHTML = html;
  document.body.classList.add("pin-open");
}

/* ---- power ----

   A supply pin's rail and whether it is on at each step of the board's power
   walks, as the power tree publishes them (power.hardware.libre.computer):
   the board file carries the steps once (`power.steps`) and each supply pin
   its rail and one state per step (`power.states`). "Not determined" is the
   power tree's own answer where the design's stated facts do not settle the
   rail -- shown as such, never as on or off. */
const POWER_WORD = { on: "on", off: "off", x: "not determined" };

function renderPower(p) {
  const spec = board.power;
  if (!p.power || !spec || !Array.isArray(spec.steps)) return "";
  let html = `<h4 class="elec-head" title="Source: ${esc(spec.source)}">Power</h4>`;
  /* A tree read from the drawing names no connector pins; there the pin is
     on the rail its board signal is named for, and the panel says so. */
  html += `<p class="muted elec-note">On rail <b>${esc(p.power.rail)}</b>` +
    (spec.by_label ? " (the rail its board signal is named for)" : "") + ". " +
    `<a href="${esc(spec.source)}" target="_blank" rel="noopener">The board's power tree</a> ` +
    "gives its state at each step:</p>";
  html += '<table class="mux-table power-table"><tr><th>Walk</th><th>Step</th><th>Rail</th></tr>';
  let walk = null;
  spec.steps.forEach((s, i) => {
    const v = p.power.states[i];
    html += `<tr><td>${s.walk === walk ? "" : esc(s.walk)}</td><td>${esc(s.step)}</td>` +
      `<td class="power-${esc(v)}">${esc(POWER_WORD[v] || v)}</td></tr>`;
    walk = s.walk;
  });
  return html + "</table>";
}

/* ---- electrical ----

   Everything here is transcribed from the datasheet extract in the board file.
   Nothing is computed: "3.3x0.3" stays the expression the datasheet printed
   (only the times sign is prettified), "NA" becomes an em dash, and a field the
   extract does not carry renders as an em dash rather than as a default. A
   number nobody published is a number nobody can check. */

const RESET_STATE = { I: "input", O: "output", Z: "high-Z", "I/O": "bidirectional" };
const DIRECTION = { "I/O": "bidirectional (I/O)", I: "input", O: "output" };

/* Datasheet symbol -> the plain-English name the datasheet gives it. */
const DC_ROWS = [
  ["vil", "Vil — input low"],
  ["vih", "Vih — input high"],
  ["vol", "Vol — output low"],
  ["voh", "Voh — output high"],
  ["Vtr_pos", "Vtr+ — threshold, rising"],
  ["Vtr_neg", "Vtr− — threshold, falling"],
  ["rpu", "Rpu — pull-up"],
  ["rpd", "Rpd — pull-down"],
];

function elecCell(v) {
  if (v === undefined || v === null || v === "" || /^(NA|N\/A|TBD)$/i.test(String(v)))
    return "—";
  return esc(String(v).replace(/(\d)\s*x\s*(\d)/gi, "$1×$2"));
}

/* min/typ/max for one supply of a rail. A fixed rail carries them directly; a
   selectable rail carries one set per selectable voltage. */
function railRange(rail, supply) {
  if (!rail) return null;
  if (rail[supply] && typeof rail[supply] === "object") return rail[supply];
  return rail.min !== undefined ? rail : null;
}

function renderElectrical(p) {
  const e = p.elec;
  const spec = board.electrical;
  /* Power and ground rows are the header's own rails, not SoC pads -- the pad
     table has nothing to say about them. */
  if (!e && p.type !== "gpio") return "";
  if (!e && !spec) {
    return '<p class="muted elec-none">No per-pad electrical data published ' +
      "for this SoC yet.</p>";
  }

  let html = '<h4 class="elec-head">Electrical</h4>';

  if (e && e.pad_type === "analog") {
    html += `<p class="muted elec-analog">${esc(e.note)}</p>`;
    return html;
  }

  const rows = [];
  if (e && e.pad_type && spec && spec.pad_types && spec.pad_types[e.pad_type]) {
    const t = spec.pad_types[e.pad_type];
    rows.push(["IO type", `Type ${e.pad_type} — ${t.desc}`]);
  }
  if (e && e.direction) rows.push(["Direction", DIRECTION[e.direction] || e.direction]);
  if (e && (e.io_reset || e.pupd_reset)) {
    const st = e.io_reset ? (RESET_STATE[e.io_reset] || e.io_reset) : null;
    /* a pull measured on this SoC's silicon replaces the datasheet's; say both */
    const pull = e.pupd_reset && e.pupd_silicon
      ? `${e.pupd_reset} (measured on silicon${e.pupd_book ? `; the datasheet says ${e.pupd_book}` : ""})`
      : e.pupd_reset;
    rows.push(["At reset",
      [st, pull].filter(Boolean).join(", ")]);
  }
  if (e && e.pull_capability) {
    /* sunxi publishes what the pad CAN be pulled to, which is not the same
       claim as what it is pulled to at reset -- keep them apart. */
    rows.push(["Pull available", e.pull_capability]);
  }
  if (e && e.drive) rows.push(["Drive strength", e.drive]);
  if (e && e.open_drain) {
    rows.push(["Output stage", "open-drain — needs an external pull-up"]);
  }
  if (e && e.tolerant_5v) rows.push(["5 V tolerant", "yes"]);
  if (e && e.interrupt !== undefined) rows.push(["Interrupt capable", e.interrupt ? "yes" : "no"]);

  const domain = e && e.domain;
  const rail = domain && spec && spec.rails ? spec.rails[domain] : null;
  const supplies = rail && Array.isArray(rail.select) ? rail.select : [];
  /* The SoC datasheet says a rail MAY be 3.3 or 1.8; only the schematic says
     which this board feeds it. Where that is recorded, say so -- "selectable"
     is the honest answer for the part and a useless one for the board in
     front of you. */
  const onBoard = (spec && spec.board_rails && domain)
    ? spec.board_rails[domain] : null;
  if (domain) {
    let text = domain.toUpperCase();
    if (onBoard) {
      text += ` — ${onBoard} V on this board` +
        (supplies.length > 1 ? ` (${supplies.join(" V / ")} V selectable)` : "");
    } else if (supplies.length > 1) {
      text += ` — ${supplies.join(" V or ")} V selectable`;
    } else if (supplies.length === 1 && /^[\d.]+$/.test(supplies[0])) {
      text += ` — ${supplies[0]} V`;
    }
    /* A named rail (sunxi VCC-PC) is its own label; restating it as
       "VCC-PC — VCC-PC V" says nothing and reads like a bug. */
    rows.push(["Power domain", text]);
  } else if (spec) {
    /* Not "not in the datasheet's pad table" -- that names the wrong book.
       RK3328's rails come from the TRM's interface tables, not from the
       datasheet's Table 2-3, which has no domain column at all; the pads left
       blank are the ones no vendor document states a rail for. */
    rows.push(["Power domain",
      "— (no rail stated for this pad in the vendor documentation)"]);
  }

  if (!rows.length) {
    return '<h4 class="elec-head">Electrical</h4><p class="muted">No pad ' +
      "characteristics published for this pin.</p>";
  }

  html += "<table>";
  for (const [k, v] of rows) html += `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`;
  html += "</table>";

  /* Thresholds follow the pad's supply, so they are only shown when the pad's
     rail is known. A selectable rail gets both tables, side by side, and says
     so -- which one applies is a board-strapping fact this data does not
     carry, and picking one would be a guess. */
  /* Amlogic states a different threshold set per pad-cell family (a plain DIO
     and an open-drain pad on the same rail do not share numbers), so its dc
     table is keyed by family first. Vendors with one set per supply keep the
     flat shape. */
  const dcTable = (spec && spec.dc && e && e.dc_family && spec.dc[e.dc_family])
    ? spec.dc[e.dc_family]
    : (spec && spec.dc) || null;

  if (rail && supplies.length && dcTable) {
    if (supplies.length > 1 && onBoard) {
      html += '<p class="muted elec-note">' +
        `${esc(domain.toUpperCase())} is supply-selectable; this board feeds ` +
        `it <strong>${esc(onBoard)} V</strong>, so that is the row that ` +
        "applies. The other is kept for the pad, not for this board.</p>";
    } else if (supplies.length > 1) {
      html += '<p class="muted elec-note">' +
        `${esc(domain.toUpperCase())} is supply-selectable: both ` +
        "operating points are shown, and which one applies depends on what the " +
        "board feeds that rail.</p>";
    }
    for (const supply of supplies) {
      const dc = dcTable[supply];
      if (!dc) continue;
      const active = onBoard !== null && onBoard === supply;
      const range = railRange(rail, supply);
      /* A supply is either a voltage (RK3328: "3.3") or a rail name (sunxi:
         "VCC-PC", because its thresholds are fractions of whatever that rail
         carries). Only the former takes a "V". */
      const supplyLabel = /^[\d.]+$/.test(supply) ? `${supply} V` : supply;
      html += `<table class="dc-table${active ? " dc-active" : ""}` +
        `${onBoard !== null && !active ? " dc-inactive" : ""}">` +
        `<tr><th colspan="5">${esc(supplyLabel)}` +
        (active ? " — on this board" : "") + " — " +
        (range
          ? `rail ${elecCell(range.min)} / ${elecCell(range.typ)} / ${elecCell(range.max)} V`
          : "rail range not published") +
        "</th></tr><tr><th>Parameter</th><th>Min</th><th>Typ</th><th>Max</th>" +
        "<th>Unit</th></tr>";
      for (const [sym, label] of DC_ROWS) {
        const v = dc[sym];
        if (!v) continue;
        const unit = (spec.units && spec.units[sym]) || "";
        html += `<tr><td class="dc-sym">${esc(label)}</td>` +
          `<td>${elecCell(v.min)}</td><td>${elecCell(v.typ)}</td>` +
          `<td>${elecCell(v.max)}</td><td>${esc(unit)}</td></tr>`;
      }
      html += "</table>";
    }
    if (spec.dc_note) {
      html += `<p class="muted elec-note">${esc(spec.dc_note)}</p>`;
    }
  } else if (dcTable && Object.keys(dcTable).length) {
    html += '<p class="muted elec-note">Without the pad\'s VCCIO rail the ' +
      "input thresholds cannot be resolved, so none are shown.</p>";
    /* Say WHY the rail is unknown where the SoC's extract explains it --
       RK3399 publishes the thresholds but no pad-to-domain binding at all,
       which is a different situation from a pad the domain table happened to
       miss, and the reader should not have to guess which one they hit. */
    if (spec.dc_note)
      html += `<p class="muted elec-note">${esc(spec.dc_note)}</p>`;
  } else if (spec && spec.dc_note) {
    /* Say the thresholds are missing from the source, so nobody assumes
       another SoC's numbers carry over. */
    html += `<p class="muted elec-note">${esc(spec.dc_note)}</p>`;
  }

  /* The citation moves onto the heading rather than out of the page. Every
     figure above is transcribed from a named datasheet table and a reader has
     to be able to find out which -- but that belongs behind a hover, not
     taking a line at the bottom of every pin. */
  const src = [spec && spec.pad_source, spec && spec.source].filter(Boolean);
  if (src.length)
    html = html.replace('<h4 class="elec-head">Electrical</h4>',
      `<h4 class="elec-head" title="Source: ${esc(src.join(" · "))}">` +
      "Electrical</h4>");
  return html;
}

/* ---- search + legend filter ---- */

function applySearch() {
  const q = searchEl.value.trim().toLowerCase();
  for (const el of diagramEl.querySelectorAll("[data-pin]")) {
    if (!q) {
      el.classList.remove("nomatch", "match");
      continue;
    }
    const found = findPin(el.dataset.h, el.dataset.pin);
    if (!found) continue;
    const { pin } = found;
    const hay = [pin.name, pin.ref, pin.pad, pin.type, pin.cls,
      "pin " + pin.pin, String(pin.pin), ...pin.funcs].join(" ").toLowerCase();
    el.classList.toggle("match", hay.includes(q));
    el.classList.toggle("nomatch", !hay.includes(q));
  }
  applyDim();
}

function applyFilter() {
  for (const el of diagramEl.querySelectorAll("[data-pin]")) {
    if (!classFilter) {
      el.classList.remove("nofilter");
      continue;
    }
    const found = findPin(el.dataset.h, el.dataset.pin);
    if (!found) continue;
    el.classList.toggle("nofilter", !muxClasses(found.pin).includes(classFilter));
  }
  applyDim();
}

function applyDim() {
  for (const el of diagramEl.querySelectorAll("[data-pin]"))
    el.classList.toggle("dim",
      el.classList.contains("nomatch") || el.classList.contains("nofilter"));
  /* Tab back into the diagram lands on a pin the filter or search kept, not
     one faded out (left alone while focus is in the diagram: moving the stop
     under the reader's feet would lose their place) */
  const stop = diagramEl.querySelector('.pin[tabindex="0"]');
  if (stop?.classList.contains("dim") && !diagramEl.contains(document.activeElement))
    setRovingStop(diagramEl.querySelector(".pin:not(.dim)"));
}

init();
