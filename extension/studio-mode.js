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
    b.title = 'Motion is on (KBS_STUDIO_V2=0 in .env turns it off on this Mac)';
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
    sp.openDraft = (id) => { const p = parentStudio(); if (typeof p?.studioOpenDraft !== 'function') return false; p.studioOpenDraft(id); return true; };
    // Recent videos (GET /motion/recent) and the Created / Updated columns (GET /motion/times): both only read. A bridge
    // without them (or with Motion off) leaves the section and the columns out rather than showing anything wrong.
    const getJson = async (p) => { try { const r = await fetch(`${BRIDGE}${p}`); return r.ok ? await r.json() : null; } catch (_) { return null; } };
    window.studioLibraryRefresh = async () => {
      const [open, recent, times] = await Promise.all([getJson('/motion/open'), getJson('/motion/recent?limit=5'), getJson('/motion/times')]);
      if (open?.enabled !== true) return;                     // the bridge is down or Motion is off: the articles show as Classic
      window.studioLibraryMotion = new Map((open.items || []).map((it) => [String(it.id).toLowerCase(), it]));
      window.studioLibraryRecent = recent?.enabled === true && Array.isArray(recent.items) ? recent.items : null;
      window.studioLibraryTimes = times?.enabled === true && times.items && typeof times.items === 'object'
        ? new Map(Object.entries(times.items).map(([k, v]) => [k.toLowerCase(), v])) : null;
      renderPylonArticles();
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

// ---------------------------------------------------------------- Library: Recent videos + Created / Updated columns
// Only in the Studio page's Library (studio-mode.js sets studioLibraryRecent / studioLibraryTimes from GET /motion/recent
// and GET /motion/times); the side panel's Recorded tab never has them, so nothing here runs there.
(() => {
  const DAY = 864e5;
  const t = (v) => { const n = Date.parse(v || ''); return Number.isFinite(n) ? n : null; };
  const full = (n) => new Date(n).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
  // '5 minutes ago' / '2 hours ago' today, 'Yesterday', otherwise 'Dec 2, 2026'; null -> '—'
  function when(v, now = Date.now()) {
    const n = t(v);
    if (n == null) return { text: '—', title: 'Not known' };
    const d = new Date(n), today = new Date(now); today.setHours(0, 0, 0, 0);
    let text;
    if (n >= today.getTime()) {
      const min = Math.max(0, Math.round((now - n) / 6e4));
      text = min < 1 ? 'Just now' : min < 60 ? `${min} minute${min === 1 ? '' : 's'} ago` : `${Math.floor(min / 60)} hour${Math.floor(min / 60) === 1 ? '' : 's'} ago`;
    } else if (n >= today.getTime() - DAY) text = 'Yesterday';
    else text = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
    return { text, title: full(n) };
  }
  // A person as the files name them (a Mac / library user name); the short form drops an email domain.
  const who = (name) => (typeof name === 'string' && name.trim() ? { short: name.trim().split('@')[0], full: name.trim() } : null);
  const whoTitle = (p, thisMac) => (p ? `${p.full}${thisMac ? " (this Mac's user)" : ''}` : '');
  // Created / Updated for one Library row. Motion: the project's own times (GET /motion/times). Classic: Created = the
  // earliest of the local script's first recording/creation and the Pylon article's created_at; Updated = the latest of
  // the local script's last save, the shared library's updated_at (by its updated_by) and the article's last edit.
  function rowTimes(article, isMotion) {
    const T = window.studioLibraryTimes;
    const mine = article?.linkedScript && T ? T.get(String(article.linkedScript).toLowerCase()) || null : null;
    if (isMotion || article?.motionOnly) return { createdAt: mine?.createdAt || null, createdBy: mine?.createdBy || null, createdThisMac: !!mine?.recordedByThisMac && mine?.createdBy === mine?.recordedBy,
      updatedAt: mine?.updatedAt || null, updatedBy: mine?.updatedBy || null };
    const created = [[t(mine?.createdAt), mine?.createdBy, !!mine?.recordedByThisMac], [t(article?.createdAt), null, false]].filter(([n]) => n != null).sort((a, b) => a[0] - b[0])[0];
    const updated = [[t(mine?.updatedAt), null], [t(article?.libraryUpdatedAt), article?.libraryUpdatedBy || null], [t(article?.editedAt), null]].filter(([n]) => n != null).sort((a, b) => b[0] - a[0])[0];
    return { createdAt: created ? new Date(created[0]).toISOString() : null, createdBy: created?.[1] || null, createdThisMac: !!created?.[2],
      updatedAt: updated ? new Date(updated[0]).toISOString() : null, updatedBy: updated?.[1] || null };
  }
  function cell(cls, label, at, by, thisMac) {
    const w = when(at), p = who(by);
    const title = at ? `${label} ${w.title}${p ? ` by ${whoTitle(p, thisMac)}` : ''}` : `${label}: not known`;
    return `<span class="lib-time ${cls}" title="${esc(title)}"><span class="lib-when">${esc(w.text)}</span>${p ? `<span class="lib-by">${esc(p.short)}</span>` : ''}</span>`;
  }
  window.studioTimeCols = (article, isMotion) => {
    if (!(window.studioLibraryTimes instanceof Map)) return '';
    const r = rowTimes(article, isMotion);
    return cell('created', 'Created', r.createdAt, r.createdBy, r.createdThisMac) + cell('updated', 'Updated', r.updatedAt, r.updatedBy, false);
  };
  window.studioTimeHead = () => (window.studioLibraryTimes instanceof Map
    ? '<div class="lib-cols-head" aria-hidden="true"><span class="lib-time created">Created</span><span class="lib-time updated">Updated</span></div>' : '');

  const articleFor = (id) => {
    const key = String(id).toLowerCase();
    for (const m of Object.values(pylon?.modules || {})) for (const a of m?.articles || []) if (a.linkedScript && String(a.linkedScript).toLowerCase() === key) return a;
    return null;
  };
  // The section above the module groups: the 5 videos recorded or edited most recently on this Mac.
  window.studioRenderRecent = (q) => {
    const list = $('#pylonModules');
    let host = $('#studioRecent');
    const items = window.studioLibraryRecent;
    if (!Array.isArray(items) || !list) { host?.remove(); return; }
    const visible = items.filter((it) => !q || String(it.title || it.id).toLowerCase().includes(q));
    if (q && !visible.length) { host?.remove(); return; }
    if (!host) { host = document.createElement('section'); host.id = 'studioRecent'; host.className = 'module studio-recent'; }
    list.before(host);
    host.innerHTML = `<div class="module-head recent-head"><div><h2>Recent videos</h2><p class="recent-sub">Recorded or edited most recently on this Mac</p></div></div><div class="module-body"></div>`;
    const body = host.querySelector('.module-body');
    if (!visible.length) { body.innerHTML = '<div class="item muted recent-empty">Nothing recorded on this Mac yet.</div>'; return; }
    body.insertAdjacentHTML('beforeend', window.studioTimeHead());
    for (const it of visible) {
      const row = document.createElement('div');
      row.className = 'recent-item';
      row.dataset.id = it.id; row.dataset.kind = it.kind;
      const motion = it.engine === 'motion';
      // "Published" means live in Pylon: Studio uploads the video and leaves its Pylon article as a draft, so the article's
      // own state decides. Without a linked article, a Studio publish (video only) counts as published.
      const art = it.kind === 'draft' ? null : articleFor(it.id);
      const state = it.kind === 'draft' ? ['draft', 'Draft — not saved', 'Made on this Mac and not saved yet']
        : art ? (art.isPublished ? ['published', 'Published', 'Published in Pylon']
          : it.published === true ? ['pylon-draft', 'Pylon draft', 'The video is uploaded, but its Pylon article is still a draft. Publish the article in Pylon to make it live.']
            : ['saved', 'Pylon draft', 'Its Pylon article is a draft'])
          : it.published === true ? ['published', 'Published', 'Published by Studio (video only, no Pylon article)']
            : ['saved', 'Saved on this Mac', 'Saved on this Mac, not published'];
      // A publish (new or in place) that is the last change reads "Published" (the state badge says whether its Pylon
      // article is live or still a draft).
      const verb = it.lastActivity === 'published' ? 'Published' : it.lastActivity === 'edited' ? 'Edited' : 'Recorded';
      const act = when(it.lastActivityAt);
      // a classic script's last edit is credited by the shared library's updated_by when that save is the same one
      let by = it.lastActivityBy || null;
      if (!by && it.kind === 'classic' && it.lastActivity === 'edited' && art?.libraryUpdatedBy && Math.abs((t(art.libraryUpdatedAt) ?? 0) - (t(it.lastActivityAt) ?? 1e15)) <= 5000) by = art.libraryUpdatedBy;
      const p = who(by), thisMac = it.lastActivity === 'recorded' && it.recordedByThisMac;
      const actTitle = `${verb} ${act.title}${p ? ` by ${whoTitle(p, thisMac)}` : ''}`;
      const times = window.studioLibraryTimes instanceof Map ? cell('created', 'Created', it.createdAt, it.createdBy, it.recordedByThisMac && it.createdBy === it.recordedBy) + cell('updated', 'Updated', it.updatedAt, it.updatedBy, false) : '';
      row.innerHTML = `
        <span class="badge video-kind ${motion ? 'motion' : 'classic'}" title="${motion ? 'A Motion video on this Mac' : 'Made with the classic engine'}">${motion ? 'Motion' : 'Classic'}</span>
        <div class="recent-main">
          <a href="#" class="recent-title" title="Open in the Editor">${esc(formatHumanTitle(it.title || it.id))}</a>
          <span class="recent-meta">${it.module ? `<span class="recent-module">${esc(it.module)}</span> · ` : ''}<span class="recent-when" title="${esc(actTitle)}">${verb}${p ? ` by ${esc(p.short)}` : ''} · ${esc(act.text)}</span></span>
        </div>
        <span class="badge recent-state ${state[0]}" title="${esc(state[2])}">${esc(state[1])}</span>
        <button type="button" class="recent-open" title="${it.kind === 'draft' ? 'Open this draft in the Editor' : 'Open this video in the Editor'}">Open</button>
        ${times}`;
      const open = (e) => {
        e.preventDefault();
        if (it.kind === 'draft') { if (!window.studioPanel?.openDraft?.(it.id)) toast('The Editor could not be reached. Reload the Studio page.'); return; }
        window.studioEdit?.open(it.id, formatHumanTitle(it.title || it.id));   // the ✎ Edit path
      };
      row.querySelector('.recent-open').onclick = open;
      row.querySelector('.recent-title').onclick = open;
      body.appendChild(row);
    }
  };
  window.studioWhen = when;
})();
