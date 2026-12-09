// Studio v2 (KBS_STUDIO_V2=1): the slide review (M3). One component, mounted by the Record tab when a Motion draft is
// ready (window.onMotionDraftReady, called once by draft.js) and, in M4, by Edit for a saved video:
//   const handle = await window.StudioReview.mount(host, { id, mode: 'draft' | 'saved', onSaved, onDismiss, onClose });
//   handle -> { flush, dispose, select, reload, pause, save, lock }
// layout:'studio' with regions { top, right, strip } (elements on the Studio page, studio.html): the same review, its parts
// placed in the page's three columns. The player stays in the host (the center); the title, state, Undo and the footer go
// to the top bar, the selected slide's settings to the right column, and a strip of slide thumbnails (select, drag to
// reorder, Add a copy, Remove) to the bottom. The side panel never passes it, so the panel's review is unchanged.
// Options for a host that owns its own render/close controls (the Edit tab, M4): footer:false hides the review's footer;
// handle.save() runs the footer's Save and resolves true once saved; handle.lock(sentence|null) marks the narration as
// locked (whole-video voice needed): the boxes of unedited lines are disabled with the sentence, and no line is voiced.
// Talks only to the bridge's review routes (tools/motion-review.mjs): GET/DELETE /motion/:id, POST spec, voice/:sceneId,
// slides, undo, save. Every change carries the latest { revision, version } and a fresh operationId; a request whose
// answer was lost is retried with the SAME operationId (Retry), so it is never applied or charged twice.
// Edits are queued one at a time: text autosaves after a pause, numbers and choices on change, a narration line is
// voiced again when its box loses focus (no confirmation; the characters used are shown). Structural actions, Save and
// Dismiss wait for the queue first. All markup is static; narration, captions and reasons are set as text only.
(() => {
  'use strict';
  const bridge = () => (typeof BRIDGE === 'string' ? BRIDGE : 'http://127.0.0.1:8787');
  const enc = encodeURIComponent;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const count = (n) => Number(n || 0).toLocaleString();
  const uuid = () => {
    if (crypto.randomUUID) return crypto.randomUUID();
    const b = crypto.getRandomValues(new Uint8Array(16)); b[6] = (b[6] & 15) | 64; b[8] = (b[8] & 63) | 128;
    const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  };
  const storage = () => (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) || null;
  const STEP_FIELDS = ['narration', 'caption', 'typed', 'typedTarget', 'dur', 'target', 'zoom', 'captionTop', 'transition', 'voiceDelay'];
  const TITLE_FIELDS = ['title', 'kicker'];
  const BLOCKING = new Set(['conflict', 'damaged', 'operation_mismatch', 'operation_running']);

  const SAVE_TIP = 'Saves this draft as a video on this Mac. Nothing is published until you click Publish.';
  const SHELL = `
<section class="rv-review" aria-label="Slide review">
  <header class="rv-head" data-rv="head"><strong class="rv-heading">Review your video</strong><span data-rv="state" class="rv-state" role="status"></span></header>
  <p data-rv="saved" class="rv-saved" hidden></p>
  <div data-rv="noticeBox" class="rv-notice" hidden>
    <p data-rv="notice" role="alert"></p>
    <div class="rv-row"><button data-rv="retry" class="secondary" type="button" hidden>Retry</button><button data-rv="reloadBtn" class="secondary" type="button" hidden>Reload</button><button data-rv="copy" class="secondary" type="button" hidden>Copy this slide's narration</button></div>
  </div>
  <div class="rv-titlebox" data-rv="titlebox">
    <label>Video title<input data-rv="titleText" maxlength="1200" autocomplete="off" spellcheck="true"></label>
    <p data-rv="nameHint" class="rv-muted"></p>
    <p data-rv="nameError" class="rv-error" role="alert" hidden></p>
  </div>
  <div class="rv-grid2 rv-wide" data-rv="videoSettings">
    <label>Badge above title<input data-rv="kicker" maxlength="1200" autocomplete="off"></label>
    <label>Captions<select data-rv="captions"><option value="narration">Show what is spoken</option><option value="caption">Show each slide's caption</option></select></label>
  </div>
  <div class="rv-stage" data-rv="stage"><iframe data-rv="frame" title="Animated slide preview" allow="autoplay"></iframe><video data-rv="video" controls preload="metadata" hidden></video><span data-rv="stageDrawn" class="rv-stage-drawn" hidden>Drawn, not captured</span></div>
  <button data-rv="sound" class="secondary rv-sound" type="button" hidden>Sound is off in this panel. Turn on sound</button>
  <div data-rv="sbar" class="rv-row rv-sbar" hidden><button data-rv="playToggle" class="secondary rv-sbtn" type="button" aria-label="Play">&#9654;</button><button data-rv="restart" class="secondary rv-sbtn" type="button" aria-label="Play from the start" title="Play from the start">&#8634;</button><span data-rv="time" class="rv-time">0:00 / 0:00</span></div>
  <div data-rv="describe" class="rv-describe" hidden><input data-rv="describeText" type="text" placeholder="Describe a change" aria-label="Describe a change" maxlength="2000" autocomplete="off" disabled><button data-rv="describeSend" class="secondary" type="button" aria-label="Send to Claude" hidden>&#8629;</button><span data-rv="describeNote" class="rv-muted">Claude chat comes next.</span></div>
  <div data-rv="stripBox" class="rv-stripbox" hidden><div data-rv="strip" class="rv-strip" role="listbox" aria-label="Slides" tabindex="0"></div></div>
  <div class="rv-row rv-carousel" data-rv="carousel"><button data-rv="prev" class="secondary" type="button">&#8249; Previous</button><span data-rv="position" aria-live="polite"></span><button data-rv="next" class="secondary" type="button">Next &#8250;</button></div>
  <div class="rv-row rv-play" data-rv="playRow"><button data-rv="playSlide" class="primary" type="button">Play this slide</button><button data-rv="playAll" class="secondary" type="button">Play full preview</button><button data-rv="pause" class="secondary" type="button">Pause</button></div>
  <div class="rv-grid2 rv-nav" data-rv="navRow">
    <label>Jump to slide<select data-rv="jump"></select></label>
    <label>Preview position<input data-rv="scrub" type="range" min="0" max="1000" value="0"></label>
  </div>
  <p data-rv="clock" class="rv-muted"></p>
  <div class="rv-slide" data-rv="slideBox">
    <div class="rv-row rv-slidehead"><strong data-rv="slideLabel"></strong><span data-rv="drawn" class="rv-badge" hidden>Drawn, not captured</span></div>
    <p data-rv="drawnReason" class="rv-muted" hidden></p>
    <label>Narration<textarea data-rv="narration" maxlength="1200" rows="4"></textarea></label>
    <p data-rv="voiceNote" class="rv-muted" aria-live="polite"></p>
    <label data-rv="captionLabel">Caption<input data-rv="caption" maxlength="1200" autocomplete="off"></label>
    <div class="rv-grid2">
      <label>Length in seconds<input data-rv="dur" type="number" min="1" max="120" step="0.1"></label>
      <label>Zoom<select data-rv="zoomMode"><option value="auto">Auto</option><option value="whole">Whole page</option><option value="custom">Custom</option></select></label>
    </div>
    <p data-rv="durWarn" class="rv-warn" hidden></p>
    <label data-rv="zoomLabel" hidden>Custom zoom <span data-rv="zoomValue"></span><input data-rv="zoom" type="range" min="1" max="3" step="0.05"></label>
    <div class="rv-overlay" data-rv="hlSection" role="group" aria-labelledby="rv-hl-h">
      <strong class="rv-overlay-h" id="rv-hl-h">Highlight</strong>
      <p data-rv="hlNote" class="rv-muted"></p>
      <div class="rv-row"><button data-rv="box" class="secondary" type="button">Adjust highlight</button><button data-rv="clearBox" class="secondary" type="button">Remove highlight</button></div>
    </div>
    <div class="rv-overlay" data-rv="typingSection" role="group" aria-labelledby="rv-ty-h">
      <strong class="rv-overlay-h" id="rv-ty-h">Typed text</strong>
      <label data-rv="typedLabel">Text shown being typed<input data-rv="typed" maxlength="1200" autocomplete="off" spellcheck="false"></label>
      <p data-rv="typingNote" class="rv-muted"></p>
      <div class="rv-row"><button data-rv="typingAdd" class="secondary" type="button">Add typing</button><button data-rv="typingMove" class="secondary" type="button">Move typing box</button><button data-rv="typingRemove" class="secondary" type="button">Remove typing</button></div>
    </div>
    <details class="rv-more"><summary>More options</summary>
      <div class="rv-grid2">
        <label>Caption position<select data-rv="captionTop"><option value="auto">Auto</option><option value="top">Top</option><option value="bottom">Bottom</option></select></label>
        <label>Transition<select data-rv="transition"><option value="auto">Auto</option><option value="plain">Quick</option><option value="soft">Soft</option></select></label>
        <label>Voice delay in seconds<input data-rv="voiceDelay" type="number" min="0" max="10" step="0.1" placeholder="Auto"></label>
      </div>
    </details>
    <div class="rv-row rv-structure" data-rv="structure"><button data-rv="clone" class="secondary" type="button">Add a copy</button><button data-rv="remove" class="secondary" type="button">Remove slide</button><button data-rv="up" class="secondary" type="button">Move earlier</button><button data-rv="down" class="secondary" type="button">Move later</button><button data-rv="undo" class="secondary" type="button" title="Undoes your last change to this video.">Undo</button></div>
    <p data-rv="source" class="rv-muted"></p>
  </div>
  <p data-rv="cost" class="rv-muted"></p>
  <footer class="rv-row rv-foot" data-rv="foot"><button data-rv="save" class="primary" type="button" title="${SAVE_TIP}">Save on this Mac</button><button data-rv="saveAlt" class="secondary rv-save-alt" type="button" hidden></button><button data-rv="dismiss" class="secondary" type="button" title="Throws away this draft. The published lesson is not touched.">Dismiss draft</button><button data-rv="close" class="secondary" type="button" hidden>Close</button><button data-rv="rendered" class="secondary" type="button" hidden>Watch saved video</button></footer>
  <div data-rv="boxModal" class="rv-modal" role="dialog" aria-modal="true" aria-label="Adjust highlight" hidden>
    <div class="rv-modal-card">
      <p data-rv="boxLead">Drag on the screenshot to draw the highlight. Press Escape to cancel.</p>
      <label data-rv="boxTextLabel" hidden>Typed text<input data-rv="boxText" maxlength="1200" autocomplete="off" spellcheck="false"></label>
      <div class="rv-drawwrap" data-rv="boxWrap"><img data-rv="boxImg" alt="Screenshot of this slide" draggable="false"><div data-rv="boxRect" class="rv-rect" hidden></div></div>
      <p data-rv="boxHint" class="rv-muted"></p>
      <div class="rv-row"><button data-rv="boxApply" class="primary" type="button" disabled>Use this highlight</button><button data-rv="boxCancel" class="secondary" type="button">Cancel</button></div>
    </div>
  </div>
</section>`;

  // A drag on the displayed screenshot -> a box in the screenshot's own pixels (its natural size), or null when smaller
  // than 4 x 4. rect is the <img>'s bounding client rect, so scrolling and zoom are already accounted for.
  function screenshotBox(a, b, rect, natural) {
    const point = (p) => ({ x: Math.max(0, Math.min(natural.width, ((p.x - rect.left) * natural.width) / rect.width)), y: Math.max(0, Math.min(natural.height, ((p.y - rect.top) * natural.height) / rect.height)) });
    const p = point(a), q = point(b), box = { x: Math.round(Math.min(p.x, q.x)), y: Math.round(Math.min(p.y, q.y)), width: Math.round(Math.abs(p.x - q.x)), height: Math.round(Math.abs(p.y - q.y)) };
    return box.width >= 4 && box.height >= 4 ? box : null;
  }

  const mounts = new WeakMap();

  async function mount(host, opts = {}) {
    if (!host || !host.ownerDocument) throw new Error('StudioReview.mount needs an element to mount in.');
    if (!opts.id) throw new Error('StudioReview.mount needs a video id.');
    mounts.get(host)?.dispose();
    const ac = new AbortController(), on = (el, type, fn, o = {}) => el.addEventListener(type, fn, { ...o, signal: ac.signal });
    let id = String(opts.id), mode = opts.mode === 'saved' ? 'saved' : 'draft';
    let st = null, selected = null, gen = 0, disposed = false, saving = false, voicing = null, busyText = '', closeTries = 0;
    let tail = Promise.resolve(), timer = null, blocked = null, retry = null, reloadTimer = null, jumpSig = '';
    const patches = new Map();              // sceneId ('' = the spec itself) -> Map(field -> { value, gen })
    const voiceNotes = new Map();           // sceneId -> sentence about its last voicing
    let notice = { text: '', retry: false, reload: false }, nameError = '', savedNote = '';
    let lockText = '';                      // the bridge's narration lock sentence (M4); no line is voiced while set
    let saveGuard = null, saveLabel = null; // host hooks (Studio page "Replace lesson"): run before Save; what Save says
    const player = { ready: false, timeline: null, t: 0, playing: false, scene: null, version: null, blocked: false, lastPlay: null, bounded: false, showVideo: false };

    host.innerHTML = SHELL;
    host.hidden = false;
    const root = host.querySelector('.rv-review');
    // Every named part, looked up once: the Studio layout moves some of them out of root into the page's columns.
    const nodes = new Map([...root.querySelectorAll('[data-rv]')].map((el) => [el.dataset.rv, el]));
    const q = (name) => nodes.get(name) || null;
    const frame = q('frame'), video = q('video');
    if (opts.footer === false) q('foot').hidden = true;   // the host (Edit tab) has its own controls
    const studio = opts.layout === 'studio' && opts.regions ? opts.regions : null;
    const placed = [];                      // wrappers this mount put into the Studio page's regions (removed on dispose)
    if (studio) {
      root.classList.add('rv-studio');
      const wrap = (region, cls, ...parts) => { if (!region) return; const d = document.createElement('div'); d.className = `rv-s ${cls}`; d.append(...parts); region.append(d); placed.push(d); };
      wrap(studio.top, 'rv-s-top', q('titlebox'), q('state'), q('undo'), q('foot'));
      q('sbar').append(q('playSlide'), q('scrub'));
      wrap(studio.right, 'rv-s-right', q('slideBox'), q('videoSettings'), q('cost'));
      wrap(studio.strip, 'rv-s-strip', q('stripBox'), q('structure'));
      for (const n of ['head', 'carousel', 'playRow', 'navRow', 'clock']) q(n).hidden = true;
      for (const n of ['sbar', 'describe', 'stripBox']) q(n).hidden = false;
    }
    const mine = (el) => !!el && (root.contains(el) || placed.some((p) => p.contains(el)));
    // Studio layout with a host slide chat (studio-chat.js passes opts.onDescribe): "Describe a change" sends its text for
    // the selected slide; the host says when it is busy through handle.describe({ disabled, placeholder, note }).
    const describing = !!studio && typeof opts.onDescribe === 'function';

    // ---------- talking to the bridge ----------
    const P = (suffix = '') => `/motion/${enc(id)}${suffix}`;
    async function call(path, body, method = body === undefined ? 'GET' : 'POST') {
      let res;
      try {
        res = await fetch(bridge() + path, { method, cache: 'no-store', headers: body === undefined ? undefined : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
      } catch {
        throw Object.assign(new Error('The bridge did not answer, so Studio cannot tell whether that change was made. Retry sends the same request again; it is never applied twice.'), { network: true });
      }
      let data = null;
      try { data = await res.json(); } catch { /* not JSON */ }
      if (!res.ok || !data || data.ok === false) throw Object.assign(new Error(data?.error || `The bridge answered with an error (HTTP ${res.status}). Nothing was changed.`), { status: res.status, code: data?.code || null, data });
      return data;
    }
    const tokens = () => ({ revision: st.revision, version: st.version, operationId: uuid() });

    // ---------- state ----------
    const steps = () => (st?.spec?.scenes || []).filter((s) => s.type === 'step');
    const titleScene = () => (st?.spec?.scenes || []).find((s) => s.type === 'title') || null;
    function accept(data) {
      const before = steps().map((s) => s.id), idx = before.indexOf(selected);
      const versionChanged = data.version !== st?.version;
      st = data;
      const now = steps().map((s) => s.id);
      if (!now.includes(selected)) selected = now.length ? now[Math.min(Math.max(idx, 0), now.length - 1)] : null;
      if (versionChanged) reloadSoon();
    }
    function setPatch(key, field, value) {
      if (!patches.has(key)) patches.set(key, new Map());
      patches.get(key).set(field, { value, gen: ++gen });
    }
    const patched = (key, field) => patches.get(key)?.get(field);
    function candidate() {
      const spec = structuredClone(st.spec);
      for (const [f, p] of patches.get('') || []) spec[f] = p.value;
      for (const s of spec.scenes) for (const [f, p] of patches.get(s.id) || []) s[f] = p.value;
      return spec;
    }
    const snapshot = () => { const out = []; for (const [k, m] of patches) for (const [f, p] of m) out.push([k, f, p.gen]); return out; };
    function clearSnap(snap) {
      for (const [k, f, g] of snap) { const m = patches.get(k); if (m?.get(f)?.gen === g) m.delete(f); if (m && !m.size) patches.delete(k); }
    }
    const editable = (spec) => JSON.stringify([spec.captions ?? null, spec.scenes.map((s) => [s.id, ...(s.type === 'title' ? TITLE_FIELDS : STEP_FIELDS).map((f) => s[f] ?? null)])]);
    const shown = (sceneId) => {
      const s = (st?.spec?.scenes || []).find((x) => x.id === sceneId);
      if (!s) return null;
      const out = { ...s };
      for (const [f, p] of patches.get(sceneId) || []) out[f] = p.value;
      return out;
    };
    const needsVoice = (s) => { const text = (s.narration || '').trim(); return !text ? !!s.audio : !(s.audio && text === (s.audioText || '').trim()); };

    // ---------- the queue ----------
    const closed = () => Object.assign(new Error('The review is closed.'), { closed: true });
    function enqueue(fn) {
      const run = tail.then(() => { if (disposed) throw closed(); if (blocked) throw blocked; return fn(); });
      tail = run.catch(() => {});
      return run;
    }
    function say(text, { retry: r = false, reload = false } = {}) { notice = { text: text || '', retry: r, reload }; paint(); }
    // A lost answer or a project changed elsewhere stops the queue: nothing more is sent until Retry or Reload.
    function fault(e, again) {
      if (e.closed) return;
      if (e.network || e.code === 'project_busy') { blocked = e; retry = again; say(e.message, { retry: true, reload: true }); }
      else if (e.status === 409 && BLOCKING.has(e.code)) { blocked = e; retry = null; say(e.message, { reload: true }); }
      else say(e.message);
    }
    function setBusy(text) { busyText = text; paintStatus(); }

    // One attempt of a mutation; Retry repeats exactly this body (same operationId).
    function mutation(path, body, { method = 'POST', busy = 'Saving', done, failed } = {}) {
      const attempt = async () => {
        setBusy(busy);
        try {
          const data = await call(path, body, method);
          if (disposed) return data;
          if (notice.retry || notice.reload) say('');
          await done?.(data);
          paint();
          return data;
        } catch (e) {
          if (disposed) throw e;
          if (!(await failed?.(e))) fault(e, attempt);
          throw e;
        } finally { setBusy(''); }
      };
      return attempt();
    }

    const saveSpec = (mutate) => enqueue(() => {
      const cand = candidate(), snap = snapshot();
      if (mutate) mutate(cand);
      if (editable(cand) === editable(st.spec)) { clearSnap(snap); paint(); return null; }
      return mutation(P('/spec'), { ...tokens(), spec: cand }, {
        done: (d) => { accept(d); clearSnap(snap); },
        // A refused edit (out of range, not allowed) keeps nothing of it: the saved values come back.
        failed: (e) => { if (e.status === 400) { clearSnap(snap); say(e.message); return true; } return false; },
      });
    });
    const edited = () => { clearTimeout(timer); timer = setTimeout(() => { timer = null; saveSpec().catch(() => {}); }, 600); paintStatus(); };
    const changed = () => { clearTimeout(timer); timer = null; saveSpec().catch(() => {}); };
    async function flushText() {
      if (timer) { clearTimeout(timer); timer = null; }
      if (patches.size) await saveSpec();
      await tail;
      if (blocked) throw blocked;
    }

    function voicedSentence(d, s) {
      if (d.voiced) return d.cached ? 'Voiced again from the narration cache: no ElevenLabs characters were used.' : `Voiced again: ${count(d.characters)} ElevenLabs characters used.`;
      return (s?.narration || '').trim() ? 'This line already matches its narration. Nothing was charged.' : 'This slide has no narration now. Nothing was charged.';
    }
    async function voiceScene(sceneId) {
      await flushText();
      return enqueue(() => {
        const scene = st.spec.scenes.find((s) => s.id === sceneId);
        if (!scene || scene.type !== 'step' || !needsVoice(scene)) return null;
        if (lockText) return null;                       // locked: never asked again (the bridge would refuse it)
        const body = tokens();
        voicing = sceneId; paint();
        storage()?.set({ motionReviewPending: { id, kind: 'voice', sceneId, operationId: body.operationId } })?.catch?.(() => {});
        const settle = () => { voicing = null; storage()?.remove('motionReviewPending')?.catch?.(() => {}); };
        return mutation(P(`/voice/${enc(sceneId)}`), body, {
          busy: `ElevenLabs is voicing slide ${steps().findIndex((s) => s.id === sceneId) + 1}.`,
          done: (d) => { settle(); accept(d); voiceNotes.set(sceneId, voicedSentence(d, scene)); },
          failed: async (e) => {
            if (e.network) return false;                     // the answer was lost: Retry repeats the same operation
            settle();
            if (e.code === 'voice_locked') lockText = e.message.replace(/^This line was not voiced\.\s*/, '');
            voiceNotes.set(sceneId, e.message);
            say(e.message);
            try { const g = await call(P()); if (!disposed && !g.redirect) accept(g); } catch { /* the notice stands */ }
            return true;
          },
        });
      });
    }
    async function flush() {
      await flushText();
      for (const s of steps()) if (needsVoice(s)) await voiceScene(s.id);
      await tail;
      if (blocked) throw blocked;
    }

    // ---------- structural actions (each waits for the queue) ----------
    async function structural(kind, arg) {
      if (!selected) return;
      try { await flushText(); } catch { return; }
      const sel = selected;
      if (kind === 'remove' || kind === 'up' || kind === 'down') {
        return saveSpec((spec) => {
          const i = spec.scenes.findIndex((s) => s.id === sel);
          if (i < 0) return;
          if (kind === 'remove') { spec.scenes.splice(i, 1); return; }
          const j = kind === 'up' ? i - 1 : i + 1;
          if (j < 0 || j >= spec.scenes.length || spec.scenes[j].type !== 'step') return;
          [spec.scenes[i], spec.scenes[j]] = [spec.scenes[j], spec.scenes[i]];
        }).catch(() => {});
      }
      if (kind === 'move') {                                  // the Studio strip: drop a slide before another one
        const before = arg;
        return saveSpec((spec) => {
          const i = spec.scenes.findIndex((s) => s.id === sel);
          if (i < 0 || before === sel) return;
          const [moved] = spec.scenes.splice(i, 1);
          let j = before ? spec.scenes.findIndex((s) => s.id === before) : spec.scenes.length;
          if (j < 0) j = spec.scenes.length;
          const firstStep = spec.scenes.findIndex((s) => s.type === 'step');
          spec.scenes.splice(Math.max(j, firstStep < 0 ? spec.scenes.length : firstStep), 0, moved);
        }).catch(() => {});
      }
      if (kind === 'clone') {
        return enqueue(() => mutation(P('/slides'), { ...tokens(), source: 'copy', sceneId: sel, afterId: sel }, { busy: 'Adding a copy', done: (d) => { accept(d); if (d.sceneId) selected = d.sceneId; } })).catch(() => {});
      }
      if (kind === 'undo') {
        return enqueue(() => mutation(P('/undo'), tokens(), { busy: 'Undoing', done: (d) => { accept(d); }, failed: (e) => { if (e.code === 'nothing_to_undo') { say(e.message); return true; } return false; } })).catch(() => {});
      }
    }

    // ---------- Save / Dismiss / Close ----------
    async function save() {
      if (saving || !st) return false;
      saving = true; nameError = ''; say(''); paint();
      let saved = false;
      try {
        try { await flush(); } catch { return false; }     // the reason is already on screen
        await enqueue(async () => {
          let r;
          try {
            r = await mutation(P('/save'), tokens(), {
              busy: 'Studio is rendering the video on this Mac.',
              failed: (e) => {
                if (e.code === 'name_taken' || (e.code === 'invalid_edit' && /name/.test(e.message))) { nameError = e.message; return true; }
                if (e.code === 'pending_narration' || e.code === 'voice_uncertain') { say(e.message); return true; }
                return false;
              },
            });
          } catch { return; }
          saved = (await pollSave(r.save?.operationId || r.operationId)) === true;
        });
      } catch { /* the reason is on screen */ } finally {
        saving = false; setBusy(''); paint();
        try { opts.onSaving?.(null); } catch (_) { /* host display only */ }
        if (nameError && !disposed) q('titleText').focus();   // the name to change is the title
      }
      return saved;
    }
    async function pollSave(op) {
      const deadline = Date.now() + 30 * 60e3;
      setBusy('Studio is rendering the video on this Mac.');
      while (!disposed && Date.now() < deadline) {
        await sleep(700);
        if (disposed) return;
        let g;
        try { g = await call(P()); } catch (e) { if (e.network) continue; say(e.message); return; }
        if (disposed) return;
        try { opts.onSaving?.(g); } catch (_) { /* the host's progress display only */ }
        if (g.redirect) {
          let saved;
          try { saved = await call(`/motion/${enc(g.redirect)}`); } catch (e) { say(`The video was saved as ${g.redirect}, but it could not be opened here: ${e.message}`); return; }
          if (disposed) return;
          id = g.redirect; mode = 'saved'; st = null; accept(saved);
          savedNote = `Saved on this Mac as ${id}. Nothing was published.`;
          paint();
          try { await opts.onSaved?.(id, saved); } catch (e) { console.warn('onSaved failed', e); }
          return true;
        }
        const s = g.save;
        if (s && (!op || s.operationId === op)) {
          if (s.phase) setBusy(`${s.phase}.`);
          if (s.status === 'failed') { accept(g); say(s.error || 'Nothing was saved: the render failed. The draft is unchanged.'); return; }
          if (s.status === 'done' && !g.review?.busy) {
            accept(g); savedNote = `Saved on this Mac as ${id}. Nothing was published.`; paint();
            try { await opts.onSaved?.(id, g); } catch (e) { console.warn('onSaved failed', e); }
            return true;
          }
        }
      }
      if (!disposed) say('The save is taking longer than 30 minutes. It may still finish; reload the review to check.', { reload: true });
    }
    async function dismiss() {
      if (mode !== 'draft' || !st) return;
      if (!confirm('Dismiss this draft? Its slides, narration and edits are deleted from this Mac. Your recording is not deleted.')) return;
      clearTimeout(timer); timer = null; patches.clear();
      await tail;                                           // a paid line in flight finishes first; it cannot be cancelled
      if (disposed) return;
      setBusy('Dismissing the draft');
      try {
        await call(P(), { revision: st.revision, version: st.version, operationId: uuid() }, 'DELETE');
      } catch (e) {
        setBusy('');
        if (e.status !== 404) { say(e.message, { reload: e.code === 'conflict' }); return; }
      }
      const gone = id;
      dispose();
      try { await opts.onDismiss?.(gone); } catch (e) { console.warn('onDismiss failed', e); }
    }
    async function close() {
      try { await flush(); } catch (e) {
        if (closeTries++ === 0) { say(`${e.message} Close again to leave anyway: your saved edits stay.`); return; }
      }
      dispose();
      try { await opts.onClose?.(id); } catch (e) { console.warn('onClose failed', e); }
    }

    // ---------- the preview player (renderer/motion/player.html in embed mode) ----------
    const origin = () => new URL(bridge()).origin;
    const toPlayer = (msg) => { try { frame.contentWindow?.postMessage({ target: 'motion', ...msg }, origin()); } catch { /* not loaded */ } };
    function reloadFrame() {
      clearTimeout(reloadTimer); reloadTimer = null;
      if (!st?.version || disposed) return;
      player.ready = false; player.playing = false; player.version = st.version; player.blocked = false;
      frame.src = `${bridge()}/motion/${enc(id)}/preview?embed=1&v=${enc(st.version)}`;
      paintPlayer();
    }
    function reloadSoon() { clearTimeout(reloadTimer); reloadTimer = setTimeout(reloadFrame, 500); }
    const timeOf = (sceneId) => player.timeline?.scenes?.find((s) => s.id === sceneId) || null;
    function seekTo(sceneId) {
      const sc = timeOf(sceneId);
      if (!sc) return;
      toPlayer({ type: 'pause' });
      toPlayer({ type: 'seek', t: sc.focusAt ?? sc.start });
    }
    function play(msg) {
      player.lastPlay = msg; player.bounded = !!msg.sceneId;
      if (player.showVideo) { player.showVideo = false; paintPlayer(); }
      toPlayer({ type: 'play', ...msg });
    }
    on(window, 'message', (e) => {
      if (e.source !== frame.contentWindow || e.origin !== origin()) return;
      const d = e.data;
      if (!d || d.source !== 'motion') return;
      if (d.type === 'ready') {
        player.ready = true; player.timeline = d.timeline || null; player.t = 0;
        if (selected) seekTo(selected);
      } else if (d.type === 'time') {
        player.t = Number(d.t) || 0; player.playing = !!d.playing; player.scene = d.scene || null;
        // The full preview carries the carousel along, unless a field is being edited.
        if (player.playing && !player.bounded && d.scene && d.scene !== selected && steps().some((s) => s.id === d.scene) && !mine(document.activeElement?.closest?.('input,textarea,select'))) { selected = d.scene; paint(); }
      } else if (d.type === 'audio-blocked') player.blocked = true;
      else if (d.type === 'audio-running') player.blocked = false;
      paintPlayer();
    });

    // ---------- the box editor: the highlight, or the typing box ----------
    // A slide has two separate overlays. The highlight (target) is the spotlight, outline and camera focus. The typed
    // text (typed) is the TYPE chip, drawn on its own box (typedTarget) or, for slides made before that existed, on the
    // highlight. The same drawing tool sets either; boxMode says which: 'target', 'typing-add' (text + box) or 'typing-move'.
    let drag = null, drawn = undefined, boxMode = 'target', boxOpener = 'box';
    const typingBoxOf = (s) => (s?.typed ? s.typedTarget || s.target || null : null);
    function applyReady() {
      q('boxApply').disabled = !drawn || (boxMode === 'typing-add' && !q('boxText').value.trim());
    }
    function openBox(kind = 'target') {
      const s = shown(selected);
      if (!s) return;
      const img = q('boxImg'), typing = kind !== 'target';
      boxMode = kind; boxOpener = kind === 'target' ? 'box' : kind === 'typing-add' ? 'typingAdd' : 'typingMove';
      // Typing starts from the box it already has, else the highlight: usually the field the text goes into.
      const start = typing ? (typingBoxOf(s) || s.target || null) : (s.target || null);
      drawn = typing && start ? { ...start } : undefined;
      q('boxModal').setAttribute('aria-label', kind === 'target' ? 'Adjust highlight' : kind === 'typing-add' ? 'Add typing' : 'Move typing box');
      q('boxLead').textContent = typing ? 'Drag over the field the text is typed into. The typed text shows just above it. Press Escape to cancel.' : 'Drag on the screenshot to draw the highlight. Press Escape to cancel.';
      q('boxApply').textContent = kind === 'target' ? 'Use this highlight' : kind === 'typing-add' ? 'Add this typing' : 'Use this typing box';
      q('boxTextLabel').hidden = kind !== 'typing-add';
      q('boxText').value = kind === 'typing-add' ? (s.typed || '') : '';
      q('boxHint').textContent = typing && start ? `Typing box ${start.width} by ${start.height} pixels${s.typedTarget ? '' : ' (the highlight)'}.` : '';
      applyReady();
      img.onload = () => paintRect(start);
      img.src = `${bridge()}/motion/${enc(id)}/img/${enc(selected)}?v=${enc(st.version)}`;
      q('boxModal').hidden = false;
      (kind === 'typing-add' ? q('boxText') : q('boxCancel')).focus();
    }
    function closeBox() { q('boxModal').hidden = true; drag = null; q(boxOpener)?.focus(); }
    function paintRect(box) {
      const img = q('boxImg'), r = q('boxRect');
      if (!box || !img.naturalWidth) { r.hidden = true; return; }
      const k = img.clientWidth / img.naturalWidth;
      Object.assign(r.style, { left: `${img.offsetLeft + box.x * k}px`, top: `${img.offsetTop + box.y * k}px`, width: `${box.width * k}px`, height: `${box.height * k}px` });
      r.hidden = false;
    }
    const natural = () => ({ width: q('boxImg').naturalWidth, height: q('boxImg').naturalHeight });
    on(q('boxImg'), 'pointerdown', (e) => { if (!q('boxImg').naturalWidth) return; e.preventDefault(); q('boxImg').setPointerCapture?.(e.pointerId); drag = { x: e.clientX, y: e.clientY }; });
    on(q('boxImg'), 'pointermove', (e) => { if (!drag) return; const box = screenshotBox(drag, { x: e.clientX, y: e.clientY }, q('boxImg').getBoundingClientRect(), natural()); paintRect(box); });
    on(q('boxImg'), 'pointerup', (e) => {
      if (!drag) return;
      const box = screenshotBox(drag, { x: e.clientX, y: e.clientY }, q('boxImg').getBoundingClientRect(), natural());
      drag = null; drawn = box || undefined; paintRect(box);
      applyReady();
      q('boxHint').textContent = box ? `${boxMode === 'target' ? 'Highlight' : 'Typing box'} ${box.width} by ${box.height} pixels.` : 'That box is too small. Drag a larger area.';
    });
    on(q('boxText'), 'input', applyReady);
    on(q('boxApply'), 'click', () => {
      if (!drawn) return;
      if (boxMode === 'target') {
        // Moving or adding a highlight never carries the typed text with it: pin an old slide's typing (no box of its
        // own) to the field it was on, in the same edit.
        const cur = shown(selected);
        if (cur?.typed && !cur.typedTarget && cur.target) setPatch(selected, 'typedTarget', { ...cur.target });
        setPatch(selected, 'target', drawn);
      }
      else {
        if (boxMode === 'typing-add') { const text = q('boxText').value.trim(); if (!text) return; setPatch(selected, 'typed', text); }
        setPatch(selected, 'typedTarget', drawn);           // one edit: text and box together, one Undo
      }
      closeBox(); paint(); changed();
    });
    on(q('boxCancel'), 'click', closeBox);
    on(q('boxModal'), 'keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); closeBox(); } });

    // ---------- painting ----------
    function paintStatus() {
      const el = q('state');
      if (!el) return;
      el.textContent = busyText || (blocked ? 'Changes are not being saved.' : timer || patches.size ? 'Saving soon…' : st ? 'All changes saved.' : 'Loading…');
    }
    function paintPlayer() {
      const total = player.timeline?.total || 0;
      const sc = player.scene && steps().findIndex((s) => s.id === player.scene);
      q('clock').textContent = !st ? '' : !player.ready ? 'The preview is loading.'
        : `${player.t.toFixed(1)} s of ${total.toFixed(1)} s${sc >= 0 ? `, slide ${sc + 1}` : player.scene === 'title' ? ', title' : ''}${player.playing ? ', playing' : ''}.`;
      const scrub = q('scrub');
      if (document.activeElement !== scrub) scrub.value = total ? String(Math.round((player.t / total) * 1000)) : '0';
      q('sound').hidden = !player.blocked;
      for (const n of ['playSlide', 'playAll', 'pause', 'scrub']) q(n).disabled = !player.ready;
      frame.hidden = player.showVideo; video.hidden = !player.showVideo;
      if (studio) {
        const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
        q('time').textContent = `${mmss(player.t)} / ${mmss(total)}`;
        q('playToggle').innerHTML = player.playing ? '&#10074;&#10074;' : '&#9654;';
        q('playToggle').setAttribute('aria-label', player.playing ? 'Pause' : 'Play');
        q('playToggle').disabled = q('restart').disabled = !player.ready;
      }
    }
    // The Studio layout's slide strip: one thumbnail per slide (its own screenshot), rebuilt only when the slides change.
    let stripSig = '';
    function paintStrip() {
      if (!studio || !st) return;
      const list = steps(), el = q('strip');
      const sig = JSON.stringify(list.map((s) => [s.id, s.image || '', s.source === 'drawn']));
      if (sig !== stripSig) {
        stripSig = sig;
        el.replaceChildren(...list.map((s, k) => {
          const b = document.createElement('button');
          b.type = 'button'; b.className = 'rv-thumb'; b.dataset.scene = s.id; b.draggable = true; b.setAttribute('role', 'option');
          const img = document.createElement('img');
          img.alt = ''; img.loading = 'lazy'; img.draggable = false;
          img.src = `${bridge()}/motion/${enc(id)}/img/${enc(s.id)}?v=${enc(s.image || st.version)}`;
          const n = document.createElement('span'); n.className = 'rv-thumb-n'; n.textContent = String(k + 1);
          b.append(img, n);
          if (s.source === 'drawn') {                          // a drawn slide says so on the strip too (never an accept step)
            const tag = document.createElement('span'); tag.className = 'rv-thumb-drawn'; tag.textContent = 'Drawn, not captured';
            b.append(tag); b.classList.add('drawn');
          }
          return b;
        }));
      }
      const busyNow = saving || !!st.review?.busy || !!voicing || !!blocked;
      for (const b of el.children) {
        const on = b.dataset.scene === selected, v = shown(b.dataset.scene);
        b.classList.toggle('on', on); b.setAttribute('aria-selected', String(on));
        b.title = `Slide ${[...el.children].indexOf(b) + 1}${b.classList.contains('drawn') ? ' (drawn, not captured)' : ''}: ${(v?.narration || v?.caption || '').trim().slice(0, 120)}`;
        b.draggable = !busyNow;
      }
    }
    const setValue = (el, v) => { if (document.activeElement !== el && el.value !== v) el.value = v; };
    function paint() {
      if (disposed) return;
      paintStatus();
      const box = q('noticeBox');
      box.hidden = !notice.text;
      q('notice').textContent = notice.text;
      q('retry').hidden = !notice.retry || !retry;
      q('reloadBtn').hidden = !notice.reload;
      q('copy').hidden = !(notice.retry || notice.reload) || !selected;
      q('saved').hidden = !savedNote; q('saved').textContent = savedNote;
      if (!st) return;
      const busyNow = saving || !!st.review?.busy || !!voicing;
      const draft = mode === 'draft';
      // title and name
      const title = titleScene();
      const tv = title ? shown(title.id) : null;
      setValue(q('titleText'), tv?.title || '');
      setValue(q('kicker'), tv?.kicker || '');
      q('titleText').disabled = q('kicker').disabled = !title || saving;
      const name = st.spec.name || id;
      // A draft linked to the lesson it replaces (GET .replaces, tools/motion-replace.mjs) keeps that lesson's name.
      // While a lesson is suggested and no choice is made, the hint says what Save does (studio-replaces.js label().hint).
      q('nameHint').textContent = draft && saveLabel?.hint && st.replaces?.name !== name ? saveLabel.hint : draft ? (st.replaces?.name === name ? (st.replaces.engine === 'motion' ? `Saves on this Mac as ${name}, replacing the current Motion video of “${st.replaces.title || name}” (kept aside, can be restored).` : `Saves on this Mac as ${name}, replacing the lesson “${st.replaces.title || name}”.`)
        : st.spec.language && st.spec.language !== 'en'
          ? `Saves on this Mac as ${name}.` : `Saves on this Mac as ${name}. Change the title to save it under another name.`) : `Saved on this Mac as ${id}.`;
      q('nameError').hidden = !nameError; q('nameError').textContent = nameError;
      setValue(q('captions'), patched('', 'captions')?.value || st.spec.captions || 'narration');
      // carousel
      const list = steps(), i = list.findIndex((s) => s.id === selected);
      q('position').textContent = list.length ? `Slide ${i + 1} of ${list.length}` : 'No slides';
      q('prev').disabled = i <= 0; q('next').disabled = i < 0 || i >= list.length - 1;
      const sig = JSON.stringify(list.map((s) => [s.id, (shown(s.id).narration || shown(s.id).caption || '').slice(0, 60)]));
      const jump = q('jump');
      if (sig !== jumpSig && document.activeElement !== jump) {
        jumpSig = sig;
        jump.replaceChildren(...list.map((s, k) => { const o = document.createElement('option'); const v = shown(s.id); o.value = s.id; o.textContent = `${k + 1}. ${(v.narration || v.caption || s.id).trim().slice(0, 60)}`; return o; }));
      }
      if (selected) jump.value = selected;
      // the selected slide
      const s = selected ? shown(selected) : null;
      q('slideBox').hidden = !s;
      if (s) {
        const acked = st.spec.scenes.find((x) => x.id === s.id);
        q('slideLabel').textContent = `Slide ${i + 1}`;
        const drawnInfo = (st.review?.drawn || []).find((d) => d.sceneId === s.id) || (s.source === 'drawn' ? { label: 'Drawn, not captured', reason: s.drawn?.reason || null } : null);
        q('drawn').hidden = !drawnInfo; if (drawnInfo) q('drawn').textContent = drawnInfo.label || 'Drawn, not captured';
        q('stageDrawn').hidden = !drawnInfo;                // over the player too, while a drawn slide is selected
        q('drawnReason').hidden = !drawnInfo?.reason; q('drawnReason').textContent = drawnInfo?.reason || '';
        setValue(q('narration'), s.narration || '');
        setValue(q('caption'), s.caption || '');
        setValue(q('dur'), s.dur != null ? String(s.dur) : '');
        const zm = s.zoom == null ? 'auto' : s.zoom === 1 ? 'whole' : 'custom';
        if (document.activeElement !== q('zoomMode') || zm !== 'custom') setValue(q('zoomMode'), zm);
        q('zoomLabel').hidden = q('zoomMode').value !== 'custom';
        setValue(q('zoom'), String(s.zoom && s.zoom !== 1 ? s.zoom : 1.5));
        q('zoomValue').textContent = `${Number(q('zoom').value).toFixed(2)}×`;
        setValue(q('captionTop'), s.captionTop == null ? 'auto' : s.captionTop ? 'top' : 'bottom');
        setValue(q('transition'), s.transition || 'auto');
        setValue(q('voiceDelay'), s.voiceDelay != null ? String(s.voiceDelay) : '');
        q('clearBox').disabled = !s.target || busyNow;
        q('box').textContent = s.target ? 'Adjust highlight' : 'Add a highlight';
        q('hlNote').textContent = s.target ? 'The spotlight and the camera focus on this box.' : 'No highlight on this slide.';
        // Typed text: its own overlay, added and removed separately from the highlight.
        const hasTyping = !!s.typed;
        q('typedLabel').hidden = !hasTyping;
        if (hasTyping) setValue(q('typed'), s.typed);
        q('typingNote').textContent = !hasTyping ? 'No typed text on this slide.'
          : s.typedTarget ? 'Shown just above its own typing box.'
          : s.target ? 'Shown just above the highlight. Move the typing box to give it a box of its own.'
          : 'Not shown: it has no box. Move the typing box onto the field.';
        q('typingAdd').hidden = hasTyping;
        q('typingMove').hidden = q('typingRemove').hidden = !hasTyping;
        q('typingRemove').disabled = busyNow;
        const pending = (st.review?.pending || []).includes(s.id) || (acked && needsVoice(acked)) || (patched(s.id, 'narration') && needsVoice(s));
        const note = voicing === s.id ? 'ElevenLabs is voicing this line.' : lockText
          ? (pending ? `This line was not voiced. ${lockText} Put back the words it had to keep its audio.` : lockText)
          : pending
          ? ((s.narration || '').trim() ? 'This line is not voiced yet. It is voiced in the original voice when you leave the box; the preview does not play the old take.' : 'This line is empty. Its old take is dropped when you leave the box, for free.')
          : voiceNotes.get(s.id) || '';
        q('voiceNote').textContent = note;
        const at = timeOf(s.id), lead = at && at.voiceAt != null ? Math.max(0, at.voiceAt - at.start) : (s.voiceDelay || 0);
        const over = s.audio && s.audioDur && !pending && s.dur && lead + s.audioDur > s.dur + 0.01;
        q('durWarn').hidden = !over;
        q('durWarn').textContent = over ? `The narration (${s.audioDur.toFixed(1)} s) runs past this slide's length; the next slide starts before it ends.` : '';
        q('source').textContent = drawnInfo ? `Slide id ${s.id}. This screen was drawn, not captured from the recording.` : `Slide id ${s.id}, captured from the recording${s.action ? ` (${s.action})` : ''}.`;
        const firstStep = st.spec.scenes.findIndex((x) => x.type === 'step');
        const idx = st.spec.scenes.findIndex((x) => x.id === s.id);
        q('clone').disabled = busyNow || !!blocked || !!drawnInfo;
        q('remove').disabled = busyNow || !!blocked || list.length <= 1;
        q('up').disabled = busyNow || !!blocked || idx <= firstStep;
        q('down').disabled = busyNow || !!blocked || idx >= st.spec.scenes.length - 1;
        for (const n of ['narration', 'caption', 'dur', 'zoomMode', 'zoom', 'captionTop', 'transition', 'voiceDelay', 'box', 'typed', 'typingAdd', 'typingMove']) q(n).disabled = saving;
        if (lockText && !pending) q('narration').disabled = true;   // an edited line stays editable so its words can be put back
      }
      q('undo').disabled = busyNow || !!blocked || !st.history?.canUndo;
      // costs and charges
      const unsure = st.review?.uncertain || [];
      q('cost').textContent = `This video's narration has used ${count(st.costs?.characters)} ElevenLabs characters so far.${unsure.length
        ? ` ${unsure.length === 1 ? 'One charge' : `${unsure.length} charges`} could not be confirmed (${unsure.map((u) => u.sceneId || 'a line').join(', ')}), so ${unsure.length === 1 ? 'it is' : 'they are'} shown as unknown, not zero. Save stays off until that is checked.` : ''}`;
      // footer
      q('save').disabled = busyNow || !!blocked || unsure.length > 0;
      const lbl = draft ? saveLabel : null;                 // { text, title?, alt?: { text, title } } from the host
      q('save').textContent = saving ? 'Saving…' : lbl?.text || 'Save on this Mac';
      q('save').title = lbl?.title || SAVE_TIP;
      q('saveAlt').hidden = !lbl?.alt || saving;
      if (lbl?.alt) { q('saveAlt').textContent = lbl.alt.text; q('saveAlt').title = lbl.alt.title || ''; }
      q('saveAlt').disabled = q('save').disabled;
      q('dismiss').hidden = !draft; q('dismiss').disabled = saving;
      q('close').hidden = draft;
      const r = st.render;
      q('rendered').hidden = draft || !r;
      q('rendered').textContent = player.showVideo ? 'Back to the live preview' : r?.stale ? 'Watch saved video (older than your edits)' : 'Watch saved video';
      paintPlayer();
      paintStrip();
    }

    function select(sceneId, { seek = true } = {}) {
      if (!steps().some((s) => s.id === sceneId)) return false;
      selected = sceneId;
      paint();
      if (seek && player.ready) { player.bounded = false; seekTo(sceneId); }
      return true;
    }
    async function reload() {
      clearTimeout(timer); timer = null;
      await tail;
      blocked = null; retry = null; patches.clear(); say('');
      setBusy('Loading');
      try {
        let g = await call(P());
        if (g.redirect) { id = g.redirect; mode = 'saved'; g = await call(P()); }
        if (disposed) return;
        st = null; accept(g);
        if (!selected) selected = steps()[0]?.id || null;
        reloadFrame();
      } catch (e) { if (!disposed) say(e.message, { reload: true }); }
      finally { setBusy(''); paint(); }
    }
    function pause() { toPlayer({ type: 'pause' }); try { video.pause(); } catch { /* none */ } }
    function dispose() {
      if (disposed) return;
      disposed = true;
      clearTimeout(timer); clearTimeout(reloadTimer); timer = null;
      pause();
      ac.abort();
      frame.src = 'about:blank';
      try { video.removeAttribute('src'); video.load(); } catch { /* none */ }
      host.hidden = true;
      host.replaceChildren();
      for (const p of placed) p.remove();
      if (mounts.get(host) === handle) mounts.delete(host);
    }

    // ---------- wiring ----------
    const field = (name, fn, type = 'input') => on(q(name), type, fn);
    field('titleText', () => { const t = titleScene(); if (!t) return; nameError = ''; q('nameError').hidden = true; setPatch(t.id, 'title', q('titleText').value); edited(); });
    field('kicker', () => { const t = titleScene(); if (t) { setPatch(t.id, 'kicker', q('kicker').value); edited(); } });
    field('captions', () => { setPatch('', 'captions', q('captions').value); changed(); }, 'change');
    field('narration', () => { if (selected) { setPatch(selected, 'narration', q('narration').value); voiceNotes.delete(selected); edited(); } });
    field('narration', () => { const sid = selected; if (sid) voiceScene(sid).catch(() => {}).finally(paint); }, 'blur');
    field('caption', () => { if (selected) { setPatch(selected, 'caption', q('caption').value); edited(); } });
    field('dur', () => {
      const v = Number(q('dur').value);
      if (!q('dur').value || !Number.isFinite(v) || v < 1 || v > 120) { say('A slide lasts between 1 and 120 seconds. That length was not saved.'); paint(); return; }
      setPatch(selected, 'dur', Math.round(v * 1000) / 1000); changed();
    }, 'change');
    field('zoomMode', () => {
      const m = q('zoomMode').value;
      setPatch(selected, 'zoom', m === 'auto' ? null : m === 'whole' ? 1 : Number(q('zoom').value) || 1.5);
      changed();
    }, 'change');
    field('zoom', () => { q('zoomValue').textContent = `${Number(q('zoom').value).toFixed(2)}×`; });
    field('zoom', () => { setPatch(selected, 'zoom', Number(q('zoom').value)); changed(); }, 'change');
    field('captionTop', () => { const v = q('captionTop').value; setPatch(selected, 'captionTop', v === 'auto' ? null : v === 'top'); changed(); }, 'change');
    field('transition', () => { const v = q('transition').value; setPatch(selected, 'transition', v === 'auto' ? null : v); changed(); }, 'change');
    field('voiceDelay', () => {
      const raw = q('voiceDelay').value.trim(), v = Number(raw);
      if (raw && (!Number.isFinite(v) || v < 0 || v > 10)) { say('The voice delay is between 0 and 10 seconds. It was not saved.'); return; }
      setPatch(selected, 'voiceDelay', raw ? v : null); changed();
    }, 'change');
    field('box', () => openBox('target'), 'click');
    // Removing the highlight never takes the typed text with it: typing that sat on the highlight keeps that box as its
    // own (typedTarget), in the same edit, so it stays on its field and does not follow a highlight drawn later.
    field('clearBox', () => {
      const s = shown(selected);
      if (!s) return;
      if (s.typed && !s.typedTarget && s.target) setPatch(selected, 'typedTarget', { ...s.target });
      setPatch(selected, 'target', null); paint(); changed();
    }, 'click');
    field('typed', () => {
      if (!selected) return;
      const text = q('typed').value;
      // An emptied box keeps the saved text (Remove typing removes it), so a half-cleared field never drops the chip.
      if (!text.trim()) { const m = patches.get(selected); m?.delete('typed'); if (m && !m.size) patches.delete(selected); paintStatus(); return; }
      setPatch(selected, 'typed', text); edited();
    });
    field('typingAdd', () => openBox('typing-add'), 'click');
    field('typingMove', () => openBox('typing-move'), 'click');
    field('typingRemove', () => { if (!selected) return; setPatch(selected, 'typed', null); setPatch(selected, 'typedTarget', null); paint(); changed(); }, 'click');
    field('prev', () => { const l = steps(), i = l.findIndex((s) => s.id === selected); if (i > 0) select(l[i - 1].id); }, 'click');
    field('next', () => { const l = steps(), i = l.findIndex((s) => s.id === selected); if (i >= 0 && i < l.length - 1) select(l[i + 1].id); }, 'click');
    field('jump', () => select(q('jump').value), 'change');
    field('playSlide', () => { const sc = timeOf(selected); if (sc) play({ from: sc.start, until: sc.end, sceneId: selected }); }, 'click');
    field('playAll', () => { const total = player.timeline?.total || 0; play(player.t >= total - 0.05 ? { from: 0 } : {}); }, 'click');
    field('pause', () => { player.bounded = false; toPlayer({ type: 'pause' }); }, 'click');
    field('sound', () => { toPlayer({ type: 'play', ...(player.lastPlay || {}) }); }, 'click');
    field('scrub', () => { const total = player.timeline?.total || 0; player.bounded = false; toPlayer({ type: 'seek', t: (Number(q('scrub').value) / 1000) * total }); });
    for (const k of ['clone', 'remove', 'up', 'down', 'undo']) field(k, () => structural(k), 'click');
    // Studio layout: play/pause, play from the start, and the slide strip (click to select, drag to reorder, arrow keys).
    field('playToggle', () => { if (player.playing) { player.bounded = false; toPlayer({ type: 'pause' }); } else { const total = player.timeline?.total || 0; play(player.t >= total - 0.05 ? { from: 0 } : {}); } }, 'click');
    field('restart', () => play({ from: 0 }), 'click');
    let dragging = null;
    field('strip', (e) => { const b = e.target.closest?.('.rv-thumb'); if (b) select(b.dataset.scene); }, 'click');
    field('strip', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      const l = steps(), i = l.findIndex((s) => s.id === selected), j = i + (e.key === 'ArrowLeft' ? -1 : 1);
      if (j >= 0 && j < l.length) { e.preventDefault(); select(l[j].id); q('strip').querySelector(`.rv-thumb[data-scene="${CSS.escape(l[j].id)}"]`)?.focus(); }
    }, 'keydown');
    field('strip', (e) => { const b = e.target.closest?.('.rv-thumb'); if (!b) return; dragging = b.dataset.scene; e.dataTransfer?.setData('text/plain', dragging); if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move'; }, 'dragstart');
    field('strip', (e) => { if (dragging) { e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'; } }, 'dragover');
    field('strip', (e) => {
      if (!dragging) return;
      e.preventDefault();
      const from = dragging; dragging = null;
      const b = e.target.closest?.('.rv-thumb'), l = steps();
      if (!b || b.dataset.scene === from) return;
      const fi = l.findIndex((s) => s.id === from), ti = l.findIndex((s) => s.id === b.dataset.scene);
      const before = fi < ti ? (l[ti + 1]?.id || null) : b.dataset.scene;   // dropped on a later slide: lands after it
      selected = from;
      structural('move', before);
    }, 'drop');
    field('strip', () => { dragging = null; }, 'dragend');
    // A host may act first (studio-replaces.js: "Save as replacement" links the lesson; "Save as a new video" records
    // that choice); its guard resolves true to go on with the Save.
    const guarded = (which) => async () => {
      if (saving || !st) return;
      if (saveGuard && mode === 'draft') {
        let go = false;
        try { go = await saveGuard(q(which === 'alt' ? 'saveAlt' : 'save'), which); } catch (e) { console.warn('save guard failed', e); go = false; }
        if (!go || disposed) return;
      }
      save();
    };
    field('save', guarded('main'), 'click');
    field('saveAlt', guarded('alt'), 'click');
    field('dismiss', dismiss, 'click');
    field('close', close, 'click');
    field('rendered', () => {
      player.showVideo = !player.showVideo;
      if (player.showVideo) { toPlayer({ type: 'pause' }); video.src = `${bridge()}/motion/${enc(id)}/video.mp4?v=${enc(st.render?.specVersion || st.version)}`; } else video.pause();
      paint();
    }, 'click');
    field('retry', () => { const again = retry; if (!again) return; blocked = null; retry = null; say(''); enqueue(again).catch(() => {}); }, 'click');
    field('reloadBtn', () => reload(), 'click');
    field('copy', async () => { const s = shown(selected); try { await navigator.clipboard.writeText(s?.narration || ''); say(`${notice.text}\nThis slide's narration was copied.`, { retry: notice.retry, reload: notice.reload }); } catch { /* no clipboard */ } }, 'click');

    const lock = (text) => { lockText = String(text || ''); paint(); };
    function describe({ disabled, placeholder, note } = {}) {
      if (!describing || disposed) return;
      if (disabled !== undefined) q('describeText').disabled = q('describeSend').disabled = !!disabled;
      if (placeholder !== undefined) { q('describeText').placeholder = placeholder; q('describeText').setAttribute('aria-label', placeholder); }
      if (note !== undefined) q('describeNote').textContent = note;
    }
    if (describing) {
      q('describeText').disabled = false; q('describeSend').hidden = false; q('describeNote').textContent = '';
      const submit = async () => {
        const box = q('describeText'), text = box.value.trim();
        if (!text || box.disabled) return;
        let taken = false;
        try { taken = await opts.onDescribe(text, selected); } catch (e) { console.warn('onDescribe failed', e); }
        if (taken && !disposed && box.value.trim() === text) box.value = '';
      };
      field('describeText', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); submit(); } }, 'keydown');
      field('describeSend', submit, 'click');
    }
    const handle = { flush, dispose, select: (sceneId) => select(sceneId), reload, pause, save, lock, describe,
      guardSave: (fn) => { saveGuard = typeof fn === 'function' ? fn : null; },
      labelSave: (label) => { saveLabel = label && label.text ? label : null; if (!disposed) paint(); },
      get id() { return id; }, get mode() { return mode; }, get state() { return st; }, get selected() { return selected; } };
    mounts.set(host, handle);

    // ---------- first load: resolves once the project is loaded (or its error is on screen), not on player readiness ----------
    paint();
    try {
      let g = await call(P());
      if (g.redirect) { id = g.redirect; mode = 'saved'; g = await call(P()); }
      if (!disposed) {
        accept(g);
        selected = steps()[0]?.id || null;
        reloadFrame();
      }
    } catch (e) { if (!disposed) say(e.message, { reload: true }); }
    paint();
    return handle;
  }

  window.StudioReview = { mount, geometry: { screenshotBox } };

  // ---------- the Record tab (sidepanel.html): the review takes the place of the draft card's "Open the preview" ----------
  // With the flag off draft.js never calls onMotionDraftReady and no review session is stored, so nothing here runs.
  const host = document.getElementById('motionRecordReview');
  if (!host) return;
  let current = null;
  const el = (sel) => document.getElementById(sel);
  const own = (on) => { document.body.classList.toggle('motion-record-owned', on); if (typeof updateFloatingBarVisibility === 'function') updateFloatingBarVisibility(); };
  async function open(id, mode) {
    current?.dispose(); current = null;
    own(true);
    if (el('mdOpen')) el('mdOpen').hidden = true;
    if (mode === 'saved' && el('mdDone')) el('mdDone').hidden = true;
    await storage()?.set({ motionReviewSession: { id, mode } });
    current = await window.StudioReview.mount(host, { id, mode, onSaved: finishLocalSave, onDismiss: finishDraftDismiss, onClose: finishClose });
  }
  async function finishLocalSave(savedId) {
    await storage()?.set({ motionReviewSession: { id: savedId, mode: 'saved' } });
    if (el('mdDone')) el('mdDone').hidden = true;
  }
  // Ends the v2 session on the Record tab: forget it, give the tab back, clear the recorder's draft (PANEL_CLEAR only:
  // no render clear, no file or library deletion), then reload the panel state.
  async function release(id) {
    current = null;
    const s = storage();
    if (s) {
      const got = await s.get(['motionReviewSession', 'motionReviewPending']);
      const drop = ['motionReviewSession', 'motionReviewPending'].filter((k) => !got[k]?.id || got[k].id === id);
      if (drop.length) await s.remove(drop);
    }
    own(false);
    window.motionDraft?.dismissCard?.();
    if (el('mdOpen')) el('mdOpen').hidden = false;
    const r = typeof send === 'function' ? await send({ type: 'PANEL_CLEAR' }) : { ok: true };
    if (r && r.ok === false && el('narrationStatus')) {
      el('narrationStatus').hidden = false;
      el('narrationStatus').textContent = 'The review is closed, but the recording form could not be cleared. Press Clear to try again.';
    }
    if (typeof loadState === 'function') await loadState();
  }
  const finishDraftDismiss = (id) => release(id);
  const finishClose = (id) => release(id);
  window.onMotionDraftReady = (id) => {
    if (!window.motionDraft?.enabled) return;
    if (window.studioPanel?.draftReady?.(id)) return;                 // the Studio page's New video opens it in its Editor
    open(id, 'draft').catch((e) => console.warn('The review could not open', e));
  };
  // A reopened panel comes back to the review it left, after the flag is known.
  (async () => {
    const s = storage();
    if (!s) return;
    const { motionReviewSession: session } = await s.get('motionReviewSession');
    if (!session?.id || !window.motionDraft?.ready) return;
    if ((await window.motionDraft.ready()) !== true) return;
    if (window.studioPanel && (await window.studioPanel.mode()) !== 'classic') return;   // the Studio page owns reviews now
    let res;
    try { res = await fetch(`${bridge()}/motion/${enc(session.id)}`, { cache: 'no-store' }); } catch { return; }   // keep it for later
    if (res.status === 404) { await s.remove(['motionReviewSession', 'motionReviewPending']); return; }
    const g = await res.json().catch(() => null);
    if (!g || g.build?.status === 'building') return;
    if (g.redirect) return open(g.redirect, 'saved');
    if (g.spec) return open(session.id, session.mode === 'saved' ? 'saved' : 'draft');
  })().catch(() => {});
  // Leaving the Record tab pauses the preview; coming back shows a still frame.
  document.addEventListener('click', (e) => {
    const tab = e.target?.closest?.('.tab');
    if (tab && !['record', 'recording'].includes(tab.dataset.view)) current?.pause();
  }, true);
})();
