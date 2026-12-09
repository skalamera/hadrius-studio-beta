// Studio v2 (KBS_STUDIO_V2=1): the Edit tab (M4). Reopen a video saved on this Mac in the slide review (extension/review.js),
// convert a classic video into a Motion project, voice the whole video again in one voice, and render it to watch it.
// Talks to the bridge's /motion/open and /motion/:id/revoice-all (tools/motion-open.mjs) and, through the review, to the
// review routes. Nothing here publishes: on the Studio page, Publish… (studio-publish.js, M6) is pressed by hand and is
// offered for a saved video only, never while a render or a voicing runs here.
// Uses sidepanel.js globals: $, api, esc, BRIDGE, switchView, toast, pylon, formatHumanTitle, renderPylonArticles.
// With the flag off (or an older bridge) the tab stays hidden, nothing is drawn and no route but GET /motion/open is asked.
(() => {
  'use strict';
  const ed = { enabled: false, booted: false, gen: 0, items: [], name: null, title: '', id: null, review: null,
    voice: null, picked: null, voiceGen: 0, voicePoll: null, renderPoll: null, tick: null, rendering: false, voicing: false, opening: false };
  const json = (body) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const enc = encodeURIComponent;
  const url = (id, p = '') => `/motion/${enc(id)}${p}`;
  const num = (n) => Number(n || 0).toLocaleString('en-US');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const human = (name) => (typeof formatHumanTitle === 'function' ? formatHumanTitle(name) : String(name).replace(/-/g, ' '));
  const show = (which) => { for (const id of ['edList', 'edGate', 'edOpen']) $(`#${id}`).hidden = id !== which; };
  const current = (gen) => gen === ed.gen && !ed.disposed;
  // A typed title or name -> the bridge's video name (letters, digits, _ . -; spaces become hyphens).
  const asName = (text) => String(text || '').trim().replace(/\s+/g, '-').replace(/[^\w.-]+/g, '').replace(/^[._-]+/, '').slice(0, 200);

  // The bridge's answer with its HTTP status, so a refusal (400/404/409) is shown as the bridge's own sentence.
  async function ask(path, options) {
    let res;
    try { res = await fetch(BRIDGE + path, { cache: 'no-store', ...options }); }
    catch { throw Object.assign(new Error('The bridge did not answer. Check that Studio is running, then try again.'), { network: true }); }
    const body = await res.json().catch(() => null);
    if (!res.ok || !body || body.ok === false) throw Object.assign(new Error(body?.error || `The bridge answered with an error (HTTP ${res.status}).`), { status: res.status, body });
    return body;
  }

  // ---------------------------------------------------------------- the list
  async function loadList() {
    const gen = ed.gen;
    $('#edListStatus').textContent = 'Loading the videos saved on this Mac…';
    try {
      const r = await ask('/motion/open');
      if (!current(gen) || r.enabled !== true) return;
      ed.items = r.items || [];
      paintList();
    } catch (e) { if (current(gen)) $('#edListStatus').textContent = `The list could not be loaded: ${e.message}`; }
  }
  // Recorded videos with a saved script (the Recorded tab's Pylon list): any of them can be opened, and a classic one
  // converted, by its name.
  function recordedVideos() {
    const out = new Map();
    for (const group of Object.values((typeof pylon !== 'undefined' && pylon?.modules) || {})) {
      for (const a of group?.articles || []) if (a?.linkedScript && !out.has(a.linkedScript)) out.set(a.linkedScript, { name: a.linkedScript, title: human(a.title || a.linkedScript) });
    }
    return [...out.values()];
  }
  function paintList() {
    const needle = $('#edSearch').value.trim().toLowerCase();
    const has = (...xs) => !needle || xs.join(' ').toLowerCase().includes(needle);
    const mine = ed.items.filter((v) => has(v.title, v.module, v.id));
    const ids = new Set(ed.items.map((v) => v.id));
    const others = needle ? recordedVideos().filter((v) => !ids.has(v.name) && has(v.title, v.name)).slice(0, 30) : [];
    const typed = asName($('#edSearch').value);
    const exact = typed && (ids.has(typed) || others.some((v) => v.name === typed));
    const row = (name, title, sub, go, extra = '') => `<button type="button" class="ed-item${extra}" data-name="${esc(name)}" data-title="${esc(title)}"><span class="ed-item-text"><span class="ed-item-title">${esc(title)}</span>${sub ? `<span class="ed-item-sub">${esc(sub)}</span>` : ''}</span><span class="ed-item-go">${esc(go)}</span></button>`;
    let html = '';
    if (mine.length) html += `<p class="ed-group">Motion projects on this Mac</p>${mine.map((v) => row(v.id, v.title, [v.module, v.damaged ? 'Damaged' : v.reviewable ? '' : 'Made with an earlier Studio'].filter(Boolean).join(' · '), 'Open')).join('')}`;
    if (others.length) html += `<p class="ed-group">Recorded videos</p>${others.map((v) => row(v.name, v.title, v.name, 'Check')).join('')}`;
    if (typed && !exact) html += row(typed, human(typed), `Open the video named ${typed}. Studio checks first; nothing changes until you confirm.`, 'Check', ' ed-byname');
    $('#edItems').innerHTML = html;
    $('#edListStatus').textContent = needle
      ? `${mine.length + others.length} match${mine.length + others.length === 1 ? '' : 'es'}. Any video can be opened by its name.`
      : mine.length ? `${mine.length} Motion project${mine.length === 1 ? '' : 's'} on this Mac. Search to open any other video, including a classic one.`
        : 'No Motion projects on this Mac yet. Search for a video, or type its name, to open or convert it.';
  }

  // ---------------------------------------------------------------- opening: one answer, one sentence, one button
  function gate({ text, go = null, alt = null, voice = false, bar = null }) {
    show('edGate');
    $('#edGateTitle').textContent = ed.title;
    $('#edGateText').textContent = text;
    $('#edGateVoiceRow').hidden = !voice;
    $('#edGateBar').hidden = bar == null;
    if (bar != null) $('#edGateFill').style.width = `${Math.round(bar * 100)}%`;
    for (const [btn, def] of [[$('#edGateGo'), go], [$('#edGateAlt'), alt]]) {
      btn.hidden = !def;
      if (!def) continue;
      btn.textContent = def[0];
      btn.disabled = !def[1];
      btn.onclick = def[1] ? async () => { if (ed.opening) return; ed.opening = true; btn.disabled = true; try { await def[1](); } finally { ed.opening = false; if (!btn.hidden) btn.disabled = false; } } : null;
    }
  }
  async function openVideo(name, title) {
    if (!ed.enabled) return;
    if (window.studioPanel?.openVideo?.(name, title)) return;        // inside the Studio page's Library: its Editor opens it
    const gen = leave();
    ed.name = name; ed.title = title || human(name);
    switchView('edit');
    gate({ text: 'Checking this video…' });
    let seen;
    try { seen = await ask(`/motion/open?name=${enc(name)}`); }
    catch (e) { if (current(gen)) gate({ text: e.status === 404 ? 'There is no saved video with that name on this Mac or in the shared library. Check the name and try again.' : e.message }); return; }
    if (current(gen)) await outcome(seen, gen);
  }
  const post = (gen, extra = {}) => async () => {
    let r;
    try { r = await ask('/motion/open', json({ name: ed.name, ...extra })); }
    catch (e) { if (current(gen)) gate({ text: e.message, go: e.body?.outcome === 'cannot' ? ["Can't open this video", null] : null }); return; }
    if (current(gen)) await outcome(r, gen);
  };
  async function outcome(seen, gen) {
    const o = seen.outcome;
    if (o === 'opened' || o === 'converted') return mount(seen, gen);
    if (o === 'ready') return post(gen)();                       // a project on this Mac: opening is free and changes nothing
    if (o === 'working') return working(seen, gen);
    const failed = seen.failed ? `${seen.failed} ` : '';
    if (o === 'convert') return gate({ text: `${failed}${seen.sentence}`, go: [seen.upgrade ? 'Open it in the review' : 'Make it a Motion project', post(gen)] });
    if (o === 'download') return gate({ text: `${failed}${seen.sentence}`, go: ['Download and open', post(gen)] });
    if (o === 'behind') return gate({ text: seen.sentence, go: ['Get the latest version', post(gen, { take: 'latest' })], alt: ['Keep working on my copy', post(gen, { take: 'mine' })] });
    if (o === 'voice') return voiceGate(seen, gen);
    return gate({ text: `${failed}${seen.sentence || 'This video cannot be opened.'}`, go: ["Can't open this video", null] });
  }
  async function working(seen, gen) {
    let s = seen;
    while (current(gen) && s.outcome === 'working') {
      const j = s.job || {};
      gate({ text: `${j.phase || 'Working'}…${j.total ? ` ${j.done} of ${j.total}` : ''}`, bar: j.total ? j.done / j.total : null });
      await sleep(1500);
      try { s = await ask(`/motion/open?name=${enc(ed.name)}`); } catch { /* the bridge may be busy; ask again */ }
    }
    if (current(gen)) await outcome(s, gen);
  }
  function voiceGate(seen, gen) {
    const c = seen.cost || {}, sel = $('#edGateVoice');
    sel.innerHTML = (seen.voices || []).map((v) => `<option value="${esc(v.value)}"${v.value === seen.voice ? ' selected' : ''}>${esc(v.label)}</option>`).join('');
    sel.onchange = async () => { try { const s = await ask(`/motion/open?name=${enc(ed.name)}&voice=${enc(sel.value)}`); if (current(gen)) outcome(s, gen); } catch (e) { if (current(gen)) gate({ text: e.message }); } };
    gate({ text: `${seen.failed ? `${seen.failed} ` : ''}${seen.sentence}`, voice: true,
      go: c.enough ? [c.characters ? `Rebuild and voice it (${num(c.characters)} characters)` : 'Rebuild it', post(gen, { voice: seen.voice, confirmCharacters: c.characters, quote: seen.quote })] : ["Can't rebuild it now", null] });
  }

  // ---------------------------------------------------------------- the open video
  // The only place that names the review component's API (extension/review.js, M3).
  async function mountReview(host, id) {
    const R = window.StudioReview;
    if (!R || typeof R.mount !== 'function') throw new Error('The slide review did not load, so this video was not opened. Reload the panel and try again.');
    // On the Studio page (studio.js) the same review is placed in the Editor's columns: window.studioReviewLayout() adds layout + regions.
    const layout = typeof window.studioReviewLayout === 'function' ? window.studioReviewLayout() : {};
    const h = await R.mount(host, { ...layout, id, mode: 'saved', footer: false, onClose: () => back() });
    if (!['flush', 'dispose', 'reload', 'save', 'lock'].every((k) => typeof h?.[k] === 'function')) { h?.dispose?.(); throw new Error('The slide review on this panel is too old to edit a saved video. Reload the panel and try again.'); }
    return h;
  }
  async function mount(seen, gen) {
    ed.id = seen.id;
    show('edOpen');
    $('#edTitle').textContent = ed.title;
    // A plain reopen needs no note; a conversion, an upgrade or a choice of copy says what happened.
    const notes = [seen.outcome === 'opened' && /^The Motion project of this video is on this Mac/.test(seen.sentence || '') ? '' : seen.sentence, ...(seen.notices || [])].filter(Boolean);
    $('#edNote').hidden = !notes.length; $('#edNote').textContent = notes.join('\n');
    $('#edLock').hidden = true; $('#edQuiet').hidden = true;
    $('#edVideo').hidden = true; $('#edVideo').removeAttribute('src');
    $('#edSaveText').textContent = '';
    let h;
    try { h = await mountReview($('#edReview'), ed.id); }
    catch (e) { if (current(gen)) gate({ text: e.message }); return; }
    if (!current(gen)) { h.dispose(); return; }
    ed.review = h;
    // Studio page only: a saved video that set an older converted copy aside can put it back (studio-replaces.js).
    window.studioReplaces?.show?.(ed.id, h);
    if (seen.outcome === 'converted' && typeof toast === 'function') toast('Converted. The published video has not changed.');
    clearInterval(ed.tick); ed.tick = setInterval(paintRender, 1000);
    paintRender();
    refreshPublished(gen);
    await refreshVoice(gen);
  }
  // Whether the current render is the published file (GET publish?light=1 reads only). Asked on open, after a render and
  // when the Publish sheet closes; on the side panel (no Publish button) it is not asked.
  async function refreshPublished(gen = ed.gen) {
    if (!ed.id || !$('#edPublish')) return;
    let l = null;
    try { l = await ask(url(ed.id, '/publish?light=1')); } catch { l = null; }
    if (!current(gen)) return;
    ed.published = l?.published || null; ed.publishedKnown = true;
    paintRender();
    window.studioReplaces?.repaint?.();                            // a saved re-shoot's "Publish (updates in place)" step
  }
  window.addEventListener('studio-publish-changed', () => { refreshPublished(); });
  // The narration notice and the quiet way in (GET revoice-all prices every voice; the lock decides which one shows).
  async function refreshVoice(gen = ed.gen) {
    if (!ed.id) return;
    let v;
    try { v = await ask(url(ed.id, '/revoice-all')); }
    catch (e) { if (current(gen)) { $('#edQuiet').hidden = false; $('#edVoiceBtn').hidden = true; $('#edVoiceInfo').textContent = `The narration could not be checked: ${e.message}`; } return; }
    if (!current(gen)) return;
    ed.voice = v;
    const locked = !!v.lock;
    $('#edLock').hidden = !locked; $('#edLockText').textContent = locked ? v.sentence : '';
    $('#edQuiet').hidden = locked; $('#edVoiceBtn').hidden = locked;
    $('#edVoiceInfo').textContent = v.current?.label && !locked ? `Narrated by ${v.current.label}.` : '';
    ed.review?.lock(locked ? v.sentence : null);
    if (v.job?.status === 'voicing' && !ed.voicePoll) { ed.voicing = true; watchVoice(gen, v.job.voice); }
    paintRender();
  }
  function leave() {
    ed.gen++;
    clearInterval(ed.tick); ed.tick = null;
    clearTimeout(ed.voicePoll); ed.voicePoll = null;
    clearTimeout(ed.renderPoll); ed.renderPoll = null;
    try { ed.review?.dispose(); } catch { /* gone either way */ }
    if (ed.review) window.studioReplaces?.hide?.();
    ed.review = null; ed.id = null; ed.voice = null; ed.rendering = false; ed.voicing = false; ed.published = null; ed.publishedKnown = false;
    $('#edVoice').hidden = true;
    if ($('#pbSheet') && !$('#pbSheet').hidden) window.studioPublish?.close?.();
    const v = $('#edVideo'); try { v.pause(); } catch { /* none */ } v.removeAttribute('src'); v.hidden = true;
    return ed.gen;
  }
  // Back to the list. A job the bridge is running (a render, a whole-video voicing) keeps running there.
  async function back() {
    const r = ed.review;
    if (r && !ed.rendering) { try { await r.flush(); } catch { /* the review said why; its saved edits stay */ } }
    leave(); ed.name = null;
    show('edList'); loadList();
  }

  // ---------------------------------------------------------------- render and watch
  function paintRender() {
    const st = ed.review?.state;
    if (!st) return;
    const r = st.render, fresh = !!r && !r.stale, busy = !!st.review?.busy, uncertain = (st.review?.uncertain || []).length > 0;
    const pending = (st.review?.pending || []).length;
    const chip = $('#edChip');
    // Published = the current render is the exact file that is live (bridge: published.current, by SHA-256).
    const live = fresh && !ed.rendering && !ed.voicing && ed.published?.current ? ed.published : null;
    // Published only when it is live for customers: no article (video only), or the Pylon article is published. Studio
    // creates the article as a draft, so an uploaded video whose article is still a draft says "Pylon draft".
    const articleDraft = !!live && live.article && live.article.live === false;
    const when = live?.publishedAt ? ` on ${new Date(live.publishedAt).toLocaleString()}${live.by ? ` by ${live.by}` : ''}` : '';
    chip.textContent = ed.rendering ? 'Rendering' : ed.voicing ? 'Voicing' : articleDraft ? 'Pylon draft' : live ? 'Published' : fresh ? 'Rendered' : r ? 'Changed since the render' : 'Not rendered yet';
    chip.className = `ed-chip${articleDraft ? ' warn' : live ? ' ok pub' : fresh && !ed.rendering ? ' ok' : !fresh && r ? ' warn' : ''}`;
    chip.title = articleDraft ? `This exact video was uploaded${when}, but its Pylon article is still a draft. Publish the article in Pylon to make it live.`
      : live ? `This exact video is published${when}.`
      : ed.published && fresh ? 'An older version of this video is published. Publish this version to replace it.' : '';
    const btn = $('#edRender');
    btn.disabled = ed.rendering || ed.voicing || busy || uncertain || fresh;
    btn.textContent = ed.rendering ? 'Rendering…' : fresh ? 'This version is rendered' : 'Render this version';
    const pub = $('#edPublish');                                   // Studio page only
    if (pub) {
      pub.disabled = !ed.id || ed.rendering || ed.voicing || busy || !!live;
      pub.textContent = articleDraft ? 'This version is uploaded' : live ? 'This version is published' : 'Publish…';
      pub.title = articleDraft ? 'This exact video is on Google Drive and in a Pylon draft. Publish the article in Pylon; Details has the link.' : live ? 'This exact video is already published. Edit it to publish a new version.' : pub.disabled ? 'Publish when the render or voicing has finished' : 'Review this exact video and what publishing changes, then publish it';
    }
    const det = $('#edPubDetails');                               // the published links and Unpublish stay reachable
    if (det) det.hidden = !live;
    const video = $('#edVideo');
    if (fresh && !ed.rendering) {
      const src = `${BRIDGE}${url(ed.id, '/video.mp4')}?v=${enc(r.specVersion || st.version)}`;
      if (video.getAttribute('src') !== src) video.src = src;
      video.hidden = false;
    } else if (!video.hidden) { try { video.pause(); } catch { /* none */ } video.hidden = true; }
    if (!ed.rendering) {
      $('#edSaveText').textContent = ed.voicing ? 'The whole video is being voiced again. Render it when that finishes.'
        : uncertain ? 'An ElevenLabs charge in this video could not be confirmed, so it cannot be rendered until that is checked.'
          : pending ? 'Some edited narration is not voiced yet. The review above says which line and why.'
            : fresh ? 'This is the rendered video of the version above. Watch it here.'
              : r ? 'The last render is older than your edits. Render this version to watch it.' : 'Render this version to watch it.';
    }
  }
  async function renderNow() {
    const h = ed.review, gen = ed.gen;
    if (!h || ed.rendering || ed.voicing) return;
    ed.rendering = true; paintRender();
    $('#edSaveText').textContent = 'Studio is rendering this version on this Mac.';
    $('#edProgress').hidden = false; $('#edFill').style.width = '0%'; $('#edPhase').textContent = 'Starting';
    const watch = async () => {
      if (!current(gen) || !ed.rendering) return;
      try {
        const g = await ask(url(ed.id));
        const j = g.job || {}, f = j.frames;
        if (current(gen) && ed.rendering) {
          $('#edPhase').textContent = [j.status === 'rendering' ? j.phase || 'Rendering' : g.save?.phase || 'Rendering', f?.total ? `${num(f.done)} of ${num(f.total)} frames` : ''].filter(Boolean).join(' · ');
          $('#edFill').style.width = f?.total ? `${Math.round((f.done / f.total) * 100)}%` : '5%';
        }
      } catch { /* the review's own poll reports failures */ }
      if (current(gen) && ed.rendering) ed.renderPoll = setTimeout(watch, 1000);
    };
    watch();
    let ok = false;
    try { ok = await h.save(); } catch { ok = false; }
    if (!current(gen)) return;
    ed.rendering = false; clearTimeout(ed.renderPoll); ed.renderPoll = null;
    $('#edProgress').hidden = true;
    paintRender();
    refreshPublished(gen);
    if (!ok) $('#edSaveText').textContent = 'This version was not rendered. The review above says why.';
  }

  // ---------------------------------------------------------------- voice the whole video again
  async function openVoice() {
    const h = ed.review, gen = ed.gen;
    if (!h) return;
    $('#edVoiceError').hidden = true;
    $('#edVoice').hidden = false;
    $('#edVoiceList').innerHTML = ''; $('#edVoiceCost').textContent = 'Pricing every voice…'; $('#edVoiceGo').disabled = true;
    try { if (!ed.voicing) await h.flush(); } catch { /* a pending line under a lock is fine: the whole video is voiced again */ }
    try { ed.voice = await ask(url(ed.id, '/revoice-all')); }
    catch (e) { if (current(gen)) { $('#edVoiceCost').textContent = ''; voiceError(e.message); } return; }
    if (!current(gen)) return;
    ed.picked = ed.voice.job?.status === 'voicing' ? ed.voice.job.voice : ed.picked && ed.voice.voices.some((x) => x.value === ed.picked) ? ed.picked : ed.voice.suggested || null;
    $('#edVoiceTitle').textContent = ed.voice.lock ? 'Voice the whole video again' : 'Use another voice';
    $('#edVoiceWhy').textContent = ed.voice.lock ? ed.voice.sentence : `Every line is voiced again in the voice you pick, and each slide gets as long as its new line needs. Lines already in that voice cost nothing.${ed.voice.current?.label ? ` It is narrated by ${ed.voice.current.label} now.` : ''}`;
    paintVoices();
    if (ed.voice.job?.status === 'voicing') { ed.voicing = true; if (!ed.voicePoll) watchVoice(gen, ed.voice.job.voice); }
    $('#edVoiceList input:checked, #edVoiceList input, #edVoiceCancel')?.focus();
  }
  function voiceError(text) { $('#edVoiceError').hidden = !text; $('#edVoiceError').textContent = text || ''; }
  function paintVoices() {
    const v = ed.voice;
    if (!v) return;
    const p = v.voices.find((x) => x.value === ed.picked);
    const lock = ed.voicing;
    $('#edVoiceList').innerHTML = v.voices.map((x) => `<label class="ed-voice${x.value === ed.picked ? ' on' : ''}${lock ? ' disabled' : ''}"><input type="radio" name="edVoicePick" value="${esc(x.value)}"${x.value === ed.picked ? ' checked' : ''}${lock ? ' disabled' : ''}><span class="ed-voice-name">${esc(x.label)}${x.value === v.current?.voice ? ' (now)' : ''}</span><span class="ed-voice-cost">${x.characters ? `${num(x.characters)} characters` : 'no characters'}</span></label>`).join('');
    const left = v.creditsLeft == null ? '' : ` ElevenLabs has ${num(v.creditsLeft)} characters left.`;
    $('#edVoiceCost').textContent = !p ? `Pick a voice to see what it costs.${left}`
      : !p.characters ? `Every line is already available in ${p.label}'s voice, so this uses no ElevenLabs characters.${left}`
        : v.creditsLeft == null ? `Voicing this video in ${p.label}'s voice uses ${num(p.characters)} ElevenLabs characters, but ElevenLabs could not be asked how many are left${v.problem ? ` (${v.problem})` : ''}, so it cannot be voiced now.`
          : v.creditsLeft < p.characters ? `Voicing this video in ${p.label}'s voice uses ${num(p.characters)} ElevenLabs characters, and only ${num(v.creditsLeft)} are left.`
            : `Voicing ${v.lines} line${v.lines === 1 ? '' : 's'} in ${p.label}'s voice uses ${num(p.characters)} ElevenLabs characters.${left}`;
    const go = $('#edVoiceGo');
    go.disabled = lock || !p || ed.rendering || !!v.blocked || (v.uncertain || []).length > 0 || (p.characters > 0 && (v.creditsLeft == null || v.creditsLeft < p.characters));
    go.textContent = lock ? 'Voicing…' : p?.characters ? `Voice it again (${num(p.characters)} characters)` : 'Use this voice';
    if (v.blocked) voiceError(v.blocked);
    else if ((v.uncertain || []).length) voiceError('An earlier ElevenLabs charge in this video could not be confirmed, so it cannot be voiced again until that is checked.');
  }
  // The button carries the exact number, so pressing it is the one confirmation; the quote binds it to this version.
  async function voiceNow() {
    const v = ed.voice, p = v?.voices.find((x) => x.value === ed.picked), gen = ed.gen;
    if (!p || ed.voicing || ed.rendering) return;
    ed.voicing = true; voiceError(''); paintVoices(); paintRender();
    try {
      await ask(url(ed.id, '/revoice-all'), json({ revision: v.revision, version: v.version, voice: p.value, confirmCharacters: p.characters, quote: p.quote }));
    } catch (e) {
      if (!current(gen)) return;
      ed.voicing = false;
      // The price may have moved: show the new numbers with the refusal; a new press is a new confirmation.
      try { ed.voice = await ask(url(ed.id, '/revoice-all')); } catch { /* keep the old numbers; the button needs a new quote anyway */ }
      if (!current(gen)) return;
      paintVoices(); paintRender();
      voiceError(`${e.message}${e.body?.conflict ? ' The prices above are the new ones.' : ''}`);
      return;
    }
    if (current(gen)) watchVoice(gen, p.value);
  }
  // One poll at a time (no overlapping intervals). Closing the window or going back never cancels the job.
  function watchVoice(gen, voice) {
    $('#edVoiceBusy').hidden = false;
    const label = ed.voice?.voices.find((x) => x.value === voice)?.label || 'the new';
    const step = async () => {
      ed.voicePoll = null;
      if (!current(gen)) return;
      let v = null;
      try { v = await ask(url(ed.id, '/revoice-all')); } catch { /* ask again */ }
      if (!current(gen)) return;
      const j = v?.job;
      if (!j || j.status === 'voicing') {
        if (j) {
          $('#edVoicePhase').textContent = j.total ? `ElevenLabs is voicing line ${Math.min(j.done + 1, j.total)} of ${j.total}.` : 'Finishing.';
          $('#edVoiceFill').style.width = j.total ? `${Math.round((j.done / j.total) * 100)}%` : '100%';
        }
        ed.voicePoll = setTimeout(step, 1000);
        return;
      }
      ed.voicing = false; ed.voice = v;
      $('#edVoiceBusy').hidden = true;
      if (j.status === 'failed') { paintVoices(); paintRender(); voiceError(j.error); return; }
      $('#edVoice').hidden = true;
      if (typeof toast === 'function') toast(`Every line is now in ${label}'s voice.`);
      $('#edNote').hidden = false;
      $('#edNote').textContent = `Every line is now in ${label}'s voice${j.spent ? ` (${num(j.spent)} ElevenLabs characters used)` : ' (no ElevenLabs characters used)'}. Render this version to watch it.`;
      await ed.review?.reload();
      if (current(gen)) await refreshVoice(gen);
    };
    ed.voicePoll = setTimeout(step, 600);
  }

  // ---------------------------------------------------------------- wiring
  function boot() {
    if (ed.booted) return;
    ed.booted = true;
    document.body.classList.add('studio-edit-enabled');
    $('#editTab').hidden = false;
    $('#edSearch').oninput = paintList;
    $('#edSearch').onkeydown = (e) => { if (e.key === 'Enter') { const first = $('#edItems .ed-item'); if (first) first.click(); } };
    $('#edRefresh').onclick = loadList;
    $('#edItems').onclick = (e) => { const b = e.target.closest('.ed-item'); if (b) openVideo(b.dataset.name, b.dataset.title); };
    $('#edBack').onclick = back;
    $('#edGateBack').onclick = back;
    $('#edRender').onclick = renderNow;
    $('#edLockBtn').onclick = openVoice; $('#edVoiceBtn').onclick = openVoice;
    $('#edVoiceCancel').onclick = () => { $('#edVoice').hidden = true; ($('#edLock').hidden ? $('#edVoiceBtn') : $('#edLockBtn')).focus(); };
    $('#edVoice').onkeydown = (e) => { if (e.key === 'Escape') $('#edVoiceCancel').click(); };
    $('#edVoiceList').onchange = (e) => { if (ed.voicing) return; ed.picked = e.target.value; voiceError(''); paintVoices(); };
    $('#edVoiceGo').onclick = voiceNow;
  }
  window.onEditViewShown = (shown) => {
    if (!ed.enabled) return;
    if (!shown) { ed.review?.pause(); try { $('#edVideo').pause(); } catch { /* none */ } return; }
    if (!ed.name) { show('edList'); loadList(); }
  };
  // leave(): the Studio page closes the open video (a job the bridge runs keeps running) before it opens a new draft.
  // id / title / busy / render(): the Studio page's Publish sheet (studio-publish.js) asks which saved video is open, and
  // its "Render it first" runs the same render as the Render button.
  window.studioEdit = { get enabled() { return ed.enabled; }, open: openVideo, get review() { return ed.review; }, leave: () => { leave(); ed.name = null; },
    get id() { return ed.id; }, get title() { return ed.title; }, get published() { return ed.published; }, get publishedKnown() { return !!ed.publishedKnown; }, get busy() { return ed.rendering || ed.voicing || !!ed.review?.state?.review?.busy; }, render: renderNow };
  // The tab and the Recorded tab's Edit buttons exist only when the bridge says the new Studio is on. An unreachable
  // bridge is asked again a few times; it is never taken as "on".
  (async () => {
    for (let i = 0; i < 6; i++) {
      try {
        const r = await fetch(`${BRIDGE}/motion/open`, { cache: 'no-store' });
        const body = r.ok ? await r.json().catch(() => null) : null;
        if (body?.ok === true && body.enabled === true && Array.isArray(body.items)) {
          ed.enabled = true; boot();
          if (typeof renderPylonArticles === 'function') renderPylonArticles();
        }
        return;
      } catch { await sleep(5000 * (i + 1)); }
    }
  })();
})();
