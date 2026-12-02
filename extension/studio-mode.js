// Studio v2 (KBS_STUDIO_V2=1): the side panel's two new modes. Loaded by sidepanel.html after draft.js, before review.js.
//  - minimal (the real side panel with the flag on): only the live list of recorded actions, Record now and Stop. Stop
//    opens the Studio page on its New video view (studio-nav.js) instead of the panel's own card; the classic editor,
//    the other tabs and the render bar are hidden (studio-mode.css). The icon popup's "Record now" reaches the panel
//    through storage.session (pendingRecordNow) and runs the panel's own recordNow().
//  - embed (sidepanel.html?studio=<view> inside the Studio page's iframes): one of today's views, run by today's code,
//    with the panel chrome hidden. library = the Recorded tab, slides = the Create tab, updates = the drift updates and
//    the version/Update line, newvideo = draft.js's settings card and build for the recording just stopped.
// With the flag off (or unknown) and no ?studio parameter nothing here changes the panel: mode() resolves 'classic'.
(() => {
  'use strict';
  const embed = typeof STUDIO_EMBED === 'string' && STUDIO_EMBED ? STUDIO_EMBED : null;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let resolveMode;
  const modeP = new Promise((r) => { resolveMode = r; });
  const sp = { minimal: false, embed, mode: () => modeP, beforeRecord: async () => true, stopped: async () => {}, draftReady: null, openVideo: null };
  window.studioPanel = sp;
  const status = (text) => { const el = $('#narrationStatus'); if (!el) return; el.hidden = !text; el.textContent = text || ''; };

  // ---------------------------------------------------------------- minimal (the real side panel)
  function goMinimal() {
    sp.minimal = true;
    document.body.classList.add('studio-minimal');
    if (typeof switchView === 'function') switchView('record');
    for (const sel of ['#stopBtn', '#bannerStopBtn']) {
      const b = $(sel);
      if (b) { b.textContent = '■ Stop'; b.title = 'Stop recording. The Studio page opens to make the video.'; }
    }
    if (!$('#studioMinimalNote')) {
      const p = document.createElement('p');
      p.id = 'studioMinimalNote'; p.className = 'muted studio-minimal-note';
      p.textContent = 'Press Record now, do the workflow in your Hadrius tab, then Stop. The Studio page opens to make the video.';
      $('.record-controls')?.append(p);
    }
    if (typeof renderSteps === 'function') renderSteps();   // steps drawn before the flag was known get drag + delete
  }
  sp.beforeRecord = async () => {
    if (!sp.minimal) return true;
    const n = state.steps?.length || 0;
    if (!n) return true;
    if (!confirm(`Start a new recording? The last one (${n} ${n === 1 ? 'step' : 'steps'}) is cleared from this panel. If you have not built it in Studio yet, build it there first.`)) return false;
    await send({ type: 'PANEL_CLEAR' });
    await loadState();
    return true;
  };
  sp.stopped = async () => {
    status('Opening the Studio page to make the video…');
    try {
      await window.openStudioPage('new');
      status('The Studio page is open: pick the voice and build the video there. Your recording is saved.');
    } catch (e) { status(`The Studio page could not be opened (${e?.message || e}). Your recording is saved.`); }
  };

  // Owner addition: a "Motion" pill next to the version number, only while the bridge says KBS_STUDIO_V2 is on.
  function motionBadge() {
    const line = $('#appVersionLine');
    if (!line || $('#studioMotionBadge')) return;
    const b = document.createElement('span');
    b.id = 'studioMotionBadge'; b.className = 'studio-motion-badge'; b.textContent = 'Motion';
    b.title = 'Motion is on (KBS_STUDIO_V2=1 in .env)';
    b.addEventListener('click', (e) => e.stopPropagation());   // the line's own click runs the update
    $('#appVersionText').after(b);
  }
  if (!embed && window.motionDraft) window.motionDraft.ready().then((v) => { if (v === true) motionBadge(); }, () => {});
  sp.motionBadge = motionBadge;

  async function decide() {
    // The Studio page is an extension page: a panel loaded any other way (the file:// harness of the M3/M4 panel tests)
    // cannot open it, so it keeps the classic panel.
    if (location.protocol !== 'chrome-extension:') { resolveMode('classic'); return; }
    for (let i = 0; i < 4; i++) {
      const v = window.motionDraft ? await window.motionDraft.ready() : false;
      if (v === true) { motionBadge(); goMinimal(); resolveMode('minimal'); return; }
      if (v === false) { resolveMode('classic'); return; }
      await sleep(5000 * (i + 1));                            // unknown (bridge not answering): asked again, never taken as on
    }
    resolveMode('classic');
  }

  // The icon popup's "Record now": the panel was opened by the click, and records the active tab as its own button does.
  let recordAsked = false;
  async function recordFromPopup(p) {
    if (!p?.at || Date.now() - p.at > 30000 || recordAsked) return;
    recordAsked = true;
    try {
      await chrome.storage.session.remove('pendingRecordNow');
      await Promise.race([modeP, sleep(4000)]);
      if (typeof loadState === 'function') await loadState();
      if (typeof recordNow === 'function') await recordNow();
    } finally { recordAsked = false; }
  }

  if (!embed) {
    decide().catch(() => resolveMode('classic'));
    try { chrome.runtime.sendMessage({ type: 'STUDIO_SYNC_POPUP' }, () => void chrome.runtime.lastError); } catch (_) { /* no worker */ }
    chrome.storage.session.get(['pendingRecordNow'], (r) => { recordFromPopup(r?.pendingRecordNow); });
    chrome.storage.onChanged.addListener((changes, area) => { if (area === 'session' && changes.pendingRecordNow?.newValue) recordFromPopup(changes.pendingRecordNow.newValue); });
    return;
  }

  // ---------------------------------------------------------------- embed (inside studio.html)
  resolveMode('embed');
  const parentStudio = () => { try { return window.parent !== window ? window.parent : null; } catch (_) { return null; } };
  if (embed === 'library') {
    sp.openVideo = (name, title) => { const p = parentStudio(); if (typeof p?.studioOpenVideo !== 'function') return false; p.studioOpenVideo(name, title); return true; };
    // One list of videos: the Recorded tab's articles plus the Motion projects on this Mac, each badged Classic or
    // Motion (renderPylonArticles reads window.studioLibraryMotion). GET /motion/open only reads.
    window.studioLibraryRefresh = async () => {
      try {
        const r = await fetch(`${BRIDGE}/motion/open`);
        const d = r.ok ? await r.json() : null;
        if (d?.enabled !== true) return;
        window.studioLibraryMotion = new Map((d.items || []).map((it) => [String(it.id).toLowerCase(), it]));
        renderPylonArticles();
      } catch (_) { /* the bridge is down: the articles still show, all as Classic */ }
    };
    window.studioLibraryRefresh();
  }
  if (embed === 'newvideo') {
    let recId = null;
    sp.draftReady = (id) => {
      const p = parentStudio();
      if (typeof p?.studioDraftReady !== 'function') return false;
      p.studioDraftReady(id, recId);                              // the page also clears the panel's list (this frame closes now)
      return true;
    };
    sp.newVideo = async () => {
      switchView('record');
      await loadState();
      if (!state.steps?.length) { status('There is no recording to make a video from. Press Record now in the side panel, do the workflow, then Stop.'); return 'empty'; }
      const v = await window.motionDraft.ready();
      if (v !== true) { status(v === null ? 'The bridge did not answer, so the video builder could not be checked. Your recording is saved.' : 'Studio v2 is off on this Mac, so a video cannot be built here.'); return 'off'; }
      status('');
      recId = toScript().recording?.id || null;
      window.motionDraft.offer().catch(() => {});
      return 'offered';
    };
  }
  window.studioEmbedSearch = (text) => { const s = $('#pylonSearch'); if (!s) return; s.value = text || ''; renderPylonArticles(); };

  // The version line and the one-click Update, as a card above the drift updates (the panel header is hidden here).
  function versionCard() {
    const card = document.createElement('section');
    card.className = 'studio-version-card';
    card.innerHTML = '<div class="studio-version-head"><strong>Studio on this Mac</strong><span id="studioVersionText" class="studio-version-pill"></span></div><p id="studioVersionState" class="muted"></p><div class="studio-version-actions"><button id="studioUpdateBtn" class="primary" type="button" disabled>Update</button></div>';
    $('#driftUpdatesModal').before(card);
    const line = $('#appVersionLine');
    const paint = () => {
      const cls = line.classList;
      $('#studioVersionText').textContent = $('#appVersionText').textContent || '';
      $('#studioVersionState').textContent = $('#appVersionTooltip').textContent || 'Checking for updates…';
      const btn = $('#studioUpdateBtn');
      btn.disabled = !(cls.contains('outdated') || cls.contains('update-failed') || cls.contains('updated'));
      btn.textContent = cls.contains('updated') ? 'Reload the extension' : cls.contains('updating') ? 'Updating…' : cls.contains('update-failed') ? 'Try the update again' : 'Update';
    };
    new MutationObserver(paint).observe(line, { attributes: true, childList: true, subtree: true, characterData: true });
    $('#studioUpdateBtn').onclick = () => line.click();       // today's handler: update.sh, or reload once updated
    paint();
  }

  document.addEventListener('DOMContentLoaded', () => {
    if (embed === 'library') switchView('recorded');
    else if (embed === 'slides') switchView('create');
    else if (embed === 'updates') {
      versionCard();
      // Shown in place, not as a dialog: closing it would leave the tab empty.
      closeDriftUpdates = function () {};                     // eslint-disable-line no-global-assign
      openDriftUpdates();
    } else if (embed === 'newvideo') sp.newVideo().catch((e) => status(`The recording could not be read: ${e?.message || e}`));
  });
})();
