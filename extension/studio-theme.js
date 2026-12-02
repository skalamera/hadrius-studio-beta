// Studio dark mode. Loaded in <head> (no defer) by studio.html and sidepanel.html so the theme is on <html> before the
// first paint (MV3 extension pages forbid inline scripts). Only the Studio page and its embedded views
// (sidepanel.html?studio=<view>) are themed: the real side panel and the popup return at once and never get data-theme,
// so nothing in studio-dark.css (all scoped to html[data-theme=dark]) can reach them.
//   - the choice: localStorage 'studioTheme' = 'dark' | 'light'; none stored = follow the OS (prefers-color-scheme)
//   - the Studio page's header toggle (#svTheme) sets it and pushes it into its same-origin iframes at once; every other
//     Studio tab and embed follows through the storage event
(() => {
  'use strict';
  const KEY = 'studioTheme';
  const studio = /\/studio\.html$/.test(location.pathname);
  if (!studio && !new URLSearchParams(location.search).get('studio')) return;
  const root = document.documentElement;
  const mq = window.matchMedia ? matchMedia('(prefers-color-scheme: dark)') : null;
  const stored = () => { try { const v = localStorage.getItem(KEY); return v === 'dark' || v === 'light' ? v : null; } catch (_) { return null; } };
  const current = () => stored() || (mq?.matches ? 'dark' : 'light');

  // the same-origin iframes (Library, Slides, Updates, New video); the Motion preview is the bridge's page, another
  // origin, and is never touched
  function pushFrames(theme) {
    for (const f of document.querySelectorAll('iframe')) {
      try { const d = f.contentDocument; if (d && d.location.protocol === location.protocol && d.location.host === location.host) d.documentElement.dataset.theme = theme; } catch (_) { /* another origin */ }
    }
  }
  function syncButton(theme) {
    const b = document.getElementById('svTheme');
    if (!b) return;
    const dark = theme === 'dark';
    b.setAttribute('aria-pressed', String(dark));
    b.title = dark ? 'Light mode' : 'Dark mode';
  }
  function apply(theme) {
    root.dataset.theme = theme;
    if (studio) { syncButton(theme); pushFrames(theme); }
  }
  function set(theme) {
    try { localStorage.setItem(KEY, theme); } catch (_) { /* storage off: this page only */ }
    apply(theme);
  }

  apply(current());
  mq?.addEventListener?.('change', () => { if (!stored()) apply(current()); });
  addEventListener('storage', (e) => { if (e.key === KEY || e.key === null) apply(current()); });
  window.studioTheme = { current, set, toggle: () => set(current() === 'dark' ? 'light' : 'dark') };

  if (!studio) return;
  // embeds also theme themselves from storage; the push on load covers a theme that only follows the OS
  document.addEventListener('load', (e) => { if (e.target?.tagName === 'IFRAME') pushFrames(root.dataset.theme); }, true);
  document.addEventListener('DOMContentLoaded', () => {
    syncButton(root.dataset.theme);
    document.getElementById('svTheme')?.addEventListener('click', () => window.studioTheme.toggle());
  });
})();
