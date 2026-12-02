// Studio page (studio.html): the "Connectors" pill next to "Bridge connected" and its modal. One status list for
// everything Studio depends on (the bridge itself, then GET /connectors on the bridge: tools/connectors.mjs), with a
// Connect action for each one that is not connected. The dot is green when all are connected, red when none are (or the
// bridge is down), yellow otherwise. Polls every 60 s (one request in flight) and every 3 s for up to 3 minutes after a
// Connect. Secrets typed here are sent once and cleared from the field; the bridge never sends them back.
(() => {
  const BR = typeof BRIDGE === 'string' ? BRIDGE : 'http://127.0.0.1:8787';
  const q = (s, root = document) => root.querySelector(s);
  const h = (v = '') => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const BRIDGE_FIX = 'launchctl kickstart -k gui/$(id -u)/com.kbstudio.aibridge';
  const SHORT = { bridge: 'Bridge', claude: 'Claude', codebase: 'Codebase MCP', drive: 'Drive', pylon: 'Pylon', elevenlabs: 'ElevenLabs', signin: 'Hadrius sign-in' };
  const ICON = { bridge: 'status/bridge', claude: 'status/claude', codebase: 'status/codebase', drive: 'status/drive', pylon: 'status/pylon', elevenlabs: 'elevenlabs.png', signin: 'favicon.png' };
  const ORDER = ['bridge', 'claude', 'codebase', 'drive', 'pylon', 'elevenlabs', 'signin'];
  const FAST_MS = 3000, FAST_FOR_MS = 3 * 60 * 1000, SLOW_MS = 60000;

  const st = { bridge: null, data: null, inFlight: null, fast: null, notes: {}, open: false, form: null, lastFocus: null, timer: null };

  // ---------------------------------------------------------------- data
  async function getJson(path, timeoutMs = 15000) {
    const ctrl = new AbortController(), t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const r = await fetch(`${BR}${path}`, { cache: 'no-store', signal: ctrl.signal });
      const body = await r.json().catch(() => null);
      return { status: r.status, body };
    } finally { clearTimeout(t); }
  }
  async function postJson(path, body) {
    const r = await fetch(`${BR}${path}`, { method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
    const data = await r.json().catch(() => null);
    return { status: r.status, body: data };
  }
  /** One request in flight: a second call while one runs waits for it (a fresh request after a plain one runs next). */
  function refresh(fresh = '') {
    if (st.inFlight) {
      if (!fresh) return st.inFlight;
      return st.inFlight.then(() => refresh(fresh));
    }
    st.inFlight = (async () => {
      let bridgeOk = false;
      try { const r = await getJson('/health', 8000); bridgeOk = r.status === 200 && r.body?.ok === true; } catch (_) { bridgeOk = false; }
      st.bridge = { status: bridgeOk ? 'connected' : 'disconnected', checkedAt: new Date().toISOString() };
      if (bridgeOk) {
        try {
          const r = await getJson(`/connectors${fresh ? `?fresh=${encodeURIComponent(fresh)}` : ''}`, 30000);
          st.data = r.status === 200 && r.body?.ok ? r.body : { old: r.status === 404, connectors: [] };
        } catch (_) { st.data = { failed: true, connectors: [] }; }
      } else st.data = null;
      render();
    })().finally(() => { st.inFlight = null; });
    return st.inFlight;
  }
  function rows() {
    const list = [{ id: 'bridge', name: 'Bridge', purpose: "Studio's local service on this Mac. Everything else is checked through it.", status: st.bridge?.status || 'unknown', checkedAt: st.bridge?.checkedAt,
      detail: st.bridge?.status === 'connected' ? 'The bridge is answering on this Mac.' : st.bridge ? 'The bridge is not answering. It runs as the launchd service com.kbstudio.aibridge. Restart it in Terminal, or run bash update.sh in the Studio folder.' : 'Checking…' }];
    const byId = new Map((st.data?.connectors || []).map((c) => [c.id, c]));
    for (const id of ORDER.slice(1)) {
      const c = byId.get(id);
      if (c) list.push(c);
      else {
        const why = !st.bridge ? 'Checking…' : st.bridge.status !== 'connected' ? 'Not checked: the bridge is not answering.'
          : st.data?.old ? 'Not checked: this bridge is older than the Connectors list. Restart it to update.' : 'Not checked: the bridge did not answer the connection check.';
        list.push({ id, name: { claude: 'Claude', codebase: 'Hadrius codebase MCP', drive: 'Google Drive', pylon: 'Pylon', elevenlabs: 'ElevenLabs', signin: 'Hadrius sign-in' }[id], purpose: '', status: 'unknown', detail: why, connect: null });
      }
    }
    return list;
  }
  function summary(list) {
    const ok = list.filter((r) => r.status === 'connected');
    const bad = list.filter((r) => r.status !== 'connected').map((r) => SHORT[r.id] || r.name);
    const state = st.bridge?.status !== 'connected' || ok.length === 0 ? 'none' : ok.length === list.length ? 'all' : 'some';
    const names = bad.length <= 1 ? bad.join('') : `${bad.slice(0, -1).join(', ')} and ${bad[bad.length - 1]}`;
    const text = !st.bridge ? 'Checking connections…' : state === 'all' ? `All ${list.length} connected`
      : st.bridge.status !== 'connected' ? `0 of ${list.length} connected: the bridge is not answering`
        : `${ok.length} of ${list.length} connected: ${names} ${bad.length === 1 ? 'needs' : 'need'} attention`;
    return { state, text };
  }

  // ---------------------------------------------------------------- the pill
  function renderPill(list) {
    const btn = q('#svConnBtn'); if (!btn) return;
    const s = summary(list);
    btn.dataset.state = st.bridge ? s.state : 'checking';
    btn.title = s.text;
    btn.setAttribute('aria-label', `Connectors: ${s.text}`);
  }

  // ---------------------------------------------------------------- the modal
  const chip = (s) => ({ connected: 'Connected', disconnected: 'Not connected', unknown: 'Unknown' }[s] || 'Checking');
  const when = (iso) => {
    if (!iso) return '';
    const d = new Date(iso); if (Number.isNaN(d.getTime())) return '';
    const s = Math.round((Date.now() - d.getTime()) / 1000);
    return s < 10 ? 'Checked just now' : s < 90 ? `Checked ${s} s ago` : `Checked at ${d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
  };
  function iconSrc(r) {
    const i = ICON[r.id];
    return i.startsWith('status/') ? `icons/${i}-${r.status === 'connected' ? 'connected' : 'disconnected'}.svg` : `icons/${i}`;
  }
  /** [inline html under the detail, button html for the right column] */
  function actionHtml(r) {
    if (r.id === 'bridge') {
      if (r.status === 'connected') return ['', ''];
      return [`<div class="cx-fix"><code>${h(BRIDGE_FIX)}</code><button type="button" class="secondary" data-cx="copy">Copy</button></div>`,
        '<button type="button" class="primary" data-cx="retry">Retry</button>'];
    }
    const c = r.connect;
    if (!c || st.bridge?.status !== 'connected' || c.kind === 'none') return ['', ''];
    const on = r.status === 'connected';
    if (c.kind === 'token' && st.form === r.id) {
      return [`<form class="cx-token" data-cx-form="${h(r.id)}" autocomplete="off"><input type="password" name="secret" autocomplete="off" spellcheck="false" placeholder="${h(c.placeholder)}" aria-label="${h(c.placeholder)}"><button type="submit" class="primary">Save</button><button type="button" class="secondary" data-cx="cancel" data-id="${h(r.id)}">Cancel</button></form>`, ''];
    }
    const label = on ? (c.kind === 'token' ? 'Replace key' : 'Reconnect') : 'Connect';
    const cmd = c.kind === 'terminal' && !on ? `<p class="cx-cmd">Opens Terminal and runs <code>${h(c.command)}</code></p>` : '';
    return [cmd, `<button type="button" class="${on ? 'secondary' : 'primary'}" data-cx="connect" data-id="${h(r.id)}">${label}</button>`];
  }
  function renderModal(list) {
    const host = q('#svConnList'); if (!host) return;
    // Keep a half-typed key: the form is re-rendered only when it is not open.
    const typing = st.form && host.querySelector(`[data-cx-form="${st.form}"] input`);
    const kept = typing ? typing.value : '';
    const hadFocus = typing && document.activeElement === typing;
    const fb = !hadFocus && host.contains(document.activeElement) ? document.activeElement : null;
    const fbKey = fb ? `${fb.closest('.cx-row')?.dataset.id}|${fb.dataset.cx || fb.tagName}` : null;
    host.innerHTML = list.map((r) => {
      const note = st.notes[r.id];
      const [inline, side] = actionHtml(r);
      return `<li class="cx-row" data-id="${h(r.id)}" data-status="${h(r.status)}">
        <img class="cx-icon" src="${h(iconSrc(r))}" alt="">
        <div class="cx-main">
          <div class="cx-top"><strong class="cx-name">${h(r.name)}</strong><span class="cx-chip" data-status="${h(r.status)}">${chip(r.status)}</span>${st.fast?.id === r.id ? '<span class="cx-wait">Checking every 3 s…</span>' : `<span class="cx-when">${h(when(r.checkedAt))}</span>`}</div>
          ${r.purpose ? `<p class="cx-purpose">${h(r.purpose)}</p>` : ''}
          <p class="cx-detail">${h(r.detail || '')}</p>
          ${inline}
          ${note ? `<p class="cx-note ${note.bad ? 'bad' : ''}" role="${note.bad ? 'alert' : 'status'}">${h(note.text)}</p>` : ''}
        </div>
        <div class="cx-side">${side}</div>
      </li>`;
    }).join('');
    if (typing) {
      const inp = host.querySelector(`[data-cx-form="${st.form}"] input`);
      if (inp) { inp.value = kept; if (hadFocus) inp.focus(); }
    }
    if (fbKey) {
      const [rid, key] = fbKey.split('|');
      const row = host.querySelector(`.cx-row[data-id="${rid}"]`);
      const again = row && ([...row.querySelectorAll('button')].find((b) => (b.dataset.cx || b.tagName) === key));
      (again || q('#svConnCheck')).focus();
    }
    const s = summary(list);
    q('#svConnSummary').textContent = st.bridge ? `${s.text}.` : 'Checking connections…';
  }
  function render() {
    const list = rows();
    renderPill(list);
    if (st.open) renderModal(list);
  }

  function focusables() {
    return [...q('#svConn .cx-modal').querySelectorAll('button:not([disabled]), input:not([disabled]), [href], [tabindex]:not([tabindex="-1"])')].filter((e) => e.offsetParent !== null || e === document.activeElement);
  }
  function openModal() {
    st.lastFocus = document.activeElement;
    st.open = true;
    q('#svConn').hidden = false;
    q('#svConnBtn').setAttribute('aria-expanded', 'true');
    render();
    q('#svConnList').scrollTop = 0;
    q('#svConnClose').focus({ preventScroll: true });
    if (!st.inFlight) refresh();
  }
  function closeModal() {
    if (!st.open) return;
    st.open = false; st.form = null;
    const inp = q('#svConn input[name=secret]'); if (inp) inp.value = '';
    q('#svConnList').replaceChildren();
    q('#svConn').hidden = true;
    q('#svConnBtn').setAttribute('aria-expanded', 'false');
    (st.lastFocus && document.contains(st.lastFocus) ? st.lastFocus : q('#svConnBtn')).focus();
  }

  // ---------------------------------------------------------------- polling
  function startFast(id) {
    if (st.fast) clearInterval(st.fast.timer);
    const until = Date.now() + FAST_FOR_MS;
    const tick = async () => {
      if (!st.fast || st.fast.id !== id) return;
      await refresh(id);
      const r = rows().find((x) => x.id === id);
      if (r?.status === 'connected' || Date.now() > until) {
        if (st.fast?.id === id) { clearInterval(st.fast.timer); st.fast = null; }
        if (r?.status === 'connected') st.notes[id] = { text: `${r.name} is connected.` };
        else st.notes[id] = { text: `${r?.name || 'It'} is still not connected after 3 minutes. Finish the sign-in, then click Check again.`, bad: true };
        render();
      }
    };
    st.fast = { id, timer: setInterval(tick, FAST_MS) };
    render();
  }
  function slowTick() { if (!document.hidden && !st.fast && !st.inFlight) refresh(); }

  // ---------------------------------------------------------------- actions
  async function connect(id, btn) {
    const r = rows().find((x) => x.id === id); if (!r?.connect) return;
    const c = r.connect;
    if (c.kind === 'token') { st.form = id; delete st.notes[id]; render(); q(`[data-cx-form="${id}"] input`)?.focus(); return; }
    if (btn) btn.disabled = true;
    try {
      if (c.kind === 'terminal') {
        const res = await postJson(`/connectors/${id}/connect`, {});
        if (res.status === 200 && res.body?.ok) { st.notes[id] = { text: `${res.body.message || 'Finish signing in in the Terminal window.'} This list checks again every 3 seconds.` }; startFast(id); }
        else st.notes[id] = { text: res.body?.error || 'Terminal could not be opened.', bad: true };
      } else if (c.kind === 'oauth') {
        const res = await postJson('/connectors/drive/start', {});
        const url = res.body?.url;
        if (res.status === 200 && typeof url === 'string' && url.startsWith('https://accounts.google.com/')) {
          let opened = false;
          try { if (chrome?.tabs?.create) { await chrome.tabs.create({ url }); opened = true; } } catch (_) { opened = false; }
          if (!opened) window.open(url, '_blank', 'noopener');
          st.notes[id] = { text: 'Finish signing in to Google in the tab that opened. This list checks again every 3 seconds.' };
          startFast(id);
        } else st.notes[id] = { text: res.body?.error || 'Google sign-in could not be started.', bad: true };
      }
    } catch (_) { st.notes[id] = { text: 'The bridge did not answer. Check that Studio is running, then try again.', bad: true }; }
    if (btn) btn.disabled = false;
    render();
  }
  async function saveToken(form) {
    const id = form.dataset.cxForm, inp = form.querySelector('input[name=secret]');
    const value = inp.value.trim();
    if (!value) { st.notes[id] = { text: 'Paste the key first.', bad: true }; render(); return; }
    for (const el of form.querySelectorAll('input,button')) el.disabled = true;
    st.notes[id] = { text: 'Checking the key…' }; renderModal(rows());
    let res = null;
    try { res = await postJson(`/connectors/${id}`, id === 'pylon' ? { token: value } : { key: value }); } catch (_) { res = null; }
    const live = q(`[data-cx-form="${id}"]`);
    if (res?.status === 200 && res.body?.ok) {
      if (live) live.querySelector('input[name=secret]').value = '';
      st.form = null;
      st.notes[id] = { text: res.body.message || 'Saved.' };
      render();
      await refresh(id);
    } else {
      st.notes[id] = { text: res?.body?.error || 'The bridge did not answer. Nothing was saved.', bad: true };
      if (live) for (const el of live.querySelectorAll('input,button')) el.disabled = false;
      renderModal(rows());
      q(`[data-cx-form="${id}"] input`)?.focus();
    }
  }

  // ---------------------------------------------------------------- wiring
  function wire() {
    const btn = q('#svConnBtn'), modal = q('#svConn');
    if (!btn || !modal) return;
    btn.addEventListener('click', openModal);
    q('#svConnClose').addEventListener('click', closeModal);
    q('#svConnCheck').addEventListener('click', async (e) => { e.currentTarget.disabled = true; st.notes = {}; try { await refresh('1'); } finally { q('#svConnCheck').disabled = false; } });
    modal.addEventListener('mousedown', (e) => { if (e.target === modal) closeModal(); });
    modal.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); closeModal(); return; }
      if (e.key !== 'Tab') return;
      const f = focusables(); if (!f.length) return;
      const first = f[0], last = f[f.length - 1];
      if (e.shiftKey && (document.activeElement === first || !modal.contains(document.activeElement))) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && (document.activeElement === last || !modal.contains(document.activeElement))) { e.preventDefault(); first.focus(); }
    });
    q('#svConnList').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-cx]'); if (!b) return;
      const act = b.dataset.cx;
      if (act === 'copy') { navigator.clipboard?.writeText(BRIDGE_FIX).then(() => { b.textContent = 'Copied'; }, () => { b.textContent = 'Select and copy'; }); return; }
      if (act === 'retry') { refresh('1'); return; }
      if (act === 'cancel') { st.form = null; render(); return; }
      if (act === 'connect') connect(b.dataset.id, b);
    });
    q('#svConnList').addEventListener('submit', (e) => { e.preventDefault(); saveToken(e.target); });
    document.addEventListener('visibilitychange', () => { if (!document.hidden && !st.fast) slowTick(); });
    st.timer = setInterval(slowTick, SLOW_MS);
    refresh();
  }
  window.studioConnectors = { refresh, open: openModal, close: closeModal, state: st, summary: () => summary(rows()) };
  wire();
})();
