const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const BRIDGE = 'http://127.0.0.1:8787';
// Studio v2 (KBS_STUDIO_V2=1): the Studio page (studio.html) shows some of this panel's views inside an iframe,
// sidepanel.html?studio=<library|slides|updates|newvideo>. Only that page ever adds the parameter (studio-mode.js / .css).
const STUDIO_EMBED = new URLSearchParams(location.search).get('studio') || null;
if (STUDIO_EMBED) document.body.classList.add('studio-embed', `studio-embed-${STUDIO_EMBED.replace(/[^a-z]/g, '')}`);
let state = { recording:false, steps:[], script:{}, recordingId:null };
let catalog = { modules:[] };
let pylon = { modules:{} };
let pylonError = null;   // why the Pylon article list (the Library's Classic videos) did not load, or null
let academy = null;       // GET /academy-lessons: the curriculum sheet, source of the To Record tab
let academyError = null;
var lastSheetRefreshFor = null;
let selected = null;
let renderTimer = null;

const send = (message) => new Promise((resolve) => chrome.runtime.sendMessage(message, (response) => resolve(response || { ok:false, error:chrome.runtime.lastError?.message })));
const esc = (v='') => String(v).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const slug = (v='') => v.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'');

async function api(path, options) {
  const response = await fetch(BRIDGE + path, options);
  const text = await response.text();
  let body;
  try { body = text ? JSON.parse(text) : null; }
  catch { throw new Error(`Incompatible bridge response for ${path} (HTTP ${response.status})`); }
  if (!response.ok || !body || body.ok === false) throw new Error(body?.error || `Bridge returned HTTP ${response.status} for ${path}`);
  return body;
}

function switchView(name) {
  const isRecord = name === 'record' || name === 'recording';
  const isToRecord = name === 'toRecord' || name === 'workflows';
  const isRecorded = name === 'recorded' || name === 'pylonArticles';
  const isCreate = name === 'create';

  $('#recordingView').hidden = !isRecord;
  $('#workflowsView').hidden = !isToRecord;
  $('#pylonArticlesView').hidden = !isRecorded;
  if ($('#createView')) $('#createView').hidden = !isCreate;
  if (isCreate && typeof window.onCreateViewShown === 'function') window.onCreateViewShown();
  const isEdit = name === 'edit';
  if ($('#editView')) $('#editView').hidden = !isEdit;
  if (typeof window.onEditViewShown === 'function') window.onEditViewShown(isEdit);

  $$('.tab').forEach((tab) => {
    const v = tab.dataset.view;
    const active = (v === name) ||
      (isRecord && (v === 'record' || v === 'recording')) ||
      (isToRecord && (v === 'toRecord' || v === 'workflows')) ||
      (isRecorded && (v === 'recorded' || v === 'pylonArticles'));
    tab.classList.toggle('active', active);
  });

  if (isToRecord || isRecorded) {
    refreshAll();
  }
}
$$('.tab').forEach((tab) => tab.onclick = () => switchView(tab.dataset.view));

let scanPollTimer = null;
function updateScanStatus(scan) {
  const banner = $('#scanBanner');
  const scanBtn = $('#scanBtn');
  if (!banner) return;
  if (scan?.running) {
    banner.hidden = false;
    if (scanBtn) {
      scanBtn.disabled = true;
      scanBtn.textContent = 'Scanning…';
    }
    const logs = scan.log || [];
    const latest = logs[logs.length - 1] || 'Scanning Hadrius modules via MCP…';
    $('#scanBannerDetail').textContent = latest;
    if (!scanPollTimer) {
      scanPollTimer = setTimeout(pollScan, 2000);
    }
  } else {
    if (scanPollTimer) {
      clearTimeout(scanPollTimer);
      scanPollTimer = null;
    }
    if (!banner.hidden) {
      if (scan?.error) {
        $('#scanBannerDetail').textContent = `Scan failed: ${scan.error}`;
      } else {
        $('#scanBannerDetail').textContent = '✓ Scan complete! Workflows updated.';
      }
      setTimeout(() => { banner.hidden = true; }, 4000);
    } else {
      banner.hidden = true;
    }
    if (scanBtn) {
      scanBtn.disabled = false;
      scanBtn.innerHTML = 'Scan codebase <span class="beta-chip">Beta</span>';
    }
  }
}

async function pollScan() {
  scanPollTimer = null;
  try {
    const result = await api('/workflows');
    catalog = result;
    updateScanStatus(result.scan);
    if (result.scan?.running) {
      scanPollTimer = setTimeout(pollScan, 2000);
    } else {
      await refreshAll();
      if (result.scan?.error) alert(`Codebase scan error: ${result.scan.error}`);
    }
  } catch (e) {
    updateScanStatus({ running: false });
  }
}

let manualLinks = new Set();
let dismissedWorkflows = new Set();

// Bulk selection on the To Record tab — keyed by "<module>|||<title>" so items with the
// same title in different modules don't collide.
let bulkSelected = new Set();
function bulkKey(moduleName, title) { return `${moduleName}|||${title}`; }
function findWorkflowByBulkKey(key) {
  const idx = key.indexOf('|||');
  if (idx === -1) return null;
  const moduleName = key.slice(0, idx);
  const title = key.slice(idx + 3);
  const group = (catalog.modules || []).find((g) => g.module === moduleName);
  const workflow = group?.workflows?.find((w) => w.title === title);
  return workflow ? { module: moduleName, workflow } : null;
}

function updateBulkActionsBar() {
  const bar = $('#bulkActionsBar');
  if (!bar) return;
  const n = bulkSelected.size;
  bar.hidden = n === 0;
  const countEl = $('#bulkSelectedCount');
  if (countEl) countEl.textContent = `${n} selected`;
}

async function bulkAutoRecordSelected() {
  const resolved = [...bulkSelected].map(findWorkflowByBulkKey).filter(Boolean);
  if (!resolved.length) return;
  const eligible = resolved.filter((r) => !autoRecordBlocker(r.workflow));
  const ineligibleCount = resolved.length - eligible.length;
  if (!eligible.length) return alert('None of the selected plans are eligible for auto-record — each needs a fully verified, high-confidence plan first (open View plan → Enhance).');
  if (ineligibleCount > 0 && !confirm(`${eligible.length} of ${resolved.length} selected plans are eligible for auto-record. The other ${ineligibleCount} will be skipped (auto-record unavailable).\n\nContinue with the ${eligible.length} eligible plan${eligible.length === 1 ? '' : 's'}?`)) return;
  startBulkAutoRecord(eligible);
}

async function bulkMarkAsDoneSelected() {
  const resolved = [...bulkSelected].map(findWorkflowByBulkKey).filter(Boolean);
  if (!resolved.length) return;
  if (!confirm(`Mark ${resolved.length} plan${resolved.length === 1 ? '' : 's'} as done?`)) return;
  for (const { module, workflow } of resolved) {
    manualLinks.add(workflow.title);
    api('/workflows/link', { method: 'POST', body: JSON.stringify({ title: workflow.title, module }) }).catch(() => {});
  }
  await chrome.storage.local.set({ manualLinks: [...manualLinks] });
  toast(`✓ Marked ${resolved.length} plan${resolved.length === 1 ? '' : 's'} as done`);
  bulkSelected.clear();
  renderModules();
}

async function bulkDismissSelected() {
  const resolved = [...bulkSelected].map(findWorkflowByBulkKey).filter(Boolean);
  if (!resolved.length) return;
  if (!confirm(`Dismiss and permanently remove ${resolved.length} plan${resolved.length === 1 ? '' : 's'}? This cannot be undone.`)) return;
  for (const { module, workflow } of resolved) {
    dismissedWorkflows.add(workflow.title);
    api('/workflows/dismiss', { method: 'POST', body: JSON.stringify({ title: workflow.title, module }) }).catch(() => {});
  }
  await chrome.storage.local.set({ dismissedWorkflows: [...dismissedWorkflows] });
  toast(`✕ Dismissed ${resolved.length} plan${resolved.length === 1 ? '' : 's'}`);
  bulkSelected.clear();
  renderModules();
}

async function initManualLinks() {
  try {
    const res = await chrome.storage.local.get(['manualLinks', 'dismissedWorkflows']);
    if (Array.isArray(res.manualLinks)) {
      for (const t of res.manualLinks) manualLinks.add(t);
    }
    if (Array.isArray(res.dismissedWorkflows)) {
      for (const t of res.dismissedWorkflows) dismissedWorkflows.add(t);
    }
  } catch (_) {}
}

async function markWorkflowLinked(title, moduleName) {
  manualLinks.add(title);
  await chrome.storage.local.set({ manualLinks: [...manualLinks] });
  api('/workflows/link', { method: 'POST', body: JSON.stringify({ title, module: moduleName }) }).catch(() => {});
  renderModules();
}

async function unmarkWorkflowLinked(title, moduleName) {
  manualLinks.delete(title);
  await chrome.storage.local.set({ manualLinks: [...manualLinks] });
  api('/workflows/link', { method: 'POST', body: JSON.stringify({ title, module: moduleName, unmark: true }) }).catch(() => {});
  toast(`✓ Reverted "${title}" back to To Record`);
  renderModules();
}

async function dismissWorkflow(title, moduleName) {
  if (!confirm(`Are you sure you want to dismiss and delete "${title}"? This will permanently remove this recording opportunity.`)) return;
  dismissedWorkflows.add(title);
  await chrome.storage.local.set({ dismissedWorkflows: [...dismissedWorkflows] });
  api('/workflows/dismiss', { method: 'POST', body: JSON.stringify({ title, module: moduleName }) }).catch(() => {});
  renderModules();
}

async function refreshAll(fresh = false) {
  const [workflowResult, pylonResult, academyResult] = await Promise.allSettled([api('/workflows'), api('/pylon/articles'), api(`/academy-lessons${fresh ? '?fresh=1' : ''}`)]);
  if (academyResult.status === 'fulfilled') { academy = academyResult.value; academyError = null; }
  else academyError = academyResult.reason?.message || 'bridge error';
  if (workflowResult.status === 'fulfilled') {
    catalog = workflowResult.value;
    if (Array.isArray(catalog.manualLinks)) {
      manualLinks = new Set(catalog.manualLinks);
      chrome.storage.local.set({ manualLinks: [...manualLinks] });
    }
    if (Array.isArray(catalog.dismissed)) {
      dismissedWorkflows = new Set(catalog.dismissed);
      chrome.storage.local.set({ dismissedWorkflows: [...dismissedWorkflows] });
    }
    updateScanStatus(catalog.scan);
  }
  // The Library's Classic videos are the Pylon article list: when it does not load (the bridge restarting, a slow
  // Pylon), say so instead of a silent "0 Classic", and try once more on the Studio page's Library.
  pylonError = pylonResult.status === 'fulfilled' ? null : (pylonResult.reason?.message || 'bridge error');
  if (pylonError && window.studioLibraryMotion instanceof Map && !refreshAll.retried) { refreshAll.retried = true; setTimeout(() => refreshAll(), 4000); }
  else if (!pylonError) refreshAll.retried = false;
  if (pylonResult.status === 'fulfilled') {
    pylon = pylonResult.value;
    if (pylon?.syncedAt) {
      const syncTime = new Date(pylon.syncedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' });
      const el = $('#pylonLastSync');
      if (el) el.textContent = `Last Pylon sync: ${syncTime}`;
    }
  } else {
    const el = $('#pylonLastSync');
    if (el) el.textContent = 'Last Pylon sync: unavailable';
  }
  const workflowOk = workflowResult.status === 'fulfilled';
  const pylonOk = pylonResult.status === 'fulfilled';
  if (workflowOk && pylonOk) {
    if (!catalog.scan?.running) {
      const sourceLabel = catalog.shared ? 'Shared team repository' : 'Local repository';
      const totalWfs = catalog.modules.reduce((n,m)=>n+m.workflows.length,0);
      $('#syncStatus').textContent = `${sourceLabel} · ${totalWfs} workflows`;
      const wfFooter = $('#workflowsCountFooter');
      if (wfFooter) wfFooter.textContent = `${sourceLabel} · ${totalWfs} total workflows`;
    } else {
      $('#syncStatus').textContent = 'Codebase scan in progress…';
    }
  } else if (!workflowOk) {
    $('#syncStatus').textContent = `Workflows unavailable: ${workflowResult.reason?.message || 'bridge error'}. Stop the old bridge and run npm start from hadrius-studio-beta.`;
  } else {
    $('#syncStatus').textContent = `Workflow plans loaded · Pylon unavailable: ${pylonResult.reason?.message || 'bridge error'}`;
  }
  renderModules();
  await loadDriftFlags();
  renderPylonArticles();
}

function normalizeTitle(value) { return slug(value).replace(/^(how-to|how-do-i)-/,''); }
function articleMatches(workflow, article) {
  const a = normalizeTitle(article.title), w = normalizeTitle(workflow.title);
  return a === w || a.includes(w) || w.includes(a);
}

const WORKFLOW_MODULE_ORDER = [
  'Testing program',
  'People oversight',
  'Branches',
  'Communications',
  'Marketing',
  'Account surveillance',
  'Other'
];

function getModuleArticles(moduleName) {
  if (!pylon?.modules) return [];
  const target = String(moduleName || '').trim().toLowerCase();
  for (const [k, v] of Object.entries(pylon.modules)) {
    if (k.toLowerCase() === target && Array.isArray(v.articles)) return v.articles;
  }
  return [];
}

function getModuleCollectionUrl(moduleName) {
  if (!pylon?.modules) return null;
  const target = String(moduleName || '').trim().toLowerCase();
  for (const [k, v] of Object.entries(pylon.modules)) {
    if (k.toLowerCase() === target && v.collectionUrl) return v.collectionUrl;
  }
  return null;
}

// Module icon PNGs exist for the app modules; anything else (Platform, Employee Training) uses Other's.
const MODULE_ICONS = new Set(['account-surveillance', 'branches', 'communications', 'marketing', 'other', 'people-oversight', 'testing-program']);
function moduleIconPath(moduleName) {
  const s = slug(moduleName || 'other');
  return `icons/modules/${MODULE_ICONS.has(s) ? s : 'other'}.png`;
}

const openPylonSections = new Set();
const openModuleBodies = new Set();
const openDoneSections = new Set();

// ---- To Record = the Academy curriculum sheet's lessons that don't have a video link yet ----
// Dashboard on top (remaining per module + overall % done), then the remaining lessons by module.
// A lesson that matches an existing workflow plan (same module, same title) reuses that plan, so
// View plan / Auto-record keep working for it; the rest can be recorded manually.
const ACADEMY_SHORT = { 'Testing Program': 'Testing', 'People Oversight': 'People', 'Communications': 'Comms', 'Marketing Review': 'Marketing', 'Account Surveillance': 'Surveillance', 'Employee Training': 'Employee' };
const ACADEMY_LEVEL_ORDER = ['getting started', 'beyond the basics', 'advanced functionality'];
function academyPlanFor(moduleName, title) {
  const group = (catalog.modules || []).find((g) => g.module.toLowerCase() === moduleName.toLowerCase());
  const key = normalizeTitle(title);
  return (group?.workflows || []).find((w) => normalizeTitle(w.title) === key) || null;
}
function renderAcademy() {
  const dash = $('#academyDash');
  const list = $('#modules');
  const q = $('#search').value.trim().toLowerCase();
  const scrollTarget = document.scrollingElement || document.documentElement || document.body;
  const prevScrollTop = scrollTarget ? scrollTarget.scrollTop : 0;
  $('#bulkActionsBar').hidden = true;
  list.innerHTML = '';
  if (!academy) {
    dash.hidden = true;
    $('#syncStatus').hidden = false;
    $('#syncStatus').textContent = `Couldn't load the Academy lesson sheet: ${academyError}. Use ⟳ below to retry.`;
    return;
  }
  const pct = academy.total ? Math.round((academy.done / academy.total) * 1000) / 10 : 0;
  const badge = $('#toRecordCount');
  if (badge) { badge.textContent = academy.remaining; badge.hidden = academy.remaining === 0; }
  const synced = new Date(academy.fetchedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  $('#syncStatus').textContent = '';
  $('#syncStatus').hidden = true;
  const footer = $('#workflowsCountFooter');
  if (footer) footer.textContent = `Academy lesson sheet · synced ${synced}`;

  const cards = academy.modules.map((m) => {
    const mp = m.total ? Math.round((m.done / m.total) * 100) : 0;
    const complete = m.remaining === 0;
    return `<button type="button" class="ad-card${complete ? ' complete' : ''}" data-mod="${esc(m.module.toLowerCase())}" title="${esc(`${m.tab}: ${m.done} of ${m.total} done`)}">
      <div class="ad-card-top"><img class="module-icon" src="${moduleIconPath(m.module)}" alt=""><span class="ad-card-name">${esc(ACADEMY_SHORT[m.tab] || m.tab)}</span></div>
      <div class="ad-card-num">${complete ? '<span class="ad-check">✓</span>' : m.remaining}<span class="ad-card-unit">${complete ? 'complete' : 'left'}</span></div>
      <div class="ad-mini"><span style="width:${mp}%"></span></div>
      <div class="ad-card-sub">${m.done}/${m.total} done</div>
    </button>`;
  }).join('');
  dash.innerHTML = `
    <div class="ad-hero">
      <div class="ad-hero-row">
        <div>
          <div class="ad-eyebrow">Hadrius Academy videos</div>
          <div class="ad-hero-num">${academy.remaining}<span> left to create</span></div>
        </div>
        <div class="ad-pct">${pct}%<span>done</span></div>
      </div>
      <div class="ad-bar"><span style="width:${pct}%"></span></div>
      <div class="ad-hero-foot"><span>${academy.done} of ${academy.total} lessons have a video</span><a href="${esc(academy.sheetUrl)}" target="_blank" rel="noopener">Open sheet ↗</a></div>
    </div>
    <div class="ad-grid">${cards}</div>`;
  dash.hidden = false;
  dash.querySelectorAll('.ad-card').forEach((c) => (c.onclick = () => {
    const sec = list.querySelector(`section.module[data-mod="${c.dataset.mod}"]`);
    if (!sec) return toast('Every lesson in this module has a video ✓');
    openModuleBodies.add(c.dataset.mod);
    renderAcademy();
    list.querySelector(`section.module[data-mod="${c.dataset.mod}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }));

  let shown = 0;
  for (const m of academy.modules) {
    const remaining = m.lessons.filter((l) => !l.link);
    if (!remaining.length) continue;
    const matching = remaining.filter((l) => !q || `${l.title} ${l.level}`.toLowerCase().includes(q));
    if (q && !matching.length) continue;
    const modKey = m.module.toLowerCase();
    const isOpen = q ? true : openModuleBodies.has(modKey);
    const section = document.createElement('section');
    section.className = 'module'; section.dataset.mod = modKey;
    section.innerHTML = `<div class="module-head"><span class="module-caret">${isOpen ? '▾' : '▸'}</span><img class="module-icon" src="${moduleIconPath(m.module)}" alt="" /><h2>${esc(m.tab)}</h2><span class="counts">${remaining.length} left</span></div><div class="module-body" ${isOpen ? '' : 'hidden'}></div>`;
    const body = section.querySelector('.module-body');
    matching.sort((a, b) => ACADEMY_LEVEL_ORDER.indexOf(a.level.toLowerCase()) - ACADEMY_LEVEL_ORDER.indexOf(b.level.toLowerCase()));
    for (const lesson of matching) {
      // A coverage workflow with the same title wins; otherwise the plan prepared for this lesson
      // (POST /academy-plans/prepare), which only offers Auto-record when fully verified.
      const plan = academyPlanFor(m.module, lesson.title) || (lesson.plan ? { ...lesson.plan, autoRecordBlocker: lesson.planBlocker ?? undefined } : null);
      const workflow = plan ? { ...plan, title: lesson.title } : { title: lesson.title, purpose: '', steps: [], sources: [] };
      const blocker = plan ? autoRecordBlocker(plan) : 'no plan';
      const item = document.createElement('div'); item.className = 'item lesson-item';
      item.innerHTML = `<div class="item-title">${esc(lesson.title)}</div>
        <div class="lesson-row"><div class="lesson-meta">${lesson.level ? `<span class="lesson-level">${esc(lesson.level)}</span>` : ''}${lesson.note ? `<span class="lesson-note">${esc(lesson.note)}</span>` : ''}</div>
        <div class="item-actions"><button class="primary-lite choose" title="Start recording this lesson (title and module are filled in)">● Record</button>${!blocker ? '<button class="ai-beta aiRecord" title="Beta: drives your browser to perform and record this lesson from its verified plan">⚡ Auto-record <span class="beta-chip">Beta</span></button>' : ''}${plan ? '<button class="secondary plan">View plan</button>' : ''}</div></div>`;
      item.querySelector('.choose').onclick = () => { recordLessonContext = { title: lesson.title, module: m.module }; chooseWorkflow(m.module, workflow); };
      item.querySelector('.aiRecord')?.addEventListener('click', () => startAiBrowserRecording(m.module, workflow));
      item.querySelector('.plan')?.addEventListener('click', () => openViewPlanModal(m.module, workflow));
      body.appendChild(item);
    }
    section.querySelector('.module-head').onclick = () => {
      body.hidden = !body.hidden;
      section.querySelector('.module-caret').textContent = body.hidden ? '▸' : '▾';
      if (body.hidden) openModuleBodies.delete(modKey); else openModuleBodies.add(modKey);
    };
    list.appendChild(section);
    shown++;
  }
  if (!shown) list.innerHTML = `<div class="item muted">${q ? 'No remaining lessons match your search.' : 'Every lesson has a video. 🎉'}</div>`;
  if (scrollTarget && prevScrollTop > 0) requestAnimationFrame(() => { scrollTarget.scrollTop = prevScrollTop; });
}

function renderModules() {
  if (academy || academyError) return renderAcademy();
  const q = $('#search').value.trim().toLowerCase();
  const scrollTarget = document.scrollingElement || document.documentElement || document.body;
  const prevScrollTop = scrollTarget ? scrollTarget.scrollTop : 0;

  $('#modules').innerHTML = '';

  const moduleMap = new Map();
  for (const group of catalog.modules || []) {
    moduleMap.set(group.module.toLowerCase(), group);
  }

  const orderedGroups = [];
  for (const modName of WORKFLOW_MODULE_ORDER) {
    const existing = moduleMap.get(modName.toLowerCase());
    if (existing) {
      orderedGroups.push(existing);
      moduleMap.delete(modName.toLowerCase());
    } else {
      orderedGroups.push({ module: modName, workflows: [] });
    }
  }
  const otherGroup = orderedGroups.pop();
  for (const remaining of moduleMap.values()) {
    orderedGroups.push(remaining);
  }
  orderedGroups.push(otherGroup);

  let totalOpportunities = 0;
  for (const group of orderedGroups) {
    const articles = getModuleArticles(group.module);
    const unlinked = (group.workflows || []).filter((w) => {
      const isAutoLinked = !w.noAutoMatch && articles.some((article) => articleMatches(w, article));
      const isManuallyLinked = manualLinks.has(w.title);
      const isDismissed = dismissedWorkflows.has(w.title);
      return !isAutoLinked && !isManuallyLinked && !isDismissed;
    });
    totalOpportunities += unlinked.length;
  }

  const toRecordTabBadge = $('#toRecordCount');
  if (toRecordTabBadge) {
    toRecordTabBadge.textContent = totalOpportunities;
    toRecordTabBadge.hidden = totalOpportunities === 0;
  }

  for (const group of orderedGroups) {
    const modKey = group.module.toLowerCase();
    const articles = getModuleArticles(group.module);

    // Only display recording opportunities that do NOT have a linked article and are not dismissed
    const unlinkedWorkflows = (group.workflows || []).filter((w) => {
      const isAutoLinked = !w.noAutoMatch && articles.some((article) => articleMatches(w, article));
      const isManuallyLinked = manualLinks.has(w.title);
      const isDismissed = dismissedWorkflows.has(w.title);
      return !isAutoLinked && !isManuallyLinked && !isDismissed;
    });

    const matchingWorkflows = unlinkedWorkflows.filter((w) => !q || `${w.title} ${w.purpose}`.toLowerCase().includes(q));
    const visibleArticles = articles.filter((a) => !q || a.title.toLowerCase().includes(q));
    if (q && !matchingWorkflows.length && !visibleArticles.length) continue;

    const isModuleOpen = q ? true : openModuleBodies.has(modKey);
    const iconSrc = moduleIconPath(group.module);
    const section = document.createElement('section'); section.className = 'module';
    section.innerHTML = `<div class="module-head"><span class="module-caret">${isModuleOpen ? '▾' : '▸'}</span><img class="module-icon" src="${iconSrc}" alt="" /><h2>${esc(group.module)}</h2><span class="counts">${unlinkedWorkflows.length} ${unlinkedWorkflows.length === 1 ? 'opportunity' : 'opportunities'}</span></div><div class="module-body" ${isModuleOpen ? '' : 'hidden'}></div>`;
    const body = section.querySelector('.module-body');

    if (!matchingWorkflows.length) {
      body.insertAdjacentHTML('beforeend', '<div class="item muted">All workflows in this module have linked articles ✓</div>');
    }

    for (const workflow of matchingWorkflows) {
      const item = document.createElement('div'); item.className = 'item';
      const blocker = autoRecordBlocker(workflow);
      const key = bulkKey(group.module, workflow.title);
      const aiBtn = blocker
        ? `<span class="auto-record-off" title="${esc(`Auto-record unavailable: ${blocker}. Record manually, or open View plan → Enhance so every step gets verified.`)}">⚡ Auto-record unavailable</span>`
        : `<button class="ai-beta aiRecord" title="Beta — drives your browser autonomously to perform and record this workflow. Every step of this plan was verified against the source, but results can still be inconsistent; review the result.">⚡ Auto-record <span class="beta-chip">Beta</span></button>`;
      item.innerHTML = `<div class="item-title-row"><input type="checkbox" class="bulk-check" ${bulkSelected.has(key) ? 'checked' : ''} title="Select for bulk actions" /><div class="item-title">${esc(workflow.title)}<span class="badge">Needs article</span></div></div><p>${esc(workflow.purpose)}</p><div class="item-actions">${aiBtn}<button class="secondary choose" title="Record this workflow manually">Record manually</button><button class="secondary plan">View plan</button><button class="icon-action check markLinked push-right" type="button" title="Mark as done" aria-label="Mark as done">✓</button><button class="icon-action dismissWf" type="button" title="Dismiss this opportunity" aria-label="Dismiss">✕</button></div>`;
      item.querySelector('.bulk-check').onchange = (e) => {
        if (e.target.checked) bulkSelected.add(key); else bulkSelected.delete(key);
        updateBulkActionsBar();
      };
      const aiEl = item.querySelector('.aiRecord'); if (aiEl) aiEl.onclick = () => startAiBrowserRecording(group.module, workflow);
      item.querySelector('.choose').onclick = () => chooseWorkflow(group.module, workflow);
      item.querySelector('.plan').onclick = () => openViewPlanModal(group.module, workflow);
      item.querySelector('.markLinked').onclick = () => markWorkflowLinked(workflow.title, group.module);
      item.querySelector('.dismissWf').onclick = () => dismissWorkflow(workflow.title, group.module);
      body.appendChild(item);
    }

    const manuallyLinkedInModule = (group.workflows || []).filter((w) => manualLinks.has(w.title) && !dismissedWorkflows.has(w.title));
    if (manuallyLinkedInModule.length > 0) {
      const isDoneOpen = q ? true : openDoneSections.has(modKey);
      const manualSec = document.createElement('div');
      manualSec.className = 'module-done-section';
      manualSec.innerHTML = `
        <div class="module-done-head">
          <span class="done-caret">${isDoneOpen ? '▾' : '▸'}</span>
          <span class="done-title">✓ Marked as Done (${manuallyLinkedInModule.length})</span>
          <button class="link-btn resetAllDoneBtn" type="button" title="Revert all marked as done in this module">Revert all</button>
        </div>
        <div class="module-done-body" ${isDoneOpen ? '' : 'hidden'}></div>
      `;

      const doneBody = manualSec.querySelector('.module-done-body');
      for (const w of manuallyLinkedInModule) {
        const dItem = document.createElement('div');
        dItem.className = 'item done-item';
        dItem.innerHTML = `
          <div class="item-title">${esc(w.title)}<span class="badge done-badge">✓ Marked as done</span></div>
          <p>${esc(w.purpose || '')}</p>
          <div class="item-actions">
            <button class="secondary revertBtn" title="Revert this workflow back to To Record">↩ Revert to To Record</button>
            <button class="secondary plan">View plan</button>
          </div>
        `;
        dItem.querySelector('.revertBtn').onclick = () => unmarkWorkflowLinked(w.title, group.module);
        dItem.querySelector('.plan').onclick = () => openViewPlanModal(group.module, w);
        doneBody.appendChild(dItem);
      }

      manualSec.querySelector('.module-done-head').onclick = (e) => {
        if (e.target.closest('button')) return;
        doneBody.hidden = !doneBody.hidden;
        const caret = manualSec.querySelector('.done-caret');
        if (caret) caret.textContent = doneBody.hidden ? '▸' : '▾';
        if (doneBody.hidden) openDoneSections.delete(modKey);
        else openDoneSections.add(modKey);
      };

      manualSec.querySelector('.resetAllDoneBtn').onclick = async (e) => {
        e.stopPropagation();
        if (!confirm(`Revert all ${manuallyLinkedInModule.length} workflows in ${group.module} back to To Record?`)) return;
        for (const w of manuallyLinkedInModule) {
          manualLinks.delete(w.title);
          api('/workflows/link', { method: 'POST', body: JSON.stringify({ title: w.title, module: group.module, unmark: true }) }).catch(() => {});
        }
        await chrome.storage.local.set({ manualLinks: [...manualLinks] });
        toast(`✓ Reverted ${manuallyLinkedInModule.length} workflows back to To Record`);
        renderModules();
      };

      body.appendChild(manualSec);
    }

    const moduleBody = section.querySelector('.module-body');
    section.querySelector('.module-head').onclick = () => {
      moduleBody.hidden = !moduleBody.hidden;
      const caret = section.querySelector('.module-caret');
      if (caret) caret.textContent = moduleBody.hidden ? '▸' : '▾';
      if (moduleBody.hidden) {
        openModuleBodies.delete(modKey);
      } else {
        openModuleBodies.add(modKey);
      }
    };
    $('#modules').appendChild(section);
  }

  // Drop selections that no longer point at a live "To Record" opportunity (e.g. it got
  // linked/dismissed elsewhere) so the bulk bar's count stays accurate.
  for (const k of [...bulkSelected]) {
    const resolved = findWorkflowByBulkKey(k);
    if (!resolved || manualLinks.has(resolved.workflow.title) || dismissedWorkflows.has(resolved.workflow.title)) {
      bulkSelected.delete(k);
    }
  }
  updateBulkActionsBar();

  if (scrollTarget && prevScrollTop > 0) {
    requestAnimationFrame(() => {
      scrollTarget.scrollTop = prevScrollTop;
    });
  }
}

const openPylonArticleModules = new Set();

function renderPylonArticles() {
  const q = ($('#pylonSearch')?.value || '').trim().toLowerCase();
  const listEl = $('#pylonModules');
  if (!listEl) return;

  const scrollTarget = document.scrollingElement || document.documentElement || document.body;
  const prevScrollTop = scrollTarget ? scrollTarget.scrollTop : 0;

  listEl.innerHTML = '';
  window.studioRenderRecent?.(q);   // the Studio page's Library only: Recent videos above the modules (studio-mode.js)

  const uniqueCollections = new Map();
  if (pylon?.modules) {
    for (const [k, v] of Object.entries(pylon.modules)) {
      uniqueCollections.set(k.toLowerCase(), { module: k, ...v });
    }
  }

  let totalArticles = 0;
  for (const v of uniqueCollections.values()) {
    if (Array.isArray(v?.articles)) totalArticles += v.articles.length;
  }

  const syncStatusEl = $('#pylonSyncStatus');
  if (syncStatusEl) {
    const collCount = uniqueCollections.size;
    syncStatusEl.textContent = `${totalArticles} recorded Pylon ${totalArticles === 1 ? 'article' : 'articles'} across ${collCount} module collections`;
  }

  const tabBadge = $('#pylonArticleCount');
  if (tabBadge) {
    tabBadge.textContent = totalArticles;
    tabBadge.hidden = totalArticles === 0;
  }

  const orderedGroups = [];
  for (const modName of WORKFLOW_MODULE_ORDER) {
    const existing = uniqueCollections.get(modName.toLowerCase());
    if (existing) {
      orderedGroups.push(existing);
      uniqueCollections.delete(modName.toLowerCase());
    } else {
      orderedGroups.push({ module: modName, articles: getModuleArticles(modName) });
    }
  }
  for (const remaining of uniqueCollections.values()) {
    orderedGroups.push(remaining);
  }

  // Studio page Library (Motion on): one list of videos. Each article is badged Classic or Motion, and a Motion
  // project with no Pylon article joins its module's group (or Other). window.studioLibraryMotion is set by
  // studio-mode.js in the Library embed only, so the side panel's Recorded tab is unchanged.
  const motionMap = window.studioLibraryMotion instanceof Map ? window.studioLibraryMotion : null;
  const extraByModule = new Map();
  if (motionMap) {
    const linked = new Set();
    for (const g of orderedGroups) for (const a of (g.articles || getModuleArticles(g.module))) if (a.linkedScript) linked.add(String(a.linkedScript).toLowerCase());
    for (const [key, it] of motionMap) {
      if (linked.has(key)) continue;
      const g = orderedGroups.find((x) => x.module.toLowerCase() === String(it.module || '').toLowerCase());
      const mod = g ? g.module : 'Other';
      if (!g && !orderedGroups.some((x) => x.module === 'Other')) orderedGroups.push({ module: 'Other', articles: [] });
      if (!extraByModule.has(mod)) extraByModule.set(mod, []);
      extraByModule.get(mod).push({ title: it.title || it.id, linkedScript: it.id, motionOnly: true });
    }
  }

  for (const group of orderedGroups) {
    const articles = [...(group.articles || getModuleArticles(group.module)), ...(extraByModule.get(group.module) || [])];
    const visibleArticles = articles.filter((a) => !q || a.title.toLowerCase().includes(q));
    if (q && !visibleArticles.length) continue;

    const iconSrc = moduleIconPath(group.module);
    const modKey = group.module.toLowerCase();
    const isModuleOpen = q ? true : openPylonArticleModules.has(modKey);

    const collectionUrl = getModuleCollectionUrl(group.module);
    const collectionLinkHtml = collectionUrl ? `<a href="${collectionUrl}" class="pylon-collection-link" target="_blank" rel="noopener noreferrer" style="margin-left: 8px;">↗ Collection</a>` : '';

    const section = document.createElement('section');
    section.className = 'module';
    section.innerHTML = `
      <div class="module-head">
        <span class="module-caret">${isModuleOpen ? '▾' : '▸'}</span>
        <img class="module-icon" src="${iconSrc}" alt="" />
        <h2>${esc(group.module)}</h2>
        <span class="counts">${visibleArticles.length} ${motionMap ? (visibleArticles.length === 1 ? 'video' : 'videos') : (visibleArticles.length === 1 ? 'article' : 'articles')}</span>
        ${collectionLinkHtml}
      </div>
      <div class="module-body" ${isModuleOpen ? '' : 'hidden'}></div>
    `;

    const moduleHead = section.querySelector('.module-head');
    const moduleBody = section.querySelector('.module-body');

    moduleHead.onclick = (e) => {
      if (e.target.closest('.pylon-collection-link')) return;
      moduleBody.hidden = !moduleBody.hidden;
      const caret = section.querySelector('.module-caret');
      if (caret) caret.textContent = moduleBody.hidden ? '▸' : '▾';
      if (moduleBody.hidden) {
        openPylonArticleModules.delete(modKey);
      } else {
        openPylonArticleModules.add(modKey);
      }
    };

    if (!visibleArticles.length) {
      moduleBody.innerHTML = `<div class="item muted">${motionMap ? 'No videos in this module yet.' : 'No articles in this collection yet.'}</div>`;
    } else {
      moduleBody.insertAdjacentHTML('beforeend', window.studioTimeHead?.() || '');   // Created / Updated (Studio Library only)
      for (const article of visibleArticles) {
        const item = document.createElement('div');
        item.className = 'pylon-article-item';
        const cleanTitle = formatHumanTitle(article.title);
        const statusClass = article.isPublished ? 'published' : 'draft';
        const statusLabel = article.isPublished ? 'Published' : 'Draft';
        const loadBtnHtml = article.linkedScript
          ? `<button type="button" class="pylon-load-script-btn" title="Load this walkthrough's script into the editor">📂 Load script</button>`
          : '';
        const editBtnHtml = article.linkedScript && window.studioEdit?.enabled
          ? `<button type="button" class="pylon-edit-btn" title="Open this video in the slide review to change it">✎ Edit</button>`
          : '';
        const driveId = driveIdFromUrl(article.driveVideoUrl);
        const driveLinkHtml = article.driveVideoUrl
          ? `<a href="#" class="drive-article-link" target="_blank" rel="noopener noreferrer" title="Open the video in Google Drive" ${driveId ? `data-drive-id="${esc(driveId)}"` : ''} data-ready-label="Drive" data-processing-label="Drive · processing…" data-ready-title="Open the video in Google Drive"><span class="link-icon-badge badge-google">G</span> <span class="drive-link-label">Drive</span></a>`
          : '';
        const isMotion = !!(motionMap && article.linkedScript && motionMap.has(String(article.linkedScript).toLowerCase()));
        const kindHtml = motionMap ? `<span class="badge video-kind ${isMotion ? 'motion' : 'classic'}" title="${isMotion ? 'A Motion project on this Mac' : 'Made with the classic engine'}">${isMotion ? 'Motion' : 'Classic'}</span>` : '';
        item.innerHTML = article.motionOnly ? `
          <a href="#" class="pylon-article-title" title="Open in the Editor">${esc(cleanTitle)}</a>
          ${kindHtml}
          <span class="badge draft" title="This video has no Pylon article yet">No article</span>
          ${editBtnHtml}
          ${window.studioTimeCols?.(article, isMotion) || ''}
        ` : `
          <a href="#" class="pylon-article-title"><img class="pylon-article-badge" src="icons/status/pylon-connected.svg" alt="Pylon">${esc(cleanTitle)}</a>
          ${kindHtml}
          <span class="badge ${statusClass}">${statusLabel}</span>
          ${driftBadgeHtml(article.linkedScript)}
          ${driveLinkHtml}
          ${loadBtnHtml}${editBtnHtml}
          ${window.studioTimeCols?.(article, isMotion) || ''}
        `;
        item.querySelector('.pylon-article-title').onclick = (e) => {
          e.preventDefault();
          if (article.motionOnly) window.studioEdit?.open(article.linkedScript, cleanTitle);
          else chrome.tabs.create({ url: article.url });
        };
        const driveLink = item.querySelector('.drive-article-link');
        if (driveLink) driveLink.onclick = (e) => { e.preventDefault(); chrome.tabs.create({ url: article.driveVideoUrl }); };
        const loadBtn = item.querySelector('.pylon-load-script-btn');
        if (loadBtn) loadBtn.onclick = (e) => { e.preventDefault(); openScript(article.linkedScript); };
        const editBtn = item.querySelector('.pylon-edit-btn');
        if (editBtn) editBtn.onclick = (e) => { e.preventDefault(); window.studioEdit.open(article.linkedScript, cleanTitle); };
        moduleBody.appendChild(item);
      }
    }

    listEl.appendChild(section);
  }
  if (motionMap && syncStatusEl) {
    const total = totalArticles + [...extraByModule.values()].reduce((n, a) => n + a.length, 0);
    const motion = [...listEl.querySelectorAll('.video-kind.motion')].length;
    syncStatusEl.textContent = pylonError && !totalArticles
      ? `${total} ${total === 1 ? 'video' : 'videos'}: ${motion} Motion. Classic videos did not load from Pylon (${pylonError}). Press Refresh to try again.`
      : `${total} ${total === 1 ? 'video' : 'videos'}: ${motion} Motion, ${total - motion} Classic`;
  }

  refreshDriveProcessing();

  if (scrollTarget && prevScrollTop > 0 && !$('#pylonArticlesView').hidden) {
    requestAnimationFrame(() => {
      scrollTarget.scrollTop = prevScrollTop;
    });
  }
}

// ---- "Drive is still processing" indicators ----
// Drive transcodes every uploaded (or replaced) video before its link will play; until then the link
// opens to "It's taking longer than expected to process this video", which reads like a broken
// upload. Every Drive link carries data-drive-id; this asks the bridge which are still processing,
// relabels those, and re-checks every 20s until they're all playable. Playable answers are kept, so
// only pending videos are ever re-asked.
const driveStatus = {}; // fileId -> true (playable) | false (processing) | null (couldn't check)
let drivePollTimer = null;
function driveIdFromUrl(url) {
  return String(url || '').match(/\/file\/d\/([\w-]+)/)?.[1] || null;
}
function paintDriveLinks() {
  document.querySelectorAll('[data-drive-id]').forEach((el) => {
    const pending = driveStatus[el.dataset.driveId] === false;
    el.classList.toggle('drive-processing', pending);
    const label = el.querySelector('.drive-link-label');
    if (label) label.textContent = pending ? el.dataset.processingLabel : el.dataset.readyLabel;
    el.title = pending
      ? 'Google Drive is still processing this video. Until it finishes (usually a few minutes, sometimes 20+), the link shows "taking longer than expected to process". This updates by itself.'
      : (el.dataset.readyTitle || '');
  });
}
// ---- PR drift flags: merged frontend PRs that removed a label or route a recording depends on ----
// Shared for everyone (one library record the bridge's PR watcher writes); anyone can dismiss one.
let driftFlags = {};
async function loadDriftFlags() {
  try { driftFlags = (await api('/drift')).scripts || {}; } catch (_) { /* keep the last copy */ }
}
function driftBadgeHtml(scriptName) {
  const entry = scriptName && driftFlags[scriptName];
  if (!entry?.flags?.length) return '';
  const n = entry.flags.length;
  return `<button type="button" class="drift-badge" data-drift-script="${esc(scriptName)}" title="${n} merged PR${n === 1 ? '' : 's'} changed something this video shows — click for details">⚠ May be outdated</button>`;
}
function driftDetailsHtml(scriptName) {
  const entry = driftFlags[scriptName];
  const flags = entry.flags.map((f) => `
    <div class="drift-flag">
      <div><a href="#" data-open-url="${esc(f.prUrl)}">PR #${f.pr}</a> ${esc(f.prTitle)}${f.author ? ` <span class="muted">· ${esc(f.author)}</span>` : ''}</div>
      <ul>${f.items.map((it) => `<li>Step ${it.step}: ${it.kind === 'route' ? 'page' : ''} “${esc(it.value)}” no longer exists in the app <span class="muted">(${esc(it.file.split('/').pop())})</span></li>`).join('')}</ul>
      <button type="button" class="drift-dismiss" data-drift-script="${esc(scriptName)}" data-drift-pr="${f.pr}">Dismiss</button>
    </div>`).join('');
  const job = repairJobs[scriptName];
  const busy = job && (job.state === 'queued' || job.state === 'running');
  const status = job ? `<p class="drift-repair-status${job.state === 'failed' ? ' failed' : ''}">${esc(
    job.state === 'failed' ? `AI re-record failed: ${job.error || 'unknown error'}` : (job.log?.[job.log.length - 1] || 'Starting…'))}</p>` : '';
  return `<div class="drift-details">${flags}
    <div class="drift-actions">
      <button type="button" class="drift-repair" data-drift-script="${esc(scriptName)}" ${busy ? 'disabled' : ''}>${busy ? 'Re-recording…' : '🤖 Re-record with AI'}</button>
      <span class="muted">Redoes the workflow in Hadrius Academy (prod) against today's UI, keeps narration on unchanged steps, and saves over this script. Review, then Render.</span>
    </div>${status}</div>`;
}

// AI re-record jobs by script name, polled while any is in flight.
const repairJobs = {};
let repairPollTimer = null;
function repaintDriftDetails(scriptName) {
  for (const box of document.querySelectorAll('.drift-details')) {
    const host = box.closest('.pylon-article-item, .saved-script-card');
    const badge = host?.querySelector(`.drift-badge[data-drift-script="${CSS.escape(scriptName)}"]`);
    if (badge && driftFlags[scriptName]) box.outerHTML = driftDetailsHtml(scriptName);
  }
}
// What a finished AI re-record did, in plain words — opened straight into the editor with its new plan.
async function showRepairSummary(r) {
  const title = r.title || formatHumanTitle(r.scriptName);
  const prs = (r.prs || []).map((p) => `<a href="#" data-open-url="${esc(p.url)}">PR #${p.pr}</a>`).join(', ');
  const changed = r.newSteps?.length
    ? `Steps ${r.newSteps.join(', ')} are new or changed and got freshly written narration — read those first.`
    : 'Every step lined up with the old recording, so all narration was kept.';
  $('#repairSummaryBody').innerHTML = `
    <p><strong>${esc(title)}</strong> was re-recorded by AI in Hadrius Academy against today's UI${prs ? ` (fixing ${prs})` : ''}.</p>
    <ul>
      <li><strong>${r.steps ?? '?'} steps</strong> (was ${r.oldSteps ?? '?'}). Narration kept on ${r.kept ?? 0}; newly written on ${r.rewritten ?? 0}.</li>
      <li>${esc(changed)}</li>
      <li>The shared script was saved over the old one${r.screenshotsToDrive ? ', and its new screenshots were uploaded to Drive' : ''}. The “May be outdated” flag is cleared.</li>
      <li><strong>The video has not been rendered yet.</strong> ${r.hasDriveVideo ? 'Rendering updates the existing Drive video in place' : 'Rendering creates its first Drive video'}${r.hasPylonArticle ? ' and updates its existing Pylon article' : ' and a Pylon article'}.</li>
    </ul>
    <p class="muted">It's open in the editor now, with the plan it followed. Review it, then click Render.</p>`;
  $('#repairSummaryOk').onclick = () => { $('#repairSummaryModal').hidden = true; };
  // openScript asks before replacing unsaved steps already in the editor — the summary shows either way.
  const opened = await openScript(r.scriptName);
  if (!opened) $('#repairSummaryBody').lastElementChild.textContent = 'Load it from Load script to review it and its new plan, then click Render.';
  $('#repairSummaryModal').hidden = false;
}
async function pollRepairJobs() {
  clearTimeout(repairPollTimer);
  const busy = Object.entries(repairJobs).filter(([, j]) => j.state === 'queued' || j.state === 'running');
  for (const [name] of busy) {
    try {
      const r = await api(`/drift/repair?name=${encodeURIComponent(name)}`);
      if (r.job) repairJobs[name] = r.job;
    } catch (_) { /* bridge restarting — try again next poll */ }
    const j = repairJobs[name];
    if (j.state === 'done') {
      delete repairJobs[name];
      await loadDriftFlags();
      renderPylonArticles();
      if (!$('#loadScriptModal').hidden) closeLoadScriptModal();
      showRepairSummary(j.result || { scriptName: name });
    } else repaintDriftDetails(name);
  }
  if (Object.values(repairJobs).some((j) => j.state === 'queued' || j.state === 'running')) repairPollTimer = setTimeout(pollRepairJobs, 4000);
}
// One delegated handler for every badge, wherever it's rendered.
document.addEventListener('click', async (e) => {
  const link = e.target.closest('[data-open-url]');
  if (link && link.closest('.drift-details, #repairSummaryModal')) { e.preventDefault(); chrome.tabs.create({ url: link.dataset.openUrl }); return; }
  const badge = e.target.closest('.drift-badge');
  if (badge) {
    e.preventDefault(); e.stopPropagation();
    const host = badge.closest('.pylon-article-item, .saved-script-card');
    const open = host?.querySelector('.drift-details');
    if (open) open.remove();
    else if (host) host.insertAdjacentHTML('beforeend', driftDetailsHtml(badge.dataset.driftScript));
    return;
  }
  const repair = e.target.closest('.drift-repair');
  if (repair) {
    e.preventDefault(); e.stopPropagation();
    const name = repair.dataset.driftScript;
    if (!confirm(`Re-record "${formatHumanTitle(name)}" with AI?\n\nThe AI recorder will redo this workflow in the Hadrius Academy company in prod (creating real records there), then save the result over the shared script. The published video only changes when you Render it.`)) return;
    repair.disabled = true; repair.textContent = 'Starting…';
    try {
      const r = await api('/drift/repair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) });
      repairJobs[name] = r.job || { state: 'queued', log: [] };
      repaintDriftDetails(name);
      pollRepairJobs();
    } catch (err) { repair.disabled = false; repair.textContent = '🤖 Re-record with AI'; alert(`Couldn't start the AI re-record: ${err.message}`); }
    return;
  }
  const dismiss = e.target.closest('.drift-dismiss');
  if (dismiss) {
    e.preventDefault(); e.stopPropagation();
    dismiss.disabled = true; dismiss.textContent = 'Dismissing…';
    try {
      await api('/drift/dismiss', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: dismiss.dataset.driftScript, pr: Number(dismiss.dataset.driftPr) }) });
      await loadDriftFlags();
      renderPylonArticles();
      if (!$('#loadScriptModal').hidden) renderLoadScriptList();
    } catch (err) { dismiss.disabled = false; dismiss.textContent = 'Dismiss'; alert(`Couldn't dismiss: ${err.message}`); }
  }
});

async function refreshDriveProcessing() {
  clearTimeout(drivePollTimer);
  drivePollTimer = null;
  const ids = [...new Set([...document.querySelectorAll('[data-drive-id]')].map((el) => el.dataset.driveId))]
    .filter((id) => driveStatus[id] !== true);
  if (ids.length) {
    try {
      const r = await api(`/drive/status?ids=${encodeURIComponent(ids.join(','))}`);
      Object.assign(driveStatus, r.status || {});
    } catch (_) { /* bridge unreachable — leave labels as they were, retry on the next poll */ }
  }
  paintDriveLinks();
  // Keep polling while something is still processing, or the bridge didn't answer (undefined). A
  // null means Drive can't be checked at all here (e.g. no Drive credentials) — polling won't fix that.
  if (ids.some((id) => driveStatus[id] === false || driveStatus[id] === undefined)) {
    drivePollTimer = setTimeout(refreshDriveProcessing, 20000);
  }
}

function resolveSteps(module, workflow) {
  const steps = [...(workflow.steps || [])];
  if (!steps.length) return steps;
  const first = steps[0] || '';
  const hasNav = /^(navigate to|open|go to)\s+/i.test(first) && (first.includes('>') || first.toLowerCase().includes(module.toLowerCase()));
  if (!hasNav && workflow.startRoute) {
    const tab = workflow.startRoute.split('/').filter(Boolean).pop()?.replace(/[-_]/g, ' ') || 'Overview';
    const tabLabel = tab.charAt(0).toUpperCase() + tab.slice(1);
    steps.unshift(`Navigate to ${module} > ${tabLabel}`);
  }
  return steps;
}

function formatPlanStep(text) {
  if (!text) return '';
  let s = String(text).replace(/&quot;/g, '"');
  s = s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  s = s.replace(/&gt;/g, "<span class='plan-nav-arrow'>›</span>");
  s = s.replace(/"([^"]+)"/g, "<strong class='plan-quoted-action'>\"$1\"</strong>");
  return s;
}

function renderPlanCard(module, workflow, steps) {
  const iconSrc = moduleIconPath(module);
  const el = $('#selectedWorkflow');
  el.className = 'selected plan-card';
  el.hidden = false;
  el.innerHTML = `
    <div class="plan-card-header">
      <div class="plan-card-tag">
        <img class="module-icon small" src="${iconSrc}" alt="" />
        <span class="plan-module-name">${esc(module)}</span>
        <span class="plan-pill">Workflow Plan</span>
      </div>
      <div style="display:flex;align-items:center;gap:6px;">
        <button id="editPlanBtn" class="link-btn" type="button" title="Add, reorder, edit, or AI-ground steps — changes save for everyone">✏️ Edit plan</button>
        <button id="closePlanBtn" class="plan-close-btn" type="button" title="Dismiss plan">✕</button>
      </div>
    </div>
    <h2 class="plan-card-title">${esc(workflow.title)}</h2>
    <p class="plan-card-subtitle">Follow this step-by-step plan while recording in Hadrius:</p>
    <ul class="plan-steps-list">
      ${(steps || []).map((s, i) => `
        <li class="plan-step-item" data-step-idx="${i}">
          <span class="plan-step-check"></span>
          <span class="plan-step-num">${i + 1}.</span>
          <span class="plan-step-desc">${formatPlanStep(s)}</span>
        </li>
      `).join('')}
    </ul>
  `;

  el.querySelector('#closePlanBtn').onclick = () => {
    el.hidden = true;
  };

  el.querySelector('#editPlanBtn').onclick = () => {
    openViewPlanModal(module, { ...workflow, steps });
  };

  // Follow-along: highlight the step you're on and advance it as matching actions are captured.
  // Re-rendering the same plan (e.g. the panel reloading mid-recording) keeps the progress.
  const key = `${workflow.title}|${(steps || []).length}`;
  if (planFollow.key !== key) planFollow = { key, steps: steps || [], current: 0, seen: state.steps?.length || 0 };
  el.querySelectorAll('.plan-step-item').forEach((item) => {
    item.onclick = () => {
      const idx = Number(item.dataset.stepIdx);
      // Clicking an open step marks it (and everything before it) done; clicking a done step reopens it.
      planFollow.current = idx < planFollow.current ? idx : idx + 1;
      paintPlanFollow();
    };
  });
  paintPlanFollow();
}

var planFollow = { key: null, steps: [], current: 0, seen: 0 };
function paintPlanFollow() {
  const items = document.querySelectorAll('#selectedWorkflow .plan-step-item');
  items.forEach((item, idx) => {
    item.classList.toggle('done', idx < planFollow.current);
    item.classList.toggle('ai-active', idx === planFollow.current);
  });
  items[planFollow.current]?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}
// Does a captured action carry out this plan step? Clicks/typing match a quoted label in the step
// ("View", "Edit vendor profile"); navigation matches the route or tab the step names.
function capturedMatchesPlanStep(cap, stepText) {
  const text = String(typeof stepText === 'string' ? stepText : stepText?.text || '').toLowerCase();
  const quoted = [...text.matchAll(/"([^"]{2,80})"/g)].map((m) => m[1].trim()).filter(Boolean);
  if (cap.action === 'navigate') {
    let path = '';
    try { path = new URL(cap.url).pathname.toLowerCase(); } catch (_) { path = String(cap.route || '').toLowerCase(); }
    const segs = path.split('/').filter(Boolean);
    return /^(navigate|open|go to)\b/.test(text) && (text.includes(path) || segs.some((sg) => sg.length > 2 && text.includes(sg.replace(/[-_]/g, ' '))) || segs.some((sg) => sg.length > 2 && text.includes(sg)));
  }
  const t = cap.target || {};
  const names = [t.name, t.text, t.label, t.placeholder].map((v) => String(v || '').trim().toLowerCase()).filter((v) => v.length >= 2);
  return quoted.some((q) => names.some((n) => n === q || (q.length >= 3 && n.includes(q)) || (n.length >= 3 && q.includes(n))));
}
function advancePlanFollow() {
  const caps = state.steps || [];
  if (caps.length < planFollow.seen) planFollow.seen = 0; // a new recording started
  if (!planFollow.steps.length || $('#selectedWorkflow')?.hidden) { planFollow.seen = caps.length; return; }
  const fresh = caps.slice(planFollow.seen);
  planFollow.seen = caps.length;
  let moved = false;
  for (const cap of fresh) {
    // Look a couple of steps ahead: "Wait for…" steps have no action of their own and get skipped.
    for (let j = planFollow.current; j < Math.min(planFollow.current + 3, planFollow.steps.length); j++) {
      if (capturedMatchesPlanStep(cap, planFollow.steps[j])) { planFollow.current = j + 1; moved = true; break; }
    }
  }
  if (moved) paintPlanFollow();
}

async function chooseWorkflow(module, workflow, start=true) {
  const steps = resolveSteps(module, workflow);
  selected = { module, ...workflow, steps };
  renderPlanCard(module, workflow, steps);
  $('#scriptName').value = workflow.title;
  await send({type:'PANEL_UPDATE_SCRIPT',patch:{name:workflow.title,module,workflowPlan:steps,sourceFiles:workflow.sources || []}});
  switchView('recording');
  if (start) await startRecording();
}

let activeViewPlanModal = null; // { module, originalWorkflow, currentPlan, enhancedPlan }

function renderViewPlanContent(plan, isProposed = false) {
  if (!plan) return;
  const mod = plan.module || activeViewPlanModal?.module || 'Workflow';
  $('#viewPlanModalModule').textContent = mod;

  const route = plan.startRoute || plan.start_route || '';
  const routeEl = $('#viewPlanModalRoute');
  if (route) {
    routeEl.textContent = route;
    routeEl.hidden = false;
  } else {
    routeEl.hidden = true;
  }

  const badgeEl = $('#viewPlanStatusBadge');
  if (isProposed) {
    badgeEl.textContent = '✨ Proposed Enhancement';
    badgeEl.hidden = false;
  } else {
    badgeEl.hidden = true;
  }

  $('#viewPlanModalTitle').textContent = plan.title || activeViewPlanModal?.originalWorkflow?.title || '';
  $('#viewPlanModalSummary').textContent = plan.summary || plan.purpose || '';

  // Auto-record only for fully verified plans; otherwise say exactly why it's off.
  const aiRecordBtn = $('#viewPlanAiRecordBtn');
  const aiNote = $('#viewPlanAutoRecordNote');
  if (aiRecordBtn && aiNote) {
    const src = isProposed ? plan : (activeViewPlanModal?.originalWorkflow || plan);
    const blocker = autoRecordBlocker({ ...src, steps: plan.steps || src.steps, grounding: plan.grounding || src.grounding, provisionable: plan.provisionable || src.provisionable });
    aiRecordBtn.hidden = !!blocker || isProposed;
    aiNote.hidden = !blocker || isProposed;
    if (blocker) aiNote.textContent = `Auto-record unavailable — ${blocker}. Record manually or run Enhance plan.`;
  }

  // Plans are shared live across every install; say who last changed this one and when, so a
  // teammate's edit landing under you is visible rather than mysterious.
  const metaEl = $('#viewPlanUpdatedMeta');
  if (metaEl) {
    const at = plan.planUpdatedAt || activeViewPlanModal?.originalWorkflow?.planUpdatedAt;
    const by = plan.planUpdatedBy || activeViewPlanModal?.originalWorkflow?.planUpdatedBy;
    if (at && !isProposed) {
      const d = new Date(at);
      const ago = Math.max(0, Date.now() - d.getTime());
      const rel = ago < 60e3 ? 'just now' : ago < 3600e3 ? `${Math.round(ago / 60e3)} min ago` : ago < 86400e3 ? `${Math.round(ago / 3600e3)} h ago` : ago < 14 * 86400e3 ? `${Math.round(ago / 86400e3)} d ago` : d.toLocaleDateString();
      metaEl.textContent = `Plan updated ${rel}${by ? ` by ${by}` : ''} · shared with the whole team`;
      metaEl.hidden = false;
    } else {
      metaEl.hidden = true;
    }
  }

  const prereqSection = $('#viewPlanPrerequisitesSection');
  const prereqList = $('#viewPlanPrerequisitesList');
  const prereqBadge = $('#viewPlanPrereqBadge');
  const blockerNote = $('#viewPlanBlockerNote');
  const prerequisites = plan.prerequisites || activeViewPlanModal?.originalWorkflow?.prerequisites || [];
  const provisionable = plan.provisionable || activeViewPlanModal?.originalWorkflow?.provisionable || null;
  const blockerReason = plan.blockerReason || activeViewPlanModal?.originalWorkflow?.blockerReason || '';
  if (prerequisites.length > 0 || blockerReason) {
    prereqSection.hidden = false;
    prereqList.innerHTML = prerequisites.map((p) => `<li class="plan-prereq-item">${esc(p)}</li>`).join('') || '<li class="plan-prereq-item">No special setup needed.</li>';
    if (provisionable === 'structurally-blocked') {
      prereqBadge.textContent = 'Cannot be set up via UI';
      prereqBadge.className = 'badge blocked';
      prereqBadge.hidden = false;
    } else if (provisionable === 'self-serve-quick' || provisionable === 'needs-deliberate-setup') {
      prereqBadge.textContent = 'Needs setup first';
      prereqBadge.className = 'badge needs-setup';
      prereqBadge.hidden = false;
    } else if (provisionable) {
      prereqBadge.textContent = 'Usually ready';
      prereqBadge.className = 'badge ready';
      prereqBadge.hidden = false;
    } else {
      prereqBadge.hidden = true;
    }
    if (blockerReason) {
      blockerNote.textContent = `Why this can't be auto-set-up: ${blockerReason}`;
      blockerNote.hidden = false;
    } else {
      blockerNote.hidden = true;
    }
  } else {
    prereqSection.hidden = true;
  }

  const steps = Array.isArray(plan.steps) ? plan.steps : resolveSteps(mod, plan);
  $('#viewPlanStepsCount').textContent = `${steps.length} step${steps.length === 1 ? '' : 's'}`;

  const addStepRow = $('#viewPlanAddStepRow');
  const saveStatus = $('#viewPlanSaveStatus');
  if (isProposed) {
    // The proposed-enhancement preview is Accept/Refine/Discard, not something to hand-edit —
    // editing it would fork state between "what's on screen" and "what Accept actually replaces".
    if (addStepRow) addStepRow.hidden = true;
    if (saveStatus) saveStatus.hidden = true;
    const stepsList = $('#viewPlanModalStepsList');
    stepsList.classList.remove('editable');
    stepsList.innerHTML = steps.length
      ? steps.map((s, i) => `<li class="plan-step-item"><span class="plan-step-num">${i + 1}.</span><span class="plan-step-desc">${formatPlanStep(s)}</span></li>`).join('')
      : '<li class="plan-step-item muted">No steps defined yet.</li>';
  } else {
    if (addStepRow) addStepRow.hidden = false;
    if (activeViewPlanModal?.editor) renderEditableSteps(activeViewPlanModal.editor);
  }

  const sources = plan.sources || activeViewPlanModal?.originalWorkflow?.sources || [];
  const sourcesSection = $('#viewPlanSourcesSection');
  const sourcesList = $('#viewPlanSourcesList');
  if (sources.length > 0) {
    sourcesSection.hidden = false;
    sourcesList.textContent = sources.map(s => s.split('/').slice(-2).join('/')).join(', ');
  } else {
    sourcesSection.hidden = true;
  }
}

function openViewPlanModal(moduleName, workflow) {
  const steps = resolveSteps(moduleName, workflow);
  // stepMeta is a parallel array, one entry per step, tracking what "Ground & add" / "Edit with AI"
  // last verified about it — kept in lockstep with `steps` through every add/reorder/delete/edit, and
  // folded back into a plan.grounding object (the same shape assessGrounding() produces) on save, so
  // a fully hand-verified plan can still light up Auto-record instead of always needing a full Enhance.
  const groundingByStep = new Map((workflow.grounding?.steps || []).map((g) => [g.step - 1, g]));
  const stepMeta = steps.map((_, i) => {
    const g = groundingByStep.get(i);
    return g ? { verified: g.verified === true, file: g.file || null, quote: g.quote || null, reason: g.reason || null } : { verified: false, file: null, quote: null, reason: null };
  });

  const currentPlan = {
    title: workflow.title,
    module: moduleName,
    startRoute: workflow.startRoute || workflow.start_route,
    summary: workflow.purpose || workflow.summary || '',
    steps,
    sources: workflow.sources || [],
    prerequisites: workflow.prerequisites || [],
    provisionable: workflow.provisionable || null,
    blockerReason: workflow.blockerReason || '',
    grounding: workflow.grounding || null,
    autoRecordBlocker: workflow.autoRecordBlocker,
    planUpdatedAt: workflow.planUpdatedAt || null,
    planUpdatedBy: workflow.planUpdatedBy || null
  };

  activeViewPlanModal = {
    module: moduleName,
    originalWorkflow: workflow,
    currentPlan,
    stepMeta,
    enhancedPlan: null,
    editor: makePlanEditor({
      plan: currentPlan,
      stepMeta,
      listEl: $('#viewPlanModalStepsList'),
      countEl: $('#viewPlanStepsCount'),
      addFormEl: $('#viewPlanAddStepForm'),
      addInputEl: $('#viewPlanAddStepInput'),
      addGroundBtnEl: $('#viewPlanAddStepGroundBtn'),
      statusEl: $('#viewPlanSaveStatus'),
      persist: 'immediate',
      onSaved: (plan) => {
        activeViewPlanModal.originalWorkflow = { ...activeViewPlanModal.originalWorkflow, ...plan, autoRecordBlocker: autoRecordBlocker(plan) };
        renderViewPlanContent(plan, false);
      }
    })
  };

  renderViewPlanContent(activeViewPlanModal.currentPlan, false);

  $('#viewPlanAiPromptInput').value = '';
  $('#viewPlanClarifyInput').value = '';
  $('#viewPlanAiPromptBox').hidden = false;
  $('#viewPlanAiReviewBox').hidden = true;
  $('#viewPlanLoadingState').hidden = true;
  $('#viewPlanAddStepForm').hidden = true;
  $('#viewPlanAddStepInput').value = '';
  $('#viewPlanSaveStatus').hidden = true;
  $('#viewPlanModal').hidden = false;
}

function closeViewPlanModal() {
  if (activeViewPlanModal?.editor?.saveTimer) clearTimeout(activeViewPlanModal.editor.saveTimer);
  $('#viewPlanModal').hidden = true;
  activeViewPlanModal = null;
}

// ---- Plan editing: add/reorder/edit/delete steps, ground new ones, refine existing ones with AI.
// One shared editor drives both the View Plan modal (an already-shared plan — edits auto-save via
// /workflows/opportunity, persist:'immediate') and the AI Plan & Record review step (a proposal
// nobody has accepted yet — persist:null, edits just mutate the in-memory plan object in place;
// whichever of Accept & Record / Save for Later the user eventually clicks reads that same object).
function makePlanEditor({ plan, stepMeta, listEl, countEl = null, addFormEl = null, addInputEl = null, addGroundBtnEl = null, statusEl = null, persist = null, onSaved = null }) {
  return { plan, stepMeta, listEl, countEl, addFormEl, addInputEl, addGroundBtnEl, statusEl, persist, onSaved, saveTimer: null };
}

function renderEditableSteps(editor) {
  const steps = editor.plan.steps;
  const stepsList = editor.listEl;
  stepsList.classList.add('editable');
  const meta = editor.stepMeta;

  if (!steps.length) {
    stepsList.innerHTML = '<li class="plan-step-item muted">No steps yet — use "+ Add step" below.</li>';
    return;
  }

  stepsList.innerHTML = steps.map((s, i) => {
    const m = meta[i] || {};
    const verified = !!m.verified;
    const badgeTitle = verified
      ? `Verified against ${m.file || 'the codebase'}${m.quote ? `: "${m.quote}"` : ''}`
      : (m.reason || 'Not verified against the codebase — Auto-record may get stuck here.');
    return `
      <li class="plan-step-item" data-idx="${i}">
        <span class="plan-step-verify-badge ${verified ? 'verified' : 'unverified'}" title="${esc(badgeTitle)}">${verified ? '✓' : '?'}</span>
        <span class="plan-step-num">${i + 1}.</span>
        <span class="plan-step-desc" data-idx="${i}" tabindex="0" title="Click to edit">${formatPlanStep(s)}</span>
        <span class="plan-step-controls">
          <button type="button" class="plan-step-up" title="Move up" ${i === 0 ? 'disabled' : ''}>↑</button>
          <button type="button" class="plan-step-down" title="Move down" ${i === steps.length - 1 ? 'disabled' : ''}>↓</button>
          <button type="button" class="plan-step-ai" title="Edit with AI — refine or re-verify this step against the codebase">✨</button>
          <button type="button" class="plan-step-del" title="Delete step">🗑</button>
        </span>
        ${!verified && m.reason ? `<span class="plan-step-reason">${esc(m.reason)}</span>` : ''}
      </li>
    `;
  }).join('');

  stepsList.querySelectorAll('.plan-step-item').forEach((li) => {
    const idx = Number(li.dataset.idx);
    li.querySelector('.plan-step-up')?.addEventListener('click', () => moveStep(editor, idx, -1));
    li.querySelector('.plan-step-down')?.addEventListener('click', () => moveStep(editor, idx, 1));
    li.querySelector('.plan-step-del')?.addEventListener('click', () => deleteStepAt(editor, idx));
    li.querySelector('.plan-step-ai')?.addEventListener('click', () => refineStepAI(editor, idx));
    const desc = li.querySelector('.plan-step-desc');
    if (desc) desc.addEventListener('click', () => beginEditStep(editor, idx));
  });
}

function afterEdit(editor) {
  renderEditableSteps(editor);
  if (editor.countEl) editor.countEl.textContent = `${editor.plan.steps.length} step${editor.plan.steps.length === 1 ? '' : 's'}`;
  if (editor.persist === 'immediate') scheduleSavePlanEdits(editor);
}

function beginEditStep(editor, idx) {
  const li = editor.listEl.querySelector(`.plan-step-item[data-idx="${idx}"]`);
  const desc = li?.querySelector('.plan-step-desc');
  if (!desc || desc.querySelector('textarea')) return;
  const original = String(editor.plan.steps[idx] || '');
  desc.innerHTML = '';
  const ta = document.createElement('textarea');
  ta.value = original;
  desc.appendChild(ta);
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);

  const commit = () => {
    const next = ta.value.trim();
    if (next && next !== original) {
      editor.plan.steps[idx] = next;
      editor.stepMeta[idx] = { verified: false, file: null, quote: null, reason: 'Edited by hand — not re-verified. Use ✨ to check it against the codebase.' };
      afterEdit(editor);
    } else {
      renderEditableSteps(editor);
    }
  };
  ta.addEventListener('blur', commit);
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); ta.blur(); }
    if (e.key === 'Escape') { e.preventDefault(); renderEditableSteps(editor); }
  });
}

function moveStep(editor, idx, dir) {
  const { steps } = editor.plan;
  const j = idx + dir;
  if (j < 0 || j >= steps.length) return;
  [steps[idx], steps[j]] = [steps[j], steps[idx]];
  [editor.stepMeta[idx], editor.stepMeta[j]] = [editor.stepMeta[j], editor.stepMeta[idx]];
  afterEdit(editor);
}

function deleteStepAt(editor, idx) {
  const { steps } = editor.plan;
  if (!confirm(`Delete step ${idx + 1}?\n\n"${steps[idx]}"`)) return;
  steps.splice(idx, 1);
  editor.stepMeta.splice(idx, 1);
  afterEdit(editor);
}

async function refineStepAI(editor, idx) {
  const plan = editor.plan;
  const instruction = prompt(`How should step ${idx + 1} change?\n\nLeave blank to just re-verify it against the codebase as-is.`, '');
  if (instruction === null) return; // cancelled

  const li = editor.listEl.querySelector(`.plan-step-item[data-idx="${idx}"]`);
  const aiBtn = li?.querySelector('.plan-step-ai');
  if (aiBtn) { aiBtn.disabled = true; aiBtn.textContent = '⏳'; }
  try {
    const res = await api('/workflows/step/refine', {
      method: 'POST',
      body: JSON.stringify({ module: plan.module, workflow: plan, steps: plan.steps, stepIndex: idx, instruction: instruction || null })
    });
    if (!res?.ok) throw new Error(res?.error || 'Refine failed');
    plan.steps[idx] = res.instruction;
    editor.stepMeta[idx] = { verified: res.verified, file: res.file, quote: res.quote, reason: res.reason };
    afterEdit(editor);
  } catch (err) {
    alert(`Could not refine step ${idx + 1}: ${err.message}`);
    renderEditableSteps(editor);
  }
}

async function addStepGrounded(editor, rawIdea) {
  const plan = editor.plan;
  const btn = editor.addGroundBtnEl;
  btn.disabled = true;
  const original = btn.textContent;
  btn.textContent = '⏳ Grounding…';
  try {
    const res = await api('/workflows/step/ground', {
      method: 'POST',
      body: JSON.stringify({ module: plan.module, workflow: plan, steps: plan.steps, insertAt: plan.steps.length, rawIdea })
    });
    if (!res?.ok) throw new Error(res?.error || 'Grounding failed');
    plan.steps.push(res.instruction);
    editor.stepMeta.push({ verified: res.verified, file: res.file, quote: res.quote, reason: res.reason });
    finishAddStep(editor);
  } catch (err) {
    alert(`Could not ground that step: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = original;
  }
}

function addStepPlain(editor, text) {
  editor.plan.steps.push(text);
  editor.stepMeta.push({ verified: false, file: null, quote: null, reason: 'Added manually — not verified against the codebase.' });
  finishAddStep(editor);
}

function finishAddStep(editor) {
  afterEdit(editor);
  if (editor.addFormEl) editor.addFormEl.hidden = true;
  if (editor.addInputEl) editor.addInputEl.value = '';
}

function scheduleSavePlanEdits(editor) {
  if (editor.saveTimer) clearTimeout(editor.saveTimer);
  if (editor.statusEl) {
    editor.statusEl.hidden = false;
    editor.statusEl.className = 'plan-save-status saving';
    editor.statusEl.textContent = 'Saving…';
  }
  editor.saveTimer = setTimeout(() => persistPlanEdits(editor), 600);
}

// Same shape assessGrounding() produces server-side, built from what each step's own metadata
// already knows — a plan that's been fully hand-verified (every step individually grounded or
// re-checked) can light up Auto-record again without a full Enhance re-run.
function buildGroundingFromStepMeta(steps, meta) {
  const groundingSteps = steps.map((_, i) => ({ step: i + 1, file: meta[i]?.file || '', quote: meta[i]?.quote || '', verified: !!meta[i]?.verified, ...(meta[i]?.reason && !meta[i]?.verified ? { reason: meta[i].reason } : {}) }));
  const verifiedCount = groundingSteps.filter((s) => s.verified).length;
  const unverified = groundingSteps.filter((s) => !s.verified);
  return groundingSteps.length ? {
    confidence: unverified.length === 0 ? 'high' : (unverified.length <= 2 ? 'medium' : 'low'),
    steps: groundingSteps,
    unverified,
    verifiedSteps: verifiedCount,
    totalSteps: groundingSteps.length,
    checkedAt: new Date().toISOString()
  } : null;
}

async function persistPlanEdits(editor) {
  const plan = editor.plan;
  const statusEl = editor.statusEl;
  plan.grounding = buildGroundingFromStepMeta(plan.steps, editor.stepMeta);

  try {
    const res = await api('/workflows/opportunity', {
      method: 'POST',
      body: JSON.stringify({ module: plan.module, workflow: plan })
    });
    if (!res?.ok) throw new Error(res?.error || 'Save failed');
    if (statusEl) { statusEl.className = 'plan-save-status saved'; statusEl.textContent = '✓ Saved — shared with everyone'; }
    editor.onSaved?.(plan);
    refreshAll().catch(() => {});
  } catch (err) {
    if (statusEl) { statusEl.className = 'plan-save-status error'; statusEl.textContent = `⚠ Could not save: ${err.message}`; }
  }
}

async function enhancePlanInModal() {
  if (!activeViewPlanModal) return;
  const promptInput = $('#viewPlanAiPromptInput');
  const clarification = promptInput.value.trim();

  $('#viewPlanLoadingState').hidden = false;
  $('#viewPlanAiPromptBox').hidden = true;
  $('#viewPlanAiReviewBox').hidden = true;

  try {
    const res = await api('/workflows/enhance', {
      method: 'POST',
      body: JSON.stringify({
        module: activeViewPlanModal.module,
        workflow: activeViewPlanModal.currentPlan || activeViewPlanModal.originalWorkflow,
        clarification: clarification || null
      })
    });
    if (!res?.ok || !res.plan) throw new Error(res?.error || 'Enhance plan failed');

    activeViewPlanModal.enhancedPlan = res.plan;
    renderViewPlanContent(res.plan, true);

    $('#viewPlanLoadingState').hidden = true;
    $('#viewPlanAiReviewBox').hidden = false;
    $('#viewPlanClarifyInput').value = '';
  } catch (err) {
    alert(`Could not enhance plan: ${err.message}`);
    $('#viewPlanLoadingState').hidden = true;
    $('#viewPlanAiPromptBox').hidden = false;
  }
}

async function refinePlanInModal() {
  if (!activeViewPlanModal?.enhancedPlan) return;
  const clarifyInput = $('#viewPlanClarifyInput');
  const clarification = clarifyInput.value.trim();
  if (!clarification) {
    clarifyInput.focus();
    return alert('Please enter clarification or details on what to change.');
  }

  $('#viewPlanLoadingState').hidden = false;
  $('#viewPlanAiReviewBox').hidden = true;

  try {
    const res = await api('/workflows/enhance', {
      method: 'POST',
      body: JSON.stringify({
        module: activeViewPlanModal.module,
        workflow: activeViewPlanModal.enhancedPlan,
        clarification
      })
    });
    if (!res?.ok || !res.plan) throw new Error(res?.error || 'Refining plan failed');

    activeViewPlanModal.enhancedPlan = res.plan;
    renderViewPlanContent(res.plan, true);

    $('#viewPlanLoadingState').hidden = true;
    $('#viewPlanAiReviewBox').hidden = false;
    $('#viewPlanClarifyInput').value = '';
  } catch (err) {
    alert(`Could not refine plan: ${err.message}`);
    $('#viewPlanLoadingState').hidden = true;
    $('#viewPlanAiReviewBox').hidden = false;
  }
}

async function acceptEnhancedPlanInModal() {
  if (!activeViewPlanModal?.enhancedPlan) return;
  const { module: modName, originalWorkflow, enhancedPlan } = activeViewPlanModal;

  try {
    const res = await api('/workflows/opportunity', {
      method: 'POST',
      body: JSON.stringify({ module: modName, workflow: enhancedPlan })
    });
    if (!res?.ok) throw new Error(res?.error || 'Failed to update workflow plan');

    originalWorkflow.steps = enhancedPlan.steps;
    if (enhancedPlan.summary) originalWorkflow.purpose = enhancedPlan.summary;
    if (enhancedPlan.sources) originalWorkflow.sources = enhancedPlan.sources;

    if (selected && selected.title === originalWorkflow.title) {
      selected.steps = enhancedPlan.steps;
      renderPlanCard(modName, originalWorkflow, enhancedPlan.steps);
      send({
        type: 'PANEL_UPDATE_SCRIPT',
        patch: { workflowPlan: enhancedPlan.steps, sourceFiles: enhancedPlan.sources || [] }
      });
    }

    // Whole-plan replace, not an incremental edit — rebuild stepMeta from the freshly-saved plan's
    // own grounding record (Enhance already re-verified every step) and repoint the editor at it.
    const groundingByStep = new Map((enhancedPlan.grounding?.steps || []).map((g) => [g.step - 1, g]));
    const newStepMeta = (enhancedPlan.steps || []).map((_, i) => {
      const g = groundingByStep.get(i);
      return g ? { verified: g.verified === true, file: g.file || null, quote: g.quote || null, reason: g.reason || null } : { verified: false, file: null, quote: null, reason: null };
    });
    activeViewPlanModal.currentPlan = enhancedPlan;
    activeViewPlanModal.stepMeta = newStepMeta;
    activeViewPlanModal.enhancedPlan = null;
    if (activeViewPlanModal.editor) {
      activeViewPlanModal.editor.plan = enhancedPlan;
      activeViewPlanModal.editor.stepMeta = newStepMeta;
    }

    renderViewPlanContent(enhancedPlan, false);
    $('#viewPlanAiPromptInput').value = '';
    $('#viewPlanAiPromptBox').hidden = false;
    $('#viewPlanAiReviewBox').hidden = true;

    toast(`✓ Plan for "${originalWorkflow.title}" updated!`);
    renderModules();
  } catch (err) {
    alert(`Failed to save enhanced plan: ${err.message}`);
  }
}

function discardEnhancedPlanInModal() {
  if (!activeViewPlanModal) return;
  activeViewPlanModal.enhancedPlan = null;
  renderViewPlanContent(activeViewPlanModal.currentPlan, false);
  $('#viewPlanAiPromptBox').hidden = false;
  $('#viewPlanAiReviewBox').hidden = true;
  $('#viewPlanLoadingState').hidden = true;
  $('#viewPlanClarifyInput').value = '';
}

let activeAiRecordKey = null;
let activeAiPollInterval = null;

// Mirrors the bridge's rule (tools/ai-bridge.mjs autoRecordBlocker): the browser agent stalls on any
// step the planner couldn't pin to one exact control, so Auto-record is offered only for plans whose
// every step was verified against the source. The bridge re-checks and refuses regardless.
function autoRecordBlocker(w) {
  if (w?.autoRecordBlocker !== undefined && w.autoRecordBlocker !== null) return w.autoRecordBlocker || null;
  const steps = Array.isArray(w?.steps) ? w.steps : [];
  if (steps.length < 3) return 'the plan has fewer than 3 steps';
  if (w?.provisionable === 'structurally-blocked') return 'its prerequisites cannot be set up in this environment';
  const g = w?.grounding;
  if (!g) return 'the plan has not been verified against the codebase yet';
  if (g.confidence !== 'high') return `the plan is only ${g.confidence || 'partially'}-confidence`;
  if (Array.isArray(g.unverified) && g.unverified.length) return `${g.unverified.length} step(s) could not be pinned to an exact control`;
  return null;
}

async function startAiBrowserRecording(moduleName, workflow, opts = {}) {
  if (!workflow) return;
  const blocker = autoRecordBlocker(workflow);
  if (blocker) {
    if (opts.queued) {
      finishAutoRecordQueueItem({ recorded: false, title: workflow.title, recordError: blocker });
      return runNextInAutoRecordQueue();
    }
    return alert(`Auto-record is unavailable for this plan: ${blocker}.\n\nRecord it manually, or open View plan → Enhance plan so every step is verified first.`);
  }
  const title = workflow.title;
  const steps = resolveSteps(moduleName, workflow);
  const stepsCount = steps.length;
  if (!opts.queued) {
    const confirmed = confirm(`⚡ Launch AI Browser Automation for:\n"${title}" (${stepsCount} steps)?\n\nA visible browser window will open on your screen and execute the steps live with on-screen spotlight and takeover controls.`);
    if (!confirmed) return;
  }

  // Close modals
  closeViewPlanModal();
  closeRecordStartModal();

  // Load the plan into the Record tab and switch to it immediately
  selected = { module: moduleName, ...workflow, steps };
  renderPlanCard(moduleName, workflow, steps);
  $('#scriptName').value = title;
  switchView('recording');

  state.recording = true;
  updateRecordingButtons();
  const banner = $('#recordingBanner');
  if (banner) {
    banner.hidden = false;
    $('#recordingStepIndicator').textContent = `⚡ AI recording live: "${title}"…`;
  }

  toast(`Launching AI browser automation for "${title}"…`);
  try {
    const res = await api('/workflows/ai-record', {
      method: 'POST',
      body: JSON.stringify({ module: moduleName, workflow: { ...workflow, steps } })
    });
    if (!res?.ok) throw new Error(res?.error || 'Failed to start AI recording');

    activeAiRecordKey = res.key;
    pollAiRecordJob(res.key, title, steps, opts);
  } catch (err) {
    state.recording = false;
    activeAiRecordKey = null;
    if (activeAiPollInterval) { clearInterval(activeAiPollInterval); activeAiPollInterval = null; }
    updateRecordingButtons();
    if (opts.queued) {
      finishAutoRecordQueueItem({ recorded: false, title, recordError: err.message });
      return runNextInAutoRecordQueue();
    }
    alert(`Could not start AI recording: ${err.message}`);
  }
}

// ---- Bulk auto-record: runs each eligible selected plan one after another — record, then
// render MP4 + Pylon article — since both the AI browser driver and the renderer only support
// one live job at a time. ----
let autoRecordQueue = null; // { items: [{module, workflow}], idx, phase, succeeded: [], failed: [{title, error}], renderFailed: [{title, error}] }

function updateAutoRecordQueueBanner() {
  const banner = $('#autoRecordQueueBanner');
  if (!banner) return;
  if (!autoRecordQueue) { banner.hidden = true; return; }
  banner.hidden = false;
  const { items, idx, phase } = autoRecordQueue;
  const current = items[idx];
  const verb = phase === 'rendering' ? 'Rendering video & article for' : 'Recording';
  $('#autoRecordQueueText').textContent = current
    ? `${idx + 1}/${items.length} — ${verb} "${current.workflow.title}"…`
    : `${items.length}/${items.length} — finishing…`;
}

async function startBulkAutoRecord(items) {
  if (!items.length) return;
  const names = items.map((i) => `• ${i.workflow.title}`).join('\n');
  const confirmed = confirm(`⚡ Bulk auto-record ${items.length} plan${items.length === 1 ? '' : 's'}?\n\nEach will be recorded, then rendered to MP4 with a Pylon KB article, one after another:\n\n${names}\n\nA visible browser window runs each recording. You can cancel the remaining queue anytime from the banner at the top.`);
  if (!confirmed) return;
  autoRecordQueue = { items: items.slice(), idx: 0, phase: 'recording', succeeded: [], failed: [], renderFailed: [] };
  bulkSelected.clear();
  renderModules();
  updateAutoRecordQueueBanner();
  runNextInAutoRecordQueue();
}

function cancelAutoRecordQueue() {
  if (!autoRecordQueue) return;
  const { idx, items } = autoRecordQueue;
  toast(`Cancelled bulk auto-record after ${idx}/${items.length}`);
  autoRecordQueue = null;
  updateAutoRecordQueueBanner();
}

// Marks the current queue item fully done (recording, and render if attempted) and advances
// idx — the single place idx changes, so the banner always reflects the item actually in flight.
function finishAutoRecordQueueItem({ recorded, title, recordError, renderError }) {
  if (!autoRecordQueue) return;
  if (recorded) autoRecordQueue.succeeded.push(title);
  else autoRecordQueue.failed.push({ title, error: recordError });
  if (renderError) autoRecordQueue.renderFailed.push({ title, error: renderError });
  autoRecordQueue.idx += 1;
}

// After a queued recording finishes, render it to MP4 + Pylon article before moving on to the
// next item — reuses the same PANEL_RENDER/PANEL_RENDER_STATUS flow the single-item "Render +
// Article" button uses, just polled here instead of driving the visible status bar.
async function renderQueuedScriptThenContinue(scriptName, title) {
  if (!autoRecordQueue) return;
  autoRecordQueue.phase = 'rendering';
  updateAutoRecordQueueBanner();
  let renderError = null;
  try {
    if (!scriptName) throw new Error('no script was saved to render');
    const r = await send({ type: 'PANEL_LIBRARY_GET', name: scriptName });
    if (!r?.ok || !r.item?.script) throw new Error(r?.error || 'could not load the recorded script');
    const started = await send({ type: 'PANEL_RENDER', script: r.item.script, mode: 'both' });
    if (!started?.ok) throw new Error(started?.error || 'render failed to start');
    await waitForQueuedRender();
  } catch (err) {
    renderError = err.message;
    toast(`✕ Render failed for "${title}": ${err.message}`);
  }
  finishAutoRecordQueueItem({ recorded: true, title, renderError });
  setTimeout(runNextInAutoRecordQueue, 400);
}

function waitForQueuedRender() {
  return new Promise((resolve, reject) => {
    const poll = async () => {
      let st;
      try {
        st = await send({ type: 'PANEL_RENDER_STATUS' });
      } catch (e) {
        return reject(e);
      }
      if (!st?.ok) return reject(new Error(st?.error || 'render status unavailable'));
      if (st.running || (st.mode === 'both' && st.pylon?.status === 'pending')) {
        setTimeout(poll, 1500);
        return;
      }
      if (st.error) return reject(new Error(st.error));
      resolve(st);
    };
    poll();
  });
}

async function runNextInAutoRecordQueue() {
  if (!autoRecordQueue) return;
  const { items, idx, succeeded, failed, renderFailed } = autoRecordQueue;
  if (idx >= items.length) {
    const bits = [`${succeeded.length} recorded`];
    if (failed.length) bits.push(`${failed.length} recording failed (${failed.map((f) => f.title).join(', ')})`);
    if (renderFailed.length) bits.push(`${renderFailed.length} render/article failed (${renderFailed.map((f) => f.title).join(', ')})`);
    toast(`✓ Bulk auto-record finished — ${bits.join(', ')}`);
    autoRecordQueue = null;
    updateAutoRecordQueueBanner();
    await refreshAll().catch(() => {});
    return;
  }
  autoRecordQueue.phase = 'recording';
  updateAutoRecordQueueBanner();
  const { module, workflow } = items[idx];
  await startAiBrowserRecording(module, workflow, { queued: true });
}

function pollAiRecordJob(key, title, planSteps = [], opts = {}) {
  if (activeAiPollInterval) clearInterval(activeAiPollInterval);

  function updateSidepanelPlanProgress(currentStepIdx) {
    const items = document.querySelectorAll('#selectedWorkflow .plan-step-item');
    items.forEach((item, idx) => {
      if (idx < currentStepIdx) {
        item.classList.add('done');
        item.classList.remove('ai-active');
      } else if (idx === currentStepIdx) {
        item.classList.add('ai-active');
        item.classList.remove('done');
        item.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      } else {
        item.classList.remove('done', 'ai-active');
      }
    });
  }

  activeAiPollInterval = setInterval(async () => {
    try {
      const res = await api(`/workflows/ai-record?key=${encodeURIComponent(key)}`);
      if (!res?.ok || !res.job) return;
      const job = res.job;

      if (job.state === 'running') {
        const lastLog = job.log?.[job.log.length - 1] || 'Driving browser…';
        const cleanMsg = lastLog.replace(/^turn \d+:\s*/i, '');
        const banner = $('#recordingBanner');
        if (banner) {
          banner.hidden = false;
          $('#recordingStepIndicator').textContent = `⚡ ${cleanMsg}`;
        }

        let stepIdx = 0;
        const turnMatch = lastLog.match(/turn\s+(\d+)/i);
        if (turnMatch) {
          stepIdx = Math.min(Math.max(0, parseInt(turnMatch[1], 10) - 1), Math.max(0, planSteps.length - 1));
        }
        updateSidepanelPlanProgress(stepIdx);
      } else if (job.state === 'done') {
        if (activeAiPollInterval) { clearInterval(activeAiPollInterval); activeAiPollInterval = null; }
        activeAiRecordKey = null;
        state.recording = false;
        updateRecordingButtons();
        document.querySelectorAll('#selectedWorkflow .plan-step-item').forEach((item) => {
          item.classList.add('done');
          item.classList.remove('ai-active');
        });

        if (opts.queued) {
          toast(`✓ "${title}" recorded — rendering…`);
          renderQueuedScriptThenContinue(job.result?.scriptName, title);
          return;
        }

        const scriptName = job.result?.scriptName;
        if (scriptName) {
          try {
            const r = await send({ type: 'PANEL_LIBRARY_GET', name: scriptName });
            if (r?.ok && r.item?.script) {
              await send({ type: 'PANEL_LOAD_SCRIPT', script: r.item.script });
              await loadState();
              const humanTitle = r.item.script.title || formatHumanTitle(r.item.script.name) || title;
              $('#scriptName').value = humanTitle;
              switchView('recording');
            }
          } catch (loadErr) {
            console.warn('Could not auto-load script into sidebar:', loadErr);
          }
        }

        toast(`✓ AI recording complete for "${title}"!`);
        alert(`✓ AI browser recording complete for "${title}"!\n\nCaptured script has been loaded into the sidebar with drafted narration, ready to review and render.`);
        await refreshAll();
      } else if (job.state === 'failed') {
        if (activeAiPollInterval) { clearInterval(activeAiPollInterval); activeAiPollInterval = null; }
        activeAiRecordKey = null;
        state.recording = false;
        updateRecordingButtons();
        if (opts.queued) {
          finishAutoRecordQueueItem({ recorded: false, title, recordError: job.error });
          toast(`✕ "${title}" failed: ${job.error || 'unknown error'}`);
          setTimeout(runNextInAutoRecordQueue, 400);
          return;
        }
        alert(`AI recording stopped: ${job.error || 'unknown error'}`);
      }
    } catch (_) {}
  }, 1500);
}

let activeRecordAiPlan = null; // { userPrompt, plan, previousPlan }
// Set when recording starts from a To Record lesson: an accepted AI plan keeps the sheet's exact
// lesson title and module (the AI rewords titles, which breaks the sheet link write-back).
var recordLessonContext = null; // { title, module }

function openRecordStartModal() {
  activeRecordAiPlan = null;
  const currentTitle = $('#scriptName').value.trim();
  $('#recordAiPromptInput').value = recordLessonContext ? `${recordLessonContext.title} (${recordLessonContext.module})` : currentTitle;
  $('#recordPlanClarifyInput').value = '';

  const currentPlanBox = $('#recordModalCurrentPlanBox');
  if (selected?.steps && selected.steps.length > 0) {
    if (currentPlanBox) currentPlanBox.hidden = false;
    const planTitleEl = $('#recordModalCurrentPlanTitle');
    if (planTitleEl) planTitleEl.textContent = `${selected.title || 'Selected Workflow'} (${selected.steps.length} steps)`;
  } else {
    if (currentPlanBox) currentPlanBox.hidden = true;
  }

  showRecordModalView('choice');
  $('#recordStartModal').hidden = false;
  setTimeout(() => $('#recordAiPromptInput').focus(), 50);
}

function closeRecordStartModal() {
  $('#recordStartModal').hidden = true;
  activeRecordAiPlan = null;
  recordLessonContext = null;
}

function showRecordModalView(viewName) {
  $('#recordModalChoiceView').hidden = viewName !== 'choice';
  $('#recordModalLoadingView').hidden = viewName !== 'loading';
  $('#recordModalReviewView').hidden = viewName !== 'review';
}

async function generateRecordAiPlan(clarification = null) {
  const promptInput = $('#recordAiPromptInput');
  const userPrompt = activeRecordAiPlan?.userPrompt || promptInput.value.trim();

  if (!userPrompt) {
    promptInput.focus();
    return alert('Please describe what you want to achieve in the walkthrough.');
  }

  showRecordModalView('loading');

  const payload = {
    userPrompt,
    previousPlan: clarification ? activeRecordAiPlan?.plan : null,
    clarification: clarification || null
  };

  const res = await send({ type: 'PANEL_GENERATE_PLAN', payload });

  if (!res?.ok || !res.plan) {
    alert(res?.error || 'Could not generate walkthrough plan. Please try again.');
    if (activeRecordAiPlan?.plan) {
      showRecordModalView('review');
    } else {
      showRecordModalView('choice');
    }
    return;
  }

  const plan = res.plan;
  // AI-generated plans already carry a grounding.steps record (generatePlanFromIdea runs
  // assessGrounding() before returning) — hydrate stepMeta from it exactly like the View Plan
  // modal does, so a step the model already verified doesn't show as "unverified" just because
  // it arrived via this modal instead of that one.
  const groundingByStep = new Map((plan.grounding?.steps || []).map((g) => [g.step - 1, g]));
  const stepMeta = (plan.steps || []).map((_, i) => {
    const g = groundingByStep.get(i);
    return g ? { verified: g.verified === true, file: g.file || null, quote: g.quote || null, reason: g.reason || null } : { verified: false, file: null, quote: null, reason: null };
  });

  activeRecordAiPlan = {
    userPrompt,
    plan,
    previousPlan: activeRecordAiPlan?.plan || null,
    editor: makePlanEditor({
      plan,
      stepMeta,
      listEl: $('#recordPlanProposedStepsList'),
      countEl: null,
      addFormEl: $('#recordPlanAddStepForm'),
      addInputEl: $('#recordPlanAddStepInput'),
      addGroundBtnEl: $('#recordPlanAddStepGroundBtn'),
      statusEl: null,
      persist: null // not accepted yet — Accept & Record / Save for Later persist it, not every edit
    })
  };

  $('#recordPlanModuleTag').textContent = plan.module || 'Workflow';
  $('#recordPlanProposedTitle').textContent = plan.title || 'Proposed Walkthrough';
  $('#recordPlanProposedSummary').textContent = plan.summary || '';

  renderEditableSteps(activeRecordAiPlan.editor);
  $('#recordPlanAddStepForm').hidden = true;
  $('#recordPlanAddStepInput').value = '';

  $('#recordPlanClarifyInput').value = '';
  showRecordModalView('review');
}

function refineRecordAiPlan() {
  const clarification = $('#recordPlanClarifyInput').value.trim();
  if (!clarification) {
    $('#recordPlanClarifyInput').focus();
    return alert('Please enter clarification or details on what to change.');
  }
  generateRecordAiPlan(clarification);
}

async function acceptAndRecordPlan() {
  if (!activeRecordAiPlan?.plan) return;
  const plan = activeRecordAiPlan.plan;
  if (recordLessonContext) { plan.title = recordLessonContext.title; plan.module = recordLessonContext.module; }
  const mod = plan.module || 'Workflow';
  const steps = plan.steps || [];
  if (activeRecordAiPlan.editor) plan.grounding = buildGroundingFromStepMeta(steps, activeRecordAiPlan.editor.stepMeta);

  selected = { module: mod, ...plan, steps };
  renderPlanCard(mod, plan, steps);
  $('#scriptName').value = plan.title || '';

  await send({
    type: 'PANEL_UPDATE_SCRIPT',
    patch: {
      name: plan.title,
      module: mod,
      workflowPlan: steps,
      sourceFiles: plan.sources || []
    }
  });

  closeRecordStartModal();
  await startRecordingDirectly();
}

async function saveRecordPlanLater() {
  if (!activeRecordAiPlan?.plan) return;
  const plan = activeRecordAiPlan.plan;
  const mod = plan.module || 'Testing program';
  const title = plan.title;
  if (activeRecordAiPlan.editor) plan.grounding = buildGroundingFromStepMeta(plan.steps, activeRecordAiPlan.editor.stepMeta);

  try {
    const res = await api('/workflows/opportunity', {
      method: 'POST',
      body: JSON.stringify({ module: mod, workflow: plan })
    });
    if (!res?.ok) throw new Error(res?.error || 'Failed to save opportunity');

    dismissedWorkflows.delete(title);
    manualLinks.delete(title);
    await chrome.storage.local.set({
      dismissedWorkflows: [...dismissedWorkflows],
      manualLinks: [...manualLinks]
    });

    refreshAll().catch(() => {});
    closeRecordStartModal();
    toast(`✓ Saved "${title}" as an opportunity on Workflows tab.`);
  } catch (err) {
    alert(`Could not save opportunity: ${err.message}`);
  }
}

// Ad hoc recording: no plan, no modal — capture whatever the person does next in the active tab.
async function recordNow() {
  if (state.recording) return;
  // Studio v2 side panel (studio-mode.js): with no Clear button there, a new recording starts from an empty list.
  if (window.studioPanel?.minimal && !(await window.studioPanel.beforeRecord())) return;
  await startRecordingDirectly();
}

let isRenderingActive = false;
let isSavingScript = false;

function updateRenderButtons() {
  const hasSteps = (state.steps?.length || 0) > 0;
  const disableRender = !hasSteps || isRenderingActive || (uiLang() === 'es' && !esSummary().ready);
  $('#renderBtn').disabled = disableRender;
  document.querySelectorAll('#renderOptions .seg-btn, #driveToggle, #fxToggle, #langSelect').forEach((el) => (el.disabled = isRenderingActive));
  updateRenderOptions();
  $('#downloadBtn').disabled = !hasSteps;
  $('#saveScriptBtn').disabled = !hasSteps || isSavingScript;
  if ($('#clearBtn')) $('#clearBtn').disabled = !hasSteps && !($('#scriptName').value || '').trim();
  updateFloatingBarVisibility();
}

// Shown whenever there's something to control or watch — a recorded script to render/export,
// a render in progress, or a finished/failed render still waiting to be dismissed — so it stays
// usable while browsing other tabs instead of only appearing on the Record tab.
// The render bar's height changes (module row, replace notice, render status), so the views reserve
// exactly its current height at the bottom instead of a fixed guess that let it cover the last rows.
if (window.ResizeObserver && document.querySelector('#floatingRenderBar')) {
  new ResizeObserver(([entry]) => {
    document.body.style.setProperty('--floating-bar-h', `${Math.ceil(entry.target.getBoundingClientRect().height)}px`);
  }).observe(document.querySelector('#floatingRenderBar'));
}
// Studio v2 (review.js): while a Motion draft/review owns the Record tab, the classic preview and render bar stay away.
function motionOwned() { return document.body.classList.contains('motion-record-owned'); }
function updateFloatingBarVisibility() {
  const bar = $('#floatingRenderBar');
  if (!bar) return;
  if (motionOwned()) { bar.hidden = true; document.body.classList.remove('has-floating-bar'); return; }
  const hasSteps = (state.steps?.length || 0) > 0;
  const statusVisible = !$('#renderStatusRow').hidden;
  const show = hasSteps || isRenderingActive || statusVisible;
  bar.hidden = !show;
  document.body.classList.toggle('has-floating-bar', show);
  updateRenderBarSummary();
}

// Collapsible render bar: the header row folds away the options/buttons (render status stays
// visible) so the bar stops covering the lesson lists. The choice is remembered per user.
function setRenderBarCollapsed(collapsed) {
  const bar = $('#floatingRenderBar');
  const toggle = $('#renderBarToggle');
  if (!bar || !toggle) return;
  bar.classList.toggle('collapsed', collapsed);
  toggle.setAttribute('aria-expanded', String(!collapsed));
  toggle.title = collapsed ? 'Expand the render bar' : 'Collapse the render bar';
  updateRenderBarSummary();
}
function updateRenderBarSummary() {
  const el = $('#renderBarSummary');
  const bar = $('#floatingRenderBar');
  if (!el || !bar) return;
  if (!bar.classList.contains('collapsed')) { el.textContent = 'Render options'; return; }
  const out = document.querySelector('#renderOptions .seg-btn.active, #renderOptions .seg-btn[aria-checked="true"]')?.textContent?.trim();
  const sel = (id) => { const s = $(id); return s && s.selectedIndex >= 0 ? s.options[s.selectedIndex]?.textContent?.trim() : ''; };
  const fxOn = $('#fxToggle')?.checked && !$('#fxSwitchWrap')?.hidden;
  const spanish = typeof uiLang === 'function' && uiLang() === 'es';
  const parts = [spanish ? 'Spanish video' : out, !$('#modulePick')?.hidden && sel('#moduleSelect'), sel('#voiceSelect'), fxOn && 'Extra FX'].filter(Boolean);
  el.textContent = parts.length ? `Render · ${parts.join(' · ')}` : 'Render options';
}
$('#renderBarToggle')?.addEventListener('click', () => {
  const collapsed = !$('#floatingRenderBar').classList.contains('collapsed');
  setRenderBarCollapsed(collapsed);
  chrome.storage.local.set({ renderBarCollapsed: collapsed });
});
chrome.storage.local.get(['renderBarCollapsed'], (r) => setRenderBarCollapsed(!!r?.renderBarCollapsed));
// Keep the collapsed summary current when the output/module/voice pick changes.
$('#floatingRenderBar')?.addEventListener('change', () => updateRenderBarSummary());
$('#renderOptions')?.addEventListener('click', () => setTimeout(updateRenderBarSummary, 0));

function updateRecordingButtons() {
  const isRec = !!state.recording;
  $('#recordBtn').hidden = isRec;
  $('#stopBtn').hidden = !isRec;
  $('#cancelRecordBtn').hidden = !isRec;
  $('#clearBtn').hidden = isRec;
  $('#loadScriptBtn').hidden = isRec;
  updateRecordingBanner();
  updateRenderButtons();
}

function updateRecordingBanner() {
  const banner = $('#recordingBanner');
  if (!banner) return;
  if (state.recording) {
    banner.hidden = false;
    const count = state.steps?.length || 0;
    const lastStep = state.steps?.[count - 1];
    const route = lastStep?.route ? ` · ${lastStep.route}` : '';
    $('#recordingStepIndicator').textContent = `${count} ${count === 1 ? 'step' : 'steps'} captured${route}`;
    advancePlanFollow();
  } else {
    banner.hidden = true;
  }
}

async function cancelRecording() {
  if (activeAiPollInterval) {
    clearInterval(activeAiPollInterval);
    activeAiPollInterval = null;
  }
  const banner = $('#recordingBanner');
  if (banner) banner.hidden = true;

  if (activeAiRecordKey) {
    if (!confirm('Stop the active AI recording?')) return;
    const keyToStop = activeAiRecordKey;
    activeAiRecordKey = null;
    try {
      await api('/workflows/ai-record/stop', { method: 'POST', body: JSON.stringify({ key: keyToStop }) });
    } catch (_) {}
    state.recording = false;
    updateRecordingButtons();
    return;
  }

  try {
    await api('/workflows/ai-record/stop', { method: 'POST', body: JSON.stringify({}) });
  } catch (_) {}

  if (state.steps?.length && !confirm('Cancel this recording? Captured steps will be discarded.')) return;
  await send({ type: 'PANEL_STOP' });
  await send({ type: 'PANEL_CLEAR' });
  state.recording = false;
  $('#narrationStatus').hidden = true;
  $('#narrationStatus').textContent = '';
  updateRecordingButtons();
  await loadState();
}

async function loadState() {
  state = await send({type:'PANEL_GET_STATE'});
  const count = state.steps?.length || 0;
  if (count > 0) {
    $('#stepCount').textContent = count;
    $('#stepCount').hidden = false;
  } else {
    $('#stepCount').textContent = '';
    $('#stepCount').hidden = true;
  }
  updateRecordingButtons();
  if (!count) {
    $('#narrationStatus').hidden = true;
    $('#narrationStatus').textContent = '';
  }
  $('#scriptName').value = state.script?.name || '';
  renderSteps();
  loadVideoPreview().catch(() => {});
  refreshPublishLinks().catch(() => {});
  updateVideoPreviewStale();
}

async function detectEnvironment() {
  const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (activeTab?.url) {
    try {
      const u = new URL(activeTab.url);
      if (u.hostname.includes('staging.hadrius.com') || u.hostname === 'localhost') {
        const envInfo = { env: 'staging', origin: u.origin, companyId: u.searchParams.get('company_id') };
        await chrome.storage.local.set({ lastHadriusEnv: envInfo });
        return envInfo;
      }
      if (u.hostname.includes('app.hadrius.com')) {
        const envInfo = { env: 'prod', origin: u.origin, companyId: u.searchParams.get('company_id') };
        await chrome.storage.local.set({ lastHadriusEnv: envInfo });
        return envInfo;
      }
    } catch (_) {}
  }
  const tabs = await chrome.tabs.query({ currentWindow: true });
  for (const t of tabs) {
    if (t.url) {
      try {
        const u = new URL(t.url);
        if (u.hostname.includes('staging.hadrius.com') || u.hostname === 'localhost') {
          const envInfo = { env: 'staging', origin: u.origin, companyId: u.searchParams.get('company_id') };
          await chrome.storage.local.set({ lastHadriusEnv: envInfo });
          return envInfo;
        }
        if (u.hostname.includes('app.hadrius.com')) {
          const envInfo = { env: 'prod', origin: u.origin, companyId: u.searchParams.get('company_id') };
          await chrome.storage.local.set({ lastHadriusEnv: envInfo });
          return envInfo;
        }
      } catch (_) {}
    }
  }
  const { lastHadriusEnv } = await chrome.storage.local.get('lastHadriusEnv');
  return lastHadriusEnv || { env: 'staging', origin: 'https://staging.hadrius.com', companyId: null };
}

async function startRecording() {
  if (state.recording) return;
  openRecordStartModal();
}

async function startRecordingDirectly() {
  const [tab] = await chrome.tabs.query({active:true,currentWindow:true});
  if (!tab?.id || !/^https?:/.test(tab.url || '')) return alert('Open PROD or Staging in the active tab before recording.');

  const envInfo = await detectEnvironment();

  if (selected?.startRoute && tab.url) {
    try {
      const currentUrl = new URL(tab.url);
      const isHadrius = currentUrl.hostname.endsWith('hadrius.com') || currentUrl.hostname === 'localhost';
      const targetOrigin = isHadrius ? currentUrl.origin : envInfo.origin;
      const targetUrl = new URL(selected.startRoute, targetOrigin);

      const compId = currentUrl.searchParams.get('company_id') || envInfo.companyId;
      if (compId && !targetUrl.searchParams.has('company_id')) {
        targetUrl.searchParams.set('company_id', compId);
      }

      if (currentUrl.origin !== targetUrl.origin || currentUrl.pathname !== targetUrl.pathname) {
        await chrome.tabs.update(tab.id, { url: targetUrl.href });
        await new Promise((resolve) => {
          const onUpdated = (tid, info) => {
            if (tid === tab.id && info.status === 'complete') {
              chrome.tabs.onUpdated.removeListener(onUpdated);
              resolve();
            }
          };
          chrome.tabs.onUpdated.addListener(onUpdated);
          setTimeout(() => { chrome.tabs.onUpdated.removeListener(onUpdated); resolve(); }, 8000);
        });
        await new Promise((r) => setTimeout(r, 600));
      }
    } catch (err) {
      console.warn('Auto-navigation failed:', err);
    }
  }

  // Construct initial navigation step for fresh recording
  let initialNav = null;
  if (state.steps.length === 0) {
    try {
      const [refreshedTab] = await chrome.tabs.query({ active: true, currentWindow: true });
      const currentTabUrl = refreshedTab?.url || tab.url;
      let currentPath = '/';
      try { currentPath = new URL(currentTabUrl).pathname; } catch (_) {}

      let navText = '';
      if (selected?.steps?.length && /^(navigate to|open|go to)\s+/i.test(selected.steps[0])) {
        navText = selected.steps[0];
      } else if (selected?.module) {
        const tabName = currentPath.split('/').filter(Boolean).pop()?.replace(/[-_]/g, ' ') || 'Overview';
        navText = `We'll start in ${selected.module} > ${tabName.charAt(0).toUpperCase() + tabName.slice(1)}`;
      } else {
        const tabName = currentPath.split('/').filter(Boolean).pop()?.replace(/[-_]/g, ' ') || 'Overview';
        navText = `First, let's head over to ${tabName.charAt(0).toUpperCase() + tabName.slice(1)}`;
      }

      initialNav = {
        url: currentTabUrl,
        route: selected?.startRoute || currentPath,
        narration: navText,
        caption: navText
      };
    } catch (navErr) {
      console.warn('Could not build initialNav:', navErr);
    }
  }

  await send({type:'PANEL_UPDATE_SCRIPT',patch:{name:$('#scriptName').value.trim() || selected?.title || 'Untitled walkthrough',module:selected?.module || '',environmentName:envInfo.env}});
  const result = await send({type:'PANEL_START',tabId:tab.id,fresh:state.steps.length===0,initialNav});
  if (!result?.ok) return alert(result?.error || 'Could not start recording.');
  await loadState();
}

async function stopAndNarrate() {
  // This drives the extension's own manual recording (content.js in the current tab) — it has
  // no connection to an AI-driven recording, which runs in a separate Playwright-controlled
  // browser window. Clicking this while an AI job is active used to just silently no-op (nothing
  // was ever recorded here to stop), leaving the "RECORDING LIVE" banner up forever with no
  // feedback. The real control for that case is the "✓ Finish & Draft" button in that browser
  // window's own HUD (next to Take Over / Skip / Cancel) — it ends the AI run in place and drafts
  // narration from whatever was captured, the same way this button does for a manual recording.
  if (activeAiRecordKey) {
    alert('This is an AI-driven recording, running in its own browser window — this button can\'t reach it.\n\nTo finish it: click "⏸ Take Over" on the HUD in that window if you haven\'t already, then click "✓ Finish & Draft" to end the recording there and draft narration from what was captured.\n\nTo discard it instead, use "✕ Cancel recording" here.');
    return;
  }
  await send({type:'PANEL_STOP'});
  await loadState();
  if (!state.steps.length) return;
  // Studio v2 (KBS_STUDIO_V2=1, extension/draft.js): a settings card, then a Motion draft built by the bridge (narration
  // included, no classic preview render). The flag is awaited first so Stop never races into the classic path; an
  // unknown flag (bridge unreachable) is not "off". "Use the classic editor instead" falls through, unchanged.
  if (window.motionDraft) {
    const v2 = await window.motionDraft.ready();
    if (v2 === null) {
      $('#narrationStatus').hidden = false;
      $('#narrationStatus').textContent = 'The video builder could not be checked. Your recording is saved. Try again when the bridge is available.';
      return;
    }
    if (v2 && window.studioPanel?.minimal) return window.studioPanel.stopped();   // the Studio page's New video
    if (v2 && await window.motionDraft.offer()) return;
  }
  return classicNarrate();
}

// Today's Stop path: Claude drafts the narration, then a local preview render starts.
async function classicNarrate() {
  if (!state.steps.length) return;
  $('#narrationStatus').hidden = false;
  $('#narrationStatus').textContent = 'Drafting narration…';
  const payload = state.steps.map((s) => ({index:s.index,action:s.action,key:s.key,route:s.route,target:s.target ? {role:s.target.role,name:s.target.name,label:s.target.label,text:s.target.text,placeholder:s.target.placeholder}:null}));
  const result = await send({type:'PANEL_AI_NARRATE',steps:payload,scriptName:$('#scriptName').value.trim()});
  if (result?.ok && Array.isArray(result.lines)) {
    for (let i=0;i<state.steps.length;i++) if (result.lines[i]) await send({type:'PANEL_UPDATE_STEP',index:state.steps[i].index,patch:{narration:result.lines[i],caption:result.lines[i]}});
    $('#narrationStatus').textContent = 'Narration drafted with Claude. Review any line below before rendering.';
    await loadState();
    startPreviewRender().catch(() => {});
    return;
  } else $('#narrationStatus').textContent = `Narration could not be drafted: ${result?.error || 'unknown error'}. Your recording is saved.`;
  await loadState();
}

// ---- Automatic preview render: right after narration is drafted, render a local-only draft so the
// editor's video player is ready by the time you start reviewing steps. Mode 'preview' skips the
// shared-library save, Drive upload and Pylon article; the Render button still does those.
let previewRenderTimer = null;
async function startPreviewRender() {
  if (!state.steps.length || isRenderingActive || motionOwned()) return;
  const box = $('#videoPreview');
  const status = await send({ type: 'PANEL_RENDER_STATUS' });
  if (status?.running) return; // someone else's render owns the renderer; the user can render later
  const script = toScript();
  rememberScriptName(script.name);
  const res = await send({ type: 'PANEL_RENDER', script, mode: 'preview' });
  if (!res?.ok) return;
  watchPreviewRender();
}

// Poll the bridge until the preview render stops, then load the video into the editor. Also called
// on panel load when a preview for this script is still building, so reopening or reloading the
// panel mid-render doesn't leave the steps on screenshots once it finishes.
function watchPreviewRender() {
  const box = $('#videoPreview');
  if (box) {
    box.hidden = false;
    box.classList.add('building');
    $('#videoPreviewNow').textContent = 'Building a preview of your video…';
  }
  clearInterval(previewRenderTimer);
  previewRenderTimer = setInterval(async () => {
    const st = await send({ type: 'PANEL_RENDER_STATUS' });
    if (!st?.ok || st.running) return;
    clearInterval(previewRenderTimer);
    box?.classList.remove('building');
    if (st.error) {
      if (box && !videoPreview.timeline) box.hidden = true;
      $('#videoPreviewNow').textContent = '';
      return;
    }
    // Don't require st.mode === 'preview' here: by the time a long preview finishes, the bridge's
    // status may already be reset to idle (mode 'both'), and bailing then left the editor on
    // screenshots even though the video was ready. loadVideoPreview checks the bridge for the video.
    // Clear the "done" state so the main render controls don't show a stale "MP4 ready" for a preview.
    if (st.mode === 'preview') send({ type: 'PANEL_RENDER_CLEAR' }).catch(() => {});
    await loadVideoPreview(true);
  }, 2000);
}

function describe(step) {
  const t = step.target;
  if (step.action === 'navigate') {
    try { return new URL(step.value || step.url).pathname; } catch { return step.value || step.url || 'navigate'; }
  }
  if (step.action === 'press') return step.key || 'key press';
  const isDate = t?.datePicker || (t?.role === 'button' && t?.label && /\b(date|due|deadline)\b/i.test(t.label));
  const name = (isDate && t?.label) ? `${t.label} (date picker)` : (t?.label || t?.name || t?.placeholder || t?.text || t?.css || step.value || '');
  if (step.action === 'type') return `"${step.value || ''}" → ${t?.label || t?.placeholder || name || 'input'}`;
  return `${t?.role ? t.role + ' ' : ''}"${name || step.action}"${t?.inDialog ? ' (in dialog)' : ''}`;
}

let openStepIndex = null;

// One preview plays at a time; clicking the playing step's button again stops it.
let previewAudio = null, previewBtn = null;
function stopPreview() {
  if (previewAudio) { previewAudio.pause(); previewAudio = null; }
  if (previewBtn) { previewBtn.textContent = '▶ Preview voice'; previewBtn = null; }
}
async function previewNarration(btn, statusEl, text) {
  if (previewBtn === btn) return stopPreview();
  stopPreview();
  const line = String(text || '').trim();
  if (!line) { statusEl.textContent = 'Add narration first.'; return; }
  btn.disabled = true;
  btn.textContent = 'Generating…';
  statusEl.textContent = '';
  try {
    const r = await api('/preview/narration', { method: 'POST', body: JSON.stringify({ text: line, voice: currentVoice() }) });
    const audio = new Audio(r.url);
    previewAudio = audio; previewBtn = btn;
    btn.textContent = '■ Stop';
    const voice = { vs: 'VoiceStudio', el: 'ElevenLabs', mac: 'macOS', edge: 'edge-tts' }[r.provider] || r.provider;
    statusEl.textContent = `${voice}${r.cached ? ' · cached' : ''} · reused by the next render`;
    audio.onended = () => { if (previewAudio === audio) stopPreview(); };
    await audio.play();
  } catch (e) {
    stopPreview();
    btn.textContent = '▶ Preview voice';
    statusEl.textContent = `Couldn't preview: ${e.message}`;
  } finally {
    btn.disabled = false;
  }
}

// ---- Rendered-video preview: watch the last render while editing steps ----
// Steps map to video time by their screenshot (stepShot(step) ↔ slide.src), not by index, so
// reordering or deleting a step doesn't point the player at the wrong moment.
const videoPreview = { name: null, timeline: null, bySrc: {}, loadedFor: null, collapsed: false };

// The name field is often filled programmatically (plan/lesson title, AI narration), which fires no
// change event, so the background draft keeps name ''. After a panel reload the editor then has no
// name and can't find its rendered video. Persist the name whenever a preview is built or found.
function rememberScriptName(name) {
  const n = String(name || '').trim();
  if (!n || n === 'untitled' || state.script?.name === n) return;
  state.script = { ...(state.script || {}), name: n };
  send({ type: 'PANEL_UPDATE_SCRIPT', patch: { name: n } }).catch(() => {});
}

function currentVideoName() {
  const raw = (state.script?.name || $('#scriptName')?.value || '').trim();
  return raw || null;
}

async function loadVideoPreview(force = false) {
  const box = $('#videoPreview');
  if (!box) return;
  if (motionOwned()) return;
  const name = currentVideoName();
  if (!name || !state.steps.length) { box.hidden = true; videoPreview.timeline = null; videoPreview.bySrc = {}; return; }
  if (!force && videoPreview.loadedFor === name) return;
  videoPreview.loadedFor = name;
  try {
    // A preview of this script still building (panel reopened mid-render): wait for it instead of
    // showing whatever older video sits under this name.
    {
      const st = await send({ type: 'PANEL_RENDER_STATUS' });
      if (st?.running && st.mode === 'preview' && slug(st.name || '') === slug(name)) { watchPreviewRender(); return; }
    }
    const r = await api(`/video/${encodeURIComponent(name)}/timeline`);
    if (!r.ok || !r.video) {
      // Leave the box up while a preview render is still building it.
      if (!box.classList.contains('building')) box.hidden = true;
      videoPreview.timeline = null; videoPreview.bySrc = {}; renderSteps(); return;
    }
    videoPreview.name = name;
    videoPreview.timeline = r;
    videoPreview.bySrc = {};
    for (const s of r.steps) if (s.src) videoPreview.bySrc[s.src] = s;
    const player = $('#videoPreviewPlayer');
    const src = `${BRIDGE}/video/${encodeURIComponent(name)}.mp4?v=${Math.round(r.mtime || Date.now())}`;
    if (player.getAttribute('src') !== src) player.setAttribute('src', src);
    videoPreview.src = src;
    rememberScriptName(name);
    box.hidden = false;
    box.classList.toggle('collapsed', videoPreview.collapsed);
    $('#videoPreviewToggle').textContent = videoPreview.collapsed ? 'Show' : 'Hide';
    updateVideoPreviewStale();
    renderSteps();
  } catch (_) {
    box.hidden = true;
  }
}

// The render reflects the steps at render time; flag when the editor no longer matches it.
function updateVideoPreviewStale() {
  const el = $('#videoPreviewStale');
  if (!el || !videoPreview.timeline) return;
  const rendered = videoPreview.timeline.steps;
  const current = state.steps.filter((s) => s.capture !== false && stepShot(s));
  const changed = rendered.length !== current.length || current.some((s, i) => {
    const r = rendered[i];
    return !r || r.src !== stepShot(s) || (r.narration || '').trim() !== (s.narration || '').trim();
  });
  // Extra FX switched since this render (renders from before the switch existed had none).
  const fxChanged = !!videoPreview.timeline.fx !== !!(typeof renderChoice !== 'undefined' && renderChoice.fx);
  el.textContent = changed ? 'Steps changed since this render. Re-render to see the edits.'
    : 'Extra FX was switched since this render. Re-render to see the change.';
  el.hidden = !changed && !fxChanged;
}

function stepVideoSpan(step) {
  const shot = stepShot(step);
  return shot ? videoPreview.bySrc[shot] || null : null;
}

// A step's screenshot file, i.e. its slide `src` in the rendered timeline. Must match toScript():
// a step recorded in this session carries only captureId (toScript() turns it into media.pre when it
// saves or renders), while a script loaded from the library carries media.pre. Matching on media.pre
// alone left every freshly recorded step without its clip, time chip and playing highlight.
function stepShot(step) {
  return step?.captureId ? `step_${step.captureId}.png` : (step?.media?.pre || null);
}

function fmtTime(t) {
  const m = Math.floor(t / 60), s = Math.floor(t % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

function playStepInVideo(step) {
  const span = stepVideoSpan(step);
  const player = $('#videoPreviewPlayer');
  if (!span || !player) return;
  if (videoPreview.collapsed) { videoPreview.collapsed = false; $('#videoPreview').classList.remove('collapsed'); $('#videoPreviewToggle').textContent = 'Hide'; }
  player.pause();
  seekThenPlay(player, stepPlayFrom(span));
  $('#videoPreview').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

// Where "play this step" should start. assemble.py starts each line 0.8s into its slide (after the
// dissolve), the first line 0.15s in. Landing past the dissolve (the old start + 0.85) began mid-word,
// and a cold audio output (Bluetooth especially) swallows the first ~0.5-1s on top of that, so
// start at the slide itself, and for the first slide back in the title card's fade, so the voice
// always has a lead-in of silence.
function stepPlayFrom(span) {
  const first = videoPreview.timeline?.steps?.[0];
  const isFirst = first && first.start === span.start;
  return Math.max(0, span.start - (isFirst ? 0.65 : 0));
}

// play() issued before the seek lands can start audio late or from the old position; wait for it.
function seekThenPlay(media, t) {
  const go = () => media.play().catch(() => {});
  if (Math.abs(media.currentTime - t) < 0.01) return go();
  media.addEventListener('seeked', go, { once: true });
  media.currentTime = t;
}

// While the video plays, highlight the step on screen and show its number in the header.
function syncPlayingStep() {
  const player = $('#videoPreviewPlayer');
  if (!player || !videoPreview.timeline) return;
  const t = player.currentTime;
  const cur = videoPreview.timeline.steps.find((s) => t >= s.start && t < s.end) || null;
  const cards = [...document.querySelectorAll('#steps .step')];
  let label = '';
  state.steps.forEach((step, i) => {
    const on = !!cur && stepShot(step) === cur.src;
    cards[i]?.classList.toggle('playing', on);
    // Progress through this step's span, drawn as a bar along the bottom of the playing card.
    if (on) cards[i]?.style.setProperty('--step-progress', `${Math.min(100, Math.max(0, ((t - cur.start) / Math.max(0.1, cur.end - cur.start)) * 100)).toFixed(1)}%`);
    else cards[i]?.style.removeProperty('--step-progress');
    if (on) label = `Step ${i + 1} · ${(step.narration || '').slice(0, 70)}`;
  });
  const total = videoPreview.timeline.steps;
  if (!cur && total.length && t < total[0].start) label = 'Intro and title card';
  else if (!cur && total.length && t >= total[total.length - 1].end) label = 'Support card and outro';
  $('#videoPreviewNow').textContent = label;
}

(function bindVideoPreview() {
  const player = $('#videoPreviewPlayer');
  if (player) player.addEventListener('timeupdate', syncPlayingStep);
  const toggle = $('#videoPreviewToggle');
  if (toggle) toggle.onclick = () => {
    videoPreview.collapsed = !videoPreview.collapsed;
    $('#videoPreview').classList.toggle('collapsed', videoPreview.collapsed);
    toggle.textContent = videoPreview.collapsed ? 'Show' : 'Hide';
    if (videoPreview.collapsed) player?.pause();
  };
})();

function renderSteps() {
  stopPreview(); // the card holding the playing button is about to be rebuilt
  const root = $('#steps'); root.innerHTML = '';
  if (!state.steps.length) {
    root.innerHTML = '<div class="selected muted">Choose a workflow, click Record, or load a saved script to view and edit steps. Clicks, typing, navigation, and screenshots are captured live.</div>';
    return;
  }

  const recId = state.recordingId || state.script?.recording?.id || null;

  state.steps.forEach((step, i) => {
    const card = document.createElement('article');
    const isOpen = openStepIndex === i;
    card.className = 'step' + (isOpen ? ' open' : '') + (step.narration ? ' has-narration' : '');

    const targetDesc = describe(step);
    const actionClass = (step.action || 'click').toLowerCase();

    let thumbUrl = step.thumb || null;
    if (!thumbUrl && recId && stepShot(step)) {
      thumbUrl = `http://127.0.0.1:8787/capture/${recId}/slide/${stepShot(step)}`;
    }

    const vspan = stepVideoSpan(step);
    // Spanish mode: the same editor edits the step's Spanish text (script.translations.es); the English
    // line is shown above it for reference and missing/stale lines are flagged on the row.
    const es = uiLang() === 'es';
    const esSt = es ? esStepStatus(step) : null;
    const esE = es ? esEntry(step) : null;
    const narrVal = es ? (esE?.narration || '') : (step.narration || '');
    const capVal = es ? (esE?.caption || '') : (step.caption || '');
    const esFlag = !es ? '' : esSt === 'missing' ? '<span class="es-flag missing" title="No Spanish text yet: this step would render in English, so Spanish renders are blocked until it is translated">ES · not translated</span>'
      : esSt === 'stale' ? '<span class="es-flag stale" title="The English changed after this was translated. Re-translate it or keep the Spanish as is.">ES · English changed</span>' : '';
    const esSourceTxt = es ? trStepSource(step) : null;
    const esHelp = !es || esSt === 'skip' ? '' : `
        <div class="es-source"><span class="es-source-label">English</span>${esc(esSourceTxt.narration || '(no narration)')}${esSourceTxt.caption ? `<br><span class="es-source-label">Caption</span>${esc(esSourceTxt.caption)}` : ''}</div>
        ${esSt === 'missing' || esSt === 'stale' ? `<div class="es-review-row ${esSt}">
          <span>${esSt === 'missing' ? 'Not translated yet.' : 'The English changed since this was translated.'}</span>
          <button class="es-translate-btn secondary" type="button">✨ ${esSt === 'missing' ? 'Translate' : 'Re-translate'}</button>
          ${esSt === 'stale' ? '<button class="es-keep-btn secondary" type="button" title="The Spanish still fits the new English">Keep as is</button>' : ''}
          <span class="es-step-status"></span>
        </div>` : ''}`;

    card.innerHTML = `
      <div class="row">
        <span class="idx">${i + 1}</span>
        <span class="action ${actionClass}">${esc(step.action)}</span>
        <span class="target" title="${esc(targetDesc)}">${esc(targetDesc)}</span>
        ${vspan ? `<span class="video-time" title="Where this step starts and ends in the rendered video">${fmtTime(vspan.start)}–${fmtTime(vspan.end)}</span>` : ''}
        ${step.narration ? '<span class="step-narration-icon" title="Has narration">🗣</span>' : ''}
        ${esFlag}
        <span class="tools">
          <button class="up" title="Move up" ${i === 0 ? 'disabled' : ''}>↑</button>
          <button class="down" title="Move down" ${i === state.steps.length - 1 ? 'disabled' : ''}>↓</button>
          <button class="del" title="Delete step">✕</button>
        </span>
      </div>
      <div class="detail" ${isOpen ? '' : 'hidden'}>
        ${step.route ? `<div class="step-route-badge">Route: ${esc(step.route)}</div>` : ''}
        ${vspan ? `<button class="play-in-video secondary" type="button" title="Jump the rendered video to this step">▶ Play in video (${fmtTime(vspan.start)}–${fmtTime(vspan.end)})</button>` : ''}
        ${(vspan && videoPreview.src) ? `<div class="thumb-wrap step-clip-wrap"><video class="step-clip" controls playsinline preload="none" ${thumbUrl ? `poster="${thumbUrl}"` : ''} src="${videoPreview.src}#t=${stepPlayFrom(vspan).toFixed(2)},${vspan.end.toFixed(2)}"></video></div>`
          : thumbUrl ? `<div class="thumb-wrap"><img class="thumb" src="${thumbUrl}" alt="Step ${i + 1} capture" loading="lazy" /><div class="thumb-caption" ${(capVal || narrVal) ? '' : 'hidden'}>${esc(capVal || narrVal || '')}</div></div>` : ''}
        ${esHelp}
        <label class="step-field-label">
          <span>${es ? 'Narration · Spanish' : 'Narration'}</span>
          <textarea class="narration" placeholder="${es ? 'Lo que dice la voz en este paso (Spanish)' : 'What the voice says while this step happens'}">${esc(narrVal)}</textarea>
        </label>
        <div class="preview-voice-row">
          <button class="preview-voice-btn secondary" type="button" title="Hear this line in the render's voice. The audio is cached, so the next render reuses it instead of generating it again.">▶ Preview voice</button>
          <button class="rephrase-btn secondary" type="button" ${es ? 'hidden' : ''} title="Have AI rewrite this narration line: avoid or use specific words, make it shorter or longer, or let it decide.">✨ Rephrase with AI</button>
          <span class="preview-voice-status"></span>
        </div>
        <div class="rephrase-box" hidden>
          <div class="rephrase-modes" role="radiogroup" aria-label="How to rephrase">
            <label><input type="radio" name="rephrase-mode-${i}" value="auto" checked> Let AI decide</label>
            <label><input type="radio" name="rephrase-mode-${i}" value="avoid"> Don't use word(s)</label>
            <label><input type="radio" name="rephrase-mode-${i}" value="use"> Use word(s)</label>
            <label><input type="radio" name="rephrase-mode-${i}" value="shorter"> Shorter</label>
            <label><input type="radio" name="rephrase-mode-${i}" value="longer"> Longer</label>
          </div>
          <input class="rephrase-words" type="text" placeholder="Word(s), comma-separated" hidden />
          <div class="rephrase-actions">
            <button class="rephrase-go primary" type="button">Rephrase</button>
            <button class="rephrase-cancel secondary" type="button">Cancel</button>
          </div>
        </div>
        <label class="step-field-label">
          <span>${es ? 'Caption · Spanish' : 'Caption'}</span>
          <input class="caption" value="${esc(capVal)}" placeholder="${es ? 'Defaults to the Spanish narration' : 'Defaults to narration'}" />
        </label>
      </div>
    `;

    card.querySelector('.row').onclick = (e) => {
      if (e.target.closest('.tools')) return;
      openStepIndex = (openStepIndex === i) ? null : i;
      renderSteps();
    };

    const update = (patch) => {
      Object.assign(step, patch);
      send({ type: 'PANEL_UPDATE_STEP', index: step.index, patch });
    };

    if (es) {
      card.querySelector('.narration').onchange = (e) => { setEsStep(step, { narration: e.target.value.trim() }); renderSteps(); };
      card.querySelector('.caption').onchange = (e) => { setEsStep(step, { caption: e.target.value.trim() }); renderSteps(); };
      const tBtn = card.querySelector('.es-translate-btn');
      if (tBtn) tBtn.onclick = (e) => { e.preventDefault(); e.stopPropagation(); translateToSpanish({ keys: [trStepKey(step)], statusEl: card.querySelector('.es-step-status') }); };
      const kBtn = card.querySelector('.es-keep-btn');
      if (kBtn) kBtn.onclick = (e) => { e.preventDefault(); e.stopPropagation(); setEsStep(step, {}); renderSteps(); };
    } else {
      card.querySelector('.narration').onchange = (e) => { update({ narration: e.target.value }); updateVideoPreviewStale(); updateTranslationBar(); };
      card.querySelector('.caption').onchange = (e) => { update({ caption: e.target.value }); updateTranslationBar(); };
    }
    const playBtn = card.querySelector('.play-in-video');
    if (playBtn) playBtn.onclick = (e) => { e.preventDefault(); e.stopPropagation(); playStepInVideo(step); };

    // This step's own clip: the rendered video limited to the step's span. It stops at the span's
    // end, and pressing play again restarts from just before the step's narration (stepPlayFrom).
    const clip = card.querySelector('.step-clip');
    if (clip && vspan) {
      const clipStart = stepPlayFrom(vspan);
      clip.addEventListener('click', (e) => e.stopPropagation());
      clip.addEventListener('loadedmetadata', () => { clip.currentTime = clipStart; }, { once: true });
      clip.addEventListener('play', () => {
        $('#videoPreviewPlayer')?.pause();
        if (clip.currentTime < clipStart - 0.05 || clip.currentTime >= vspan.end - 0.05) clip.currentTime = clipStart;
        card.classList.add('playing');
      });
      clip.addEventListener('timeupdate', () => {
        if (clip.currentTime >= vspan.end) { clip.pause(); clip.currentTime = vspan.end; }
        const p = ((clip.currentTime - vspan.start) / Math.max(0.1, vspan.end - vspan.start)) * 100;
        card.style.setProperty('--step-progress', `${Math.min(100, Math.max(0, p)).toFixed(1)}%`);
      });
      clip.addEventListener('pause', () => { card.classList.remove('playing'); card.style.removeProperty('--step-progress'); });
    }

    // Live caption overlay on the screenshot — same fallback the renderer uses (caption, else narration).
    const capOverlay = card.querySelector('.thumb-caption');
    const syncCaption = () => {
      if (!capOverlay) return;
      const text = card.querySelector('.caption').value.trim() || card.querySelector('.narration').value.trim();
      capOverlay.textContent = text;
      capOverlay.hidden = !text;
    };
    card.querySelector('.narration').addEventListener('input', syncCaption);
    card.querySelector('.caption').addEventListener('input', syncCaption);

    card.querySelector('.preview-voice-btn').onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      previewNarration(e.currentTarget, card.querySelector('.preview-voice-status'), card.querySelector('.narration').value);
    };

    // "Rephrase with AI": pick a mode, the bridge rewrites the line, the textarea takes it (saved
    // like a manual edit) and the status row offers Undo back to the previous wording.
    const rBox = card.querySelector('.rephrase-box');
    const rWords = card.querySelector('.rephrase-words');
    const rStatus = card.querySelector('.preview-voice-status');
    const rMode = () => card.querySelector('.rephrase-modes input:checked')?.value || 'auto';
    card.querySelector('.rephrase-btn').onclick = (e) => {
      e.preventDefault(); e.stopPropagation();
      rBox.hidden = !rBox.hidden;
    };
    card.querySelectorAll('.rephrase-modes input').forEach((r) => {
      r.onchange = () => {
        const m = rMode();
        rWords.hidden = !(m === 'avoid' || m === 'use');
        rWords.placeholder = m === 'avoid' ? "Word(s) to leave out, comma-separated" : 'Word(s) to include, comma-separated';
        if (!rWords.hidden) rWords.focus();
      };
    });
    rWords.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); card.querySelector('.rephrase-go').click(); } });
    card.querySelector('.rephrase-cancel').onclick = (e) => { e.preventDefault(); e.stopPropagation(); rBox.hidden = true; };
    card.querySelector('.rephrase-go').onclick = async (e) => {
      e.preventDefault(); e.stopPropagation();
      const goBtn = e.currentTarget;
      const ta = card.querySelector('.narration');
      const original = ta.value;
      if (!original.trim()) { rStatus.textContent = 'Add narration first.'; return; }
      const mode = rMode();
      const words = rWords.value.split(',').map((w) => w.trim()).filter(Boolean);
      if ((mode === 'avoid' || mode === 'use') && !words.length) { rStatus.textContent = 'Enter the word(s) first.'; rWords.focus(); return; }
      const near = (dir) => { for (let j = i + dir; j >= 0 && j < state.steps.length; j += dir) { const n = String(state.steps[j].narration || '').trim(); if (n) return n; } return ''; };
      goBtn.disabled = true; ta.disabled = true;
      goBtn.textContent = 'Rephrasing…';
      rStatus.textContent = '';
      try {
        const r = await api('/rephrase/narration', { method: 'POST', body: JSON.stringify({
          text: original, mode, words, step: `${step.action} ${targetDesc}`,
          before: near(-1), after: near(1), scriptName: currentVideoName() || '',
        }) });
        ta.value = r.text;
        update({ narration: r.text });
        updateVideoPreviewStale();
        syncCaption();
        rBox.hidden = true;
        rStatus.innerHTML = `${r.warning ? esc(r.warning) + ' · ' : 'Rephrased · '}<a href="#" class="rephrase-undo">Undo</a>`;
        rStatus.querySelector('.rephrase-undo').onclick = (ev) => {
          ev.preventDefault(); ev.stopPropagation();
          ta.value = original;
          update({ narration: original });
          updateVideoPreviewStale();
          syncCaption();
          rStatus.textContent = 'Restored the previous line.';
        };
      } catch (err) {
        rStatus.textContent = `Couldn't rephrase: ${err.message}`;
      } finally {
        goBtn.disabled = false; ta.disabled = false;
        goBtn.textContent = 'Rephrase';
      }
    };

    card.querySelector('.up').onclick = async (e) => {
      e.stopPropagation();
      await send({ type: 'PANEL_MOVE_STEP', index: step.index, dir: -1 });
      if (openStepIndex === i) openStepIndex = i - 1;
      else if (openStepIndex === i - 1) openStepIndex = i;
      await loadState();
    };

    card.querySelector('.down').onclick = async (e) => {
      e.stopPropagation();
      await send({ type: 'PANEL_MOVE_STEP', index: step.index, dir: 1 });
      if (openStepIndex === i) openStepIndex = i + 1;
      else if (openStepIndex === i + 1) openStepIndex = i;
      await loadState();
    };

    card.querySelector('.del').onclick = async (e) => {
      e.stopPropagation();
      await send({ type: 'PANEL_DELETE_STEP', index: step.index });
      if (openStepIndex === i) openStepIndex = null;
      else if (openStepIndex > i) openStepIndex--;
      await loadState();
    };

    // Motion's recording-only panel: drag a step to reorder it (the ↑/↓ buttons are hidden there).
    if (document.body.classList.contains('studio-minimal')) {
      card.draggable = true;
      card.dataset.stepIndex = String(step.index);
      card.addEventListener('dragstart', (e) => {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/x-step-index', String(step.index));
        card.classList.add('dragging');
      });
      card.addEventListener('dragend', () => {
        card.classList.remove('dragging');
        root.querySelectorAll('.drop-before,.drop-after').forEach((n) => n.classList.remove('drop-before', 'drop-after'));
      });
      card.addEventListener('dragover', (e) => {
        if (!e.dataTransfer.types.includes('text/x-step-index')) return;
        e.preventDefault();
        const r = card.getBoundingClientRect(), after = e.clientY > r.top + r.height / 2;
        card.classList.toggle('drop-after', after); card.classList.toggle('drop-before', !after);
      });
      card.addEventListener('dragleave', () => card.classList.remove('drop-before', 'drop-after'));
      card.addEventListener('drop', async (e) => {
        const from = Number(e.dataTransfer.getData('text/x-step-index'));
        const after = card.classList.contains('drop-after');
        card.classList.remove('drop-before', 'drop-after');
        if (!Number.isInteger(from)) return;
        e.preventDefault();
        let to = i + (after ? 1 : 0);
        if (from < to) to--;   // position in the list once the dragged step is taken out
        if (to === from) return;
        await send({ type: 'PANEL_REORDER_STEP', index: from, to });
        openStepIndex = null;
        await loadState();
      });
    }

    root.appendChild(card);
  });
  updateTranslationBar();
}

function toScript() {
  const now = new Date().toISOString();
  const firstUrl = state.steps.find((s)=>s.url)?.url || state.script?.environment?.startUrl || null;
  const envName = state.script?.environmentName || state.script?.environment?.name || (firstUrl?.includes('staging') ? 'staging' : 'prod');
  const humanTitle = $('#scriptName').value.trim() || 'untitled';
  const recId = state.recordingId || state.script?.recording?.id;
  const sameRecording = !!(recId && state.script?.recording?.id === recId);
  const recordedAt = (sameRecording && state.script?.recording?.recordedAt) || state.script?.recordingMeta?.recordedAt || now;
  return {
    version: 1,
    ...(state.script?.id ? { id: state.script.id } : {}),
    name: humanTitle,
    title: humanTitle,
    module: (typeof modulePick !== 'undefined' && modulePick.override) || selected?.module || state.script?.module || '',
    workflowPlan: selected?.steps || state.script?.workflowPlan || [],
    createdAt: state.script?.createdAt || now,
    updatedAt: now,
    environment: { ...(state.script?.environment || {}), name: envName, startUrl: firstUrl },
    recording: { ...(sameRecording ? state.script.recording : {}), id: recId, recordedAt },
    captionsFromNarration: !!state.script?.captionsFromNarration,
    voice: (typeof currentVoice === 'function' && currentVoice()) || state.script?.voice || undefined,
    // Extra FX switch in the render bar (previews follow it too, so an unchanged preview can still
    // become the final video). Omitted when off so plain renders keep their old render keys.
    ...((typeof renderChoice !== 'undefined' && renderChoice.fx) || state.script?.fx ? { fx: true } : {}),
    ...(state.script?.driveVideoId ? { driveVideoId: state.script.driveVideoId } : {}),
    ...(state.script?.driveVideoUrl ? { driveVideoUrl: state.script.driveVideoUrl } : {}),
    ...(state.script?.pylonArticleId ? { pylonArticleId: state.script.pylonArticleId } : {}),
    ...(state.script?.pylonArticleUrl ? { pylonArticleUrl: state.script.pylonArticleUrl } : {}),
    ...(state.script?.driftUpdate ? { driftUpdate: state.script.driftUpdate } : {}),
    // Translations (Spanish) ride on the same script; the English fields above are never replaced.
    ...(state.script?.translations ? { translations: state.script.translations } : {}),
    steps: state.steps.map((s) => ({
      ...(s.id ? { id: s.id } : {}),
      ...(s.captureId ? { captureId: s.captureId } : {}),
      index: s.index,
      action: s.action,
      ...(s.key ? { key: s.key } : {}),
      ...(s.value !== undefined ? { value: s.value } : {}),
      target: s.target ? stripBbox(s.target) : undefined,
      route: s.route,
      url: s.url,
      dpr: s.dpr,
      ...(s.captureId ? { media: { pre: `step_${s.captureId}.png` } } : (s.media ? { media: s.media } : {})),
      narration: s.narration || '',
      caption: s.caption || s.narration || '',
      capture: s.capture !== false,
      motion: !!s.motion
    }))
  };
}
function stripBbox(target){const {bbox,viewport,...rest}=target;return {...rest,hint:{bbox,viewport}};}

async function renderVideo(mode = 'video', drive = true, language = 'en') {
  if (!state.steps.length) return alert('Record at least one step first.');
  if (language === 'es') {
    const s = esSummary();
    if (!s.ready) { updateRenderOptions(); return toast(`Spanish isn't ready: ${s.problems}.`); }
    mode = 'video'; // Spanish renders never create or touch a Pylon article (the bridge enforces it too)
  }
  const script = toScript();
  const title = $('#scriptName').value.trim() || script.name;
  if (!(await confirmLibraryNameClash(script, title, 'Rendering'))) return;
  hideRenderReadyBanner();
  isRenderingActive = true;
  updateRenderButtons();
  $('#renderStatusRow').hidden = false;
  $('#renderLinks').hidden = true;
  $('#pylonArticleLink').hidden = true;
  $('#driveVideoLink').hidden = true;
  $('#renderStatus').classList.remove('ready', 'error');
  $('#renderStatusSpinner').hidden = false;
  $('#renderStatus').textContent = language === 'es' ? 'Starting Spanish render…' : mode === 'both' ? 'Starting video render & Pylon article…' : mode === 'pylon' ? 'Creating Pylon article…' : 'Starting render…';
  updateFloatingBarVisibility();

  const result = await send({ type: 'PANEL_RENDER', script, mode, drive, ...(language !== 'en' ? { language } : {}) });
  if (!result?.ok) {
    isRenderingActive = false;
    updateRenderButtons();
    $('#renderStatusSpinner').hidden = true;
    $('#renderStatus').classList.add('error');
    $('#renderStatus').textContent = result?.error || 'Render failed';
    return;
  }
  clearInterval(renderTimer);
  renderTimer = setInterval(checkRender, 1500);
  checkRender();
}

function hideRenderReadyBanner() {
  const banner = $('#renderReadyBanner');
  if (banner) banner.hidden = true;
}

function showRenderReadyBanner({ title, detail, pylonUrl }) {
  const banner = $('#renderReadyBanner');
  if (!banner) return;
  $('#renderReadyTitle').textContent = title;
  $('#renderReadyDetail').textContent = detail || '';
  const link = $('#renderReadyPylonLink');
  if (pylonUrl) {
    link.href = pylonUrl;
    link.hidden = false;
  } else {
    link.hidden = true;
  }
  banner.hidden = false;
}

async function checkRender() {
  const result = await send({ type: 'PANEL_RENDER_STATUS' });
  // Automatic editor previews report through the video box (startPreviewRender), not the render bar.
  if (result?.ok && result.mode === 'preview') {
    clearInterval(renderTimer);
    isRenderingActive = !!result.running;
    updateRenderButtons();
    return;
  }
  if (!result?.ok || result.phase === 'idle') {
    $('#renderStatusRow').hidden = true;
    $('#renderLinks').hidden = true;
    $('#pylonArticleLink').hidden = true;
    $('#driveVideoLink').hidden = true;
    $('#renderStatus').classList.remove('ready', 'error');
    $('#renderStatusSpinner').hidden = true;
    $('#renderStatus').textContent = '';
    isRenderingActive = false;
    updateRenderButtons();
    return;
  }

  $('#renderStatusRow').hidden = false;

  if (result.running) {
    const phaseNames = {
      replaying: 'Assembling slides…',
      assembling: 'Generating narration, captions and video…'
    };
    $('#renderStatus').classList.remove('ready', 'error');
    $('#renderStatusSpinner').hidden = false;
    $('#renderStatus').textContent = phaseNames[result.phase] || result.phase || 'Rendering…';
    $('#renderLinks').hidden = true;
    isRenderingActive = true;
    updateRenderButtons();
    return;
  }

  // Not running
  isRenderingActive = false;
  updateRenderButtons();
  $('#renderStatusSpinner').hidden = true;

  const title = $('#scriptName').value.trim() || selected?.title || state.script?.name || 'Walkthrough';

  if (result.error) {
    $('#renderStatus').classList.remove('ready');
    $('#renderStatus').classList.add('error');
    $('#renderStatus').textContent = `Failed: ${result.error}`;
    $('#renderLinks').hidden = false;
    $('#pylonArticleLink').hidden = true;
    $('#driveVideoLink').hidden = true;
    clearInterval(renderTimer);
    showRenderReadyBanner({ title: '✕ Render failed', detail: `"${title}" — ${result.error}` });
    return;
  }

  const mode = result.mode || 'video';
  const pylon = result.pylon;
  const drive = result.drive;
  const pylonPending = mode === 'both' && pylon?.status === 'pending';
  const drivePending = drive?.status === 'pending';

  if (pylonPending || drivePending) {
    $('#renderStatus').classList.remove('ready', 'error');
    $('#renderStatusSpinner').hidden = false;
    const waitingOn = [pylonPending && 'Pylon KB article', drivePending && 'Google Drive upload'].filter(Boolean).join(' & ');
    $('#renderStatus').textContent = `✓ MP4 ready${result.reused ? ' (reused the preview — no changes)' : ''} · ${waitingOn}…`;
    $('#renderLinks').hidden = false;
    $('#pylonArticleLink').hidden = true;
    $('#driveVideoLink').hidden = true;
    isRenderingActive = true;
    updateRenderButtons();
    return;
  }

  clearInterval(renderTimer);
  isRenderingActive = false;
  updateRenderButtons();
  loadVoices({ fresh: true }); // the render just spent ElevenLabs characters; show the new balance
  $('#renderLinks').hidden = false;

  if (drive?.status === 'done' && drive.url) {
    $('#driveVideoLink').href = drive.url;
    $('#driveVideoLink').hidden = false;
    // A fresh upload (or in-place replace) always needs Drive to process it again, so start this
    // link out as "still processing" rather than trusting a playable state cached from before.
    const driveId = driveIdFromUrl(drive.url);
    if (driveId) {
      $('#driveVideoLink').dataset.driveId = driveId;
      driveStatus[driveId] = false;
      refreshDriveProcessing();
    }
    // The bridge writes the link into the Academy sheet just after the upload; refresh To Record
    // once (per upload) so the dashboard counts it as done.
    if (lastSheetRefreshFor !== drive.url) {
      lastSheetRefreshFor = drive.url;
      setTimeout(() => refreshAll(true).catch(() => {}), 6000);
    }
  } else {
    $('#driveVideoLink').hidden = true;
  }

  const driveNote = (drive?.status === 'failed' ? ` (Drive upload failed: ${drive.error || 'error'})` : '')
    + (result.reused ? ' · reused the preview, nothing changed' : '');

  if (mode === 'both' && pylon?.status === 'done') {
    $('#renderStatus').textContent = `✓ MP4 & Pylon article ready${driveNote}`;
    $('#renderStatus').classList.add('ready');
    if (pylon.url) {
      $('#pylonArticleLink').href = pylon.url;
      $('#pylonArticleLink').hidden = false;
    }

    const finishedTitle = $('#scriptName').value.trim() || selected?.title || state.script?.name || '';
    if (finishedTitle) {
      manualLinks.add(finishedTitle);
      chrome.storage.local.set({ manualLinks: [...manualLinks] });
    }
    refreshAll().catch(() => {});
    showRenderReadyBanner({ title: '✓ Video & Pylon article ready', detail: `"${title}" finished rendering.${driveNote}`, pylonUrl: pylon.url });
  } else if (mode === 'both' && pylon?.status === 'failed') {
    $('#renderStatus').textContent = `✓ MP4 ready (Pylon article failed: ${pylon.error || 'error'})${driveNote}`;
    $('#renderStatus').classList.add('ready');
    $('#pylonArticleLink').hidden = true;
    showRenderReadyBanner({ title: '✓ Video ready', detail: `"${title}" — Pylon article failed: ${pylon.error || 'error'}${driveNote}` });
  } else {
    $('#renderStatus').textContent = `✓ MP4 ready${driveNote}`;
    $('#renderStatus').classList.add('ready');
    $('#pylonArticleLink').hidden = true;
    showRenderReadyBanner({ title: '✓ Video ready', detail: `"${title}" finished rendering.${driveNote}` });
  }
  // A finished render replaces the MP4 on disk: reload the editor's preview player onto it.
  loadVideoPreview(true).catch(() => {});
  publishLinks.name = null; refreshPublishLinks().catch(() => {});
}

// ---- "💾 Save script": push the editor's script to the shared library without rendering ----
// Same slug rule as the bridge's safeName(), so the overwrite check looks up the name it'll be saved as.
const librarySafeName = (n) => String(n || 'untitled').replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '') || 'untitled';
// The library is keyed by name, so the same name on a DIFFERENT recording means a save (or the save
// every render does) would silently replace someone else's script — and, via its carried-over links,
// their Drive video and Pylon article — for the whole team. Re-saving the loaded one is fine.
async function confirmLibraryNameClash(script, title, verb) {
  const existing = await send({ type: 'PANEL_LIBRARY_GET', name: librarySafeName(script.name) });
  const other = existing?.ok ? existing.item?.script : null;
  if (!other || !other.recording?.id || other.recording.id === script.recording?.id) return true;
  const by = existing.item.updated_by && existing.item.updated_by !== 'local' ? ` (by ${existing.item.updated_by})` : '';
  return confirm(`A different script named "${title}" is already in the shared library${by}.\n\n${verb} will replace it for everyone. Continue?`);
}
async function saveScriptOnly() {
  const title = $('#scriptName').value.trim();
  if (!title) {
    alert('Give this walkthrough a name first (the field above "Record now") — scripts are saved under their name.');
    $('#scriptName').focus();
    return;
  }
  const script = toScript();
  // toScript() names a script after its title, but a loaded script's library name can differ (the AI
  // recorder saves "<title>-ai" to avoid clobbering an existing one). While the title is unchanged,
  // re-save under the name it was loaded from instead of forking a copy or hitting that other script.
  const loadedTitle = (state.script?.title || formatHumanTitle(state.script?.name || '')).trim();
  if (state.script?.name && loadedTitle === title) script.name = state.script.name;
  if (!(await confirmLibraryNameClash(script, title, 'Saving'))) return;
  isSavingScript = true;
  updateRenderButtons();
  $('#saveScriptBtn').textContent = 'Saving…';
  try {
    const r = await send({ type: 'PANEL_LIBRARY_SAVE', script });
    if (!r?.ok) throw new Error(r?.error || 'save failed');
    toast(`✓ Saved "${title}" to the shared library`);
  } catch (e) {
    alert(`Couldn't save the script: ${e.message}`);
  } finally {
    isSavingScript = false;
    $('#saveScriptBtn').textContent = '💾 Save script';
    updateRenderButtons();
  }
}

function exportScript(){const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([JSON.stringify(toScript(),null,2)],{type:'application/json'}));a.download=`${slug(toScript().name)||'walkthrough'}.script.json`;a.click();URL.revokeObjectURL(a.href);}

async function resetRecordingSession() {
  clearInterval(renderTimer);
  renderTimer = null;
  isRenderingActive = false;
  selected = null;
  activeRecordAiPlan = null;
  activeViewPlanModal = null;

  // 1. Immediately reset DOM inputs, notices, and modal states
  $('#selectedWorkflow').hidden = true;
  $('#selectedWorkflow').innerHTML = '';
  $('#scriptName').value = '';
  $('#narrationStatus').hidden = true;
  $('#narrationStatus').textContent = '';
  $('#renderStatusRow').hidden = true;
  $('#renderLinks').hidden = true;
  $('#pylonArticleLink').hidden = true;
  $('#driveVideoLink').hidden = true;
  delete $('#driveVideoLink').dataset.driveId;
  $('#renderStatus').classList.remove('ready', 'error');
  $('#renderStatusSpinner').hidden = true;
  $('#renderStatus').textContent = '';
  hideRenderReadyBanner();
  $('#stepCount').textContent = '';
  $('#stepCount').hidden = true;
  $('#steps').innerHTML = '';
  closeRecordStartModal();

  // 2. Clear local in-memory state and redraw empty list immediately
  state.steps = [];
  state.script = { name: '' };
  state.recordingId = null;
  state.recording = false;
  renderSteps();
  updateRenderButtons();
  updateRecordingButtons();

  // 3. Clear background worker, bridge render state, and draft storage
  try { await send({ type: 'PANEL_CLEAR' }); } catch (_) {}
  try { await send({ type: 'PANEL_RENDER_CLEAR' }); } catch (_) {}
  try { await chrome.storage.local.remove('kbDraft'); } catch (_) {}

  // 4. Reload verified state
  await loadState();
}

function formatHumanTitle(str) {
  if (!str) return 'Walkthrough';
  let t = String(str).trim();
  if (t.includes('-') && (!t.includes(' ') || t.startsWith('How-to-') || t.startsWith('how-to-'))) {
    t = t.replace(/^How-to-/i, 'How to ').replace(/-/g, ' ');
  } else {
    t = t.replace(/^How-to-/i, 'How to ');
  }
  return t.replace(/\s+/g, ' ').trim();
}

// ---- "📂 Load script" on the Record tab: every script in the shared library, grouped by module ----
// Library items carry no module field, so group by the app page the script starts on — the same
// route heuristic the renderer uses for the title card's module badge.
let libraryScripts = [];
const openLoadScriptModules = new Set();
function scriptModuleFromUrl(url) {
  const p = String(url || '').toLowerCase();
  if (p.includes('/testing-program')) return 'Testing program';
  if (p.includes('/people-oversight') || p.includes('/employee')) return 'People oversight';
  if (p.includes('/branch') || p.includes('/finra')) return 'Branches';
  if (p.includes('/communications') || p.includes('/cases') || p.includes('/archive')) return 'Communications';
  if (p.includes('/marketing')) return 'Marketing';
  if (p.includes('/account-surveillance') || p.includes('/trade')) return 'Account surveillance';
  return 'Other';
}
async function openLoadScriptModal() {
  $('#loadScriptModal').hidden = false;
  $('#loadScriptSearch').value = '';
  $('#loadScriptList').innerHTML = '<p class="muted" style="padding:16px;text-align:center">Loading shared scripts…</p>';
  setTimeout(() => $('#loadScriptSearch').focus(), 50);
  const [r] = await Promise.all([send({ type: 'PANEL_LIBRARY_LIST' }), loadDriftFlags()]);
  if (!r?.ok) {
    $('#loadScriptList').innerHTML = `<p class="muted" style="padding:16px;text-align:center;color:var(--red)">${esc(r?.error || 'Could not load the shared script library.')}</p>`;
    return;
  }
  libraryScripts = (r.items || []).map((it) => ({ ...it, module: it.module || scriptModuleFromUrl(it.start_url), displayTitle: it.title || formatHumanTitle(it.name) }));
  $('#loadScriptCount').textContent = libraryScripts.length;
  renderLoadScriptList();
}
function closeLoadScriptModal() { $('#loadScriptModal').hidden = true; }
function renderLoadScriptList() {
  const listEl = $('#loadScriptList');
  const q = $('#loadScriptSearch').value.trim().toLowerCase();
  const items = libraryScripts
    .filter((s) => !q || `${s.displayTitle} ${s.name} ${s.module} ${s.updated_by || ''}`.toLowerCase().includes(q))
    .sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
  listEl.innerHTML = '';
  if (!items.length) {
    listEl.innerHTML = `<p class="muted" style="padding:16px;text-align:center">${q ? `No scripts match "${esc(q)}".` : 'No shared scripts yet.'}</p>`;
    return;
  }
  const byModule = new Map();
  for (const s of items) {
    if (!byModule.has(s.module)) byModule.set(s.module, []);
    byModule.get(s.module).push(s);
  }
  const order = (m) => { const i = WORKFLOW_MODULE_ORDER.indexOf(m); return i === -1 ? 99 : i; };
  for (const mod of [...byModule.keys()].sort((a, b) => order(a) - order(b) || a.localeCompare(b))) {
    const scripts = byModule.get(mod);
    const isOpen = !!q || openLoadScriptModules.has(mod); // searching shows every match
    const section = document.createElement('section');
    section.className = 'saved-module-section';
    section.innerHTML = `
      <div class="saved-module-header${isOpen ? '' : ' collapsed'}">
        <span class="saved-caret">${isOpen ? '▾' : '▸'}</span>
        <img class="module-icon" src="${moduleIconPath(mod)}" alt="" />
        <span class="saved-module-title">${esc(mod)}</span>
        <span class="saved-module-count">${scripts.length}</span>
      </div>
      <div class="saved-module-items" ${isOpen ? '' : 'hidden'}></div>`;
    section.querySelector('.saved-module-header').onclick = () => {
      if (openLoadScriptModules.has(mod)) openLoadScriptModules.delete(mod); else openLoadScriptModules.add(mod);
      renderLoadScriptList();
    };
    const body = section.querySelector('.saved-module-items');
    for (const s of scripts) {
      const fmt = (iso) => new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
      // "Added" is when it first entered the library; "updated" only shows if it's been re-saved since.
      const edited = s.created_at && s.updated_at && Math.abs(Date.parse(s.updated_at) - Date.parse(s.created_at)) > 60000;
      const when = s.created_at
        ? `Added ${fmt(s.created_at)}${edited ? ` · updated ${fmt(s.updated_at)}` : ''}`
        : (s.updated_at ? `Updated ${fmt(s.updated_at)}` : '');
      const card = document.createElement('div');
      card.className = 'saved-script-card';
      card.innerHTML = `
        <div class="saved-script-top">
          <div class="saved-script-title">${esc(s.displayTitle)}</div>
          ${s.mp4_ready ? '<span class="mp4-badge">🎬 MP4 ready</span>' : ''}
          ${driftBadgeHtml(s.name)}
        </div>
        <div class="saved-script-meta">
          <span>${s.step_count ?? '?'} step${s.step_count === 1 ? '' : 's'}</span>
          ${when ? `<span>· ${esc(when)}</span>` : ''}
          ${s.updated_by && s.updated_by !== 'local' ? `<span>· by ${esc(s.updated_by)}</span>` : ''}
          <button class="btn-del-script" type="button" title="Delete this script from the shared library" style="margin-left:auto">🗑</button>
          <button class="btn-open-script" type="button">Load</button>
        </div>`;
      card.querySelector('.btn-open-script').onclick = async () => {
        if (await openScript(s.name)) closeLoadScriptModal();
      };
      card.querySelector('.btn-del-script').onclick = async (e) => {
        const btn = e.currentTarget;
        if (!confirm(`Delete "${s.displayTitle}" from the shared script library?\n\nThis removes it for everyone on the team and can't be undone. Its Pylon article, Drive video and rendered MP4 are not deleted.`)) return;
        btn.disabled = true;
        const r = await send({ type: 'PANEL_LIBRARY_DELETE', name: s.name });
        if (!r?.ok) { btn.disabled = false; alert(`Couldn't delete: ${r?.error || 'unknown error'}`); return; }
        libraryScripts = libraryScripts.filter((x) => x.name !== s.name);
        $('#loadScriptCount').textContent = libraryScripts.length;
        renderLoadScriptList();
        toast(`Deleted "${s.displayTitle}" from the shared library`);
      };
      body.appendChild(card);
    }
    listEl.appendChild(section);
  }
}

/** Load a library script into the editor. Resolves true once loaded (false if cancelled or it failed). */
async function openScript(name) {
  if (state.steps.length && !confirm(`Replace the current steps in the editor with "${name}"?`)) return false;
  const r = await send({ type: 'PANEL_LIBRARY_GET', name });
  if (!r?.ok || !r.item?.script) { alert(r?.error || 'Could not load script.'); return false; }
  const script = r.item.script;
  await send({ type: 'PANEL_LOAD_SCRIPT', script });
  await loadState();
  const humanTitle = script.title || formatHumanTitle(script.name) || '';
  $('#scriptName').value = humanTitle;
  if (script.module) {
    selected = {
      module: script.module,
      title: humanTitle,
      steps: script.workflowPlan || []
    };
    if (script.workflowPlan?.length) {
      renderPlanCard(script.module, { title: humanTitle }, script.workflowPlan);
    } else {
      $('#selectedWorkflow').hidden = false;
      $('#selectedWorkflow').className = 'selected';
      $('#selectedWorkflow').innerHTML = `<strong>${esc(selected.title)}</strong><span class="muted">${esc(selected.module)}</span>`;
    }
  }
  switchView('recording');
  return true;
}

$('#search').oninput=renderModules;
$('#bulkAutoRecordBtn').onclick = bulkAutoRecordSelected;
$('#bulkMarkDoneBtn').onclick = bulkMarkAsDoneSelected;
$('#bulkDismissBtn').onclick = bulkDismissSelected;
$('#bulkClearSelectionBtn').onclick = () => { bulkSelected.clear(); renderModules(); };
$('#autoRecordQueueCancelBtn').onclick = cancelAutoRecordQueue;
$('#scanBtn').onclick = async () => {
  if (!confirm('Run a new Claude codebase scan through the Hadrius MCP? This can take several minutes.')) return;
  updateScanStatus({ running: true, log: ['Starting codebase scan via Hadrius MCP…'] });
  try {
    await api('/workflows', { method: 'POST' });
    pollScan();
  } catch (e) {
    alert(e.message);
    updateScanStatus({ running: false });
  }
};
$('#recordBtn').onclick = startRecording;

// Record Start Prompt Modal
$('#closeRecordModalBtn').onclick = closeRecordStartModal;
$('#recordStartModal').onclick = (e) => {
  if (e.target.id === 'recordStartModal') closeRecordStartModal();
};
$('#recordModalCurrentPlanBtn').onclick = () => {
  closeRecordStartModal();
  startRecordingDirectly();
};
$('#recordNowBtn').onclick = recordNow;
$('#recordAiGenerateBtn').onclick = () => generateRecordAiPlan();
$('#recordAiPromptInput').onkeydown = (e) => {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
    e.preventDefault();
    generateRecordAiPlan();
  }
};
$('#recordPlanIterateBtn').onclick = refineRecordAiPlan;
$('#recordPlanClarifyInput').onkeydown = (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    refineRecordAiPlan();
  }
};
$('#recordPlanAcceptAndRecordBtn').onclick = acceptAndRecordPlan;
$('#recordModalManualBtn').onclick = async () => { closeRecordStartModal(); await startRecordingDirectly(); };
$('#recordPlanSaveLaterBtn').onclick = saveRecordPlanLater;
$('#recordPlanDismissBtn').onclick = closeRecordStartModal;

// View & Enhance Plan Modal
$('#closeViewPlanModalBtn').onclick = closeViewPlanModal;
$('#viewPlanAiRecordBtn').onclick = () => {
  if (!activeViewPlanModal) return;
  // Prefer the full workflow object: it carries the grounding record the auto-record gate needs.
  const wf = activeViewPlanModal.enhancedPlan || activeViewPlanModal.originalWorkflow || activeViewPlanModal.currentPlan;
  startAiBrowserRecording(activeViewPlanModal.module, wf);
};
$('#viewPlanEnhanceBtn').onclick = enhancePlanInModal;
$('#viewPlanIterateBtn').onclick = refinePlanInModal;
$('#viewPlanAcceptBtn').onclick = acceptEnhancedPlanInModal;
$('#viewPlanDiscardBtn').onclick = discardEnhancedPlanInModal;
$('#viewPlanAddStepBtn').onclick = () => {
  $('#viewPlanAddStepForm').hidden = false;
  $('#viewPlanAddStepInput').focus();
};
$('#viewPlanAddStepCancelBtn').onclick = () => {
  $('#viewPlanAddStepForm').hidden = true;
  $('#viewPlanAddStepInput').value = '';
};
$('#viewPlanAddStepGroundBtn').onclick = () => {
  if (!activeViewPlanModal?.editor) return;
  const text = $('#viewPlanAddStepInput').value.trim();
  if (!text) return $('#viewPlanAddStepInput').focus();
  addStepGrounded(activeViewPlanModal.editor, text);
};
$('#viewPlanAddStepPlainBtn').onclick = () => {
  if (!activeViewPlanModal?.editor) return;
  const text = $('#viewPlanAddStepInput').value.trim();
  if (!text) return $('#viewPlanAddStepInput').focus();
  addStepPlain(activeViewPlanModal.editor, text);
};
$('#recordPlanAddStepBtn').onclick = () => {
  $('#recordPlanAddStepForm').hidden = false;
  $('#recordPlanAddStepInput').focus();
};
$('#recordPlanAddStepCancelBtn').onclick = () => {
  $('#recordPlanAddStepForm').hidden = true;
  $('#recordPlanAddStepInput').value = '';
};
$('#recordPlanAddStepGroundBtn').onclick = () => {
  if (!activeRecordAiPlan?.editor) return;
  const text = $('#recordPlanAddStepInput').value.trim();
  if (!text) return $('#recordPlanAddStepInput').focus();
  addStepGrounded(activeRecordAiPlan.editor, text);
};
$('#recordPlanAddStepPlainBtn').onclick = () => {
  if (!activeRecordAiPlan?.editor) return;
  const text = $('#recordPlanAddStepInput').value.trim();
  if (!text) return $('#recordPlanAddStepInput').focus();
  addStepPlain(activeRecordAiPlan.editor, text);
};
$('#viewPlanModal').onclick = (e) => {
  if (e.target.id === 'viewPlanModal') closeViewPlanModal();
};
$('#viewPlanClarifyInput').onkeydown = (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    refinePlanInModal();
  }
};
$('#viewPlanAiPromptInput').onkeydown = (e) => {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
    e.preventDefault();
    enhancePlanInModal();
  }
};

$('#stopBtn').onclick = stopAndNarrate;
$('#bannerStopBtn').onclick = stopAndNarrate;
$('#cancelRecordBtn').onclick = cancelRecording;
$('#bannerCancelBtn').onclick = cancelRecording;
$('#clearBtn').onclick = async () => {
  // Motion's recording-only panel: clear just the recorded steps (and the title). A recording in progress keeps
  // going, so new clicks start a fresh list; no classic render state is touched.
  if (document.body.classList.contains('studio-minimal')) {
    const n = state.steps?.length || 0;
    if (!n && !($('#scriptName').value || '').trim()) return;
    if (!confirm(n ? `Clear these ${n} ${n === 1 ? 'step' : 'steps'}?${state.recording ? ' Recording keeps going.' : ''}` : 'Clear the title?')) return;
    openStepIndex = null;
    $('#scriptName').value = '';
    await send({ type: 'PANEL_CLEAR' });
    await loadState();
    return;
  }
  if (confirm('Clear this recording?')) { await resetRecordingSession(); }
};
$('#loadScriptBtn').onclick = openLoadScriptModal;
$('#saveScriptBtn').onclick = saveScriptOnly;
$('#closeLoadScriptModalBtn').onclick = closeLoadScriptModal;
$('#loadScriptModal').onclick = (e) => { if (e.target.id === 'loadScriptModal') closeLoadScriptModal(); };
$('#loadScriptSearch').oninput = renderLoadScriptList;
$('#scriptName').onchange = (e) => send({ type: 'PANEL_UPDATE_SCRIPT', patch: { name: e.target.value } });
// ---- One Render button + choices: what to make (Video / Article / Both), whether to upload, and
// Extra FX (camera moves, dimmed spotlight, click ripples on the walkthrough slides; off by default).
// Choices persist across sessions. The note under them only appears when something will be replaced.
var renderChoice = { out: 'both', drive: true, fx: false };
var publishLinks = { name: null, drive: null, pylon: null };
chrome.storage.local.get(['renderChoice'], (r) => {
  if (r?.renderChoice) Object.assign(renderChoice, r.renderChoice);
  updateRenderOptions();
});
function saveRenderChoice() { chrome.storage.local.set({ renderChoice: { ...renderChoice } }); updateRenderOptions(); }
document.querySelectorAll('#renderOptions .seg-btn').forEach((b) => (b.onclick = () => { renderChoice.out = b.dataset.out; saveRenderChoice(); }));
$('#driveToggle').onchange = (e) => { renderChoice.drive = e.target.checked; saveRenderChoice(); };
$('#fxToggle').onchange = (e) => {
  renderChoice.fx = e.target.checked; saveRenderChoice();
  if (typeof updateVideoPreviewStale === 'function') updateVideoPreviewStale();
};

function updateRenderOptions() {
  if (!renderChoice || !$('#renderOptions')) return;
  const spanish = typeof uiLang === 'function' && uiLang() === 'es';
  const makesVideo = spanish || renderChoice.out !== 'pylon';
  // Spanish is video-only: no Article / Both choice to make.
  const seg = document.querySelector('#renderOptions .seg');
  if (seg) seg.hidden = spanish;
  if ($('#langSelect') && $('#langSelect').value !== uiLang()) $('#langSelect').value = uiLang();
  document.querySelectorAll('#renderOptions .seg-btn').forEach((b) => {
    const on = b.dataset.out === renderChoice.out;
    b.classList.toggle('on', on); b.setAttribute('aria-checked', on);
  });
  // Drive and Extra FX only apply when a video is being made.
  $('#driveSwitchWrap').hidden = !makesVideo;
  $('#driveToggle').checked = renderChoice.drive;
  $('#fxSwitchWrap').hidden = !makesVideo;
  $('#fxToggle').checked = !!renderChoice.fx;
  $('#renderBtn').textContent = spanish ? 'Render Spanish video' : { video: 'Render video', pylon: 'Create article', both: 'Render video + article' }[renderChoice.out];
  const notes = [];
  if (spanish) {
    const s = esSummary();
    if (!s.ready && (state?.steps?.length || 0) > 0) notes.push(`Spanish isn't ready: ${esc(s.problems)}. Translate or review those lines above.`);
    if (renderChoice.drive && publishLinks.driveEs)
      notes.push(`The Spanish video is already on Drive. Uploading replaces <a href="${publishLinks.driveEs}" target="_blank" rel="noopener">that file</a>, and its link stays the same.`);
  } else if (makesVideo && renderChoice.drive && publishLinks.drive)
    notes.push(`This video is already on Drive. Uploading replaces <a href="${publishLinks.drive}" target="_blank" rel="noopener">the existing file</a>, and its link stays the same.`);
  if (!spanish && renderChoice.out !== 'video' && publishLinks.pylon)
    notes.push(`This creates a new draft article. The <a href="${publishLinks.pylon}" target="_blank" rel="noopener">current one</a> is left as-is.`);
  $('#renderNotice').innerHTML = notes.join('<br>');
  $('#renderNotice').hidden = !notes.length;
  updateModulePick();
}
// ---- Module picker: shows which module the render files this under (title-card badge, Drive
// folder, Pylon collection) and lets the user change it. The pick is kept per recording.
var modulePick = { override: null, forRec: null, resolved: null, source: null, modules: [], key: null };
function currentRecId() { return state.recordingId || state.script?.recording?.id || null; }
function updateModulePick() {
  const sel = $('#moduleSelect');
  if (!sel || !modulePick) return;
  const hasSteps = (state.steps?.length || 0) > 0;
  $('#modulePick').hidden = !hasSteps || !modulePick.modules.length;
  if (modulePick.forRec !== currentRecId()) modulePick.override = null;
  const value = modulePick.override || modulePick.resolved || '';
  const opts = [...modulePick.modules];
  if (value && !opts.includes(value)) opts.unshift(value);
  sel.innerHTML = (value ? '' : '<option value="" selected disabled>Choose a module…</option>')
    + opts.map((m) => `<option value="${esc(m)}"${m === value ? ' selected' : ''}>${esc(m)}</option>`).join('');
  sel.classList.toggle('unset', !value);
  sel.disabled = !!isRenderingActive;
  $('#moduleHint').textContent = modulePick.override ? 'set by you'
    : value ? ({ inferred: 'detected from pages', coverage: 'from coverage' }[modulePick.source] || '')
    : 'not detected';
  sel.title = `Sets the title-card badge, the Drive folder and the Pylon collection${$('#moduleHint').textContent ? ` (${$('#moduleHint').textContent})` : ''}`;
  updateVoicePick();
}

// ---- Voice picker: narration voice for renders and per-step previews. The list comes from the
// bridge (GET /voices, which also says what this machine can use); the pick is saved per user.
var voicePick = { voices: [], value: null, defaultValue: null, loaded: false, credits: null };
chrome.storage.local.get(['voiceChoice'], (r) => { if (r?.voiceChoice) voicePick.value = r.voiceChoice; updateVoicePick(); });
async function loadVoices({ fresh = false } = {}) {
  try {
    const r = await api(fresh ? '/voices?fresh=1' : '/voices');
    voicePick.voices = r.voices || []; voicePick.defaultValue = r.default || null; voicePick.loaded = true;
    voicePick.credits = r.elevenLabsCredits || null;
  } catch (_) {}
  updateVoicePick();
}
/** "84,210 of 100,000 ElevenLabs characters left · resets Nov 3", or '' when the bridge couldn't tell. */
function elCreditsText(c = voicePick.credits) {
  if (!c || !c.limit) return '';
  const n = (x) => Number(x).toLocaleString();
  const reset = c.resetsAt ? ` · resets ${new Date(c.resetsAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}` : '';
  return `${n(c.remaining)} of ${n(c.limit)} ElevenLabs characters left${reset}`;
}
function updateElCredits() {
  const el = $('#elCredits');
  if (!el) return;
  const text = elCreditsText();
  el.hidden = !text;
  $('#elCreditsText').textContent = text;
  // Under 10% left: red, since a render that runs out falls back to a different provider's voice.
  el.classList.toggle('low', !!voicePick.credits && voicePick.credits.remaining < voicePick.credits.limit * 0.1);
  el.title = text ? 'ElevenLabs characters left on the team plan. Each narrated character costs one; lines already voiced are cached and free to re-render.' : '';
}
function currentVoice() {
  const ok = (v) => voicePick.voices.find((x) => x.value === v && x.available);
  return (ok(voicePick.value) || ok(voicePick.defaultValue) || {}).value || '';
}
function updateVoicePick() {
  const sel = $('#voiceSelect');
  if (!sel) return;
  const value = currentVoice();
  const opt = (v) => `<option value="${esc(v.value)}"${v.value === value ? ' selected' : ''}${v.available ? '' : ' disabled'} title="${esc(v.available ? v.detail : v.why || '')}">${esc(v.label)}${v.available ? '' : ' (unavailable)'}</option>`;
  const groups = [...new Set(voicePick.voices.map((v) => v.group || ''))];
  sel.innerHTML = groups.map((g) => {
    const items = voicePick.voices.filter((v) => (v.group || '') === g).map(opt).join('');
    return g ? `<optgroup label="${esc(g)}">${items}</optgroup>` : items;
  }).join('');
  sel.disabled = typeof isRenderingActive !== 'undefined' && !!isRenderingActive;
  const cur = voicePick.voices.find((v) => v.value === value);
  sel.title = cur ? `Narration voice: ${cur.label}${cur.group ? ` · ${cur.group}` : ''} (${cur.detail})` : 'Narration voice for this render';
  const addBtn = $('#voiceAddBtn'); if (addBtn) addBtn.disabled = sel.disabled;
  updateElCredits();
}

// ＋ next to the picker: add an ElevenLabs voice by its ID. The bridge checks the ID against our
// ElevenLabs account and saves it to the shared library, so it appears in every teammate's list.
function openAddVoiceModal() {
  $('#addVoiceForm').reset();
  $('#addVoiceError').hidden = true;
  const credits = elCreditsText();
  $('#addVoiceCredits').hidden = !credits; $('#addVoiceCredits').textContent = credits;
  $('#submitAddVoiceBtn').disabled = false; $('#submitAddVoiceBtn').textContent = 'Add voice';
  $('#addVoiceModal').hidden = false;
  setTimeout(() => $('#addVoiceId').focus(), 0);
}
function closeAddVoiceModal() { $('#addVoiceModal').hidden = true; }
$('#voiceAddBtn').onclick = (e) => { e.preventDefault(); openAddVoiceModal(); };
$('#closeAddVoiceBtn').onclick = closeAddVoiceModal;
$('#cancelAddVoiceBtn').onclick = closeAddVoiceModal;
$('#addVoiceModal').onclick = (e) => { if (e.target.id === 'addVoiceModal') closeAddVoiceModal(); };
$('#addVoiceModal').onkeydown = (e) => { if (e.key === 'Escape') { e.preventDefault(); closeAddVoiceModal(); } };
$('#addVoiceForm').onsubmit = async (e) => {
  e.preventDefault();
  const btn = $('#submitAddVoiceBtn'), err = $('#addVoiceError');
  const voiceId = $('#addVoiceId').value.trim();
  const label = $('#addVoiceLabel').value.trim();
  err.hidden = true;
  btn.disabled = true; btn.textContent = 'Checking…';
  try {
    const r = await api('/voices', { method: 'POST', body: JSON.stringify({ voiceId, label }) });
    await loadVoices({ fresh: true });
    // Select the new voice so the next render (and ▶ sample) uses it.
    voicePick.value = r.value;
    chrome.storage.local.set({ voiceChoice: r.value });
    updateVoicePick();
    if (typeof updateVideoPreviewStale === 'function') updateVideoPreviewStale();
    closeAddVoiceModal();
    toast(`✓ Added ${r.label} to the voice list for everyone`);
  } catch (ex) {
    err.textContent = ex.message || String(ex);
    err.hidden = false;
    btn.disabled = false; btn.textContent = 'Add voice';
  }
};
// ▶ next to the picker: a short fixed sample in the selected voice. Same /preview/narration path and
// cache as the per-step preview, so each voice's sample is generated once and then free.
const VOICE_SAMPLE = 'Welcome to Hadrius Academy. In this video, we\'ll walk through the workflow step by step.';
let voiceSampleAudio = null;
function stopVoiceSample() {
  if (voiceSampleAudio) { voiceSampleAudio.pause(); voiceSampleAudio = null; }
  const b = $('#voicePreviewBtn'); if (b) { b.classList.remove('playing'); b.textContent = '▶'; b.disabled = false; }
}
$('#voicePreviewBtn').onclick = async (e) => {
  e.preventDefault();
  const btn = e.currentTarget;
  if (voiceSampleAudio) return stopVoiceSample();
  if (typeof stopPreview === 'function') stopPreview();
  const voice = currentVoice();
  const label = (voicePick.voices.find((v) => v.value === voice) || {}).label || 'this voice';
  btn.disabled = true; btn.textContent = '…'; btn.title = `Generating a sample of ${label}…`;
  try {
    const r = await api('/preview/narration', { method: 'POST', body: JSON.stringify({ text: VOICE_SAMPLE, voice }) });
    if (!r?.ok) throw new Error(r?.error || 'no audio');
    const audio = new Audio(r.url);
    voiceSampleAudio = audio;
    btn.disabled = false; btn.classList.add('playing'); btn.textContent = '■'; btn.title = `Playing ${label} · click to stop`;
    audio.onended = () => { if (voiceSampleAudio === audio) stopVoiceSample(); };
    await audio.play();
  } catch (err) {
    stopVoiceSample();
    toast(`Couldn't preview ${label}: ${err.message || err}`);
  } finally {
    if (!voiceSampleAudio) btn.title = 'Hear a short sample of this voice';
  }
};

$('#voiceSelect').onchange = (e) => {
  stopVoiceSample();
  voicePick.value = e.target.value;
  chrome.storage.local.set({ voiceChoice: voicePick.value });
  updateVoicePick();
  if (typeof updateVideoPreviewStale === 'function') updateVideoPreviewStale();
};
loadVoices();
// ---- Language (render bar): English (default) or Spanish. Spanish narration/captions/title are a
// translation stored on the SAME script (script.translations.es, English never overwritten), made by
// the bridge's AI (/translate) and edited in the same step editor, which switches to the Spanish text.
// A line whose English changed after translating is flagged, and the bridge refuses to render while
// any line is missing or stale. Spanish renders are video-only (no Pylon) and go to their own Drive file.
// The pick is saved per user, like the voice.
var languageChoice = 'en';
chrome.storage.local.get(['languageChoice'], (r) => {
  if (r?.languageChoice === 'es') languageChoice = 'es';
  if ($('#langSelect')) $('#langSelect').value = languageChoice;
  if (typeof renderSteps === 'function' && state?.steps) renderSteps();
  updateRenderOptions();
});
function uiLang() { return typeof languageChoice !== 'undefined' && languageChoice === 'es' ? 'es' : 'en'; }
// Keep in sync with tools/translation.mjs (hashText / stepKey / stepSource / sourceHash);
// tests/spanish/translation.test.mjs checks they agree.
function trHashText(s) {
  const str = String(s ?? '');
  let a = 0x811c9dc5, b = 0x9747b28c;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    a ^= c; a = Math.imul(a, 0x01000193) >>> 0;
    b ^= c; b = Math.imul(b, 0x01000193) >>> 0; b ^= b >>> 13;
  }
  return (a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0');
}
function trStepKey(step) {
  if (step?.captureId) return `step_${step.captureId}.png`;
  const pre = step?.media?.pre;
  if (pre) return String(pre).split('/').pop();
  return `i${step?.index ?? 0}`;
}
function trStepSource(step) {
  const narration = String(step?.narration || '').trim();
  const cap = String(step?.caption || '').trim();
  return { narration, caption: cap && cap !== narration ? cap : '' };
}
function trTitleHash(t) { return trHashText(String(t || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()); }
function trSourceHash(step) { const { narration, caption } = trStepSource(step); return trHashText(`${narration}\u241e${caption}`); }
function trRenderable(step) { return !!step && step.capture !== false && !!(step.media?.pre || step.captureId); }
function esData() { return state?.script?.translations?.es || {}; }
function esEntry(step) { return esData().steps?.[trStepKey(step)] || null; }
function esTitleSource() { return ($('#scriptName')?.value || '').trim() || 'untitled'; }
/** 'ok' | 'empty' | 'missing' | 'stale' | 'skip' (not in the video) — same rules as translationStatus(). */
function esStepStatus(step) {
  if (!trRenderable(step)) return 'skip';
  const src = trStepSource(step);
  if (!src.narration && !src.caption) return 'empty';
  const e = esEntry(step);
  const has = e && (src.narration ? String(e.narration || '').trim() : String(e.caption || e.narration || '').trim());
  return !has ? 'missing' : e.sourceHash !== trSourceHash(step) ? 'stale' : 'ok';
}
function esTitleStatus() {
  const d = esData();
  return !String(d.title || '').trim() ? 'missing' : d.titleSourceHash !== trTitleHash(esTitleSource()) ? 'stale' : 'ok';
}
function esSummary() {
  const rows = (state?.steps || []).map((s, i) => ({ n: i + 1, st: esStepStatus(s) })).filter((r) => r.st !== 'skip');
  const missing = rows.filter((r) => r.st === 'missing').map((r) => r.n);
  const stale = rows.filter((r) => r.st === 'stale').map((r) => r.n);
  const title = esTitleStatus();
  const lines = rows.filter((r) => r.st !== 'empty').length;
  const parts = [];
  if (title !== 'ok') parts.push(title === 'missing' ? 'title not translated' : 'title changed in English');
  if (missing.length) parts.push(`step${missing.length > 1 ? 's' : ''} ${missing.join(', ')} not translated`);
  if (stale.length) parts.push(`step${stale.length > 1 ? 's' : ''} ${stale.join(', ')} changed in English since translating`);
  return { ready: !parts.length && rows.length > 0, missing, stale, title, lines, done: lines - missing.length - stale.length, problems: parts.join('; ') };
}
/** Save the translation onto the draft script (background state), like any other script edit. */
function saveEsTranslation(next) {
  if (!state.script) state.script = {};
  state.script.translations = { ...(state.script.translations || {}), es: { ...next, updatedAt: new Date().toISOString() } };
  send({ type: 'PANEL_UPDATE_SCRIPT', patch: { translations: state.script.translations } }).catch(() => {});
}
/** An edit (or "Keep as is") is a review: the line now matches the current English. */
function setEsStep(step, patch) {
  const d = esData();
  const key = trStepKey(step);
  const cur = { ...(d.steps?.[key] || {}), ...patch, sourceHash: trSourceHash(step) };
  if (!cur.caption) delete cur.caption;
  saveEsTranslation({ ...d, steps: { ...(d.steps || {}), [key]: cur } });
  updateTranslationBar(); updateRenderOptions();
}
function setEsTitle(title) {
  const d = esData();
  saveEsTranslation({ ...d, title: String(title || '').trim(), titleSourceHash: trTitleHash(esTitleSource()) });
  updateTranslationBar(); updateRenderOptions();
}
var translating = false;
/** Ask the bridge to translate: every missing/stale line (default), all lines, or the given step keys. */
async function translateToSpanish({ only = 'missing', keys = null, statusEl = null } = {}) {
  if (translating) return;
  translating = true;
  const btn = $('#translateBtn');
  if (btn) { btn.disabled = true; btn.textContent = 'Translating…'; }
  if (statusEl) statusEl.textContent = 'Translating…';
  $('#translateStatus').textContent = keys ? '' : 'Translating with AI… this can take a minute.';
  try {
    const script = toScript();
    const r = await api('/translate', { method: 'POST', body: JSON.stringify({ script, language: 'es', only, ...(keys ? { keys } : {}) }) });
    saveEsTranslation(r.translation || {});
    $('#translateStatus').textContent = r.status?.ok ? '✓ Spanish is ready to review.' : (r.status?.problems || '');
    if (statusEl) statusEl.textContent = '';
  } catch (e) {
    $('#translateStatus').textContent = `Couldn't translate: ${e.message || e}`;
    if (statusEl) statusEl.textContent = `Couldn't translate: ${e.message || e}`;
  } finally {
    translating = false;
    renderSteps();
    updateTranslationBar(); updateRenderOptions();
  }
}
function updateTranslationBar() {
  const bar = $('#translationBar');
  if (!bar) return;
  const show = uiLang() === 'es' && (state?.steps?.length || 0) > 0;
  bar.hidden = !show;
  if (!show) return;
  const s = esSummary();
  $('#translationSummary').textContent = s.ready ? `✓ All ${s.lines} lines translated` : `${s.done} of ${s.lines} lines ready`;
  $('#translationSummary').classList.toggle('ready', s.ready);
  const ti = $('#esTitle');
  if (document.activeElement !== ti) ti.value = esData().title || '';
  $('#esTitleSource').textContent = esTitleSource();
  $('#esTitleFlag').hidden = s.title === 'ok';
  $('#esTitleFlag').textContent = s.title === 'missing' ? 'Not translated' : 'English title changed: review';
  $('#esTitleKeep').hidden = s.title !== 'stale';
  const btn = $('#translateBtn');
  if (!translating) {
    const todo = s.missing.length + s.stale.length + (s.title !== 'ok' ? 1 : 0);
    btn.disabled = false;
    btn.textContent = s.done === 0 && s.title === 'missing' ? '✨ Translate to Spanish' : todo ? `✨ Translate ${todo} remaining` : '✨ Re-translate everything';
    btn.dataset.only = todo ? 'missing' : 'all';
    btn.className = todo ? 'primary' : 'secondary';
  }
}
async function refreshModulePick() {
  if (!(state.steps?.length)) return updateModulePick();
  const script = toScript();
  // Ask what the bridge would pick on its own, so choosing that value again clears the override.
  script.module = selected?.module || state.script?.module || '';
  if (modulePick.override && script.module === modulePick.override) script.module = '';
  const key = JSON.stringify([currentRecId(), script.name, script.module, state.steps.length]);
  if (modulePick.key === key) return updateModulePick();
  modulePick.key = key;
  try {
    const r = await api('/resolve-module', { method: 'POST', body: JSON.stringify({ script }) });
    if (modulePick.key !== key) return;
    modulePick.resolved = r?.module || null; modulePick.source = r?.source || null;
    modulePick.modules = r?.modules || modulePick.modules;
  } catch (_) { modulePick.key = null; }
  updateModulePick();
}
$('#moduleSelect').onchange = (e) => {
  const m = e.target.value;
  modulePick.override = m && m !== modulePick.resolved ? m : null;
  modulePick.forRec = currentRecId();
  send({ type: 'PANEL_UPDATE_SCRIPT', patch: { module: modulePick.override ? m : (state.script?.module || '') } }).catch(() => {});
  updateModulePick();
  try { updateVideoPreviewStale(); } catch (_) {}
};
async function refreshPublishLinks() {
  refreshModulePick().catch(() => {});
  const name = ($('#scriptName').value || '').trim();
  if (!name) { Object.assign(publishLinks, { name: null, drive: null, pylon: null }); return updateRenderOptions(); }
  if (publishLinks.name === name) return;
  publishLinks.name = name;
  try {
    const r = await api(`/publish-links/${encodeURIComponent(name)}`);
    if (publishLinks.name !== name) return;
    publishLinks.drive = r?.drive || null; publishLinks.pylon = r?.pylon || null; publishLinks.driveEs = r?.driveEs || null;
  } catch (_) { publishLinks.drive = publishLinks.pylon = publishLinks.driveEs = null; }
  updateRenderOptions();
}
$('#scriptName').addEventListener('change', () => { publishLinks.name = null; refreshPublishLinks(); });
$('#renderBtn').onclick = () => (uiLang() === 'es'
  ? renderVideo('video', renderChoice.drive, 'es')
  : renderVideo(renderChoice.out, renderChoice.out !== 'pylon' && renderChoice.drive));
$('#langSelect').onchange = (e) => {
  languageChoice = e.target.value === 'es' ? 'es' : 'en';
  chrome.storage.local.set({ languageChoice });
  renderSteps();
  updateRenderButtons();
};
$('#translateBtn').onclick = (e) => {
  e.preventDefault();
  const only = e.currentTarget.dataset.only || 'missing';
  if (only === 'all' && !confirm('Re-translate every line? This replaces the Spanish text, including your edits.')) return;
  translateToSpanish({ only });
};
$('#esTitle').onchange = (e) => setEsTitle(e.target.value);
$('#esTitleKeep').onclick = (e) => { e.preventDefault(); setEsTitle(esData().title || ''); };
// The Spanish title is checked against the English title; renaming makes it stale.
$('#scriptName').addEventListener('change', () => { updateTranslationBar(); updateRenderButtons(); });
$('#downloadBtn').onclick = exportScript;

$('#viewFinderLink').onclick = async (e) => {
  e.preventDefault();
  await send({ type: 'PANEL_RENDER_OPEN' });
};

$('#pylonArticleLink').onclick = (e) => {
  e.preventDefault();
  const url = $('#pylonArticleLink').href;
  if (url) chrome.tabs.create({ url });
};

$('#driveVideoLink').onclick = (e) => {
  e.preventDefault();
  const url = $('#driveVideoLink').href;
  if (url) chrome.tabs.create({ url });
};

$('#dismissResetBtn').onclick = resetRecordingSession;
$('#renderReadyDismissBtn').onclick = hideRenderReadyBanner;

$('#refreshWorkflowsBtn').onclick = async () => {
  const btn = $('#refreshWorkflowsBtn');
  btn.classList.add('refreshing');
  try {
    await refreshAll(true);
  } finally {
    setTimeout(() => btn.classList.remove('refreshing'), 400);
  }
};

$('#pylonSearch').oninput = renderPylonArticles;

$('#refreshPylonBtn').onclick = async () => {
  const btn = $('#refreshPylonBtn');
  btn.classList.add('refreshing');
  try {
    await refreshAll();
  } finally {
    setTimeout(() => btn.classList.remove('refreshing'), 400);
  }
};

let toastTimer = null;
function toast(message) {
  const el = $('#toast');
  if (!el) return;
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3000);
}

async function takeUiScreenshot() {
  const camBtn = $('#floatingCameraBtn');
  if (camBtn) camBtn.style.display = 'none';

  const t = $('#toast');
  if (t) t.hidden = true;

  let shutter = document.getElementById('cameraShutterFlash');
  if (!shutter) {
    shutter = document.createElement('div');
    shutter.id = 'cameraShutterFlash';
    shutter.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;background:#fff;opacity:0;pointer-events:none;z-index:999999;transition:opacity 0.15s ease-out;';
    document.body.appendChild(shutter);
  }

  try {
    if (typeof html2canvas === 'undefined') {
      throw new Error('html2canvas is not loaded');
    }

    await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 40)));

    const canvas = await html2canvas(document.documentElement, {
      scale: 2,
      useCORS: true,
      logging: false,
      backgroundColor: '#f4f7f5',
      ignoreElements: (el) => el.id === 'floatingCameraBtn' || el.id === 'cameraShutterFlash' || el.id === 'toast'
    });

    shutter.style.opacity = '0.6';
    setTimeout(() => { shutter.style.opacity = '0'; }, 150);

    const now = new Date();
    const timestamp = now.toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const filename = `hadrius-studio-ui-${timestamp}.png`;

    canvas.toBlob(async (blob) => {
      if (!blob) throw new Error('Failed to create image blob');
      let copied = false;
      try {
        if (navigator.clipboard && window.ClipboardItem) {
          await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
          copied = true;
        }
      } catch (clipErr) {
        console.warn('Clipboard write failed:', clipErr);
      }

      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);

      toast(copied ? '📸 Screenshot copied to clipboard & downloaded!' : '📸 Screenshot downloaded!');
    }, 'image/png');
  } catch (err) {
    console.error('UI screenshot failed:', err);
    toast(`Screenshot failed: ${err.message}`);
  } finally {
    if (camBtn) camBtn.style.display = '';
  }
}

const camBtn = $('#floatingCameraBtn');
if (camBtn) {
  camBtn.addEventListener('click', (e) => {
    e.preventDefault();
    takeUiScreenshot();
  });
}

// The floating camera button is hidden by default. Alt+S still takes a UI screenshot;
// Alt+Shift+C shows or hides the button (remembered across sessions).
function applyCameraButtonPref(show) { document.body.classList.toggle('show-camera-btn', !!show); }
chrome.storage.local.get(['showCameraBtn'], (r) => applyCameraButtonPref(r?.showCameraBtn));
window.addEventListener('keydown', (e) => {
  if (e.altKey && e.shiftKey && (e.key === 'c' || e.key === 'C' || e.code === 'KeyC')) {
    e.preventDefault();
    const show = !document.body.classList.contains('show-camera-btn');
    applyCameraButtonPref(show);
    chrome.storage.local.set({ showCameraBtn: show });
    if (typeof toast === 'function') toast(show ? 'Camera button on (Alt+Shift+C to hide)' : 'Camera button off (Alt+Shift+C to show)');
    return;
  }
  if (e.altKey && (e.key === 's' || e.key === 'S' || e.code === 'KeyS')) {
    e.preventDefault();
    takeUiScreenshot();
  }
});

chrome.runtime.onMessage.addListener((message) => {
  if (message.type === 'KB_STEPS_UPDATED') loadState();
  if (message.type === 'KB_RECORDING') {
    state.recording = !!message.recording;
    updateRecordingButtons();
  }
});

// Claude CLI / hadrius-codebase MCP indicators in the header — every AI feature (narration, plan
// grounding, recording decisions) depends on both, and each expires silently (separate OAuth
// sessions), so a red dot with the exact terminal fix on hover beats discovering it mid-recording.
function renderToolStatus(dotEl, tooltipEl, label, state, iconName) {
  dotEl.src = `icons/status/${iconName}-${state.connected ? 'connected' : 'disconnected'}.svg`;
  if (state.connected) {
    tooltipEl.textContent = `${label}: connected.`;
  } else {
    tooltipEl.textContent = '';
    tooltipEl.append(state.detail || `${label} is not connected.`);
    if (state.fixCommand) {
      tooltipEl.append('\n');
      const code = document.createElement('code');
      code.textContent = state.fixCommand;
      tooltipEl.append(code);
    }
  }
}
async function refreshToolStatus(fresh) {
  try {
    const s = await api(`/status/tools${fresh ? '?fresh=1' : ''}`);
    // Claude is the only AI provider: connected, or a red "Claude not connected" with the fix on hover.
    const claude = s.claude || { connected: false };
    const claudeOk = !!claude.connected;
    renderToolStatus($('#claudeDot'), $('#claudeTooltip'), 'Claude', {
      ...claude,
      detail: claude.detail || "Claude isn't connected on this Mac. In Terminal run `claude auth login` and sign in, then click Update in Studio (or restart the bridge).",
      fixCommand: claude.fixCommand || 'claude',
    }, 'claude');
    $('#claudeToolStatus')?.classList.toggle('bad', !claudeOk);
    const lbl = $('#claudeLabel');
    if (lbl) lbl.textContent = claudeOk ? 'Claude' : 'Claude not connected';
    renderToolStatus($('#codebaseDot'), $('#codebaseTooltip'), 'Codebase', s.codebase, 'codebase');
    if (s.drive) renderToolStatus($('#driveDot'), $('#driveTooltip'), 'Drive', s.drive, 'drive');
    if (s.pylon) renderToolStatus($('#pylonDot'), $('#pylonTooltip'), 'Pylon', s.pylon, 'pylon');
  } catch (_) { /* bridge unreachable — leave the bridgeDot check below to surface that */ }
}

// Version line under the wordmark — compares this install's git HEAD to origin/main (not just the
// package.json number, which can lag a real change), so "up to date" actually means it.
async function refreshVersionStatus(fresh) {
  const lineEl = $('#appVersionLine');
  const textEl = $('#appVersionText');
  const tooltipEl = $('#appVersionTooltip');
  if (!lineEl || !textEl) return;
  if (typeof updateRun !== 'undefined' && updateRun && (updateRun.active || updateRun.done)) return;
  try {
    const v = await api(`/version${fresh ? '?fresh=1' : ''}`);
    textEl.textContent = `v${v.version}`;
    if (v.upToDate === false) {
      lineEl.classList.add('outdated');
      const behind = v.notGit ? 'This copy was installed from a zip, so it can\'t track updates yet'
        : v.commitsBehind ? `${v.commitsBehind} commit${v.commitsBehind === 1 ? '' : 's'} behind` : 'behind origin/main';
      const latest = v.latestVersion && v.latestVersion !== v.version ? ` (latest: v${v.latestVersion})` : '';
      tooltipEl.textContent = '';
      tooltipEl.append(`${behind}${latest}. Click to update now (runs update.sh in the background).`);
    } else {
      lineEl.classList.remove('outdated');
      tooltipEl.textContent = v.upToDate === null
        ? (v.checkError ? `Could not check for updates: ${v.checkError}` : 'Could not check for updates.')
        : 'Up to date with origin/main.';
    }
  } catch (_) { /* bridge unreachable — leave whatever was last shown */ }
}

// ---- One-click update: clicking the "update available" pill runs update.sh via the bridge. The
// bridge restarts partway through (setup.sh reloads it), so polling tolerates it being down.
var updateRun = { active: false, done: false };
function setUpdatePill(text, cls) {
  const lineEl = $('#appVersionLine');
  lineEl.classList.remove('outdated', 'updating', 'updated', 'update-failed');
  if (cls) lineEl.classList.add(cls);
  lineEl.dataset.pill = text || '';
}
async function startUpdate() {
  if (!confirm('Update Hadrius Studio now?\n\nThis runs update.sh in the background. The bridge restarts for a few seconds, and any unsaved edits in the panel should be saved first.')) return;
  try {
    await api('/update', { method: 'POST' });
  } catch (e) { return alert(`Couldn't start the update: ${e.message}`); }
  updateRun.active = true;
  setUpdatePill('updating…', 'updating');
  $('#appVersionTooltip').textContent = 'Running update.sh in the background…';
  const started = Date.now();
  const poll = async () => {
    let st = null;
    try { st = await api('/update/status'); } catch (_) { /* bridge restarting */ }
    if (st?.log) $('#appVersionTooltip').textContent = st.log.split('\n').filter(Boolean).slice(-4).join('\n');
    if (st && st.exitCode !== null && st.exitCode !== undefined) {
      updateRun.active = false;
      if (st.exitCode === 0) {
        updateRun.done = true;
        setUpdatePill('updated · click to reload', 'updated');
        $('#appVersionTooltip').textContent = 'Update complete. Click to reload the extension and pick up the new version.';
        refreshToolStatus(true);
      } else {
        setUpdatePill('update failed', 'update-failed');
        $('#appVersionTooltip').textContent = `update.sh exited with code ${st.exitCode}. Last lines:\n${st.log.split('\n').filter(Boolean).slice(-6).join('\n')}\nFull log: out/_update/update.log`;
      }
      return;
    }
    if (Date.now() - started > 15 * 60000) {
      updateRun.active = false;
      setUpdatePill('update timed out', 'update-failed');
      return;
    }
    setTimeout(poll, 3000);
  };
  setTimeout(poll, 2000);
}
$('#appVersionLine').addEventListener('click', () => {
  const lineEl = $('#appVersionLine');
  if (updateRun.done) return chrome.runtime.reload();
  if (updateRun.active) return;
  if (lineEl.classList.contains('outdated') || lineEl.classList.contains('update-failed')) startUpdate();
});

// The version line is filled first (one fast GET), not after the whole panel loads; it showed 'v…' for seconds.
(async()=>{refreshVersionStatus(true);try{const health=await api('/health');if(health.product==='hadrius-studio-beta'){$('#bridgeDot').src='icons/status/bridge-connected.svg';$('#bridgeTooltip').textContent='Bridge: connected (port 8787).';}else throw new Error('The bridge on port 8787 is not Hadrius Studio Lite.');}catch(e){$('#syncStatus').textContent=`${e.message} Stop it and run npm start from hadrius-studio-beta.`;$('#bridgeDot').src='icons/status/bridge-disconnected.svg';$('#bridgeTooltip').textContent=`${e.message} Run npm start from hadrius-studio-beta, or bash update.sh if it's not running as a service.`;}await initManualLinks();await loadState();await refreshAll();checkRender();refreshToolStatus(true);setInterval(()=>refreshToolStatus(false),45000);setInterval(()=>refreshVersionStatus(false),5*60000);})();

// ---- Updates: weekly drift jobs awaiting a human decision (same jobs as the Slack approval posts).
// The bridge proxies the shared drift-job service (GET /drift/jobs) and decides as this machine's
// STUDIO_USER (POST /drift/jobs/:id/decision, compare-and-set: the first decision wins).
const driftUpdates = { jobs: [], error: null, busy: new Set(), loaded: false };
const DRIFT_OPEN = ['pending_approval', 'needs_rerecord', 'in_progress'];
const driftWhen = (iso) => { if (!iso) return ''; const d = new Date(iso); return isNaN(d) ? '' : d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }); };
const driftMmss = (s) => (s == null ? '?' : `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`);
const driftHref = (u) => (/^https?:\/\//.test(String(u || '')) ? String(u) : null);
function driftStatusText(j) {
  const by = (name, via) => `${esc(name || 'someone')}${via === 'slack' ? ' in Slack' : via === 'extension' ? ' in Studio' : ''}`;
  const at = (iso) => (iso ? ` · ${esc(driftWhen(iso))}` : '');
  const note = j.decision_note ? `<span class="drift-note">“${esc(j.decision_note)}”</span>` : '';
  switch (j.status) {
    case 'pending_approval': return '';
    case 'needs_rerecord': return '';
    case 'approved': return `✅ Approved by ${by(j.decided_by, j.decided_via)}${at(j.decided_at)} — queued for update${note}`;
    case 'denied': return `🚫 Denied by ${by(j.decided_by, j.decided_via)}${at(j.decided_at)}${note}`;
    case 'in_progress': return j.kind === 'manual_rerecord' ? `🎬 ${esc(j.claimed_by || 'Someone')} is re-recording this${at(j.claimed_at)}` : '⚙️ Update in progress';
    case 'published': return j.local?.rolledBackAt ? `↩️ Update published, then undone${at(j.local.rolledBackAt)}` : '🚀 Updated video published';
    case 'failed': return '⚠️ Update failed';
    case 'rerecorded': return `✅ Re-recorded — marked by ${by(j.decided_by, j.decided_via)}${at(j.decided_at)}${note}`;
    case 'dismissed': return `🗑️ Dismissed by ${by(j.decided_by, j.decided_via)}${at(j.decided_at)}${note}`;
    default: return esc(j.status);
  }
}
function driftShot(j, c, which) {
  const label = which === 'before' ? 'Before (current video)' : 'After (live UI today)';
  if (!c[which]?.path) return `<div class="drift-shot">${label}<div class="drift-noimg">No screenshot</div></div>`;
  const src = `${BRIDGE}/drift/jobs/${encodeURIComponent(j.id)}/evidence/${encodeURIComponent(c.step)}/${which}`;
  const fallback = j.slack_ts ? 'Not on this machine — see the Slack thread' : 'Not on this machine';
  if (c.localEvidence && c.localEvidence[which] === false) return `<div class="drift-shot">${label}<div class="drift-noimg">${esc(fallback)}</div></div>`;
  return `<div class="drift-shot">${label}<img loading="lazy" alt="${esc(label)} step ${esc(c.step)}" src="${esc(src)}" data-fallback="${esc(fallback)}"></div>`;
}
function driftStepHtml(j, c) {
  const chips = (c.changeTypes || []).map((t) => `<span class="drift-chip ${esc(t)}">${esc(t)}</span>`).join('');
  const why = (c.why || []).length ? `<ul>${c.why.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>` : '';
  let narr = '';
  if ((c.changeTypes || []).includes('narration')) narr = `<div class="drift-narr old">${esc(c.oldNarration || '(none)')}</div><div class="drift-narr new">${esc(c.newNarration || '(none)')}</div>`;
  else if (c.narrationFlagged) narr = `<div class="drift-narr old" style="text-decoration:none">⚠️ Narration flagged, no replacement proposed: ${esc(c.oldNarration || '(none)')}</div>`;
  else if (c.oldNarration) narr = `<div class="drift-narr same">Narration unchanged: “${esc(c.oldNarration)}”</div>`;
  return `<div class="drift-step"><div class="drift-step-head">Step ${esc(c.step)} ${chips}</div><div class="drift-why">${why}</div>
    <div class="drift-shots">${driftShot(j, c, 'before')}${driftShot(j, c, 'after')}</div>${narr}</div>`;
}
function driftJobHtml(j) {
  const d = j.details || {}; const v = d.video || {}; const u = d.untouched || {}; const det = d.detection || {};
  const manual = j.kind === 'manual_rerecord';
  const open = DRIFT_OPEN.includes(j.status);
  const links = [driftHref(d.links?.drive) && `<a href="${esc(d.links.drive)}" target="_blank" rel="noopener">Drive video</a>`, driftHref(d.links?.pylon) && `<a href="${esc(d.links.pylon)}" target="_blank" rel="noopener">Pylon article</a>`].filter(Boolean).join('');
  const prs = (det.prs || []).filter((p) => p && (p.url || p.number)).map((p) => driftHref(p.url) ? `<a href="${esc(p.url)}" target="_blank" rel="noopener">#${esc(p.number ?? '?')}${p.title ? ` ${esc(p.title)}` : ''}</a>` : `#${esc(p.number)}`);
  const why = [
    prs.length ? `<li>Triggered by merged PR ${prs.join(', ')}</li>` : '',
    `<li>The weekly check replayed this walkthrough on the live ${esc(String(det.tenantName || 'Hadrius Academy').replace(/^Hadrius /, ''))} UI${det.runAt ? ` (${esc(driftWhen(det.runAt))})` : ''} and compared each screenshot with the recording.</li>`,
    ...(d.reasons || []).slice(0, 8).map((r) => `<li>${esc(r)}</li>`),
  ].join('');
  const rerecord = manual && (d.rerecordReason || []).length ? `<div class="drift-why"><div class="drift-section-title">Why it can't be updated automatically</div><ul>${d.rerecordReason.map((r) => `<li>${esc(r)}</li>`).join('')}</ul></div>` : '';
  const keep = manual ? '' : `<div class="drift-keep"><div class="drift-section-title">What stays untouched</div><ul>
      <li>Unchanged steps: ${esc((u.steps || []).join(', ') || 'none')}</li>
      ${u.framesPreservedPct != null ? `<li>≈${esc(u.framesPreservedPct)}% of the video's frames preserved</li>` : ''}
      ${u.oldDurationSec != null ? `<li>Duration ${esc(driftMmss(u.oldDurationSec))} → ${esc(driftMmss(u.newDurationSec))}</li>` : ''}
      ${(u.unverified || []).length ? `<li>Not verified, left as-is: step ${u.unverified.map((x) => esc(x.step)).join(', ')}</li>` : ''}
      <li>ElevenLabs: ≈${esc((d.elevenLabsChars || 0).toLocaleString())} characters to re-voice</li></ul></div>`;
  // Preview-bound approval: the exact certified file Approve publishes (bridge streams it only while its sha256 matches).
  const preview = !manual && d.preview?.sha256
    ? `<div class="drift-preview"><div class="drift-section-title">▶️ Watch before approving: Approve publishes exactly this file</div>
      <video controls preload="metadata" style="width:100%;border-radius:6px;background:#000" src="${esc(`${BRIDGE}/drift/jobs/${encodeURIComponent(j.id)}/preview`)}"></video>
      <div class="drift-meta"><span>sha256 ${esc(String(d.preview.sha256).slice(0, 12))}</span>${j.slack_ts ? '<span>Also the first reply in the Slack thread</span>' : ''}</div></div>`
    : '';
  const busy = driftUpdates.busy.has(j.id);
  let actions = '';
  if (open) {
    const btns = manual
      ? (j.status === 'needs_rerecord' ? `<button class="primary" data-drift="claim">🙋 I'll re-record it</button>` : '') + `<button class="secondary" data-drift="rerecorded">✅ Mark re-recorded</button><button class="secondary" data-drift="dismiss">Dismiss</button>`
      : (j.status === 'pending_approval' ? `<button class="primary" data-drift="approve">✅ Approve</button><button class="danger" data-drift="deny">🚫 Deny</button>` : '');
    if (btns) actions = `<div class="drift-actions" data-id="${esc(j.id)}">${manual && j.status === 'needs_rerecord' ? '' : `<input type="text" class="drift-note-input" maxlength="1000" placeholder="Note (optional)${manual ? '' : ', e.g. why you denied it'}">`}${btns.replace(/<button /g, `<button ${busy ? 'disabled ' : ''}`)}<span class="drift-action-error" hidden></span></div>`;
  }
  if (j.status === 'published' && j.local?.canRollback) {
    actions = `<div class="drift-actions" data-id="${esc(j.id)}"><button class="secondary" data-drift="undo" ${busy ? 'disabled' : ''} title="Restore the previous Drive revision, Pylon article body and shared script">↩️ Undo update</button><span class="drift-action-error" hidden></span></div>`;
  }
  const status = driftStatusText(j);
  return `<div class="drift-job${open ? ' pending' : ''}" data-id="${esc(j.id)}">
    <div class="drift-job-top"><div class="drift-job-title">${esc(v.title || j.video_title || j.video_name)}</div><span class="drift-kind ${manual ? 'manual' : 'auto'}">${manual ? 'Needs re-record' : 'Update proposed'}</span></div>
    <div class="drift-meta">${v.module ? `<span>${esc(v.module)}</span>` : ''}<span>${esc((d.changes || []).length)} step(s)</span><span>found ${esc(driftWhen(j.created_at))}</span>${links}</div>
    ${status ? `<div class="drift-status ${esc(j.status)}">${status}</div>` : ''}
    <details${open ? ' open' : ''}><summary>Details</summary><div class="drift-body">
      ${preview}<div class="drift-why"><div class="drift-section-title">Why it needs updating</div><ul>${why}</ul></div>${rerecord}
      <div class="drift-section-title">${manual ? 'Steps with evidence' : 'Exactly what will change'}</div>
      ${(d.changes || []).map((c) => driftStepHtml(j, c)).join('')}
      ${keep}
    </div></details>
    ${actions}
  </div>`;
}
function renderDriftUpdates() {
  const jobs = driftUpdates.jobs;
  const pending = jobs.filter((j) => j.status === 'pending_approval' || j.status === 'needs_rerecord').length;
  const btn = $('#driftUpdatesBtn'); const cnt = $('#driftUpdatesCount');
  if (btn) { btn.hidden = !jobs.length; btn.classList.toggle('has-pending', pending > 0); btn.title = pending ? `${pending} video update(s) waiting for a decision` : 'Video updates from the weekly drift check'; }
  if (cnt) { cnt.hidden = !pending; cnt.textContent = pending; }
  const mc = $('#driftUpdatesModalCount'); if (mc) { mc.hidden = !pending; mc.textContent = `${pending} pending`; }
  const err = $('#driftUpdatesError'); if (err) { err.hidden = !driftUpdates.error; err.textContent = driftUpdates.error || ''; }
  const list = $('#driftUpdatesList'); if (!list || $('#driftUpdatesModal').hidden) return;
  const openJobs = jobs.filter((j) => DRIFT_OPEN.includes(j.status)); const done = jobs.filter((j) => !DRIFT_OPEN.includes(j.status));
  list.innerHTML = (openJobs.length ? openJobs.map(driftJobHtml).join('') : `<div class="drift-empty">${driftUpdates.loaded ? 'Nothing waiting for review. 🎉' : 'Loading…'}</div>`)
    + (done.length ? `<div class="drift-subhead">Recently decided</div>${done.slice(0, 15).map(driftJobHtml).join('')}` : '');
  list.querySelectorAll('img[data-fallback]').forEach((img) => { img.onerror = () => { const d = document.createElement('div'); d.className = 'drift-noimg'; d.textContent = img.dataset.fallback; img.replaceWith(d); }; img.onclick = () => window.open(img.src, '_blank'); });
  // Arrived from Slack's "Open in Studio": expand and scroll to that job once it's in the list.
  if (driftUpdates.focus) {
    const card = list.querySelector(`.drift-job[data-id="${CSS.escape(driftUpdates.focus)}"]`);
    if (card) {
      driftUpdates.focus = null;
      const det = card.querySelector('details'); if (det) det.open = true;
      card.classList.add('focused'); card.scrollIntoView({ block: 'start', behavior: 'smooth' });
      setTimeout(() => card.classList.remove('focused'), 2500);
    } else if (driftUpdates.loaded && !driftUpdates.focusMissShown) {
      driftUpdates.focusMissShown = true;
      toast('That update isn\'t in the list any more (it may have been decided long ago).');
    }
  }
}
/** Open the Updates modal on one job (from the Slack landing page via background.js + storage.session). */
function focusDriftJob(id) {
  driftUpdates.focus = id; driftUpdates.focusMissShown = false;
  openDriftUpdates();
}
if (!STUDIO_EMBED) chrome.storage.session.get(['pendingDriftJob'], (r) => {
  const p = r?.pendingDriftJob;
  if (p?.id && Date.now() - (p.at || 0) < 60_000) { chrome.storage.session.remove('pendingDriftJob'); focusDriftJob(p.id); }
});
chrome.storage.onChanged.addListener((changes, area) => {
  const p = !STUDIO_EMBED && area === 'session' && changes.pendingDriftJob?.newValue;
  if (p?.id) { chrome.storage.session.remove('pendingDriftJob'); focusDriftJob(p.id); }
});
async function loadDriftJobs() {
  try {
    const r = await api('/drift/jobs?limit=50');
    driftUpdates.jobs = r.jobs || []; driftUpdates.error = null;
  } catch (e) { driftUpdates.error = e.message || String(e); }
  driftUpdates.loaded = true;
  renderDriftUpdates();
}
async function decideDriftJob(id, decision, note, row) {
  const job = driftUpdates.jobs.find((j) => j.id === id);
  const errEl = row?.querySelector('.drift-action-error');
  driftUpdates.busy.add(id); row?.querySelectorAll('button').forEach((b) => { b.disabled = true; });
  try {
    const r = await fetch(`${BRIDGE}/drift/jobs/${encodeURIComponent(id)}/decision`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision, note: note || null, expectedVersion: job?.version ?? null }) });
    const body = await r.json().catch(() => ({}));
    if (!r.ok || body.ok === false) {
      if (body.job) driftUpdates.jobs = driftUpdates.jobs.map((j) => (j.id === id ? body.job : j));
      throw new Error((body.error || `Bridge returned HTTP ${r.status}`).replace(/<@(\w+)>/g, 'a teammate in Slack'));
    }
    driftUpdates.jobs = driftUpdates.jobs.map((j) => (j.id === id ? body.job : j));
    toast({ approve: '✓ Approved — queued for update', deny: 'Update denied', claim: '✓ Claimed — it\'s yours to re-record', rerecorded: '✓ Marked re-recorded', dismiss: 'Dismissed' }[decision] || '✓ Saved');
    driftUpdates.busy.delete(id); renderDriftUpdates();
  } catch (e) {
    driftUpdates.busy.delete(id); renderDriftUpdates();
    // The card was re-rendered (and may have moved to "Recently decided"): show the reason on the fresh card.
    const card = $(`#driftUpdatesList .drift-job[data-id="${CSS.escape(id)}"]`);
    const slot = card?.querySelector('.drift-action-error');
    if (slot) { slot.textContent = e.message; slot.hidden = false; }
    else if (card) (card.querySelector('.drift-status') || card.querySelector('.drift-meta')).insertAdjacentHTML('afterend', `<div class="drift-action-error">${esc(e.message)}</div>`);
    else if (errEl) { errEl.textContent = e.message; errEl.hidden = false; }
  }
}
/** Undo a published drift update on the machine that published it (bridge POST /drift/jobs/:id/rollback). */
async function undoDriftJob(id, row) {
  const errEl = row?.querySelector('.drift-action-error');
  driftUpdates.busy.add(id); row?.querySelectorAll('button').forEach((b) => { b.disabled = true; });
  try {
    const r = await fetch(`${BRIDGE}/drift/jobs/${encodeURIComponent(id)}/rollback`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const body = await r.json().catch(() => ({}));
    if (!r.ok || !body.ok) throw new Error(body.error || (body.steps ? `Undo incomplete: ${Object.entries(body.steps).map(([k, v]) => `${k}: ${v.ok ? 'restored' : v.conflict || v.error}`).join('; ')}` : `Bridge returned HTTP ${r.status}`));
    toast('↩️ Update undone — previous video, article and script restored');
    driftUpdates.busy.delete(id); await loadDriftJobs();
  } catch (e) {
    driftUpdates.busy.delete(id); renderDriftUpdates();
    const slot = $(`#driftUpdatesList .drift-job[data-id="${CSS.escape(id)}"] .drift-action-error`) || errEl;
    if (slot) { slot.textContent = e.message; slot.hidden = false; } else toast(e.message);
  }
}
function openDriftUpdates() { $('#driftUpdatesModal').hidden = false; renderDriftUpdates(); loadDriftJobs(); }
function closeDriftUpdates() { $('#driftUpdatesModal').hidden = true; }
$('#driftUpdatesBtn').onclick = openDriftUpdates;
$('#closeDriftUpdatesBtn').onclick = closeDriftUpdates;
$('#driftUpdatesModal').onclick = (e) => {
  if (e.target.id === 'driftUpdatesModal') return closeDriftUpdates();
  const b = e.target.closest('button[data-drift]'); if (!b) return;
  const row = b.closest('.drift-actions'); const decision = b.dataset.drift;
  const note = row.querySelector('.drift-note-input')?.value.trim() || '';
  if (decision === 'dismiss' && !confirm('Dismiss this re-record request? It won\'t be raised again for the same drift.')) return;
  if (decision === 'undo') { if (confirm('Undo this update? The previous video revision, Pylon article body and script come back.')) undoDriftJob(row.dataset.id, row); return; }
  decideDriftJob(row.dataset.id, decision, note, row);
};
$('#driftUpdatesModal').onkeydown = (e) => { if (e.key === 'Escape') { e.preventDefault(); closeDriftUpdates(); } };
setTimeout(loadDriftJobs, 2500);
setInterval(() => { if (!document.hidden) loadDriftJobs(); }, 5 * 60000);
