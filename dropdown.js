// Real dropdown overlay (v3.4, submenu positioning fixed in v4.0):
// paints in its own transparent view above the page, so menus never push
// page content down. Keyboard navigable, submenus fly out on hover,
// type-ahead, Esc closes.
//
// Submenu positioning (v4.0 root-cause fix):
// The old code gave the parent card `marginLeft = submenuWidth` and then
// reported the new overlay size inside requestAnimationFrame. The parent
// therefore painted one (or more) frames shifted right by the submenu
// width -- out of the window for right-aligned menus -- with the submenu
// sitting in the parent's old place, until the main process resized and
// repositioned the overlay view and everything snapped back. Right-side
// submenus were also absolutely positioned outside #wrap, so their width
// was never reported and they were clipped by the view bounds.
//
// Now both cards are absolutely positioned inside an explicitly sized
// #wrap and the size is reported synchronously with the parent card's
// offset inside the view (so the main process can pin the parent in
// window coordinates). Crucially, when a menu has submenus the overlay
// view is sized from the start to include the submenu space on the
// flyout side ("reserve" layout): opening, switching or closing a
// submenu then needs no view resize at all, so the parent menu cannot
// move -- a native view resize and the page repaint cannot be made
// atomic from inside the page, so avoiding the resize is the only
// flicker-free fix. The transparent reserve area closes the menu on
// click, like clicking outside a Chrome menu. A compensating
// `translate` path remains as a fallback for submenus that exceed the
// reserve (e.g. a window too narrow to reserve in). The submenu side flips when the
// preferred side does not fit inside the window (window size comes from
// model.winW/winH, a 'dropdown:bounds' message, or the last known size),
// and the submenu is clamped fully inside the window on both axes,
// flipping up near the bottom edge.
const wrap = document.getElementById('wrap');
window.__ddFallbackIcon = icon('globe', 17);
const PAD = 6;          // transparent margin around cards (shadow room)
const GAP = 2;          // gap between parent card and submenu card
const EDGE = 4;         // min distance from window edge (matches main)
let model = null;
let rootCard = null;
let subCard = null;
let subFor = null;      // item element the submenu belongs to
let subSide = null;     // actual side the open submenu is on: left|right
let sel = -1;           // selected index in active card
let activeCard = 'root';
let hoverTimer = null;
let typeBuf = '';
let typeTimer = null;
// Current layout inside the overlay view, in CSS pixels:
// { parentX, parentY, parentW, parentH, subX, subY, subW, subH,
//   viewW, viewH } (sub* are null when no submenu is open).
let layout = null;
// Last window size / view position reported by the main process, either
// on the model (winW/winH) or via a 'dropdown:bounds' message. Cached
// across menus so a submenu can flip even if this menu's model did not
// carry the window size.
let boundsInfo = null;  // { winW, winH, viewX, viewY }
let pendingReveal = null;
// Reserve layout for menus with submenus: view size and parent offset
// fixed for the whole life of the menu, submenu space included.
let reserve = null;

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g,
    c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function clamp(v, lo, hi) { return Math.max(lo, Math.min(v, Math.max(lo, hi))); }
function winSize() {
  if (model && (model.winW || model.winH)) {
    return { w: model.winW || null, h: model.winH || null };
  }
  if (model && model.viewport) {
    return { w: model.viewport.w || null, h: model.viewport.h || null };
  }
  if (boundsInfo) return { w: boundsInfo.winW || null, h: boundsInfo.winH || null };
  return { w: null, h: null };
}

// Estimated (or, with a bounds message, exact) parent-card position in
// window coordinates, before any submenu opens. Used to decide which
// side the submenu fits on and to clamp it inside the window.
function parentWindowPos(parentW, parentH) {
  // Exact position pinned from the last bounds message. The parent
  // card never moves in window coordinates while a menu is open, so
  // this stays valid across submenu open/close even though the view
  // position and the in-view parent offset both change.
  if (boundsInfo && boundsInfo.parentWinX != null) {
    return { x: boundsInfo.parentWinX, y: boundsInfo.parentWinY, exact: true };
  }
  if (!model) return null;
  // Work in overlay-view coordinates, mirroring the main process
  // dropdownBounds: the view (parent card plus PAD shadow margin) is
  // what gets aligned to the anchor and clamped into the window.
  let vx, vy;
  if (model.point) { vx = model.point.x; vy = model.point.y; }
  else if (model.anchor) {
    const a = model.anchor;
    vx = model.align === 'right' ? a.x + a.w - (parentW + 2 * PAD) : a.x;
    vy = a.y + (a.h || 0) + 4;
  } else return null;
  const win = winSize();
  if (win.w) vx = clamp(vx, EDGE, win.w - (parentW + 2 * PAD) - EDGE);
  if (win.h) vy = clamp(vy, EDGE, win.h - (parentH + 2 * PAD) - EDGE);
  return { x: vx + PAD, y: vy + PAD, exact: false };
}

function updateState() {
  const win = winSize();
  const pw = layout ? parentWindowPos(layout.parentW, layout.parentH) : null;
  const parentView = layout ? { x: layout.parentX, y: layout.parentY,
    width: layout.parentW, height: layout.parentH } : null;
  const subView = layout && subCard ? { x: layout.subX, y: layout.subY,
    width: layout.subW, height: layout.subH } : null;
  // Window-coordinate bounds: exact when the main process reported the
  // view position, otherwise estimated from the anchor. parentBounds
  // must not change when a submenu opens/closes; submenuBounds must lie
  // fully inside [0, winW] x [0, winH] when the window size is known.
  const parentBounds = pw && parentView
    ? { x: pw.x, y: pw.y, width: parentView.width, height: parentView.height }
    : parentView;
  const submenuBounds = pw && subView && layout
    ? { x: pw.x + (subView.x - layout.parentX),
        y: pw.y + (subView.y - layout.parentY),
        width: subView.width, height: subView.height }
    : subView;
  window.__dropdownState = {
    kind: model ? (model.kind || null) : null,
    align: model ? (model.align || 'right') : null,
    submenuSide: subCard ? subSide : null,
    submenuOpen: !!subCard,
    parentBounds,
    submenuBounds,
    parentViewBounds: parentView,
    submenuViewBounds: subView,
    parentOffsetX: layout ? layout.parentX : null,
    parentOffsetY: layout ? layout.parentY : null,
    viewSize: layout ? { w: layout.viewW, h: layout.viewH } : null,
    winW: win.w, winH: win.h,
    boundsExact: !!(pw && pw.exact),
    pendingReveal: !!pendingReveal,
    reserve: reserve ? { side: reserve.side, viewW: reserve.viewW,
      viewH: reserve.viewH } : null,
  };
}

// Report the overlay size synchronously (never in rAF: a delayed report
// is what let the parent paint in the wrong place). The meta lets the
// main process pin the parent card: view position = pinned parent
// window position - (parentOffsetX, parentOffsetY).
function reportSize() {
  if (!layout) return;
  gooseDropdown.resize(layout.viewW, layout.viewH, {
    parentOffsetX: layout.parentX,
    parentOffsetY: layout.parentY,
    parentW: layout.parentW,
    parentH: layout.parentH,
    submenuSide: subCard ? subSide : null,
    submenuW: subCard ? layout.subW : 0,
    submenuH: subCard ? layout.subH : 0,
  });
}

function cancelPendingReveal() {
  if (!pendingReveal) return;
  clearTimeout(pendingReveal.timer);
  cancelAnimationFrame(pendingReveal.raf);
  window.removeEventListener('resize', pendingReveal.onResize);
  pendingReveal = null;
}

// Hold the parent exactly where it is on screen while the overlay view
// is being resized/repositioned by the main process, and keep the
// submenu hidden until the new bounds land. Reveal on the view resize
// event, when the view size matches the request, on a bounds message,
// or after a short fallback timeout (e.g. the view size was clamped by
// the window and will never match the request exactly).
function waitForResize(next, done) {
  cancelPendingReveal();
  const win = winSize();
  const expW = win.w ? Math.min(next.viewW, win.w - 2 * EDGE) : next.viewW;
  const expH = win.h ? Math.min(next.viewH, win.h - 2 * EDGE) : next.viewH;
  const state = { raf: 0, timer: 0, onResize: null, deadline: Date.now() + 300 };
  const finish = () => { if (pendingReveal === state) { cancelPendingReveal(); done(); } };
  state.finish = finish;
  // Finish synchronously in the resize handler: resize events are
  // dispatched before the resized view paints, so removing the
  // compensation here means no frame ever paints the parent shifted.
  state.onResize = finish;
  window.addEventListener('resize', state.onResize);
  const poll = () => {
    if (pendingReveal !== state) return;
    if (Math.abs(window.innerWidth - expW) <= 1 &&
        Math.abs(window.innerHeight - expH) <= 1) { finish(); return; }
    if (Date.now() < state.deadline) state.raf = requestAnimationFrame(poll);
  };
  state.raf = requestAnimationFrame(poll);
  state.timer = setTimeout(finish, 320);
  pendingReveal = state;
  updateState();
}

function revealSub() {
  if (rootCard) {
    rootCard.style.translate = '';
    rootCard.style.opacity = '';
    rootCard.style.visibility = '';
  }
  if (subCard) {
    subCard.style.opacity = '';
    subCard.style.visibility = '';
    subCard.classList.add('sub-in');
  }
  updateState();
}

// Apply a layout: position both cards, size #wrap, report the size.
// With `compensate`, the parent is translated by the inverse of its
// in-view movement so its on-screen position does not change while the
// main process moves the view to match.
function applyLayout(next, compensate, hideRootUntilResize) {
  const prev = layout;
  layout = next;
  wrap.style.width = next.viewW + 'px';
  wrap.style.height = next.viewH + 'px';
  if (rootCard) {
    rootCard.style.left = next.parentX + 'px';
    rootCard.style.top = next.parentY + 'px';
  }
  if (subCard && next.subX != null) {
    subCard.style.left = next.subX + 'px';
    subCard.style.top = next.subY + 'px';
  }
  const dx = prev ? prev.parentX - next.parentX : 0;
  const dy = prev ? prev.parentY - next.parentY : 0;
  cancelPendingReveal();
  if (hideRootUntilResize && rootCard &&
      (next.parentX + next.parentW > window.innerWidth + 1 ||
       next.parentY + next.parentH > window.innerHeight + 1)) {
    // First paint of a reserve-layout menu: the view has not grown to
    // include the submenu space yet and the parent would paint
    // clipped at the view edge. Hold it hidden for the one resize.
    rootCard.style.opacity = '0';
    rootCard.style.visibility = 'hidden';
    reportSize();
    waitForResize(next, revealSub);
  } else if (compensate && (dx || dy || subCard)) {
    if (rootCard) rootCard.style.translate = dx + 'px ' + dy + 'px';
    if (subCard) {
      subCard.classList.remove('sub-in');
      subCard.style.opacity = '0';
      subCard.style.visibility = 'hidden';
    }
    reportSize();
    waitForResize(next, revealSub);
  } else {
    revealSub();
    reportSize();
  }
  updateState();
}

function parentOnlyLayout() {
  const parentW = rootCard.offsetWidth;
  const parentH = rootCard.offsetHeight;
  return { parentX: PAD, parentY: PAD, parentW, parentH,
    subX: null, subY: null, subW: 0, subH: 0,
    viewW: parentW + 2 * PAD, viewH: parentH + 2 * PAD };
}

function itemEl(item) {
  if (item.sep) { const d = document.createElement('div'); d.className = 'sep'; return d; }
  if (item.header) {
    const d = document.createElement('div'); d.className = 'head';
    d.textContent = item.header; return d;
  }
  if (item.zoom) {
    const row = document.createElement('div'); row.className = 'zoomrow';
    row.innerHTML = '<span class="lbl"><span class="ic">' + icon('search', 16) +
      '</span>Zoom</span>' +
      '<button data-act="zoomout" title="Zoom out">' + icon('minus', 15) + '</button>' +
      '<span class="lvl">' + esc(item.zoom) + '</span>' +
      '<button data-act="zoomin" title="Zoom in">' + icon('plus', 15) + '</button>' +
      '<button data-act="zoomfullscreen" title="Full screen">' + icon('maximize', 15) + '</button>';
    row.querySelectorAll('button').forEach(b => {
      b.onclick = () => gooseDropdown.choose(b.dataset.act, null,
        b.dataset.act !== 'zoomfullscreen');
    });
    return row;
  }
  const b = document.createElement('button');
  b.className = 'item' + (item.disabled ? ' disabled' : '') + (item.sub ? ' tall' : '');
  b.dataset.act = item.act || '';
  b.dataset.label = (item.label || '').toLowerCase();
  const ic = item.img
    ? '<img src="' + esc(item.img) + '" alt="" ' +
      'onerror="this.outerHTML=window.__ddFallbackIcon">'
    : icon(item.icon || 'globe', 17);
  b.innerHTML = (item.dot ? '<span class="dot" style="background:' +
      esc(item.dot) + '"></span>' : '') +
    '<span class="ic">' + ic + '</span>' +
    '<span class="lbl">' + esc(item.label) +
    (item.sub ? '<span class="sub">' + esc(item.sub) + '</span>' : '') + '</span>' +
    (item.check !== undefined
      ? '<span class="chk">' + (item.check ? icon('check', 16) : '') + '</span>' : '') +
    (item.kbd ? '<span class="kbd">' + esc(item.kbd) + '</span>' : '') +
    (item.submenu ? '<span class="arrow">' + icon('chevron-right', 15) + '</span>' : '') +
    (item.closeAct ? '<span class="rowclose" title="Close tab">' +
      icon('x', 14) + '</span>' : '');
  if (item.active) b.classList.add('active-row');
  b._item = item;
  b.addEventListener('mouseenter', () => {
    clearTimeout(hoverTimer);
    setSel(b);
    if (item.submenu) {
      hoverTimer = setTimeout(() => openSub(b), 160);
    } else if (b.closest('.card') === rootCard && subCard) {
      hoverTimer = setTimeout(closeSub, 260);
    }
  });
  b.addEventListener('click', (e) => {
    if (item.disabled) return;
    if (item.closeAct && e.target.closest('.rowclose')) {
      gooseDropdown.choose(item.closeAct, null, true);
      return;
    }
    if (item.submenu) { openSub(b); return; }
    if (item.act) gooseDropdown.choose(item.act, item.value, !!item.keepOpen);
  });
  return b;
}

function buildCard(items, width) {
  const card = document.createElement('div');
  card.className = 'card';
  card.style.width = (width || 300) + 'px';
  for (const item of items) card.appendChild(itemEl(item));
  return card;
}

// Pick the submenu side: the model's preference (menu/profile are
// right-aligned and fly left; shield/tab/context fly right), flipped
// when that side does not fit inside the window. A right-aligned menu
// never flies right -- that is always off the right edge (this also
// covers the workspaces menu, which asks for align right + side right
// when the vertical rail is on the right).
function chooseSide(parentW, subW, pw) {
  let side = (model && model.submenuSide) || 'left';
  if (model && model.align === 'right' && side === 'right') side = 'left';
  const win = winSize();
  if (win.w && pw) {
    const spaceRight = win.w - EDGE - PAD - (pw.x + parentW + GAP);
    const spaceLeft = pw.x - GAP - EDGE - PAD;
    const fits = s => (s === 'right' ? spaceRight : spaceLeft) >= subW;
    if (!fits(side) && fits(side === 'right' ? 'left' : 'right')) {
      side = side === 'right' ? 'left' : 'right';
    } else if (!fits(side)) {
      side = spaceRight > spaceLeft ? 'right' : 'left';
    }
    return { side, spaceRight, spaceLeft };
  }
  return { side, spaceRight: Infinity, spaceLeft: Infinity };
}

function estItemsH(items) {
  return 12 + items.reduce((n, i) => n + (i.sep ? 13 : i.header ? 26
    : i.zoom ? 40 : i.sub ? 46 : 36), 0);
}
// Submenu top relative to the parent card: aligned with the item,
// flipped/clamped so the submenu stays inside the window (or, without
// a known window height, inside the parent's vertical span).
function subRelYFor(anchorEl, subH, parentH, pw, win) {
  let relY = anchorEl.offsetTop - rootCard.scrollTop - PAD;
  if (pw && win.h) {
    relY = clamp(pw.y + relY, EDGE + PAD, win.h - EDGE - PAD - subH) - pw.y;
  } else if (relY + subH > parentH) {
    relY = Math.max(0, parentH - subH);
  }
  return relY;
}
function maxSubHeight(parentH, win) {
  return win.h ? Math.max(120, win.h - 2 * (EDGE + PAD))
    : Math.max(parentH, 160);
}
// Size the overlay view once, submenu space included, so submenu
// open/switch/close never resizes the view or moves the parent.
function computeReserve() {
  reserve = null;
  if (!model || model.html || !model.items || !rootCard) return;
  const subEls = [...rootCard.querySelectorAll('.item')]
    .filter(el => el._item && el._item.submenu);
  if (!subEls.length) return;
  const parentW = rootCard.offsetWidth;
  const parentH = rootCard.offsetHeight;
  const pw = parentWindowPos(parentW, parentH);
  const win = winSize();
  let maxSubW = Math.max(...subEls.map(el => el._item.submenuWidth || 300));
  const chosen = chooseSide(parentW, maxSubW, pw);
  const side = chosen.side;
  const space = side === 'right' ? chosen.spaceRight : chosen.spaceLeft;
  if (Number.isFinite(space)) {
    maxSubW = Math.max(160, Math.min(maxSubW, Math.floor(space)));
  }
  if (win.w) {
    const cap = win.w - 2 * EDGE - 2 * PAD - parentW - GAP;
    if (cap < 160) return; // too narrow to reserve; fallback path
    maxSubW = Math.min(maxSubW, cap);
  }
  let minRelY = 0;
  let maxRelBottom = parentH;
  for (const el of subEls) {
    const subH = Math.min(estItemsH(el._item.submenu),
      maxSubHeight(parentH, win));
    const relY = subRelYFor(el, subH, parentH, pw, win);
    minRelY = Math.min(minRelY, relY);
    maxRelBottom = Math.max(maxRelBottom, relY + subH);
  }
  if (win.h && maxRelBottom - minRelY + 2 * PAD > win.h - 2 * EDGE) {
    // Cap the reserve height to the window; taller submenus scroll.
    const excess = maxRelBottom - minRelY + 2 * PAD - (win.h - 2 * EDGE);
    maxRelBottom -= excess;
  }
  reserve = { side, maxSubW, parentW, parentH,
    parentX: PAD + (side === 'left' ? maxSubW + GAP : 0),
    parentY: PAD - minRelY,
    viewW: parentW + maxSubW + GAP + 2 * PAD,
    viewH: maxRelBottom - minRelY + 2 * PAD };
}
function reserveLayout() {
  return { parentX: reserve.parentX, parentY: reserve.parentY,
    parentW: reserve.parentW, parentH: reserve.parentH,
    subX: null, subY: null, subW: 0, subH: 0,
    viewW: reserve.viewW, viewH: reserve.viewH };
}

function openSub(anchorEl) {
  const item = anchorEl._item;
  if (!item || !item.submenu || !rootCard) return;
  if (subFor === anchorEl && subCard) return;
  const parentW = rootCard.offsetWidth;
  const parentH = rootCard.offsetHeight;
  const pw = parentWindowPos(parentW, parentH);
  const win = winSize();
  const naturalW = item.submenuWidth || 300;

  // Reserve layout (normal case): side and view size were fixed when
  // the menu opened, so the submenu just appears in the reserved
  // space -- no view resize, parent cannot move.
  const useReserve = reserve && naturalW <= reserve.maxSubW + 40;
  let side, subW;
  if (useReserve) {
    side = reserve.side;
    subW = Math.min(naturalW, reserve.maxSubW);
  } else {
    const chosen = chooseSide(parentW, naturalW, pw);
    side = chosen.side;
    // Clamp the width to the space on the chosen side so the submenu
    // is fully inside the window even in a narrow window.
    const space = side === 'right' ? chosen.spaceRight : chosen.spaceLeft;
    subW = Number.isFinite(space)
      ? Math.max(160, Math.min(naturalW, Math.floor(space))) : naturalW;
  }

  if (subCard) { subCard.remove(); subCard = null; }
  subFor = anchorEl;
  subSide = side;
  subCard = buildCard(item.submenu, subW);
  subCard.classList.add('sub', side === 'left' ? 'sub-left' : 'sub-right');
  // Cap the height so the submenu can always be clamped inside the
  // window (cards stay inside [EDGE+PAD, win-EDGE-PAD] so the whole
  // view fits and even a main process that only clamps the view
  // cannot shift the parent); in reserve layout also cap to the
  // reserved height so the view never has to grow.
  let maxSubH = maxSubHeight(parentH, win);
  if (useReserve) maxSubH = Math.min(maxSubH, reserve.viewH - 2 * PAD);
  subCard.style.maxHeight = maxSubH + 'px';
  wrap.appendChild(subCard);
  const subH = subCard.offsetHeight;
  const subRelY = subRelYFor(anchorEl, subH, parentH, pw, win);

  if (useReserve) {
    const next = reserveLayout();
    next.subW = subW; next.subH = subH;
    next.subX = side === 'left'
      ? reserve.parentX - GAP - subW
      : reserve.parentX + parentW + GAP;
    next.subY = clamp(reserve.parentY + subRelY, PAD,
      reserve.viewH - PAD - subH);
    applyLayout(next, false);
    return;
  }
  // Fallback (no reserve): grow the view around the pinned parent,
  // compensated until the resize lands.
  subCard.style.opacity = '0';
  subCard.style.visibility = 'hidden';
  let subRelX = side === 'left' ? -(subW + GAP) : parentW + GAP;
  if (pw && win.w) {
    const subWinX = clamp(pw.x + subRelX, EDGE + PAD, win.w - EDGE - PAD - subW);
    subRelX = subWinX - pw.x;
  }
  const minX = Math.min(0, subRelX);
  const minY = Math.min(0, subRelY);
  const next = {
    parentX: PAD - minX, parentY: PAD - minY, parentW, parentH,
    subX: PAD + subRelX - minX, subY: PAD + subRelY - minY, subW, subH,
    viewW: Math.max(parentW, subRelX + subW) - minX + 2 * PAD,
    viewH: Math.max(parentH, subRelY + subH) - minY + 2 * PAD,
  };
  applyLayout(next, true);
}

function closeSub() {
  if (!subCard) return;
  subCard.remove();
  subCard = null; subFor = null; subSide = null;
  if (activeCard === 'sub') activeCard = 'root';
  if (!rootCard) { updateState(); return; }
  // Reserve layout: view size and parent offset are unchanged, so
  // closing is a pure DOM change. Fallback: compensated shrink.
  if (reserve) applyLayout(reserveLayout(), false);
  else applyLayout(parentOnlyLayout(), true);
}

function selectable(card) {
  return [...card.querySelectorAll('.item:not(.disabled)')];
}
function setSel(el) {
  for (const c of [rootCard, subCard]) {
    if (c) c.querySelectorAll('.item.sel').forEach(x => x.classList.remove('sel'));
  }
  if (el) {
    el.classList.add('sel');
    activeCard = el.closest('.card') === subCard ? 'sub' : 'root';
    const card = activeCard === 'sub' ? subCard : rootCard;
    sel = selectable(card).indexOf(el);
  }
}
function moveSel(dir) {
  const card = activeCard === 'sub' && subCard ? subCard : rootCard;
  const items = selectable(card);
  if (!items.length) return;
  sel = sel < 0 ? (dir > 0 ? 0 : items.length - 1)
    : (sel + dir + items.length) % items.length;
  setSel(items[sel]);
  items[sel].scrollIntoView({ block: 'nearest' });
}

document.addEventListener('keydown', (e) => {
  if (!model || model.focus === false) return;
  // Arrow keys follow the actual flyout side: the arrow pointing at
  // the submenu opens/enters it, the opposite arrow closes it.
  const openKey = subSide === 'left' || (!subCard && model.submenuSide === 'left')
    ? 'ArrowLeft' : 'ArrowRight';
  const closeKey = openKey === 'ArrowLeft' ? 'ArrowRight' : 'ArrowLeft';
  if (e.key === 'Escape') {
    e.preventDefault();
    if (subCard && activeCard === 'sub') {
      const a = subFor; closeSub(); if (a) setSel(a);
    } else gooseDropdown.close();
  } else if (e.key === 'ArrowDown') { e.preventDefault(); moveSel(1); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); moveSel(-1); }
  else if (e.key === openKey) {
    const card = activeCard === 'sub' && subCard ? subCard : rootCard;
    const el = selectable(card)[sel];
    if (el && el._item && el._item.submenu) {
      e.preventDefault(); openSub(el);
      const first = selectable(subCard)[0];
      if (first) setSel(first);
    }
  } else if (e.key === closeKey) {
    if (subCard) { e.preventDefault(); const a = subFor; closeSub(); if (a) setSel(a); }
  } else if (e.key === 'Enter' || e.key === ' ') {
    const card = activeCard === 'sub' && subCard ? subCard : rootCard;
    const el = selectable(card)[sel];
    if (el) { e.preventDefault(); el.click(); }
  } else if (e.key === 'Home') { e.preventDefault(); sel = -1; moveSel(1); }
  else if (e.key === 'End') { e.preventDefault(); sel = -1; moveSel(-1); }
  else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
    typeBuf += e.key.toLowerCase();
    clearTimeout(typeTimer);
    typeTimer = setTimeout(() => { typeBuf = ''; }, 700);
    const card = activeCard === 'sub' && subCard ? subCard : rootCard;
    const hit = selectable(card).find(el =>
      (el.dataset.label || '').startsWith(typeBuf));
    if (hit) setSel(hit);
  }
});

// Clicking the transparent area around the cards (including the
// reserved submenu space) closes the menu, like clicking outside a
// Chrome menu; the page underneath does not get the click.
document.addEventListener('mousedown', (e) => {
  if (model && !e.target.closest('.card')) gooseDropdown.close();
});

let leaveTimer = null;
document.addEventListener('mouseleave', () => {
  if (model && model.leaveClose) {
    clearTimeout(leaveTimer);
    leaveTimer = setTimeout(() => gooseDropdown.close(), 260);
  }
});
document.addEventListener('mouseenter', () => clearTimeout(leaveTimer));

function render(m) {
  model = m;
  if (m.winW || m.winH) {
    boundsInfo = { ...(boundsInfo || {}),
      winW: m.winW || (boundsInfo && boundsInfo.winW),
      winH: m.winH || (boundsInfo && boundsInfo.winH) };
  }
  document.body.classList.toggle('reduced-motion', !!m.reducedMotion);
  document.body.classList.toggle('anim-off',
    m.animations === 'off' || !!m.reducedMotion);
  document.body.classList.toggle('anim-subtle', m.animations === 'subtle');
  document.body.classList.toggle('align-left', m.align === 'left' || !!m.point);
  wrap.className = m.animate ? 'anim-' + m.animate : '';
  document.body.classList.toggle('light', !!m.light);
  if (m.accent) document.body.style.setProperty('--accent', m.accent);
  cancelPendingReveal();
  // New menu: the pinned parent position no longer applies (keep the
  // cached window size for side flipping).
  if (boundsInfo) boundsInfo = { winW: boundsInfo.winW, winH: boundsInfo.winH };
  wrap.innerHTML = '';
  wrap.style.width = ''; wrap.style.height = '';
  subCard = null; subFor = null; subSide = null; sel = -1; activeCard = 'root';
  layout = null; reserve = null;
  if (m.html) {
    rootCard = document.createElement('div');
    rootCard.className = 'card';
    rootCard.style.width = (m.width || 340) + 'px';
    rootCard.innerHTML = m.html;
    rootCard.querySelectorAll('[data-act]').forEach(el => {
      el.addEventListener('click', () => {
        let value = null;
        if (el.dataset.input) {
          const inp = rootCard.querySelector('#' + el.dataset.input);
          value = inp ? inp.value : '';
        }
        gooseDropdown.choose(el.dataset.act, value, el.dataset.keep === '1');
      });
    });
    rootCard.querySelectorAll('[data-toggle]').forEach(el => {
      el.addEventListener('change', () =>
        gooseDropdown.choose(el.dataset.toggle, el.checked, true));
    });
    rootCard.querySelectorAll('[data-live]').forEach(el => {
      el.addEventListener('input', () =>
        gooseDropdown.choose('__live', el.value, true));
      el.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          gooseDropdown.choose('__key', e.key, true);
        } else if (e.key === 'Enter') {
          e.preventDefault();
          const btn = rootCard.querySelector('[data-enter]');
          if (btn) btn.click();
          else gooseDropdown.choose('__key', 'Enter', true);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          gooseDropdown.close();
        }
      });
    });
    wrap.appendChild(rootCard);
    if (m.focusInput) {
      const inp = rootCard.querySelector('[data-live], input[type=text]');
      if (inp) {
        inp.focus();
        const v = inp.value;
        inp.setSelectionRange(v.length, v.length);
      }
    }
  } else {
    rootCard = buildCard(m.items || [], m.width || 300);
    if (m.headerHtml) {
      const head = document.createElement('div');
      head.innerHTML = m.headerHtml;
      rootCard.prepend(head);
      head.querySelectorAll('[data-live]').forEach(el => {
        el.addEventListener('input', () =>
          gooseDropdown.choose('__live', el.value, true));
        el.addEventListener('keydown', (e) => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp' ||
              e.key === 'Enter') {
            e.preventDefault();
            gooseDropdown.choose('__key', e.key, true);
          } else if (e.key === 'Escape') {
            e.preventDefault();
            gooseDropdown.close();
          }
        });
      });
      if (m.focusInput) {
        const inp = head.querySelector('[data-live]');
        if (inp) {
          setTimeout(() => {
            inp.focus();
            inp.setSelectionRange(inp.value.length, inp.value.length);
          }, 0);
        }
      }
    }
    wrap.appendChild(rootCard);
    if (m.sel !== undefined && m.sel >= 0) {
      const el = selectable(rootCard)[m.sel];
      if (el) setSel(el);
    }
  }
  // Pin the parent height at its first measured size: the card's CSS
  // max-height is relative to the overlay view height, which grows when
  // a submenu opens, and the parent must not grow/shrink with it.
  const parentH = rootCard.offsetHeight;
  rootCard.style.maxHeight = parentH + 'px';
  computeReserve();
  // Only reserve-layout menus hide the parent for the first resize;
  // plain menus (suggestions re-render per keystroke) must not flicker.
  applyLayout(reserve ? reserveLayout() : parentOnlyLayout(), false, !!reserve);
}

gooseDropdown.onModel(render);
// Optional exact bounds from the main process: { winW, winH, viewX,
// viewY } after it positions the overlay view. Enables exact side
// flipping/clamping and an exact parentBounds in __dropdownState.
if (gooseDropdown.onBounds) {
  gooseDropdown.onBounds((b) => {
    if (!b) return;
    boundsInfo = { winW: b.winW || (boundsInfo && boundsInfo.winW),
      winH: b.winH || (boundsInfo && boundsInfo.winH),
      viewX: b.viewX, viewY: b.viewY,
      parentWinX: b.viewX != null
        ? b.viewX + (layout ? layout.parentX : PAD) : null,
      parentWinY: b.viewY != null
        ? b.viewY + (layout ? layout.parentY : PAD) : null };
    // The view has been positioned: any held-back submenu can show.
    if (pendingReveal && pendingReveal.finish) pendingReveal.finish();
    updateState();
  });
}
updateState();
