// Studio page: collapse (and drag to resize) either Claude chat column (Create and Editor) to a thin rail, so the player, plan and slides get
// the room. One button in each chat header (and the rail's own button) toggles it; the choice is remembered per view in
// localStorage. While collapsed, the rail's dot pulses when Claude is working and shows a badge when it posts a new
// message, so nothing is missed. Pure layout: no bridge calls.
(() => {
  'use strict';
  const KEY = 'studioChatCollapsed';
  const VIEWS = [
    { id: 'create', aside: '#svCreate .sv-chat', grid: '#svCreate', log: '#ccLog', input: '#ccText', label: 'Record with Claude' },
    { id: 'editor', aside: '#svEditor .sv-chat-slot', grid: '#svEditor .sv-work', log: '#scLog', input: '#scText', label: 'Claude · slide changes' },
  ];
  const read = () => { try { return JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch (_) { return {}; } };
  const save = (v) => { try { localStorage.setItem(KEY, JSON.stringify(v)); } catch (_) { /* private mode: not remembered */ } };
  const NS = 'http://www.w3.org/2000/svg';
  function chevron(dir) {
    const s = document.createElementNS(NS, 'svg'), p = document.createElementNS(NS, 'path');
    for (const [k, v] of [['viewBox', '0 0 16 16'], ['width', '14'], ['height', '14'], ['aria-hidden', 'true']]) s.setAttribute(k, v);
    for (const [k, v] of [['d', dir === 'left' ? 'M10 3 5 8l5 5' : 'M6 3l5 5-5 5'], ['fill', 'none'], ['stroke', 'currentColor'], ['stroke-width', '1.8'], ['stroke-linecap', 'round'], ['stroke-linejoin', 'round']]) p.setAttribute(k, v);
    s.append(p); return s;
  }
  function setup(v) {
    const aside = document.querySelector(v.aside), grid = document.querySelector(v.grid);
    if (!aside || !grid || aside.querySelector('.cc-collapse')) return;
    if (!aside.id) aside.id = `svChat-${v.id}`;
    const head = aside.querySelector('.sv-chat-head');
    const hide = document.createElement('button');
    hide.type = 'button'; hide.className = 'cc-collapse'; hide.title = 'Collapse the chat'; hide.setAttribute('aria-label', 'Collapse the chat');
    hide.setAttribute('aria-controls', aside.id); hide.setAttribute('aria-expanded', 'true'); hide.append(chevron('left'));
    head?.append(hide);
    const rail = document.createElement('div'); rail.className = 'cc-rail'; rail.hidden = true;
    const open = document.createElement('button');
    open.type = 'button'; open.className = 'cc-rail-open'; open.title = `Open the chat (${v.label})`; open.setAttribute('aria-label', `Open the chat: ${v.label}`);
    open.setAttribute('aria-controls', aside.id); open.setAttribute('aria-expanded', 'false');
    const mark = document.createElement('img'); mark.src = 'icons/status/claude-connected.svg'; mark.alt = ''; mark.className = 'cc-rail-mark';
    const dot = document.createElement('span'); dot.className = 'cc-rail-dot'; dot.hidden = true;
    const label = document.createElement('span'); label.className = 'cc-rail-label'; label.textContent = v.label;
    open.append(chevron('right'), mark, dot, label);
    rail.append(open);
    aside.prepend(rail);
    let unseen = false, seen = 0;
    const log = document.querySelector(v.log);
    // Claude's own messages (answers, questions, results, refusals); the log is redrawn on every poll, so count them
    const claudeCount = () => (log ? log.querySelectorAll('.cc-claude, .cc-ok, .cc-err, .cc-refused, .cc-q').length : 0);
    const paint = () => {
      const working = !!log?.querySelector('.cc-thinking');
      dot.hidden = !(working || unseen);
      dot.classList.toggle('working', working);
      open.title = working ? 'Claude is working. Open the chat' : unseen ? 'New message from Claude. Open the chat' : `Open the chat (${v.label})`;
    };
    const apply = (collapsed, { focus = false } = {}) => {
      grid.classList.toggle(`cc-collapsed-${v.id}`, collapsed);
      aside.classList.toggle('cc-is-collapsed', collapsed);
      rail.hidden = !collapsed;
      hide.setAttribute('aria-expanded', String(!collapsed)); open.setAttribute('aria-expanded', String(!collapsed));
      if (!collapsed) { unseen = false; if (focus) document.querySelector(v.input)?.focus(); } else { seen = claudeCount(); if (focus) open.focus(); }
      paint();
    };
    const set = (collapsed, opts) => { const s = read(); s[v.id] = collapsed; save(s); apply(collapsed, opts); };
    hide.addEventListener('click', () => set(true, { focus: true }));
    open.addEventListener('click', () => set(false, { focus: true }));
    if (log) new MutationObserver(() => {
      if (aside.classList.contains('cc-is-collapsed')) { const k = claudeCount(); if (k > seen) unseen = true; if (k < seen) seen = k; }
      paint();
    }).observe(log, { childList: true, subtree: true });
    // ---- drag the column's right edge to resize it (double-click resets; arrow keys when the handle has focus) ----
    const WKEY = 'studioChatWidth', MIN = 240;
    // 55% (Create) / 40% (Editor) of the view; a hidden view has no width yet, so it is not clamped until it is shown
    const maxW = () => { const gw = grid.getBoundingClientRect().width; return gw ? Math.max(MIN, Math.round(gw * (v.id === 'editor' ? 0.4 : 0.55))) : Infinity; };
    const widths = () => { try { return JSON.parse(localStorage.getItem(WKEY) || '{}') || {}; } catch (_) { return {}; } };
    const prop = v.id === 'editor' ? '--sv-chat' : '--cc-width';
    const handle = document.createElement('div');
    const setWidth = (px, { remember = true } = {}) => {
      if (px == null) { grid.style.removeProperty(prop); grid.classList.remove('cc-sized'); }
      else {
        const w = Math.round(Math.min(maxW(), Math.max(MIN, px)));
        grid.style.setProperty(prop, `${w}px`); grid.classList.add('cc-sized');
        handle.setAttribute('aria-valuenow', String(w));
      }
      if (remember) {
        const all = widths();
        if (px == null) delete all[v.id]; else all[v.id] = Math.round(aside.getBoundingClientRect().width);
        try { localStorage.setItem(WKEY, JSON.stringify(all)); } catch (_) { /* not remembered */ }
      }
    };
    handle.className = 'cc-resize'; handle.tabIndex = 0;
    handle.setAttribute('role', 'separator'); handle.setAttribute('aria-orientation', 'vertical');
    handle.setAttribute('aria-label', 'Resize the chat'); handle.title = 'Drag to resize the chat. Double-click to reset.';
    handle.setAttribute('aria-valuemin', String(MIN));
    aside.append(handle);
    handle.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault(); handle.setPointerCapture(e.pointerId);
      const left = aside.getBoundingClientRect().left;
      document.body.classList.add('cc-resizing');
      const move = (ev) => setWidth(ev.clientX - left, { remember: false });
      const up = () => { handle.removeEventListener('pointermove', move); document.body.classList.remove('cc-resizing'); setWidth(aside.getBoundingClientRect().width); };
      handle.addEventListener('pointermove', move);
      handle.addEventListener('pointerup', up, { once: true });
      handle.addEventListener('pointercancel', up, { once: true });
    });
    handle.addEventListener('dblclick', () => setWidth(null));
    handle.addEventListener('keydown', (e) => {
      const step = e.shiftKey ? 48 : 16, w = aside.getBoundingClientRect().width;
      if (e.key === 'ArrowLeft') { e.preventDefault(); setWidth(w - step); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); setWidth(w + step); }
      else if (e.key === 'Home') { e.preventDefault(); setWidth(null); }
    });
    const saved = widths()[v.id];
    if (Number.isFinite(saved)) setWidth(saved, { remember: false });
    // re-clamp the remembered width when the view is shown or the window changes size
    new ResizeObserver(() => { if (document.body.classList.contains('cc-resizing')) return; const w = widths()[v.id]; if (Number.isFinite(w)) setWidth(w, { remember: false }); }).observe(grid);
    apply(!!read()[v.id]);
    window.studioChatCollapse = window.studioChatCollapse || {};
    window.studioChatCollapse[v.id] = { set, setWidth, get collapsed() { return aside.classList.contains('cc-is-collapsed'); } };
  }
  const start = () => VIEWS.forEach(setup);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
