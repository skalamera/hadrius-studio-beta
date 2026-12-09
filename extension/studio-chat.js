// Studio v2 (KBS_STUDIO_V2=1): the Claude chat on the Studio page (studio.html), M5's panel half.
//  - Create: Record with Claude. Describe a workflow, answer Claude's questions, approve its source-grounded plan with the
//    settings (language, voice, output, module: motion-settings.js, the same lists as the New video card), then follow
//    the capture in Hadrius Academy and the build. A ready draft opens in the Editor through window.studioDraftReady.
//  - Editor: the slide chat. The left column and the review's "Describe a change" box ask Claude to change the SELECTED
//    slide's visuals (highlight, zoom, timing, caption position, transition, voice delay). Applied -> the review reloads
//    and keeps the slide; Undo is the review's own. History is kept per project in chrome.storage.local.
// Past chats: the header's "Past chats" button lists GET /motion/chat?kind=create (newest first); picking one loads its
// whole history from the bridge and makes it the active chat (kept in chrome.storage.local, so a reload restores it).
// A finished one can be taken off the list (DELETE /motion/chat/:id; its journal and video are kept). The slide chat's
// history moves with a draft saved under a new name, and comes from GET /motion/chat?kind=slide&projectId= when this
// browser has none stored for the video.
// What became of the video: a ready chat's GET (and each past-chats row) carries `video` = { state: draft | saved |
// published | missing, draftId, name, title, publishedAt, publishedBy, links, publishedCurrent, pylonIsDraft }, derived by
// the bridge when it is read (tools/motion-chat-video.mjs). The finished message, the progress card and the past-chats
// badge say it (Draft ready / Saved as … / Published … · Drive · Pylon / deleted); it is read again when the chat is
// opened, when the Create view is shown again and when the page regains focus (no polling). An older bridge sends no
// `video` and the old "ready to review" text stays.
// Routes (tools/motion-chat.mjs): POST /motion/chat, GET /motion/chat/:id[?after=seq], POST /motion/chat/:id/approve,
// POST /motion/chat/:id/cancel, POST /motion/:id/slides/:sceneId/chat, POST /motion/:id/slides/:sceneId/chat/:chatId/undo
// (the inline Undo of one applied slide change). One request in flight per poll loop; polling runs
// only while the bridge is working and stops on a terminal state. Everything Claude wrote is set as text, never HTML.
// Started by studio.js once the flag is on (window.studioChat.start()); with the flag off nothing here runs.
(() => {
  'use strict';
  const B = () => (typeof BRIDGE === 'string' ? BRIDGE : 'http://127.0.0.1:8787');
  const q = (s) => document.querySelector(s);
  const enc = encodeURIComponent;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const count = (n) => Number(n || 0).toLocaleString();
  const uuid = () => crypto.randomUUID();
  const sentence = (t) => { const s = String(t || '').trim(); return !s || /[.!?]$/.test(s) ? s : `${s}.`; };
  const mmss = (ms) => { const s = Math.max(0, Math.floor(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

  const ACTIVE = new Set(['thinking', 'capturing', 'drawing', 'building', 'cancelling', 'applying']);
  const CONTINUABLE = new Set(['clarifying', 'awaiting_approval', 'failed', 'interrupted']);
  const SLIDE_DONE = new Set(['applied', 'refused', 'failed', 'cancelled', 'interrupted']);
  const OLD_BRIDGE = 'Record with Claude needs the bridge updated. Restart it to use the chat.';
  const OLD_BRIDGE_SLIDE = 'Asking Claude about a slide needs the bridge updated. Restart it to use the chat.';
  const NO_ANSWER = 'The bridge did not answer, so the message may not have arrived. Send it again: the same message is never handled twice.';
  const OFF = 'Studio v2 is switched off on this Mac, so the chat is not available.';
  const KEY = 'studioChat', SLIDES = 'studioSlideChats';
  const FIELDS = { target: 'highlight', zoom: 'zoom', dur: 'timing', captionTop: 'caption position', transition: 'transition', voiceDelay: 'voice delay', drawing: 'the drawing (still drawn, not captured)' };
  // drawn: a screen the capture could not reach, drawn from the app's code (labelled "Drawn, not captured" everywhere);
  // blocked: the capture could not reach it (it will be drawn); drawing: being drawn now. The capture continues after a
  // blocked screen, so later steps are captured for real or drawn too. not_recorded is kept only for a step the person
  // skipped; Studio itself no longer drops approved steps.
  const STATUS = { pending: 'Waiting', captured: 'Captured', blocked: 'Blocked', drawing: 'Drawing…', drawn: 'Drawn, not captured', not_recorded: 'Not recorded', done: 'Done' };

  // ---------------------------------------------------------------- the bridge
  const local = () => (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) || null;
  const load = async (key) => { try { return (await local()?.get(key))?.[key] ?? null; } catch { return null; } };
  const keep = (key, value) => { try { local()?.set({ [key]: value })?.catch?.(() => {}); } catch { /* not an extension page */ } };
  const drop = (key) => { try { local()?.remove(key)?.catch?.(() => {}); } catch { /* not an extension page */ } };
  async function call(path, body, method) {
    let res;
    try {
      res = await fetch(B() + path, { method: method || (body === undefined ? 'GET' : 'POST'), cache: 'no-store',
        headers: body === undefined ? undefined : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    } catch { throw Object.assign(new Error(NO_ANSWER), { network: true }); }
    let data = null;
    try { data = await res.json(); } catch { /* not JSON */ }
    // A bridge from before the chat routes answers 404 without one of the chat's codes.
    if (res.status === 404 && !data?.code) throw Object.assign(new Error(OLD_BRIDGE), { status: 404, old: true });
    if (!res.ok || !data || data.ok === false) throw Object.assign(new Error(sentence(data?.error) || `The bridge answered with an error (HTTP ${res.status}). Nothing was changed.`), { status: res.status, code: data?.code || null, data });
    if (data.enabled === false) throw Object.assign(new Error(OFF), { off: true });
    return data;
  }
  // An exact retry of a request whose answer was lost reuses its request id (the bridge answers it once).
  const retryIds = new Map();
  function requestIdFor(kind, body) {
    const key = JSON.stringify(body), prior = retryIds.get(kind);
    if (prior?.key === key) return prior.id;
    const id = uuid(); retryIds.set(kind, { key, id }); return id;
  }

  // ---------------------------------------------------------------- small DOM helpers (text only)
  // The Claude mark next to "Claude is thinking" (the same icon as the Claude connector).
  function claudeMark() { const i = el('img', 'cc-claude-mark'); i.src = 'icons/status/claude-connected.svg'; i.alt = ''; i.setAttribute('aria-hidden', 'true'); return i; }
  function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined && text !== null) e.textContent = String(text); return e; }
  function button(text, cls, fn) { const b = el('button', cls, text); b.type = 'button'; if (fn) b.addEventListener('click', fn); return b; }
  function note(sel, text, kind = '') { const n = q(sel); if (!n) return; n.hidden = !text; n.textContent = text || ''; n.className = `cc-note${kind ? ` ${kind}` : ''}`; }

  // Claude's questions are plain sentences. When one lists its choices after a colon or in brackets ("Which role:
  // admin or employee?"), each choice is a button that answers it.
  function choicesOf(question) {
    const m = String(question).match(/\(([^()]{3,200})\)\s*\??\s*$/) || String(question).match(/:\s*([^:]{3,200}?)\s*\??\s*$/);
    if (!m) return [];
    const parts = m[1].split(/\s*,\s*(?:or\s+)?|\s+or\s+|\s*\/\s*/).map((s) => s.trim().replace(/[?.!]+$/, '')).filter(Boolean);
    return parts.length >= 2 && parts.length <= 5 && parts.every((p) => p.length <= 48) ? parts : [];
  }

  // ================================================================ What Claude is doing (both chats)
  // The bridge keeps `activity` on a chat: { items: [{ at, kind: tool|note|thinking|error, text, purpose }], counts:
  // { files, searches, turns } } for its current operation. While Claude works: the latest item as a one-line status,
  // the counters and a Show details / Hide details toggle over the whole list (newest at the bottom, following new items
  // unless the person scrolled up). On a finished or failed message: a collapsed "What Claude did (N steps)" toggle.
  // Every text is set as text. Toggle state is remembered per chat for this page session.
  const ACT_PATHS = {
    file: 'M4 1.8h5.2L12.5 5v9.2H4zM9 1.8V5h3.5',
    search: 'M7 2.5a4.5 4.5 0 1 1 0 9a4.5 4.5 0 0 1 0-9zM10.3 10.3l3.4 3.4',
    tool: 'M8 4.5a3.5 3.5 0 1 1 0 7a3.5 3.5 0 0 1 0-7zM8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2',
    note: 'M2.5 3.5h11v7H7l-3 2.5v-2.5H2.5z',
    thinking: 'M8 2v3M8 11v3M2 8h3M11 8h3M4 4l1.8 1.8M10.2 10.2L12 12M12 4l-1.8 1.8M5.8 10.2L4 12',
    error: 'M8 2l6.5 11.5h-13zM8 6.5v3.2M8 11.6v.1',
  };
  const PURPOSE = { plan: 'Planning', 'plan-format': 'Formatting the plan', 'plan-repair': 'Fixing the plan', 'plan-route': 'Checking the start page', 'plan-step-repair': 'Fixing plan steps',
    slide: 'Looking at the slide', draw: 'Drawing the screen', 'draw-repair': 'Fixing the drawing', redraw: 'Redrawing the slide' };
  function actIcon(it) {
    const name = it.kind !== 'tool' ? it.kind : /^Reading /.test(it.text) ? 'file' : /^(Searching|Listing|Looking)/.test(it.text) ? 'search' : 'tool';
    const NS = 'http://www.w3.org/2000/svg', svg = document.createElementNS(NS, 'svg'), path = document.createElementNS(NS, 'path');
    for (const [k, v] of [['viewBox', '0 0 16 16'], ['aria-hidden', 'true']]) svg.setAttribute(k, v);
    for (const [k, v] of [['d', ACT_PATHS[name] || ACT_PATHS.tool], ['fill', 'none'], ['stroke', 'currentColor'], ['stroke-width', '1.4'], ['stroke-linecap', 'round'], ['stroke-linejoin', 'round']]) path.setAttribute(k, v);
    svg.append(path);
    const s = el('span', 'cc-act-ic'); s.append(svg); s.dataset.icon = name;
    return s;
  }
  // The one-line status: a read file by its name, Claude's notes and thinking as they are.
  function actNow(it) {
    if (!it) return '';
    if (it.kind === 'thinking') return `Thinking: ${it.text}`;
    return it.kind === 'tool' ? it.text.replace(/^(Reading|Listing) (?:\S*\/)?([^/\s]+)$/, '$1 $2') : it.text;
  }
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  function actCount(a) {
    const c = a?.counts || {}, say = [];
    if (c.files) say.push(plural(c.files, 'file', 'files'));
    if (c.searches) say.push(plural(c.searches, 'search', 'searches'));
    return say.join(' · ');
  }
  const actOpen = new Map();
  function actIsOpen(key) {
    if (actOpen.has(key)) return actOpen.get(key);
    try { const v = sessionStorage.getItem(`studioChatAct:${key}`); if (v !== null) return v === '1'; } catch { /* no session storage */ }
    return false;
  }
  function setActOpen(key, open) { actOpen.set(key, open); try { sessionStorage.setItem(`studioChatAct:${key}`, open ? '1' : '0'); } catch { /* no session storage */ } }
  // key: 'c:<chatId>' (Record with Claude: cs.chat) or 's:<entry key>' (a slide-chat entry); live: Claude is working.
  function actData(key) {
    if (key.startsWith('c:')) return cs.chat && `c:${cs.chat.id}` === key ? { a: cs.chat.activity || null, n: cs.chat.activity?.items?.length || 0 } : { a: null, n: 0 };
    const e = sc.entries.find((x) => `s:${x.key}` === key);
    return { a: e?.activity || null, n: e?.activity?.items?.length || e?.actN || 0, entry: e };
  }
  function activityBlock(key, live) {
    const box = el('div', `cc-act ${live ? 'cc-act-live' : 'cc-act-done'}`);
    box.dataset.key = key;
    const head = el('div', 'cc-act-head'), list = el('ol', 'cc-act-list');
    list.id = `ccAct-${key.replace(/[^\w-]/g, '_')}-${live ? 'live' : 'done'}`;
    list.setAttribute('aria-label', live ? 'What Claude is doing' : 'What Claude did');
    const tg = button('', 'cc-act-toggle', () => toggleAct(box));
    tg.setAttribute('aria-controls', list.id);
    if (live) { const now = el('span', 'cc-act-now'); now.setAttribute('aria-live', 'polite'); head.append(now, el('span', 'cc-act-count'), tg); }
    else head.append(tg, el('span', 'cc-act-count'));
    list.addEventListener('scroll', () => { box.dataset.up = list.scrollHeight - list.scrollTop - list.clientHeight > 12 ? '1' : ''; });
    box.append(head, list);
    updateAct(box);
    return box;
  }
  // The live list and the finished one open separately (a finished message starts collapsed).
  const openKey = (box) => `${box.dataset.key}:${box.classList.contains('cc-act-live') ? 'live' : 'done'}`;
  async function toggleAct(box) {
    const key = box.dataset.key, open = !actIsOpen(openKey(box));
    setActOpen(openKey(box), open);
    box.dataset.up = '';
    updateAct(box);
    // A slide entry restored from this browser keeps only its step count: its list is read from the bridge once.
    const d = actData(key);
    if (open && !d.a?.items?.length && d.entry?.chatId) {
      try { const c = await call(`/motion/chat/${enc(d.entry.chatId)}`); if (c.activity) { d.entry.activity = c.activity; d.entry.actN = c.activity.items.length; } } catch { /* the list says it is not available */ }
      d.entry.actLoaded = true;
      updateAct(box);
    }
  }
  function updateAct(box) {
    const key = box.dataset.key, live = box.classList.contains('cc-act-live'), { a, n, entry } = actData(key);
    const items = a?.items || [];
    const open = actIsOpen(openKey(box)), list = box.querySelector('.cc-act-list'), tg = box.querySelector('.cc-act-toggle');
    box.hidden = live ? !items.length && !(a?.counts?.files || a?.counts?.searches) : !n;
    if (box.hidden) return;
    const now = box.querySelector('.cc-act-now');
    if (now) { const t = actNow(items[items.length - 1]); if (now.textContent !== t) { now.textContent = t; now.title = t; } }
    const count = actCount(a), cn = box.querySelector('.cc-act-count');
    if (cn.textContent !== count) cn.textContent = count;
    cn.hidden = !count;
    const label = live ? (open ? 'Hide details' : 'Show details') : `${open ? 'Hide what' : 'What'} Claude did (${plural(n, 'step', 'steps')})`;
    if (tg.textContent !== label) tg.textContent = label;
    tg.setAttribute('aria-expanded', String(open));
    list.hidden = !open;
    if (!open) return;
    const last = items[items.length - 1];
    const sig = `${items.length}|${last?.at || ''}|${last?.text || ''}|${entry?.actLoaded ? 1 : 0}`;
    if (list.dataset.sig !== sig) {
      list.dataset.sig = sig;
      const rows = [];
      const purposes = new Set(items.map((x) => x.purpose || ''));
      let prev = null;
      for (const it of items) {
        if (purposes.size > 1 && (it.purpose || '') !== prev) rows.push(el('li', 'cc-act-sec', PURPOSE[it.purpose] || it.purpose || 'Claude'));
        prev = it.purpose || '';
        const li = el('li', `cc-act-item cc-act-${it.kind}`);
        li.append(actIcon(it));
        if (it.kind === 'thinking') li.append(el('span', 'cc-act-tag', 'Thinking'));
        li.append(el('span', 'cc-act-text', it.text));
        rows.push(li);
      }
      if (!rows.length) rows.push(el('li', 'cc-act-empty', entry && !entry.actLoaded ? 'Loading…' : 'The details of this request are no longer on this Mac.'));
      list.replaceChildren(...rows);
    }
    if (!box.dataset.up) list.scrollTop = list.scrollHeight;
  }
  // Refresh every activity block in a log in place; a log that was at its bottom stays there.
  function updateActs(log) {
    if (!log) return;
    const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 24;
    for (const b of log.querySelectorAll('.cc-act')) updateAct(b);
    if (atBottom) log.scrollTop = log.scrollHeight;
  }

  // ================================================================ Create: Record with Claude
  const cs = { started: false, id: null, chat: null, events: [], lastSeq: 0, opened: null, polling: false, sending: false, acting: false,
    misses: 0, form: null, lists: null, listsFor: null, planNote: '', planSig: '', logSig: '', rightSig: '' };

  const remember = () => (cs.id ? keep(KEY, { id: cs.id, opened: cs.opened }) : drop(KEY));
  function merge(data, full) {
    if (full || data.eventsTruncated) cs.events = data.events || [];
    else { const seen = new Set(cs.events.map((e) => e.seq)); cs.events = [...cs.events, ...(data.events || []).filter((e) => !seen.has(e.seq))].slice(-200); }
    cs.lastSeq = Number.isSafeInteger(data.lastSeq) ? data.lastSeq : cs.lastSeq;
    cs.chat = data;
  }
  async function refresh(full = false) {
    if (!cs.id) return;
    const id = cs.id;
    const data = await call(`/motion/chat/${enc(id)}${full || !cs.chat ? '' : `?after=${cs.lastSeq}`}`);
    if (id !== cs.id) return;
    merge(data, full || !cs.chat);
    afterState();
  }
  // One loop, one request at a time, only while the bridge is working on the conversation.
  async function poll() {
    if (cs.polling) return;
    cs.polling = true;
    try {
      while (cs.id && ACTIVE.has(cs.chat?.state)) {
        await sleep(cs.chat.state === 'thinking' ? 1500 : 1000);
        if (!cs.id) break;
        try { await refresh(); cs.misses = 0; if (!cs.sending) note('#ccNote', ''); }
        catch (e) {
          if (e.network && ++cs.misses < 30) { if (cs.misses >= 3) note('#ccNote', 'The bridge is not answering. Studio keeps checking; nothing was stopped.', 'warn'); continue; }
          gone(e); break;
        }
        paint();
      }
    } finally { cs.polling = false; }
  }
  // The conversation cannot be read any more: an older bridge, a deleted journal, or the flag switched off.
  function gone(e) {
    if (e.code === 'not_found') { cs.id = null; cs.chat = null; cs.events = []; remember(); note('#ccNote', 'That conversation is no longer on this Mac. Start a new one.', 'warn'); }
    else note('#ccNote', e.message, e.old || e.off ? 'warn' : 'err');
    paint();
  }
  function afterState() {
    const c = cs.chat;
    if (c?.state === 'ready' && c.result?.projectId && cs.opened !== c.result.projectId) {
      cs.opened = c.result.projectId; remember();
      if (typeof window.studioDraftReady === 'function') window.studioDraftReady(c.result.projectId);
    }
  }

  async function send(text) {
    const message = String(text ?? q('#ccText').value).trim();
    if (!message || cs.sending) return false;
    const c = cs.chat, state = c?.state;
    if (c && ACTIVE.has(state)) { note('#ccNote', 'Claude is still working. Wait for it, or cancel it first.', 'warn'); return false; }
    const cont = !!(c && cs.id && CONTINUABLE.has(state));
    const body = cont ? { id: cs.id, message, revision: c.revision } : { message };
    cs.sending = true; note('#ccNote', ''); paint();
    try {
      const r = await call('/motion/chat', { ...body, requestId: requestIdFor('send', body) });
      retryIds.delete('send');
      if (q('#ccText').value.trim() === message) q('#ccText').value = '';
      const at = new Date().toISOString();
      if (!cont) { cs.id = r.id; cs.opened = null; cs.events = []; cs.lastSeq = 0; cs.form = null; remember(); }
      cs.chat = { ...(cont ? c : { kind: 'create', messages: [], progress: { steps: [] }, plan: null, model: c?.model }), id: r.id, revision: r.revision, state: r.state || 'thinking',
        messages: [...(cont ? c.messages : []), { role: 'user', text: message, at }], plan: null, error: null, result: null, activity: null, updatedAt: at };
      cs.planNote = '';
      try { await refresh(true); } catch { /* the poll reads it */ }
      return true;
    } catch (e) {
      if (e.code === 'stale') { try { await refresh(true); } catch { /* shown below */ } }
      if (!e.network) retryIds.delete('send');
      note('#ccNote', e.message, e.old || e.off || e.network ? 'warn' : 'err');
      return false;
    } finally { cs.sending = false; paint(); poll(); }
  }

  function settings() {
    const f = cs.form || {};
    const out = window.MotionSettings.outputFor(f.language, f.output);
    return { language: f.language === 'es' ? 'es' : 'en', voice: f.voice || '', output: out.output === 'video+article' ? 'video+article' : 'video', module: f.module || '' };
  }
  async function approve() {
    const c = cs.chat;
    if (!c || c.state !== 'awaiting_approval' || cs.acting) return;
    const s = settings();
    if (!window.MotionSettings.EL_VOICE.test(s.voice)) { cs.planNote = 'Pick an ElevenLabs voice first.'; paint(); return; }
    const body = { revision: c.revision, planVersion: c.planVersion, settings: s };
    cs.acting = true; cs.planNote = ''; paint();
    try {
      const r = await call(`/motion/chat/${enc(cs.id)}/approve`, { ...body, requestId: requestIdFor('approve', body) });
      retryIds.delete('approve');
      cs.chat = { ...c, state: r.state || 'capturing', revision: r.revision ?? c.revision, progress: { ...c.progress, phase: 'Starting the capture in Hadrius Academy' } };
      try { await refresh(true); } catch { /* the poll reads it */ }
    } catch (e) {
      if (!e.network) retryIds.delete('approve');
      cs.planNote = e.network ? 'The bridge did not answer, so the plan may not be approved yet. Approve it again: it is never started twice.' : e.message;
      if (e.code === 'stale' || e.code === 'not_awaiting') { try { await refresh(true); } catch { /* the note stands */ } }
    } finally { cs.acting = false; paint(); poll(); }
  }
  async function cancel() {
    const c = cs.chat;
    if (!c || !ACTIVE.has(c.state) || c.state === 'cancelling' || cs.acting) return;
    const body = { revision: c.revision };
    cs.acting = true; paint();
    try {
      const r = await call(`/motion/chat/${enc(cs.id)}/cancel`, { ...body, requestId: requestIdFor('cancel', body) });
      retryIds.delete('cancel');
      cs.chat = { ...c, state: r.state || 'cancelling', revision: r.revision ?? c.revision };
      try { await refresh(true); } catch { /* the poll reads it */ }
    } catch (e) {
      if (!e.network) retryIds.delete('cancel');
      note('#ccNote', e.network ? 'The cancel did not reach the bridge, so the work is still running. Try again.' : e.message, 'err');
      if (e.code === 'stale') { try { await refresh(true); } catch { /* shown */ } }
    } finally { cs.acting = false; paint(); poll(); }
  }
  function reset() {
    if (cs.chat && ACTIVE.has(cs.chat.state)) return;
    if (hs.open) setPast(false);
    cs.id = null; cs.chat = null; cs.events = []; cs.lastSeq = 0; cs.opened = null; cs.form = null; cs.planNote = '';
    remember(); note('#ccNote', ''); q('#ccText').value = ''; q('#ccText').placeholder = 'Describe the workflow to record…';
    paint(); q('#ccText').focus();
  }

  // ---------------------------------------------------------------- past chats (GET /motion/chat?kind=create)
  // The list is the bridge's (out/_motion/_chats), so a conversation stays there after "New conversation" and in any
  // browser profile. Every title is set as text.
  const CHIP = { thinking: ['Planning', 'work'], clarifying: ['Waiting for you', 'wait'], awaiting_approval: ['Waiting for you', 'wait'], capturing: ['Recording', 'work'],
    drawing: ['Drawing', 'work'], building: ['Building', 'work'], cancelling: ['Stopping', 'work'], ready: ['Ready', 'ok'], cancelled: ['Stopped', 'stop'], failed: ['Failed', 'bad'], interrupted: ['Failed', 'bad'] };
  const FINISHED = new Set(['ready', 'cancelled', 'failed', 'interrupted']);
  const GONE_VIDEO = 'That video is no longer on this Mac under this name. If it was saved, open it from the Library under its new name; if it was dismissed, it is gone. Nothing was changed.';
  const hs = { open: false, loading: false, items: null, error: '', more: false, opening: null };
  function ago(iso) {
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) return '';
    const s = Math.max(0, (Date.now() - t) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.floor(s / 60)} min ago`;
    if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
    if (s < 172800) return 'yesterday';
    if (s < 7 * 86400) return `${Math.floor(s / 86400)} days ago`;
    const d = new Date(t);
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', ...(d.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {}) });
  }
  // A ready chat's draft may have been saved under a new name or dismissed since: say so instead of opening nothing.
  async function openVideo(pid, sel = '#ccNote') {
    let r;
    try { r = await fetch(`${B()}/motion/${enc(pid)}`, { cache: 'no-store' }); }
    catch { note(sel, 'The bridge did not answer, so the video could not be opened. Try again.', 'warn'); return false; }
    if (r.status === 404) { note(sel, GONE_VIDEO, 'warn'); return false; }
    note(sel, '');
    if (sel === '#ccHistNote') setPast(false);
    if (typeof window.studioDraftReady === 'function') window.studioDraftReady(pid);
    return true;
  }
  // ---------------------------------------------------------------- what became of the video (`video`, read live)
  const VIDEO_CHIP = { draft: ['Draft', 'wait'], saved: ['Saved', 'ok'], uploaded: ['Pylon draft', 'wait'], published: ['Published', 'pub'], missing: ['Deleted', 'stop'] };
  const VIDEO_KICKER = { draft: 'Draft ready', saved: 'Saved', uploaded: 'Uploaded', published: 'Published', missing: 'Deleted' };
  const videoOf = (c) => (c?.state === 'ready' && c.video && VIDEO_CHIP[c.video.state] ? c.video : null);
  function when(iso) {
    const d = new Date(iso);
    if (!Number.isFinite(d.getTime())) return '';
    return d.toLocaleString('en-US', { month: 'short', day: 'numeric', ...(d.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {}), hour: 'numeric', minute: '2-digit' });
  }
  const quoted = (v) => `“${v.title || String(v.name || '').replace(/-/g, ' ')}”`;
  // A saved (or published) video opens in the Editor under its saved name, the same path as the Library (studioEdit.open).
  function openSaved(v, sel = '#ccNote') {
    if (typeof window.studioOpenVideo !== 'function' || !v?.name) return false;
    note(sel, '');
    if (sel === '#ccHistNote') setPast(false);
    window.studioOpenVideo(v.name, v.title || undefined);
    return true;
  }
  const openOf = (v, sel) => (v.state === 'draft' ? ['Open draft', () => openVideo(v.draftId, sel)] : v.state === 'saved' || v.state === 'published' || v.state === 'uploaded' ? ['Open in Editor', () => openSaved(v, sel)] : null);
  function extLink(text, href, cls) { const a = el('a', `cc-video-link ${cls}`, text); a.href = href; a.target = '_blank'; a.rel = 'noopener noreferrer'; return a; }
  // The status line of a ready chat's video: what it is now, then its actions separated by " · ".
  function videoStatus(v) {
    const box = el('div', `cc-video cc-video-${v.state}`);
    box.dataset.state = v.state;
    const line = el('p', 'cc-video-line');
    const lead = v.state === 'draft' ? 'Draft ready — not saved yet'
      : v.state === 'saved' ? `Saved as ${quoted(v)}`
        : v.state === 'published' || v.state === 'uploaded' ? `${v.state === 'uploaded' ? 'Uploaded' : 'Published'}${v.publishedAt ? ` ${when(v.publishedAt)}` : ''}${v.publishedBy ? ` by ${v.publishedBy}` : ''}`
          : v.name ? `${quoted(v)} is no longer on this Mac` : 'The draft was deleted';
    line.append(el('span', 'cc-video-lead', lead));
    const acts = [];
    const o = openOf(v, '#ccNote');
    if (o) acts.push(button(o[0], 'link-btn cc-video-open', o[1]));
    if ((v.state === 'published' || v.state === 'uploaded') && /^https:\/\//.test(v.links?.drive || '')) acts.push(extLink('Drive', v.links.drive, 'cc-video-drive'));
    if ((v.state === 'published' || v.state === 'uploaded') && /^https:\/\//.test(v.links?.pylon || '')) acts.push(extLink('Pylon', v.links.pylon, 'cc-video-pylon'));
    for (const a of acts) line.append(el('span', 'cc-video-sep', ' · '), a);
    box.append(line);
    const hints = [];
    if (v.state === 'published' || v.state === 'uploaded') hints.push(quoted(v));
    if (v.state === 'saved') hints.push('Not published yet.');
    if (v.state === 'uploaded') hints.push('The Pylon article is still a draft: publish it in Pylon to make it live.');
    if ((v.state === 'published' || v.state === 'uploaded') && v.publishedCurrent === false) hints.push('Edited since publishing: the published video is the earlier version.');
    if (v.state === 'missing') hints.push(v.name ? 'It was saved, then removed from this Mac. Nothing was changed.' : 'It was dismissed before it was saved. Nothing was published.');
    for (const h of hints) box.append(el('p', `cc-hint${/still a draft/.test(h) ? ' cc-video-pylon-draft' : /Edited since/.test(h) ? ' cc-video-edited' : ''}`, h));
    return box;
  }
  // Read the chat again when the person comes back (focus, tab shown, Create view shown): the video may have been saved
  // or published meanwhile. At most once every 2 s; never while Claude works (the poll reads it then).
  let videoReadAt = 0;
  function refreshVideo() {
    if (Date.now() - videoReadAt < 2000 || q('#svCreate')?.hidden) return;
    videoReadAt = Date.now();
    if (cs.id && cs.chat && FINISHED.has(cs.chat.state) && !cs.sending && !cs.polling) refresh().then(() => paint(), () => {});
    if (hs.open) loadPast();
  }
  function historyIcon() {
    const NS = 'http://www.w3.org/2000/svg', s = document.createElementNS(NS, 'svg'), p = document.createElementNS(NS, 'path');
    for (const [k, v] of [['viewBox', '0 0 16 16'], ['width', '14'], ['height', '14'], ['aria-hidden', 'true']]) s.setAttribute(k, v);
    for (const [k, v] of [['d', 'M2.6 8a5.4 5.4 0 1 0 1.6-3.8M2.4 1.9v2.6H5M8 4.9V8l2.2 1.4'], ['fill', 'none'], ['stroke', 'currentColor'], ['stroke-width', '1.5'], ['stroke-linecap', 'round'], ['stroke-linejoin', 'round']]) p.setAttribute(k, v);
    s.append(p);
    return s;
  }
  function mountPast() {
    const head = q('#svCreate .sv-chat-head');
    if (!head || q('#ccPast')) return;
    const b = button('', 'cc-past-btn', () => setPast(!hs.open));
    b.id = 'ccPast'; b.title = 'Past conversations on this Mac';
    b.setAttribute('aria-expanded', 'false'); b.setAttribute('aria-controls', 'ccHistory');
    b.append(historyIcon(), el('span', '', 'Past chats'));
    const nw = q('#ccNew');
    if (nw && nw.parentNode === head) head.insertBefore(b, nw); else head.append(b);
    const host = el('section', 'cc-history'); host.id = 'ccHistory'; host.hidden = true; host.setAttribute('aria-label', 'Past chats');
    const hh = el('div', 'cc-hist-head');
    const ht = el('div', 'cc-hist-heading'); ht.append(el('strong', 'cc-hist-title', 'Past chats'), el('span', 'cc-hist-sub', 'Conversations kept on this Mac'));
    hh.append(ht, button('Close', 'link-btn cc-hist-close', () => { setPast(false); q('#ccPast').focus(); }));
    const n = el('p', 'cc-note'); n.id = 'ccHistNote'; n.hidden = true;
    const ul = el('ul', 'cc-hist-list'); ul.id = 'ccHistList';
    host.append(hh, n, ul);
    host.addEventListener('keydown', (e) => { if (e.key === 'Escape') { setPast(false); q('#ccPast').focus(); } });
    head.after(host);
  }
  function setPast(open) {
    const host = q('#ccHistory'), b = q('#ccPast');
    if (!host || !b) return;
    hs.open = open;
    host.hidden = !open; b.setAttribute('aria-expanded', String(open)); b.classList.toggle('on', open);
    if (!open) return;
    const head = q('#svCreate .sv-chat-head');
    host.style.top = `${head ? head.offsetTop + head.offsetHeight : 44}px`;
    note('#ccHistNote', '');
    loadPast();
  }
  async function loadPast() {
    hs.loading = true; hs.error = ''; paintPast();
    try { const r = await call('/motion/chat?kind=create'); hs.items = Array.isArray(r.chats) ? r.chats : []; hs.more = !!r.more; }
    catch (e) { hs.items = null; hs.error = e.old || (e.status === 404 && e.code === 'not_found') ? 'Past chats need the bridge updated. Restart it to see them.' : e.message; }
    finally { hs.loading = false; paintPast(); }
  }
  function paintPast() {
    const ul = q('#ccHistList');
    if (!ul || !hs.open) return;
    const rows = [];
    if (hs.error) rows.push(el('li', 'cc-hist-empty cc-hist-err', hs.error));
    else if (!hs.items) rows.push(el('li', 'cc-hist-empty', 'Loading past chats…'));
    else if (!hs.items.length) rows.push(el('li', 'cc-hist-empty', 'No past conversations on this Mac yet. Each conversation you start is kept here.'));
    for (const x of hs.error ? [] : hs.items || []) {
      const cur = x.id === cs.id;
      const li = el('li', `cc-hist-item${cur ? ' current' : ''}`);
      li.dataset.id = x.id;
      const open = button('', 'cc-hist-open', () => openPast(x.id));
      open.title = x.title || '';
      open.disabled = !!hs.opening || cs.sending;
      if (cur) open.setAttribute('aria-current', 'true');
      // A ready conversation's badge says what its video is now (Draft / Saved / Published / Deleted).
      const v = videoOf(x);
      const [label, tone] = (v && VIDEO_CHIP[v.state]) || CHIP[x.state] || [String(x.state || 'Unknown'), 'stop'];
      const meta = el('span', 'cc-hist-meta');
      const chip = el('span', `cc-state-chip cc-chip-${tone}${v ? ' cc-video-chip' : ''}`, label);
      if (v) { chip.dataset.video = v.state; chip.title = v.state === 'saved' || v.state === 'published' || v.state === 'uploaded' ? `${label} as ${quoted(v)}` : label; }
      meta.append(chip, el('span', 'cc-hist-time', ago(x.updatedAt)));
      if (cur) meta.append(el('span', 'cc-hist-now', 'Open now'));
      if (hs.opening === x.id) meta.append(el('span', 'cc-hist-now', 'Opening…'));
      open.append(el('span', 'cc-hist-name', x.title || 'Untitled conversation'), meta);
      li.append(open);
      const acts = el('div', 'cc-hist-acts');
      const o = v && openOf(v, '#ccHistNote');
      if (o) acts.append(button('Open video', 'link-btn cc-hist-video', o[1]));
      else if (!v && x.state === 'ready' && x.projectId) acts.append(button('Open video', 'link-btn cc-hist-video', () => openVideo(x.projectId, '#ccHistNote')));
      if (FINISHED.has(x.state) && !cur) acts.append(button('Remove from list', 'link-btn cc-hist-remove', () => removePast(x)));
      if (acts.children.length) li.append(acts);
      rows.push(li);
    }
    if (hs.more) rows.push(el('li', 'cc-hist-empty', 'Only the 50 most recent conversations are listed.'));
    ul.replaceChildren(...rows);
  }
  // Loads the whole conversation from the bridge and makes it the active one (stored, so a reload brings it back).
  async function openPast(id) {
    if (hs.opening || cs.sending) return;
    if (id === cs.id) { setPast(false); return; }
    hs.opening = id; paintPast();
    let data;
    try { data = await call(`/motion/chat/${enc(id)}`); }
    catch (e) { note('#ccHistNote', e.code === 'not_found' ? 'That conversation is no longer on this Mac.' : e.message, e.network || e.old ? 'warn' : 'err'); return; }
    finally { hs.opening = null; paintPast(); }
    retryIds.delete('send'); retryIds.delete('approve'); retryIds.delete('cancel');
    // A ready video is not opened again by itself: it was already opened when it finished ("Open video" opens it).
    Object.assign(cs, { id, chat: null, events: [], lastSeq: 0, opened: data.result?.projectId || null, form: null, lists: null, listsFor: null, planNote: '', planSig: '', logSig: '', rightSig: '' });
    merge(data, true);
    remember();
    note('#ccNote', ''); q('#ccText').value = '';
    setPast(false);
    paint(); poll();
  }
  async function removePast(x) {
    const body = { revision: x.revision };
    try {
      await call(`/motion/chat/${enc(x.id)}`, { ...body, requestId: requestIdFor(`hide:${x.id}`, body) }, 'DELETE');
      retryIds.delete(`hide:${x.id}`);
      note('#ccHistNote', '');
    } catch (e) {
      if (!e.network) retryIds.delete(`hide:${x.id}`);
      note('#ccHistNote', e.old || (e.code === 'not_found' && !/conversation/.test(e.message)) ? 'Removing past chats needs the bridge updated. Restart it first.' : e.message, e.network ? 'warn' : 'err');
    }
    await loadPast();
  }

  // The settings lists (GET /voices, POST /resolve-module), loaded once per plan.
  async function loadLists(plan) {
    const forKey = cs.planSig;
    if (cs.listsFor === forKey) return;
    cs.listsFor = forKey;
    const [v, m] = await Promise.all([
      call('/voices').catch(() => null),
      call('/resolve-module', { script: { title: plan?.title || '', name: plan?.title || '', module: plan?.module || '' } }).catch(() => null),
    ]);
    if (cs.listsFor !== forKey) return;
    const choice = window.MotionSettings.voiceChoices(v?.voices || [], { preferred: cs.form?.voice, fallback: v?.default || null });
    cs.lists = { loaded: !!v, voices: choice, credits: v?.elevenLabsCredits || null, modules: m?.modules || [], module: m?.module || plan?.module || '' };
    cs.form = { language: cs.form?.language || 'en', output: cs.form?.output || 'video+article', voice: choice.pick?.value || '', module: cs.form?.module ?? (m?.module || '') };
    cs.rightSig = ''; paint();
  }

  // ---------------------------------------------------------------- painting: the chat column
  function paintLog() {
    const c = cs.chat, log = q('#ccLog');
    q('#ccHero').hidden = !!c; log.hidden = !c;
    q('#ccNew').hidden = !c || ACTIVE.has(c.state);
    if (q('#ccPast')) q('#ccPast').disabled = cs.sending;
    if (c?.model?.name) q('#ccModel').textContent = `${/opus-5-5/.test(c.model.name) ? 'Claude Opus 5.5' : c.model.name} · ${c.model.effort || 'high'} effort`;
    const busy = cs.sending || (c && ACTIVE.has(c.state));
    q('#ccSend').disabled = busy; q('#ccText').disabled = !!(c && ACTIVE.has(c.state));
    q('#ccSend').textContent = cs.sending ? 'Sending…' : 'Send';
    if (!c) { log.replaceChildren(); cs.logSig = ''; return; }
    q('#ccText').placeholder = c.state === 'clarifying' ? 'Answer Claude here…' : c.state === 'awaiting_approval' ? 'Say what to change in the plan…'
      : c.state === 'ready' || c.state === 'cancelled' ? 'Describe another workflow to record…' : CONTINUABLE.has(c.state) ? 'Add detail and send it again…' : 'Claude is working…';
    const sig = JSON.stringify([c.id, c.messages?.length, c.state, c.error?.message, c.result?.projectId, cs.opened, !!c.activity?.items?.length, videoOf(c)]);
    if (sig !== cs.logSig) {
      cs.logSig = sig;
      const items = [];
      const msgs = c.messages || [];
      const lastQ = msgs.map((m) => m.kind).lastIndexOf('questions');
      msgs.forEach((m, i) => {
        if (m.role === 'user' && m.kind === 'approval') { items.push(el('div', 'cc-msg cc-sys', `✓ ${m.text}`)); return; }
        if (m.role === 'user') { items.push(el('div', 'cc-msg cc-user', m.text)); return; }
        const box = el('div', 'cc-msg cc-claude');
        if (m.kind === 'questions') {
          const qs = Array.isArray(m.questions) && m.questions.length ? m.questions : String(m.text || '').split('\n').filter(Boolean);
          const live = i === lastQ && c.state === 'clarifying';
          box.append(el('p', 'cc-lead', qs.length > 1 ? 'Claude needs a few answers first:' : 'Claude needs an answer first:'));
          qs.forEach((question) => {
            const qd = el('div', 'cc-q'); qd.append(el('p', '', question));
            const opts = choicesOf(question);
            if (live && opts.length) {
              const row = el('div', 'cc-choices');
              for (const o of opts) row.append(button(o, 'cc-choice', () => answer(question, o, qs.length)));
              qd.append(row);
            }
            box.append(qd);
          });
          if (live) box.append(el('p', 'cc-hint', qs.length > 1 ? 'Pick the choices or write your answers below, then send.' : 'Pick a choice, or write your answer below.'));
        } else {
          box.append(el('p', '', m.text));
          // More screens than Studio draws by itself: the person decides (nothing has been drawn or spent yet).
          if (m.kind === 'draw_limit' && c.state === 'clarifying' && i === msgs.length - 1) {
            box.append(el('p', 'cc-hint', 'Each drawn screen takes Claude about 3 to 4 minutes and is labelled "Drawn, not captured". Nothing has been drawn yet.'));
            const row = el('div', 'cc-choices');
            row.append(button('Draw them anyway', 'cc-choice cc-draw-anyway', () => send('Draw them anyway.')));
            box.append(row);
          }
          if (m.kind === 'plan' && c.state === 'awaiting_approval' && i === msgs.length - 1) box.append(el('p', 'cc-hint', 'The plan and its settings are on the right.'));
        }
        items.push(box);
      });
      if (c.state === 'thinking') { const t = el('div', 'cc-thinking'); t.append(claudeMark(), el('span', 'cc-dots'), el('span', 'cc-think-text', 'Claude is thinking')); t.dataset.since = c.updatedAt || ''; items.push(t, activityBlock(`c:${c.id}`, true)); }
      if (c.state === 'capturing' || c.state === 'drawing' || c.state === 'building' || c.state === 'cancelling') items.push(el('div', 'cc-msg cc-sys', c.state === 'cancelling' ? 'Stopping…' : c.state === 'building' ? 'Building the video. The progress is on the right.'
        : c.state === 'drawing' ? 'Some screens could not be reached in Academy, so Claude is drawing them from the app\'s code, one at a time. Each is labelled "Drawn, not captured". The progress is on the right.' : 'Recording in Hadrius Academy. The progress is on the right.'));
      if (c.state === 'drawing') items.push(activityBlock(`c:${c.id}`, true));
      if (['failed', 'interrupted', 'cancelled'].includes(c.state)) {
        const box = el('div', `cc-msg ${c.state === 'cancelled' ? 'cc-sys' : 'cc-err'}`);
        box.append(el('p', '', c.error?.message || (c.state === 'cancelled' ? 'Cancelled. Nothing was published.' : 'This stopped without saying why. Nothing was published.')));
        // The plan steps Claude could not confirm in the app's code, by number and instruction (text only, never markup).
        const unproven = Array.isArray(c.error?.steps) ? c.error.steps.filter((s) => s && (s.instruction || s.id)).slice(0, 10) : [];
        if (unproven.length) {
          const ul = el('ul', 'cc-unproven');
          ul.setAttribute('aria-label', 'Steps that could not be confirmed in the app\'s code');
          for (const s of unproven) {
            const li = el('li', '');
            li.append(el('strong', '', `Step ${Number.isSafeInteger(s.n) ? s.n : s.id}: `), el('span', 'cc-unproven-instr', String(s.instruction || s.id)));
            ul.append(li);
          }
          box.append(ul);
        }
        box.append(el('p', 'cc-hint', c.state === 'cancelled' ? 'Send a message to start a new conversation.' : 'Send a message to continue: add detail, or ask Claude to try again.'));
        items.push(box);
      }
      if (c.state === 'ready') {
        const v = videoOf(c);
        const box = el('div', `cc-msg ${v?.state === 'missing' ? 'cc-sys cc-gone' : v?.state === 'published' ? 'cc-ok cc-published' : 'cc-ok'}`);
        if (v) box.append(videoStatus(v));
        else box.append(el('p', '', 'The video is ready to review in the Editor. Nothing was published.'));
        for (const n of c.result?.notices || []) box.append(el('p', 'cc-hint', sentence(n)));
        if (!v && c.result?.projectId) box.append(button('Open it in the Editor', 'secondary cc-open', () => openVideo(c.result.projectId)));
        items.push(box);
      }
      // Done (or waiting for the person): what Claude did for this turn, collapsed, on the message that ended it.
      if (!['thinking', 'drawing'].includes(c.state) && c.activity?.items?.length) {
        const lastItem = items[items.length - 1];
        const host = lastItem && (['cc-claude', 'cc-err', 'cc-ok'].some((k) => lastItem.classList.contains(k)) || (lastItem.classList.contains('cc-sys') && lastItem.children.length)) ? lastItem : null;
        const blk = activityBlock(`c:${c.id}`, false);
        if (host) host.append(blk); else items.push(blk);
      }
      log.replaceChildren(...items);
      log.scrollTop = log.scrollHeight;
    }
    updateActs(log);
    tick();
  }
  function answer(question, choice, many) {
    if (many > 1) {                                            // several questions: collect the answers, then send once
      const box = q('#ccText'), line = `${question} ${choice}`;
      box.value = box.value.trim() ? `${box.value.trim()}\n${line}` : line;
      box.focus();
      return;
    }
    send(`${question} ${choice}`);
  }
  function tick() {
    const t = q('#ccLog .cc-thinking .cc-think-text');
    if (t) { const since = Date.parse(q('#ccLog .cc-thinking').dataset.since) || Date.now(); t.textContent = `Claude is thinking · ${mmss(Date.now() - since)}`; }
    const e = q('#ccPlan .cc-elapsed');
    if (e) e.textContent = mmss(Date.now() - (Date.parse(e.dataset.since) || Date.now()));
  }

  // ---------------------------------------------------------------- painting: the right side (plan, progress)
  function paintRight() {
    const c = cs.chat, host = q('#ccPlan'), newCard = q('#svNew'), idle = q('#svIdle');
    const want = !!c && newCard.hidden && (c.state === 'awaiting_approval' || (c.plan && !['thinking', 'clarifying'].includes(c.state)) || ((c.progress?.steps || []).length > 0 && c.state !== 'thinking'));
    host.hidden = !want;
    if (newCard.hidden) idle.hidden = want;
    if (!want) { cs.rightSig = ''; return; }
    if (c.state === 'awaiting_approval') {
      cs.planSig = `${c.id}|${c.planVersion}`;
      if (cs.listsFor !== cs.planSig) { cs.lists = null; loadLists(c.plan).catch(() => {}); }
      const sig = JSON.stringify(['plan', cs.planSig, c.revision, !!cs.lists, cs.acting, cs.planNote]);
      if (sig === cs.rightSig) return;
      cs.rightSig = sig;
      host.replaceChildren(planCard(c), settingsCard(c));
      return;
    }
    const sig = JSON.stringify(['progress', c.state, c.revision, c.progress, c.lastSeq, c.error, c.result, cs.acting, cs.opened, videoOf(c)]);
    if (sig === cs.rightSig) return;
    cs.rightSig = sig;
    host.replaceChildren(progressCard(c));
  }
  function evidenceText(ev) {
    if (!ev || !ev.file) return '';
    const lines = ev.startLine ? `:${ev.startLine}${ev.endLine && ev.endLine !== ev.startLine ? `-${ev.endLine}` : ''}` : '';
    return `${ev.file}${lines}`;
  }
  function planCard(c) {
    const p = c.plan || {};
    const card = el('section', 'cc-card cc-plan');
    card.setAttribute('aria-label', 'Claude\'s plan');
    const head = el('div', 'cc-card-head');
    head.append(el('span', 'cc-kicker', 'Plan to record'), el('h1', 'cc-title', p.title || 'Untitled'));
    const meta = el('div', 'cc-meta');
    if (p.module) meta.append(el('span', 'cc-pill', p.module));
    meta.append(el('span', 'cc-pill cc-pill-soft', 'Hadrius Academy'));
    if (p.start_route) meta.append(el('span', 'cc-pill cc-pill-soft', `Starts at ${p.start_route}`));
    head.append(meta);
    card.append(head);
    if (p.summary) card.append(el('p', 'cc-summary', p.summary));
    // Steps the person listed that this plan leaves out (the bridge's droppedSteps): said on the card, never silent.
    if (Array.isArray(c.droppedSteps) && c.droppedSteps.length) {
      const box = el('div', 'cc-dropped'); box.setAttribute('role', 'note');
      box.append(el('strong', '', c.droppedSteps.length === 1 ? 'One step you listed is not in this plan' : `${c.droppedSteps.length} steps you listed are not in this plan`));
      const ul = el('ul'); for (const d of c.droppedSteps) ul.append(el('li', '', `${d.n}. ${d.text}`));
      box.append(ul, el('p', '', 'Reply to ask Claude to add them back, or approve without them.'));
      card.append(box);
    }
    if (Array.isArray(p.prerequisites) && p.prerequisites.length) {
      const pre = el('div', 'cc-pre'); pre.append(el('strong', '', 'Before it starts'));
      const ul = el('ul'); for (const x of p.prerequisites) ul.append(el('li', '', typeof x === 'string' ? x : x?.text || JSON.stringify(x)));
      pre.append(ul); card.append(pre);
    }
    const ol = el('ol', 'cc-steps');
    (p.steps || []).forEach((s, i) => {
      const li = el('li', 'cc-step');
      li.append(el('span', 'cc-n', String(i + 1)));
      const body = el('div', 'cc-step-body');
      body.append(el('p', 'cc-instr', s.instruction || s.label || ''));
      if (s.narration) { const n = el('p', 'cc-line'); n.append(el('span', 'cc-k', 'Narration'), el('span', '', s.narration)); body.append(n); }
      if (s.caption) { const n = el('p', 'cc-line'); n.append(el('span', 'cc-k', 'Caption'), el('span', '', s.caption)); body.append(n); }
      const where = evidenceText(s.evidence);
      if (where) {
        const d = el('details', 'cc-src');
        const sum = el('summary', '', s.evidence?.verified === false ? 'source (not verified)' : 'source');
        sum.title = where;
        d.append(sum, el('code', 'cc-src-file', where));
        if (s.evidence?.quote) d.append(el('pre', 'cc-src-quote', s.evidence.quote));
        body.append(d);
      }
      li.append(body); ol.append(li);
    });
    card.append(ol);
    if (p.completion) { const done = el('p', 'cc-line cc-completion'); done.append(el('span', 'cc-k', 'Ends when'), el('span', '', p.completion)); card.append(done); }
    return card;
  }
  function settingsCard(c) {
    const MS = window.MotionSettings, L = cs.lists, f = cs.form || {};
    const card = el('section', 'cc-card cc-settings');
    card.setAttribute('aria-label', 'Settings for this video');
    card.append(el('strong', 'cc-card-title', 'Settings'));
    const grid = el('div', 'md-grid cc-grid');
    const select = (label, id, html, value, onChange) => {
      const l = el('label', '', label); l.htmlFor = id;
      const s = el('select'); s.id = id; s.innerHTML = html; if (value !== undefined) s.value = value;
      s.addEventListener('change', () => { onChange(s.value); });
      grid.append(l, s); return s;
    };
    const lang = select('Language', 'ccLanguage', '<option value="en">English</option><option value="es">Spanish</option>', f.language || 'en', (v) => { cs.form = { ...cs.form, language: v }; cs.rightSig = ''; paint(); });
    const voice = select('Voice', 'ccVoice', L ? MS.voiceOptions(L.voices) : '<option value="">Loading…</option>', f.voice, (v) => { cs.form = { ...cs.form, voice: v }; cs.rightSig = ''; paint(); });
    const out = MS.outputFor(f.language, f.output || 'video+article');
    const output = select('Output', 'ccOutput', '<option value="video+article">Video and Pylon article</option><option value="video">Video only</option>', out.output, (v) => { cs.form = { ...cs.form, output: v }; });
    output.disabled = out.locked;
    const mod = select('Module', 'ccModule', L ? MS.moduleOptions(L.modules, f.module || '') : '<option value="">Loading…</option>', f.module || '', (v) => { cs.form = { ...cs.form, module: v }; });
    voice.disabled = !L; mod.disabled = !L; lang.disabled = !L;
    card.append(grid);
    let why = '';
    if (L && !L.loaded) why = 'The voice list could not be read from the bridge, so the plan cannot be approved yet.';
    else if (L && !L.voices.list.length) why = 'No ElevenLabs voice can be used on this Mac. Add ELEVENLABS_API_KEY to .env and restart the bridge.';
    card.append(el('p', 'cc-hint', L ? MS.creditsHint(L.credits, f.language === 'es') : 'Studio is loading the voices and modules.'));
    card.append(el('p', 'cc-hint', 'Approving starts the capture in Hadrius Academy and then builds the video with ElevenLabs narration. Screens that are drawn instead of captured are labeled "Drawn, not captured". Nothing is published: you review the draft in the Editor.'));
    if (why || cs.planNote) card.append(el('p', 'md-error', why || cs.planNote));
    const row = el('div', 'cc-actions');
    const go = button(cs.acting ? 'Approving…' : 'Approve and record', 'primary', approve); go.id = 'ccApprove';
    go.disabled = cs.acting || !L || !!why || !MS.EL_VOICE.test(f.voice || '');
    const change = button('Change the plan', 'secondary', () => { const t = q('#ccText'); t.placeholder = 'Say what to change in the plan…'; t.focus(); }); change.id = 'ccChange';
    row.append(go, change);
    card.append(row);
    return card;
  }
  function progressCard(c) {
    const card = el('section', 'cc-card cc-progress');
    card.setAttribute('aria-label', 'Progress');
    const head = el('div', 'cc-card-head');
    const label = { capturing: 'Recording in Hadrius Academy', drawing: 'Drawing a screen from the app\'s code', building: 'Building the video', cancelling: 'Stopping', ready: 'Ready', failed: 'Stopped', interrupted: 'Interrupted', cancelled: 'Cancelled', awaiting_approval: 'Plan', clarifying: 'Waiting for you' }[c.state] || 'Working';
    const vid = videoOf(c);
    head.append(el('span', `cc-kicker cc-state-${c.state}${vid ? ` cc-video-kicker cc-video-${vid.state}` : ''}`, vid ? VIDEO_KICKER[vid.state] : label), el('h1', 'cc-title', c.plan?.title || 'Record with Claude'));
    card.append(head);
    if (ACTIVE.has(c.state)) {
      const ph = el('p', 'cc-phase');
      ph.append(el('span', 'cc-dots'), el('span', '', sentence(c.state === 'cancelling' ? 'Stopping…' : c.progress?.phase || 'Working')));
      const since = el('span', 'cc-elapsed'); since.dataset.since = c.approval?.at || c.updatedAt || ''; ph.append(since);
      card.append(ph);
    }
    if (c.error?.message && !ACTIVE.has(c.state)) card.append(el('p', c.state === 'cancelled' ? 'cc-hint' : 'md-error', c.error.message));
    const steps = c.progress?.steps || [];
    if (steps.length) {
      const ol = el('ol', 'cc-steps cc-checks');
      steps.forEach((s, i) => {
        const li = el('li', `cc-step cc-st-${s.status}`);
        li.dataset.step = s.id;
        li.append(el('span', 'cc-n', String(i + 1)));
        const body = el('div', 'cc-step-body'); body.append(el('p', 'cc-instr', s.instruction || s.id));
        li.append(body, el('span', `cc-status cc-status-${s.status}`, STATUS[s.status] || s.status));
        ol.append(li);
      });
      card.append(ol);
    }
    const b = c.progress?.build;
    if (b && (c.state === 'building' || c.state === 'ready' || b.lines || b.characters)) {
      const box = el('div', 'cc-build');
      const n = b.lines || b.slides, share = c.state === 'ready' ? 1 : n?.total ? n.done / n.total : 0;
      const bar = el('div', 'md-bar'); const fill = el('i'); fill.style.width = `${Math.round(share * 100)}%`; bar.append(fill);
      box.append(el('p', 'cc-line', sentence(b.phase || 'Building')), bar);
      const say = [];
      if (b.lines) say.push(`ElevenLabs has voiced ${b.lines.done} of ${b.lines.total} lines.`);
      else if (b.slides) say.push(`${b.slides.done} of ${b.slides.total} screenshots are fitted.`);
      if (Number.isSafeInteger(b.characters)) say.push(`The narration needs ${count(b.characters)} ElevenLabs characters.`);
      if (Number.isSafeInteger(b.creditsLeft)) say.push(`ElevenLabs had ${count(b.creditsLeft)} characters left at the last check.`);
      if (b.spent > 0) say.push(`${count(b.spent)} characters have been charged so far.`);
      if (b.unresolvedCharges > 0) say.push(`${b.unresolvedCharges} narration ${b.unresolvedCharges === 1 ? 'charge is' : 'charges are'} not confirmed yet, so shown as unknown, not as zero.`);
      box.append(el('p', 'cc-hint', say.join(' ')));
      card.append(box);
    }
    const evs = cs.events.filter((e) => e.message).slice(-6);
    if (evs.length) {
      const d = el('details', 'cc-events'); d.open = ACTIVE.has(c.state);
      d.append(el('summary', '', 'What happened'));
      const ul = el('ul'); for (const e of evs) ul.append(el('li', `cc-ev cc-ev-${e.status || e.kind}`, e.message)); d.append(ul);
      card.append(d);
    }
    const row = el('div', 'cc-actions');
    if (ACTIVE.has(c.state) && c.state !== 'thinking') {
      const x = button(c.state === 'cancelling' ? 'Stopping…' : 'Cancel', 'secondary', cancel); x.id = 'ccCancel';
      x.disabled = c.state === 'cancelling' || cs.acting; row.append(x);
      row.append(el('span', 'cc-hint', c.state === 'building' ? 'Cancel stops the build. Characters already voiced stay charged.' : c.state === 'drawing' ? 'Cancel stops the drawing. Nothing is built or published, and the screens drawn so far are not kept.' : 'Cancel stops the capture. Nothing is published.'));
    }
    if (c.state === 'ready' && vid) { const o = openOf(vid, '#ccNote'); if (o) { const b = button(o[0], 'primary cc-video-primary', o[1]); row.append(b); } }
    else if (c.state === 'ready' && c.result?.projectId) row.append(button('Open it in the Editor', 'primary', () => openVideo(c.result.projectId)));
    if (c.state === 'ready' && Number.isSafeInteger(c.result?.spent)) row.append(el('span', 'cc-hint', `${count(c.result.spent)} ElevenLabs characters were used.`));
    if (row.children.length) card.append(row);
    return card;
  }

  // ================================================================ Editor: the slide chat
  const sc = { project: null, entries: [], running: null, all: null, sig: '' };
  const review = () => (typeof window.studioCurrentReview === 'function' ? window.studioCurrentReview() : null);
  const stepsOf = (h) => (h?.state?.spec?.scenes || []).filter((s) => s.type === 'step');
  const slideNo = (h, sceneId) => stepsOf(h).findIndex((s) => s.id === sceneId) + 1;
  async function slideStore() { if (!sc.all) sc.all = (await load(SLIDES)) || {}; return sc.all; }
  function saveSlides() {
    if (!sc.all || !sc.project) return;
    // The activity list itself stays in memory (its step count is kept); a restored entry reads it from the bridge.
    sc.all[sc.project] = sc.entries.slice(-40).map(({ activity, actLoaded, ...e }) => e);
    const ids = Object.keys(sc.all);
    if (ids.length > 30) for (const k of ids.slice(0, ids.length - 30)) delete sc.all[k];
    keep(SLIDES, sc.all);
  }
  async function syncProject() {
    const h = review(), pid = h?.state ? h.id : null;
    if (pid === sc.project) return;
    if (!pid && h && h === sc.handle) return;                  // the same video reloading: keep its history on screen
    const all = await slideStore();
    if ((review()?.state ? review().id : null) !== pid) return;
    // The same open review now has another id: a draft was saved under its name. Its history moves to the new key.
    if (pid && sc.project && h === sc.handle) {
      const from = sc.project;
      sc.entries = [...(all[pid] || []), ...sc.entries];
      for (const e of sc.entries) e.projectId = pid;
      delete all[from];
      sc.project = pid; sc.sig = '';
      saveSlides(); paintSlides();
      return;
    }
    sc.project = pid; sc.handle = h; sc.entries = pid ? [...(all[pid] || [])] : []; sc.sig = '';
    for (const e of sc.entries) if (!e.chatId && !SLIDE_DONE.has(e.state)) { e.state = 'failed'; e.sentence = 'Nothing was sent: the page closed before the request left.'; }
    for (const e of sc.entries) e.undoing = false;             // an undo still on its way is answered again by its request id
    // Nothing stored in this browser for the video: its slide chats are read from the bridge (another browser profile).
    if (pid && !all[pid]) {
      const got = await bridgeSlides(pid, h);
      if (sc.project === pid && !sc.entries.length && got.length) { sc.entries = got; saveSlides(); }
    }
    sc.running = sc.entries.find((e) => e.chatId && !SLIDE_DONE.has(e.state)) || null;
    if (sc.running) pollSlide(sc.running);
    paintSlides();
  }
  async function bridgeSlides(pid, h) {
    let r;
    try { r = await call(`/motion/chat?kind=slide&projectId=${enc(pid)}`); } catch { return []; }
    return (Array.isArray(r.chats) ? r.chats : []).filter((x) => x.kind === 'slide' && x.projectId === pid).reverse().map((x) => ({
      key: x.id, chatId: x.id, projectId: pid, sceneId: x.sceneId, slide: slideNo(h, x.sceneId) || '?', text: String(x.request || x.title || ''),
      state: x.state, sentence: x.error || '', changed: Array.isArray(x.changed) ? x.changed : [], slides: Array.isArray(x.slides) ? x.slides : [], scope: x.scope || null, notes: Array.isArray(x.notices) ? x.notices : [], at: x.createdAt, since: x.updatedAt,
      undo: x.undo || null, undone: !!x.undone, undoChecked: true,
    }));
  }
  // From the left column's composer or the review's "Describe a change" box.
  async function describe(text, sceneIdArg) {
    const h = review();
    const message = String(text || '').trim();
    if (!message) return false;
    if (!h?.state) { note('#scNote', 'Open a video first.', 'warn'); return false; }
    if (sc.running) { note('#scNote', 'Claude is still working on a slide. Wait for it to finish.', 'warn'); return false; }
    const sceneId = sceneIdArg || h.selected;
    if (!sceneId || !slideNo(h, sceneId)) { note('#scNote', 'Pick a slide in the strip first.', 'warn'); return false; }
    await syncProject();
    const entry = { key: uuid(), projectId: h.id, sceneId, slide: slideNo(h, sceneId), text: message, state: 'saving', at: new Date().toISOString() };
    sc.running = entry; sc.entries.push(entry); note('#scNote', ''); paintSlides();
    try { await h.flush(); }
    catch (e) { return settle(entry, 'failed', `Nothing was sent: your edits could not be saved first (${sentence(e.message)}) Check the review, then ask again.`, false); }
    if (review() !== h || !h.state) return settle(entry, 'failed', 'Nothing was sent: the video was closed.', false);
    entry.projectId = h.id; entry.state = 'sending'; paintSlides();
    const st = h.state;
    const body = { projectRevision: st.revision, projectVersion: st.version, message };
    try {
      const r = await call(`/motion/${enc(h.id)}/slides/${enc(sceneId)}/chat`, { ...body, requestId: requestIdFor(`slide:${h.id}:${sceneId}`, body) });
      retryIds.delete(`slide:${h.id}:${sceneId}`);
      Object.assign(entry, { chatId: r.chatId, state: r.state || 'thinking', since: new Date().toISOString() });
      saveSlides(); paintSlides();
      pollSlide(entry);
      return true;
    } catch (e) {
      if (!e.network) retryIds.delete(`slide:${h.id}:${sceneId}`);
      const msg = e.old ? OLD_BRIDGE_SLIDE : e.message;
      if (e.network) { sc.entries = sc.entries.filter((x) => x !== entry); sc.running = null; note('#scNote', NO_ANSWER, 'warn'); paintSlides(); return false; }
      return settle(entry, e.status === 409 ? 'refused' : 'failed', msg, true);
    }
  }
  function settle(entry, state, text, taken) {
    entry.state = state; entry.sentence = text;
    if (sc.running === entry) sc.running = null;
    saveSlides(); paintSlides();
    return taken;
  }
  const slidePolls = new Set();                                // entry keys with a poll loop running
  async function pollSlide(entry) {
    if (slidePolls.has(entry.key)) return;
    slidePolls.add(entry.key);
    let misses = 0;
    try {
      while (!SLIDE_DONE.has(entry.state)) {
        await sleep(1200);
        let c;
        try { c = await call(`/motion/chat/${enc(entry.chatId)}?after=${entry.seq || 0}`); misses = 0; }
        catch (e) {
          if (e.network && ++misses < 30) continue;
          settle(entry, 'failed', e.code === 'not_found' ? 'That request is no longer on this Mac. Ask again.' : e.message, true);
          return;
        }
        entry.seq = c.lastSeq;
        if (c.activity) { entry.activity = c.activity; entry.actN = c.activity.items.length; }
        if (c.state !== entry.state) { entry.state = c.state; saveSlides(); paintSlides(); }
        if (!SLIDE_DONE.has(c.state)) continue;
        if (c.state === 'applied') {
          entry.changed = c.result?.changed || [];
          entry.slides = Array.isArray(c.result?.slides) ? c.result.slides : [];
          entry.scope = c.result?.scope || null;
          entry.notes = [...(c.result?.warnings || []), ...(c.result?.notices || [])];
          entry.undo = c.result?.undo || null; entry.undone = !!c.result?.undone; entry.undoChecked = true;
          if (c.result?.reconciled) entry.notes.push('Reload the video to see the change.');
          const h = review();
          if (h && h.id === entry.projectId) {
            try { await h.reload(); } catch { /* the review shows why */ }
            if (review() === h) h.select(entry.sceneId);
          }
          settle(entry, 'applied', '', true);
        } else {
          settle(entry, c.state, c.error?.message || (c.state === 'cancelled' ? 'Cancelled. The slide was not changed.' : 'The slide was not changed.'), true);
        }
      }
    } finally { slidePolls.delete(entry.key); }
  }

  // ---- the inline Undo of one applied change ----
  // A change applied before this Studio version has no record kept in this browser: its chat says, once, whether the
  // review history still holds what the slide looked like before it (no record = no button, the top-bar Undo remains).
  const undoChecks = new Set();
  async function checkUndo(e) {
    if (undoChecks.has(e.key)) return;
    undoChecks.add(e.key);
    try { const c = await call(`/motion/chat/${enc(e.chatId)}?after=${e.seq || 0}`); e.undo = c.result?.undo || null; e.undone = !!c.result?.undone; e.undoChecked = true; saveSlides(); paintSlides(); }
    catch (err) { if (!err.network) { e.undoChecked = true; e.undo = null; saveSlides(); paintSlides(); } }
  }
  const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
  const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
  const UNDO_WORDS = { ...FIELDS, typedTarget: 'typing box', image: 'drawing', drawn: 'drawing', viewport: 'drawing' };
  // The same rule the bridge applies (tools/motion-chat-undo.mjs undoProblem), on the review's current spec, so the button
  // is disabled with the reason before it is pressed; the bridge checks again under its lock.
  function undoBlocked(e, h) {
    if (!h?.state) return 'Open the video to undo this change.';
    if (e.undo.projectId && h.id !== e.undo.projectId) return 'This change was made before the video was saved under its name, so it can\'t be undone on its own here. Use Undo in the top bar.';
    if (sc.running) return 'Wait for Claude to finish the slide it is working on.';
    if (h.state.review?.busy) return 'This video is busy. Try again when it finishes.';
    const scenes = h.state.spec?.scenes || [], steps = scenes.filter((s) => s.type === 'step');
    const holds = (scene, k, f, side) => (side in f ? k in scene && same(scene[k], f[side]) : !(k in scene) || scene[k] === undefined);
    let atBefore = true, changed = null;
    for (const s of e.undo.slides || []) {
      const scene = scenes.find((x) => x.id === s.sceneId);
      if (!scene) return 'A slide this change touched was removed after it, so this change can\'t be undone on its own. Use Undo in the top bar.';
      for (const [k, f] of Object.entries(s.fields || {})) {
        const after = holds(scene, k, f, 'after');
        if (!holds(scene, k, f, 'before') || after) atBefore = false;
        if (!after && !changed) changed = { sceneId: s.sceneId, key: k };
      }
    }
    if (!changed) return null;
    if (atBefore) return 'This change is already undone: the slide is back to how it was before it.';
    const n = steps.findIndex((s) => s.id === changed.sceneId) + 1;
    return `${n ? `Slide ${n}'s` : 'The slide\'s'} ${UNDO_WORDS[changed.key] || changed.key} was changed again after this, so this change can't be undone on its own. Use Undo in the top bar.`;
  }
  async function undoEntry(e) {
    const h = review();
    if (!h?.state || e.undoing || e.undone || undoBlocked(e, h)) return;
    e.undoing = true; e.undoNote = ''; paintSlides();
    try { await h.flush(); }
    catch (err) { e.undoing = false; e.undoNote = `Nothing was undone: your edits could not be saved first (${sentence(err.message)})`; saveSlides(); paintSlides(); return; }
    if (review() !== h || !h.state) { e.undoing = false; e.undoNote = 'Nothing was undone: the video was closed.'; paintSlides(); return; }
    const st = h.state, body = { projectRevision: st.revision, projectVersion: st.version }, rk = `undo:${e.chatId}`;
    try {
      await call(`/motion/${enc(h.id)}/slides/${enc(e.sceneId)}/chat/${enc(e.chatId)}/undo`, { ...body, requestId: requestIdFor(rk, body) });
      retryIds.delete(rk);
      e.undone = true; e.undoing = false; e.undoNote = '';
      saveSlides(); paintSlides();
      // The preview and the settings show the slide as it was, like after a slide-chat change.
      try { await h.reload(); } catch { /* the review shows why */ }
      if (review() === h) h.select(e.sceneId);
    } catch (err) {
      if (!err.network) retryIds.delete(rk);
      e.undoing = false;
      if (err.code === 'already_undone') e.undone = true;
      e.undoNote = err.old ? 'Undoing one change needs the bridge updated. Restart it to use it.' : err.message;
    }
    saveSlides(); paintSlides();
  }

  function paintSlides() {
    const h = review(), log = q('#scLog');
    if (!log) return;
    for (const e of sc.entries) if (e.state === 'applied' && e.chatId && !e.undoChecked) checkUndo(e);
    const sig = JSON.stringify([sc.project, sc.entries.map((e) => [e.key, e.state, e.sentence, e.changed, e.scope, e.slides, !!(e.activity?.items?.length || e.actN),
      e.state === 'applied' ? [!!e.undo, e.undone, e.undoing, e.undoNote, e.undo && !e.undone ? undoBlocked(e, h) : null] : null])]);
    if (sig !== sc.sig) {
      sc.sig = sig;
      const items = [];
      for (const e of sc.entries) {
        const u = el('div', 'cc-msg cc-user'); u.append(el('span', 'cc-slide-tag', `Slide ${e.slide}`), document.createTextNode(e.text)); items.push(u);
        if (!SLIDE_DONE.has(e.state)) {
          const t = el('div', 'cc-thinking'); t.append(...(e.state === 'applying' || e.state === 'saving' ? [] : [claudeMark()]), el('span', 'cc-dots'), el('span', 'cc-think-text', e.state === 'applying' ? 'Applying the change' : e.state === 'saving' ? 'Saving your edits first' : e.state === 'drawing' ? 'Claude is redrawing this slide from the app\'s code' : 'Claude is thinking'));
          t.dataset.since = e.since || e.at; items.push(t);
          if (e.chatId) items.push(activityBlock(`s:${e.key}`, true));
        } else if (e.state === 'applied') {
          const box = el('div', 'cc-msg cc-ok');
          const words = (e.changed || []).map((k) => FIELDS[k] || k);
          // scope "all" (zoom, caption position, transition, voice delay on every slide): say how many slides changed.
          const many = e.scope === 'all' ? (e.slides || []).length : 0;
          const head = el('div', 'cc-ok-head');
          head.append(el('p', '', many ? `Changed on ${many} slide${many > 1 ? 's' : ''}${words.length ? `: ${words.join(', ')}` : ''}` : words.length ? `Changed: ${words.join(', ')}` : 'The slide was changed.'));
          // The inline Undo of THIS change (a new revision; the top-bar Undo still steps back over it).
          if (e.undone) head.append(el('span', 'cc-undone', 'Undone'));
          else if (e.undo) {
            const why = undoBlocked(e, h);
            const b = button(e.undoing ? 'Undoing…' : 'Undo', 'cc-undo', () => undoEntry(e));
            b.disabled = !!why || !!e.undoing;
            b.title = why || 'Undo this change only. Later changes are kept.';
            b.setAttribute('aria-label', why ? `Undo this change (not available: ${why})` : 'Undo this change');
            head.append(b);
          }
          box.append(head);
          if (e.undone) box.classList.add('cc-ok-undone');
          for (const n of e.notes || []) box.append(el('p', 'cc-hint', n));
          if (e.undoNote) box.append(el('p', 'cc-hint cc-undo-note', e.undoNote));
          if (!e.undo && !e.undone) box.append(el('p', 'cc-hint', 'Undo in the top bar steps back.'));
          if (e.activity?.items?.length || e.actN) box.append(activityBlock(`s:${e.key}`, false));
          items.push(box);
        } else {
          const box = el('div', `cc-msg ${e.state === 'refused' || e.state === 'cancelled' ? 'cc-warn' : 'cc-err'}`, e.sentence || 'The slide was not changed.');
          if (e.activity?.items?.length || e.actN) box.append(activityBlock(`s:${e.key}`, false));
          items.push(box);
        }
      }
      if (!items.length) items.push(el('p', 'cc-empty', h?.state ? 'No changes asked for this video yet.' : 'Open a video to ask about its slides.'));
      log.replaceChildren(...items);
      log.scrollTop = log.scrollHeight;
    }
    updateActs(log);
    const n = h?.state && h.selected ? slideNo(h, h.selected) : 0;
    const busy = !!sc.running, ready = !!h?.state && n > 0;
    q('#scSend').disabled = busy || !ready; q('#scText').disabled = busy || !h?.state;
    const ph = busy ? `Claude is working on slide ${sc.running.slide}…` : n ? `Change slide ${n}: highlight, zoom, timing, caption position, transition or voice delay` : 'Pick a slide to describe a change';
    if (q('#scText').placeholder !== ph) { q('#scText').placeholder = ph; q('#scText').setAttribute('aria-label', ph); }
    h?.describe?.({ disabled: busy || !ready, placeholder: busy ? `Claude is working on slide ${sc.running.slide}…` : n ? `Describe a change to slide ${n}` : 'Describe a change', note: busy ? '' : 'Wording: settings panel' });
    for (const t of log.querySelectorAll('.cc-thinking')) t.querySelector('.cc-think-text').textContent = `${t.querySelector('.cc-think-text').textContent.replace(/ · \d+:\d\d$/, '')} · ${mmss(Date.now() - (Date.parse(t.dataset.since) || Date.now()))}`;
  }

  // ---------------------------------------------------------------- paint + wiring
  function paint() { paintLog(); paintRight(); }
  async function start() {
    if (cs.started) return;
    cs.started = true;
    q('#ccSend').addEventListener('click', () => send());
    q('#ccText').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); } });
    q('#ccNew').addEventListener('click', reset);
    mountPast();
    for (const b of document.querySelectorAll('#ccChips .cc-chip')) b.addEventListener('click', () => { q('#ccText').value = b.textContent; q('#ccText').focus(); });
    q('#scSend').addEventListener('click', async () => { const t = q('#scText'); if (await describe(t.value)) t.value = ''; });
    q('#scText').addEventListener('keydown', async (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); const t = e.target; const v = t.value; if (await describe(v) && t.value === v) t.value = ''; } });
    window.addEventListener('focus', refreshVideo);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') refreshVideo(); });
    let createShown = !q('#svCreate').hidden;
    setInterval(() => {
      const shown = !q('#svCreate').hidden;
      if (shown && !createShown) refreshVideo();                // back on Create (e.g. after saving in the Editor)
      createShown = shown;
      if (!q('#svCreate').hidden) { tick(); paintRight(); }
      if (!q('#svEditor').hidden) { syncProject().catch(() => {}); paintSlides(); }
    }, 500);
    paint();
    const saved = await load(KEY);
    if (saved?.id && !cs.id) {
      cs.id = saved.id; cs.opened = saved.opened || null;
      try { await refresh(true); } catch (e) { gone(e); }
      paint(); poll();
    }
  }

  // A draft was saved under a new name and is reopened as that saved video (a new review): its slide-chat history moves
  // with it (the same-review rename in syncProject only covers a review that stays open).
  async function projectRenamed(from, to) {
    if (!from || !to || from === to) return;
    const all = await slideStore();
    const moved = [...(all[to] || []), ...(sc.project === from ? sc.entries : all[from] || [])];
    for (const e of moved) e.projectId = to;
    delete all[from];
    if (sc.project === from || sc.project === to) { sc.project = to; sc.entries = moved; sc.sig = ''; } else all[to] = moved.slice(-40);
    if (sc.project === to) saveSlides(); else keep(SLIDES, all);
    paintSlides();
  }
  window.studioChat = { start, describe, projectRenamed, get state() { return cs.chat; }, get slideEntries() { return sc.entries; } };
})();
