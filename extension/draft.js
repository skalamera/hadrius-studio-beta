// Studio v2 (KBS_STUDIO_V2=1): after a manual recording stops, a settings card and the build of a Motion draft.
// Talks to the bridge's /motion/drafts and /motion/:id (tools/motion-studio.mjs, tools/motion-build.mjs). Uses
// sidepanel.js globals: $, api, esc, BRIDGE, toScript, loadVoices/voicePick (the render bar's voice list),
// refreshModulePick/modulePick (the render bar's module list) and classicNarrate (today's Stop path).
// The review that opens the finished draft is M3's: this file only announces a ready draft, once, through the single
// callback window.onMotionDraftReady(id). With the flag off (or an older bridge), nothing here is shown.
(() => {
  const EL_VOICE = /^el:[A-Za-z0-9]{20}$/;
  // The bridge's build phases (contract 3.2), said as sentences.
  const PHASES = {
    Starting: 'The build is starting.',
    'Checking the recording': 'Studio is checking the recording.',
    'Writing narration': 'Claude is writing the narration.',
    'Translating to Spanish': 'Claude is translating the narration to Spanish.',
    'Fitting screenshots': 'Studio is fitting the screenshots to the video.',
    'Making the logo and support cards': 'Studio is making the logo and support cards.',
    'Voicing narration': 'ElevenLabs is voicing the narration.',
    'Putting the video together': 'Studio is putting the video together.',
    Ready: 'The draft is ready.',
  };
  const md = { enabled: false, choose: null, offerPromise: null, snapshot: null, filling: false, starting: false, active: false,
    id: null, gen: 0, fillGen: 0, operationId: null, opKey: null, cancelling: false, announced: new Set() };
  const post = (body) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const count = (n) => Number(n || 0).toLocaleString();
  const sentence = (t) => (/[.!?]$/.test(t) ? t : `${t}.`);
  const plural = (n, one, many) => (n === 1 ? one : many);
  // The settings card stays up while a choice is pending (a second recording stopped during a build).
  const show = (which) => { for (const id of ['mdCard', 'mdProgress', 'mdDone']) $(`#${id}`).hidden = !(id === which || (id === 'mdCard' && md.choose)); };
  const fail = (text) => { $('#mdError').hidden = !text; $('#mdError').textContent = text || ''; };
  const voiceOk = () => EL_VOICE.test($('#mdVoice').value || '');
  const updateBuild = () => { $('#mdBuild').disabled = md.filling || md.starting || md.active || !voiceOk(); };

  // ---- the flag: read once; an unknown answer (bridge unreachable or erroring) is retried, never taken as "off" ----
  function readFlag() {
    const ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(), 10000);
    return fetch(`${BRIDGE}/motion`, { signal: ctrl.signal }).then(async (r) => {
      if (r.status === 404) return false;                      // a bridge without Motion: the same as the flag off
      if (!r.ok) return null;
      const body = await r.json().catch(() => null);
      return body ? body.enabled === true : null;
    }).catch(() => null).finally(() => clearTimeout(timer));
  }
  const remember = (v) => { if (v !== null) md.enabled = v; return v; };
  let flag = readFlag().then(remember);
  const ready = () => flag.then((v) => (v !== null ? v : (flag = readFlag().then(remember))));

  function hint() {
    const spanish = $('#mdLanguage').value === 'es';
    $('#mdOutput').disabled = spanish;                         // Spanish is video only, as it is today
    if (spanish) $('#mdOutput').value = 'video';
    const c = voicePick.credits;
    const left = c && Number.isFinite(c.remaining) ? `ElevenLabs has ${count(c.remaining)} characters left this month.` : 'The ElevenLabs balance is checked when the build starts.';
    $('#mdHint').textContent = `${left}${spanish ? ' Spanish videos are video only, so no Pylon article is made.' : ''}`;
  }

  // The render bar's own lists: GET /voices (only ElevenLabs voices this Mac can use) and POST /resolve-module.
  async function fill() {
    const gen = ++md.fillGen;
    md.filling = true; updateBuild();
    $('#mdHint').textContent = 'Studio is loading the voices and modules.';
    await Promise.all([loadVoices(), refreshModulePick().catch(() => {})]);
    if (gen !== md.fillGen) return;
    const el = voicePick.voices.filter((v) => EL_VOICE.test(v.value) && v.available);   // nothing else may narrate a Motion video
    const pick = el.find((v) => v.value === voicePick.value) || el.find((v) => v.value === voicePick.defaultValue) || el[0];
    $('#mdVoice').innerHTML = el.map((v) => `<option value="${esc(v.value)}"${v === pick ? ' selected' : ''}>${esc(v.label)}</option>`).join('');
    const current = modulePick.override || modulePick.resolved || '';
    const mods = [...modulePick.modules];
    if (current && !mods.includes(current)) mods.unshift(current);
    $('#mdModule').innerHTML = (current ? '' : '<option value="" selected>Let Studio choose</option>')
      + mods.map((m) => `<option value="${esc(m)}"${m === current ? ' selected' : ''}>${esc(m)}</option>`).join('');
    md.filling = false;
    if (!voicePick.loaded) fail('The voice list could not be read from the bridge, so a video cannot be built yet. Your recording is saved.');
    else if (!el.length) fail('No ElevenLabs voice can be used on this Mac, so a video cannot be built here. Add ELEVENLABS_API_KEY to .env and restart the bridge.');
    else if (md.active) fail('Another video is being built. You can build this one when it is ready, or use the classic editor.');
    else fail('');
    hint(); updateBuild();
  }

  // Resolves true when the user builds a Motion video (this file takes over), false when they pick the classic editor.
  // A second Stop while the card is open keeps the first choice (it resolves true, so its caller does nothing more)
  // but offers the newest recording.
  function offer() {
    md.snapshot = toScript();                                 // frozen: the build sends this, not later panel edits
    if (md.offerPromise) { fill().catch(() => {}); return md.offerPromise.then(() => true); }
    md.offerPromise = new Promise((resolve) => { md.choose = resolve; });
    md.opKey = null;
    if (md.active) $('#mdCard').hidden = false; else show('mdCard');   // a running build keeps its progress card
    fail('');
    fill().catch((e) => { md.filling = false; updateBuild(); fail(`The settings could not be loaded, so a video cannot be built yet (${e.message}). Your recording is saved.`); });
    return md.offerPromise;
  }
  const chose = (motion) => { const c = md.choose; md.choose = null; md.offerPromise = null; c?.(motion); };

  function paint(b) {
    if (!b) return;
    const n = b.lines || b.slides, share = b.status === 'ready' ? 1 : n?.total ? n.done / n.total : 0;
    $('#mdPhase').textContent = md.cancelling && b.status === 'building' ? 'Studio is cancelling the build.' : PHASES[b.phase] || (b.phase ? sentence(b.phase) : PHASES.Starting);
    $('#mdBarFill').style.width = `${Math.round(share * 100)}%`;
    const say = [];
    if (b.lines) say.push(`ElevenLabs has voiced ${b.lines.done} of ${b.lines.total} ${plural(b.lines.total, 'line', 'lines')}.`);
    else if (b.slides) say.push(`${b.slides.done} of ${b.slides.total} screenshots are fitted.`);
    if (Number.isSafeInteger(b.characters)) say.push(`This build's narration needs ${count(b.characters)} ElevenLabs characters.`);
    if (Number.isSafeInteger(b.creditsLeft)) say.push(`ElevenLabs had ${count(b.creditsLeft)} characters left at the last check.`);
    if (b.spent > 0) say.push(`${count(b.spent)} characters have been charged to this recording so far.`);
    if (b.unresolvedCharges > 0) say.push(`${b.unresolvedCharges} narration ${plural(b.unresolvedCharges, 'charge is', 'charges are')} not confirmed yet, so ${plural(b.unresolvedCharges, 'it is', 'they are')} shown as unknown, not as zero.`);
    $('#mdDetail').textContent = say.join(' ');
  }

  const back = (why) => { show('mdCard'); fail(why); updateBuild(); };

  function done(id, st) {
    show('mdDone');
    if (md.announced.has(id)) return;                          // one announcement per draft, however often it is seen ready
    md.announced.add(id);
    const steps = st.video?.steps, spent = st.costs?.characters ?? st.build?.spent;
    const notices = (st.build?.notices || []).map((n) => ` ${sentence(n)}`).join('');
    $('#mdDoneDetail').textContent = `${Number.isSafeInteger(steps) ? `This draft has ${steps} ${plural(steps, 'slide', 'slides')}. ` : ''}${
      Number.isSafeInteger(spent) ? `Its narration has used ${count(spent)} ElevenLabs characters in total.` : 'Its ElevenLabs spend is not recorded.'}${notices}`;
    $('#mdOpen').href = `${BRIDGE}/motion/${encodeURIComponent(id)}/preview`;
    if (typeof window.onMotionDraftReady === 'function') {
      try { window.onMotionDraftReady(id); } catch (e) { console.warn('onMotionDraftReady failed', e); }
    }
  }

  // One request at a time (an awaited loop, not an interval); a newer build's generation stops an older loop.
  async function poll(id, gen) {
    let misses = 0;
    while (gen === md.gen) {
      await sleep(1000);
      if (gen !== md.gen) return;
      const st = await api(`/motion/${encodeURIComponent(id)}`).catch(() => null);
      if (gen !== md.gen) return;
      if (!st || (!st.build && !st.video)) {                   // the bridge restarted, or stopped answering
        if (++misses < 5) continue;
        md.active = false;
        return back('The bridge stopped answering, so the build status could not be checked. Your recording is saved. Check the drafts before you build again.');
      }
      misses = 0;
      paint(st.build);
      const status = st.build?.status || (st.video ? 'ready' : null);
      if (status === 'building') continue;
      md.active = false; md.opKey = null;                      // that attempt is over: building again is a new request
      if (status === 'ready') return done(id, st);
      return back(status === 'cancelled' && !st.build?.error ? 'The build was cancelled. No draft was made.' : sentence(st.build?.error || 'The build stopped without saying why. No draft was made'));
    }
  }

  async function start() {
    if (md.starting || md.active || !md.snapshot || !voiceOk()) return;
    const spanish = $('#mdLanguage').value === 'es';
    const body = { script: md.snapshot, language: spanish ? 'es' : 'en', voice: $('#mdVoice').value, output: spanish ? 'video' : $('#mdOutput').value, module: $('#mdModule').value, narrate: true };
    const key = JSON.stringify(body);
    if (md.opKey !== key) { md.operationId = crypto.randomUUID(); md.opKey = key; }   // an exact retry keeps its id, so it is never built twice
    md.starting = true; updateBuild(); fail('');
    try {
      const r = await api('/motion/drafts', post({ ...body, operationId: md.operationId }));
      if (!r.id) throw new Error('Studio v2 is switched off on this Mac, so no draft was made.');
      md.id = r.id; md.active = true; md.cancelling = false; $('#mdCancel').disabled = false;
      const gen = ++md.gen;
      chose(true);
      show('mdProgress'); paint(r.build || { phase: 'Starting' });
      poll(r.id, gen);
    } catch (e) {
      fail(e instanceof TypeError ? 'The bridge did not answer, so the build may not have started. Your recording is saved. Try again: the same request is never built twice.' : sentence(e.message));
    } finally { md.starting = false; updateBuild(); }
  }

  async function cancel() {
    if (!md.id || md.cancelling) return;
    md.cancelling = true; $('#mdCancel').disabled = true;
    $('#mdPhase').textContent = 'Studio is cancelling the build.';
    try { await api(`/motion/${encodeURIComponent(md.id)}/cancel`, post({})); }
    catch (e) { md.cancelling = false; $('#mdCancel').disabled = false; $('#mdDetail').textContent = 'The cancel request did not reach the bridge, so the build is still running. Try again.'; }
  }

  $('#mdLanguage').onchange = hint;
  $('#mdVoice').onchange = updateBuild;
  $('#mdBuild').onclick = start;
  $('#mdClassic').onclick = () => {
    const pending = !!md.choose;
    $('#mdCard').hidden = true;
    if (pending) chose(false);                                 // Stop continues on today's path
    else if (typeof classicNarrate === 'function') classicNarrate();   // after a failed or cancelled build
  };
  $('#mdCancel').onclick = cancel;
  $('#mdAgain').onclick = () => { md.opKey = null; show('mdCard'); fail(''); fill().catch(() => {}); };
  // M3 (extension/review.js): hides this file's cards without touching a build. A running build keeps its progress
  // card and a pending settings choice keeps its card.
  const dismissCard = () => {
    $('#mdDone').hidden = true;
    if (!md.choose) $('#mdCard').hidden = true;
    if (!md.active) $('#mdProgress').hidden = true;
  };
  window.motionDraft = { get enabled() { return md.enabled; }, ready, offer, dismissCard };
})();
