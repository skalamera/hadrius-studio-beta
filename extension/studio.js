// Studio v2 (KBS_STUDIO_V2=1): the Studio page (studio.html), opened as a normal tab by the icon popup and by Stop in the
// side panel (studio-nav.js). It adds no Motion logic of its own:
//  - Editor: the M3 slide review (review.js, StudioReview.mount with layout 'studio') and the M4 Edit controls (edit.js:
//    open outcomes, convert, whole-video voice picker, render and watch), placed in three columns. A draft from New video
//    is mounted here directly; a saved video is opened through edit.js (window.studioReviewLayout gives it the columns).
//  - Library, Slides, Updates and the New video card are today's side panel views, run by today's code inside iframes
//    (sidepanel.html?studio=<view>, studio-mode.js). They call back here through window.studioOpenVideo / studioDraftReady.
// Defines the few globals edit.js expects from its host page: $, esc, BRIDGE, switchView, toast, pylon.
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const BRIDGE = 'http://127.0.0.1:8787';
const esc = (v = '') => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
var pylon = { modules: {} };                    // the Recorded tab's list, so edit.js's search also finds recorded videos

const sv = { flag: null, view: null, draft: null, windowId: null, booted: false };
const VIEWS = { create: '#svCreate', editor: '#svEditor', library: '#svLibrary', slides: '#svSlides', updates: '#svUpdates' };

let toastTimer = null;
function toast(message) {
  const el = $('#toast');
  el.textContent = String(message || ''); el.hidden = !message;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { el.hidden = true; }, 4000);
}

// ---------------------------------------------------------------- the views
function embedFrame(view) {
  const host = document.querySelector(`.sv-frame-host[data-embed="${view}"]`);
  if (!host) return null;
  let f = host.querySelector('iframe');
  if (!f) {
    f = document.createElement('iframe');
    f.className = 'sv-frame'; f.title = { library: 'Recorded videos', slides: 'Slides', updates: 'Updates' }[view] || view;
    f.src = `sidepanel.html?studio=${view}`;
    if (view === 'library') f.addEventListener('load', () => { const q = $('#edSearch').value; if (q) f.contentWindow.studioEmbedSearch?.(q); });
    host.append(f);
  }
  return f;
}
function pauseEditor() {
  try { sv.draft?.pause(); } catch (_) { /* gone */ }
  try { window.studioEdit?.review?.pause(); } catch (_) { /* gone */ }
  try { $('#edVideo').pause(); } catch (_) { /* none */ }
}
function show(view) {
  if (!VIEWS[view] || !sv.flag) return;
  if (sv.view === 'editor' && view !== 'editor') pauseEditor();
  sv.view = view;
  for (const [k, sel] of Object.entries(VIEWS)) $(sel).hidden = k !== view;
  for (const t of $$('.sv-tab')) { const on = t.dataset.sv === view; t.classList.toggle('active', on); t.setAttribute('aria-selected', String(on)); }
  if (view === 'library') {
    embedFrame('library');
    try { $('.sv-frame-host[data-embed="library"] iframe')?.contentWindow?.studioLibraryRefresh?.(); } catch (_) { /* still loading */ }
    const kick = (n) => { if (window.studioEdit?.enabled) $('#edRefresh').click(); else if (n > 0) setTimeout(() => { if (sv.view === 'library') kick(n - 1); }, 700); };
    kick(15);
  }
  if (view === 'slides' || view === 'updates') embedFrame(view);
  const want = `#${view}`;
  if (!location.hash.startsWith(want) || view === 'create') history.replaceState(null, '', want);
}
// edit.js names the panel's views: 'edit' is the Editor here.
function switchView(name) {
  if (name === 'edit') {
    if (sv.draft) { try { sv.draft.dispose(); } catch (_) { /* gone */ } sv.draft = null; }
    window.studioReplaces?.hide();
    $('#edOpen').dataset.mode = 'edit';
    return show('editor');
  }
  return show({ record: 'create', recording: 'create', recorded: 'library', create: 'slides' }[name] || name);
}

// The Editor's three regions, for the review (edit.js asks through this too).
// onDescribe: the review's "Describe a change" box sends to the slide chat (studio-chat.js) for the selected slide.
window.studioReviewLayout = () => ({ layout: 'studio', regions: { top: $('#svTopReview'), right: $('#svRightReview'), strip: $('#svStrip') },
  onDescribe: (text, sceneId) => (window.studioChat ? window.studioChat.describe(text, sceneId) : false) });
// The review open in the Editor: a new draft (mounted here) or a saved video (edit.js).
window.studioCurrentReview = () => sv.draft || window.studioEdit?.review || null;

// ---------------------------------------------------------------- a new draft (New video) in the Editor
async function openDraft(id) {
  window.studioEdit?.leave?.();
  if (sv.draft) { try { sv.draft.dispose(); } catch (_) { /* gone */ } }
  show('editor');
  $('#edGate').hidden = true;
  $('#edNote').hidden = true;
  $('#edOpen').dataset.mode = 'draft';
  $('#edOpen').hidden = false;
  history.replaceState(null, '', `#editor=${encodeURIComponent(id)}`);
  const done = (to) => { sv.draft = null; window.studioReplaces?.hide(); $('#edOpen').hidden = true; show(to); };
  sv.draft = await window.StudioReview.mount($('#edReview'), { ...window.studioReviewLayout(), id, mode: 'draft',
    onSaving: (g) => draftSaveProgress(g),
    // Saved: the draft is now a saved video. Open it in the Editor like one opened from the Library (rendered video,
    // Render, Publish…), so there is no second "Save on this Mac" to wonder about.
    onSaved: (savedId) => {
      draftSaveProgress(null);
      window.studioReplaces?.hide();
      history.replaceState(null, '', `#editor=${encodeURIComponent(savedId)}`);
      toast(`Saved on this Mac as ${savedId}. Nothing was published.`);
      setTimeout(async () => {
        try { await window.studioChat?.projectRenamed?.(id, savedId); } catch (_) { /* the history is a convenience */ }
        if (window.studioEdit?.enabled) window.studioEdit.open(savedId);
      }, 0);
    },
    onDismiss: () => { done('create'); toast('The draft was dismissed. Your recording was not deleted.'); },
    onClose: () => done('library') });
  // "Replace lesson": the link between this draft and the classic lesson it re-shoots (studio-replaces.js).
  window.studioReplaces?.show(id, sv.draft);
  return sv.draft;
}
// A draft's Save renders the video: the same bar and "phase · N of M frames" line as Render in the Editor. The render
// job is read from GET /motion (the save renders under the video's saved name, not the draft id). g = null hides it.
let draftSaveFrames = 0;
function draftSaveProgress(g) {
  const card = $('#edDraftSave');
  if (!card) return;
  if (!g) { card.hidden = true; draftSaveFrames++; return; }
  card.hidden = false;
  const tick = ++draftSaveFrames;
  const phase = g.save?.phase || 'Rendering';
  fetch(`${BRIDGE}/motion`, { cache: 'no-store' }).then((r) => r.json()).then((d) => {
    if (tick !== draftSaveFrames || card.hidden) return;
    const j = d?.job || {}, f = j.status === 'rendering' ? j.frames : null;
    const n = (x) => Number(x || 0).toLocaleString('en-US');
    $('#edDraftPhase').textContent = [j.status === 'rendering' ? j.phase || phase : phase, f?.total ? `${n(f.done)} of ${n(f.total)} frames` : ''].filter(Boolean).join(' · ');
    $('#edDraftFill').style.width = f?.total ? `${Math.round((f.done / f.total) * 100)}%` : '5%';
  }).catch(() => { if (tick === draftSaveFrames) $('#edDraftPhase').textContent = phase; });
}
// The recording is in the draft now, so the side panel's list is cleared (PANEL_CLEAR, as the panel's own review did on
// close), unless a newer recording has started since: only the recording this draft was built from is cleared.
function releaseRecording(recId) {
  if (!recId) return;
  try {
    chrome.runtime.sendMessage({ type: 'PANEL_GET_STATE' }, (s) => {
      if (chrome.runtime.lastError || !s || s.recording) return;
      if ((s.recordingId || s.script?.recording?.id) === recId) chrome.runtime.sendMessage({ type: 'PANEL_CLEAR' }, () => void chrome.runtime.lastError);
    });
  } catch (_) { /* not an extension page */ }
}
window.studioDraftReady = (id, recId) => {
  releaseRecording(recId);
  setTimeout(() => {                                               // called from inside the New video iframe: leave it first
    $('#svNewHost').replaceChildren(); $('#svNew').hidden = true; $('#svIdle').hidden = false;
    openDraft(id).catch((e) => toast(`The draft could not be opened: ${e.message}`));
  }, 0);
};
// The Library's Recent videos: a draft opens in the Editor exactly as when its build finishes (no New video frame is touched).
window.studioOpenDraft = (id) => { openDraft(id).catch((e) => toast(`The draft could not be opened: ${e.message}`)); };
window.studioOpenVideo = (name, title) => {
  if (!window.studioEdit?.enabled) { toast('The Editor is still starting. Try again in a moment.'); return; }
  window.studioEdit.open(name, title);
};

// The recording just stopped in the side panel: draft.js's card (voice, language, output, module), build and progress.
function newVideo() {
  show('create');
  const host = $('#svNewHost'), old = host.querySelector('iframe');
  let building = false;
  try { building = !!old && old.contentDocument?.querySelector('#mdProgress')?.hidden === false; } catch (_) { building = false; }
  if (building) { toast('A video is being built. Build the new recording when it is ready.'); return; }
  const f = document.createElement('iframe');
  f.className = 'sv-frame sv-new-frame'; f.title = 'New video'; f.src = 'sidepanel.html?studio=newvideo';
  host.replaceChildren(f);
  $('#svNew').hidden = false; $('#svIdle').hidden = true;
}

// ---------------------------------------------------------------- routing (#view, #new&n=…, #editor=<id>)
function route() {
  if (!sv.flag) return;
  const raw = decodeURIComponent(location.hash.replace(/^#/, ''));
  const [head] = raw.split('&');
  const [view, arg] = head.split('=');
  if (view === 'new') return newVideo();
  if (view === 'editor' && arg) {
    if (/^d[0-9a-f]{12}$/.test(arg)) return openDraft(arg).catch(() => show('editor'));
    return window.studioEdit?.enabled ? window.studioEdit.open(arg) : show('editor');
  }
  show(VIEWS[view] ? view : 'create');
}
window.addEventListener('hashchange', route);

// ---------------------------------------------------------------- the flag (the same GET /motion draft.js reads)
async function readFlag() {
  const ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(), 10000);
  try {
    const r = await fetch(`${BRIDGE}/motion`, { cache: 'no-store', signal: ctrl.signal });
    if (r.status === 404) return false;
    if (!r.ok) return null;
    const body = await r.json().catch(() => null);
    return body ? body.enabled === true : null;
  } catch (_) { return null; } finally { clearTimeout(timer); }
}
async function boot() {
  $('#svBridge').textContent = 'Checking the bridge…';
  const flag = await readFlag();
  try { chrome.runtime.sendMessage({ type: 'STUDIO_SYNC_POPUP' }, () => void chrome.runtime.lastError); } catch (_) { /* no worker */ }
  if (flag !== true) {
    sv.flag = null;
    $('#svMotionBadge').hidden = true;
    for (const sel of Object.values(VIEWS)) $(sel).hidden = true;
    $('.sv-tabs').hidden = true;
    $('#svOff').hidden = false;
    $('#svOffText').textContent = flag === null
      ? 'The bridge did not answer, so Studio could not check whether the Studio page is on. Check that Studio is running, then check again.'
      : 'Studio v2 is not on for this Mac, so this page is switched off. Use the side panel: click the Hadrius Studio icon.';
    $('#svBridge').textContent = flag === null ? 'Bridge not answering' : 'Studio v2 is off';
    return;
  }
  sv.flag = true;
  $('#svMotionBadge').hidden = false;
  fetch(`${BRIDGE}/version`, { cache: 'no-store' }).then((r) => r.json()).then((v) => { if (v?.version) $('#svVersion').textContent = `v${v.version}`; }).catch(() => {});
  $('#svOff').hidden = true; $('.sv-tabs').hidden = false;
  $('#svBridge').textContent = 'Bridge connected';
  $('#svBridge').classList.add('ok');
  try { window.studioChat?.start(); } catch (e) { console.warn('The Claude chat did not start', e); }
  if (!sv.booted) {
    sv.booted = true;
    fetch(`${BRIDGE}/pylon/articles`, { cache: 'no-store' }).then((r) => r.json()).then((b) => { if (b && b.modules) pylon = b; }).catch(() => {});
    try { chrome.windows.getCurrent().then((w) => { sv.windowId = w?.id ?? null; }, () => {}); } catch (_) { /* not an extension page */ }
  }
  route();
}

// ---------------------------------------------------------------- wiring
for (const t of $$('.sv-tab')) t.addEventListener('click', () => {
  if (t.dataset.sv === 'editor' && $('#edOpen').hidden && $('#edGate').hidden) { show('editor'); return; }
  show(t.dataset.sv);
});
$('#svToLibrary').addEventListener('click', () => show('library'));
$('#svOffRetry').addEventListener('click', boot);
// edit.js's back buttons return to its list, which lives in the Library here.
for (const id of ['#edBack', '#edGateBack']) $(id).addEventListener('click', () => setTimeout(() => show('library'), 0));
// One search box: edit.js's list (its own input handler) and the Recorded videos frame.
$('#edRefresh').addEventListener('click', () => { try { $('.sv-frame-host[data-embed="library"] iframe')?.contentWindow?.studioLibraryRefresh?.(); } catch (_) { /* still loading */ } });
$('#edSearch').addEventListener('input', () => { try { $('.sv-frame-host[data-embed="library"] iframe')?.contentWindow?.studioEmbedSearch?.($('#edSearch').value); } catch (_) { /* still loading */ } });
// Record now from this page: Chrome allows opening the side panel during this click; recording starts from the panel.
$('#svRecordNow').addEventListener('click', () => {
  const hint = $('#svRecordHint');
  let opening = null;
  try { if (sv.windowId != null) opening = chrome.sidePanel.open({ windowId: sv.windowId }); } catch (_) { opening = null; }
  if (!opening) { hint.textContent = 'Click the Hadrius Studio icon on your Hadrius tab and choose Record now.'; return; }
  opening.then(() => { hint.textContent = 'The side panel is open. Switch to your Hadrius tab and press Record now there; Stop brings you back here.'; },
    () => { hint.textContent = 'The side panel could not be opened from here. Click the Hadrius Studio icon on your Hadrius tab and choose Record now.'; });
});

boot();
