// Studio v2 (KBS_STUDIO_V2=1): the toolbar icon's popup. "Record now" opens the side panel on this tab and starts
// recording exactly as the panel's own Record now does; "Record with Claude" opens the Studio page on its Create tab.
// Chrome lets sidePanel.open() run only during the user's click, so it is called first, before anything is awaited; the
// panel is then asked to record through storage.session (pendingRecordNow), the way the drift landing page hands the
// panel its job (background.js OPEN_DRIFT_JOB).
(() => {
  'use strict';
  const $ = (s) => document.querySelector(s);
  let tab = null;
  chrome.tabs.query({ active: true, currentWindow: true }).then(([t]) => { tab = t || null; }, () => {});
  const note = (text) => { $('#ppNote').hidden = !text; $('#ppNote').textContent = text || ''; };

  // The bridge is asked again each time the popup opens; when the flag went off, the next click opens the panel.
  chrome.runtime.sendMessage({ type: 'STUDIO_SYNC_POPUP' }, (r) => {
    if (chrome.runtime.lastError) return;
    if (r && r.enabled === false) note('Studio v2 is off on this Mac now. Record now still works; next time the icon opens the side panel.');
  });

  $('#ppRecordNow').addEventListener('click', () => {
    if (!tab?.id) { note('No tab to record. Click a Hadrius tab, then try again.'); return; }
    const target = tab;
    let opening;
    try { opening = chrome.sidePanel.open({ tabId: target.id }); }       // the user's click: no await before this
    catch (e) { note(`The side panel could not be opened: ${e.message}`); return; }
    $('#ppRecordNow').disabled = true;
    opening
      .then(() => chrome.storage.session.set({ pendingRecordNow: { at: Date.now(), tabId: target.id } }))
      .then(() => window.close(), (e) => { $('#ppRecordNow').disabled = false; note(`The side panel could not be opened: ${e?.message || e}`); });
  });

  $('#ppRecordClaude').addEventListener('click', () => {
    $('#ppRecordClaude').disabled = true;
    window.openStudioPage('create').then(() => window.close(), (e) => { $('#ppRecordClaude').disabled = false; note(`The Studio page could not be opened: ${e?.message || e}`); });
  });
})();
