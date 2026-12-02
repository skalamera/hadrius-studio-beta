// Studio v2 (KBS_STUDIO_V2=1): open the Studio page (studio.html) in a normal tab on one of its views, or bring the one
// already open to the front and switch it there. Used by the icon popup (popup.js) and the side panel (studio-mode.js).
// view: 'create' | 'new' (the New video card for the recording just stopped) | 'library' | 'slides' | 'updates' |
// 'editor'. A nonce rides on the hash so asking for the same view twice still reaches the open page (hashchange).
(() => {
  'use strict';
  async function openStudioPage(view = 'create') {
    const base = chrome.runtime.getURL('studio.html');
    const url = `${base}#${encodeURIComponent(view)}&n=${Date.now().toString(36)}`;
    const tabs = await chrome.tabs.query({});
    const open = tabs.find((t) => String(t.url || t.pendingUrl || '').startsWith(base));
    if (open) {
      const tab = await chrome.tabs.update(open.id, { url, active: true });
      try { await chrome.windows.update(open.windowId, { focused: true }); } catch (_) { /* another profile window */ }
      return tab;
    }
    return chrome.tabs.create({ url });
  }
  window.openStudioPage = openStudioPage;
})();
