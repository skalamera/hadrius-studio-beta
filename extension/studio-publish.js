// Studio v2 (KBS_STUDIO_V2=1): the Publish sheet on the Studio page Editor (M6). Bridge side: tools/motion-publish.mjs
//   GET  /motion/:id/publish[?light=1]            what publishing would change (read-only), or the job only
//   GET  /motion/:id/publish/video.mp4?sha256=    the exact reviewed MP4
//   POST /motion/:id/publish/prepare              Claude drafts the new Pylon article (only when the plan creates one)
//   POST /motion/:id/publish                      publish, with the reviewed hashes and the ticked confirmation tokens
//   POST /motion/:id/unpublish                    undo the latest publish from this Mac (or an unfinished one)
// Save is not Publish: nothing here runs by itself. Publish is pressed by hand, after every box is ticked; nothing that
// already exists is replaced without its own ticked sentence. Model text (the article draft) is only ever shown as text.
// Uses studio.js globals: $, esc, BRIDGE, toast. edit.js gives the open saved video (window.studioEdit).
(() => {
  'use strict';
  const pb = { id: null, s: null, gen: 0, timer: null, tick: null, busy: false, preparing: false, undoing: false, result: null, asking: null };
  const enc = encodeURIComponent;
  const DRAFT_ID = /^d[0-9a-f]{12}$/;
  const STAGES = [['freeze', 'Freezing the reviewed video'], ['files', 'Uploading the project files'], ['drive', 'Uploading the video to Google Drive'],
    ['pylon', 'Updating the Pylon article'], ['library', 'Saving the script for the team'], ['baseline', 'Recording the baseline for drift'],
    ['sheet', 'Filling the Academy sheet link'], ['bundle', 'Saving the project for the team']];
  const WHAT = { bundle: 'The project saved for the team (Google Drive)', sheet: 'The Academy sheet link', library: 'The shared script (library)', pylon: 'The Pylon article',
    drive: 'The video on Google Drive', project: 'The project on this Mac', baseline: 'The drift baseline on this Mac' };
  const OUTCOME = { restored: 'Put back', unchanged: 'Unchanged (nothing to put back)', conflict: 'Not put back: someone changed it since', unknown: 'Unknown: check it by hand', failed: 'Undo failed' };
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = String(text); return n; };
  const btn = (text, cls, onclick) => { const b = el('button', cls, text); b.type = 'button'; b.onclick = onclick; return b; };
  const link = (href, text) => { const a = el('a', 'pb-link', text); if (/^https:\/\//.test(String(href || ''))) { a.href = href; a.target = '_blank'; a.rel = 'noopener noreferrer'; } return a; };
  const mmss = (sec) => { const s = Math.max(0, Math.round(Number(sec) || 0)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
  const when = (iso) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? '' : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }); };
  const current = (gen) => gen === pb.gen && !$('#pbSheet').hidden;

  // The bridge's answer with its HTTP status, so a refusal (404/409) shows the bridge's own sentence.
  async function ask(path, options) {
    let res;
    try { res = await fetch(BRIDGE + path, { cache: 'no-store', ...options }); }
    catch { throw Object.assign(new Error('The bridge did not answer. Check that Studio is running, then try again.'), { network: true }); }
    const body = await res.json().catch(() => null);
    if (!res.ok || !body || body.ok === false) throw Object.assign(new Error(body?.error || `The bridge answered with an error (HTTP ${res.status}).`), { status: res.status, body });
    return body;
  }
  const post = (p, body) => ask(p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const route = (p = '') => `/motion/${enc(pb.id)}/publish${p}`;

  // ---------------------------------------------------------------- the article draft, as text only
  // The draft is HTML from the model. It is never parsed by the browser: tags are read with a regular expression and only
  // their text is placed, with textContent, in elements made here. A <video>/<img> becomes a one-line placeholder.
  const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–', hellip: '…', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“' };
  const decode = (t) => t.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, k) => {
    if (k[0] === '#') { const n = k[1].toLowerCase() === 'x' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10); return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ''; }
    return ENT[k.toLowerCase()] ?? m;
  });
  function articleBlocks(html) {
    const blocks = [];
    let cur = null, list = 0;
    const flush = () => { if (cur && cur.text.trim()) blocks.push({ ...cur, text: cur.text.replace(/\s+/g, ' ').trim() }); cur = null; };
    const start = (kind) => { flush(); cur = { kind, text: '' }; };
    const re = /<(\/?)([a-z][a-z0-9]*)\b([^>]*)>|([^<]+)|(<)/gi;
    let m;
    while ((m = re.exec(String(html || '')))) {
      if (m[4] != null || m[5] != null) { if (!cur) cur = { kind: 'p', text: '' }; cur.text += decode(m[4] ?? m[5]); continue; }
      const close = !!m[1], tag = m[2].toLowerCase(), attrs = m[3] || '';
      if (/^h[1-6]$/.test(tag)) { close ? flush() : start(Number(tag[1]) <= 2 ? 'h' : 'h3'); continue; }
      if (tag === 'li') { close ? flush() : start('li'); continue; }
      if (tag === 'ul' || tag === 'ol') { list += close ? -1 : 1; flush(); continue; }
      if (['p', 'div', 'blockquote', 'tr', 'section', 'table'].includes(tag)) { close ? flush() : start('p'); continue; }
      if (tag === 'br') { if (cur) cur.text += ' '; continue; }
      if (tag === 'video' && !close) { flush(); blocks.push({ kind: 'media', text: '▶ The reviewed video (the file in the player on the left)' }); continue; }
      if (tag === 'img' && !close) {
        const alt = /\balt\s*=\s*"([^"]*)"|\balt\s*=\s*'([^']*)'/i.exec(attrs);
        flush(); blocks.push({ kind: 'media', text: `▣ Picture${alt ? `: ${decode(alt[1] ?? alt[2])}` : ''}` }); continue;
      }
      // inline tags (strong, em, a, code, span…): their text stays, the tag is dropped
    }
    flush();
    return blocks;
  }
  function articlePreview(article) {
    const box = el('div', 'pb-article-preview');
    const t = article?.template;
    if (t?.title) box.append(el('p', 'pb-article-title', t.title));
    for (const b of articleBlocks(t?.bodyHtml)) box.append(el(b.kind === 'h' ? 'h4' : b.kind === 'h3' ? 'h5' : 'p', `pb-a-${b.kind}`, b.kind === 'li' ? `• ${b.text}` : b.text));
    return box;
  }

  // ---------------------------------------------------------------- what will change (from the plan)
  function changes(s) {
    const p = s.plan, rows = [];
    if (!p) return rows;
    const es = p.language === 'es';
    rows.push(['Google Drive', p.drive === 'replace' ? `Replaces the existing video${p.driveTitle ? ` (${p.driveTitle})` : ''}. Its link stays the same; the current video is kept so Undo can put it back.` : `A new video file${p.driveTitle ? `, ${p.driveTitle},` : ''} in the ${p.module || 'Other'} folder.`, p.drive === 'replace' ? p.links?.drive : null]);
    rows.push(['Pylon article', p.article === 'create' ? `A new draft article in ${p.module || 'Other'}. It stays a draft in Pylon until someone publishes it there.`
      : p.article === 'swap' ? `Swaps the video in the existing article${p.articleId ? ` ${p.articleId}` : ''}. Only the video changes; its text stays as it is.`
        : p.article === 'unchanged' ? 'The article already shows this video from Drive, so it is not changed.'
          : es ? 'None: Spanish videos are published as a video only.' : 'None: this video is set to video only.', p.article === 'swap' || p.article === 'unchanged' ? p.links?.pylon : null]);
    const before = s.script?.before, after = s.script?.after;
    const steps = (x) => (Array.isArray(x?.steps) ? x.steps.length : 0);
    let lib;
    if (es) lib = 'The Spanish Drive link is added to the English script; nothing else in it changes.';
    else if (!before) lib = `A new script for the team${after ? `: ${steps(after)} step${steps(after) === 1 ? '' : 's'}, made with Motion` : ''}.`;
    else {
      const bits = [`${steps(before)} → ${steps(after)} steps`];
      if (after && before.title !== after.title) bits.push(`title “${before.title || 'untitled'}” → “${after.title || 'untitled'}”`);
      if (after && (before.engine || 'classic') !== (after.engine || 'classic')) bits.push(`${before.engine === 'motion' ? 'Motion' : 'classic'} → ${after.engine === 'motion' ? 'Motion' : 'classic'}`);
      lib = `Replaces the shared script (${bits.join('; ')}). Undo puts the old one back.`;
    }
    rows.push(['Library script', lib, null]);
    rows.push(['Academy sheet', p.sheet === 'fill-if-empty' ? 'The video link is filled in for this lesson, only if its cell is empty.' : 'Not touched.', null]);
    rows.push(['Team copy', p.bundle === 'replace' ? 'The project saved for the team on Google Drive is replaced with this version.' : 'This project is saved for the team on Google Drive, so teammates can open it.', null]);
    return rows;
  }

  // ---------------------------------------------------------------- painting
  const boxes = () => [...document.querySelectorAll('#pbConfirms input[type=checkbox]')];
  const publishing = () => pb.s?.job?.status === 'publishing';
  function gate() {
    const s = pb.s, go = $('#pbGo');
    const ok = !!s?.ready && !!s.review && !!s.reviewManifest && !publishing() && !pb.busy && !pb.preparing && !pb.undoing
      && $('#pbReviewed').checked && boxes().every((c) => c.checked);
    go.disabled = !ok;
    go.title = ok ? 'Publish this exact video' : !s?.ready ? 'Publishing is not possible yet: the sheet says why.' : 'Tick every box first.';
  }
  function say(text, kind = '') { const n = $('#pbStatus'); n.textContent = text || ''; n.dataset.kind = kind; }      // always in the footer's flow: it pushes the buttons right

  function paintVideo(s) {
    const v = $('#pbVideo'), src = s.review?.videoUrl ? `${BRIDGE}${s.review.videoUrl}` : '';
    $('#pbNoVideo').hidden = !!src;
    v.hidden = !src;
    if (src && v.getAttribute('src') !== src) { v.src = src; v.dataset.duration = ''; }
    if (!src && v.getAttribute('src')) { try { v.pause(); } catch { /* none */ } v.removeAttribute('src'); }
    const d = s.review?.duration ?? (Number(v.dataset.duration) || null);
    const meta = $('#pbVideoMeta');
    meta.replaceChildren();
    if (src) {
      meta.append(el('strong', null, d ? mmss(d) : '–:––'), el('span', null, ' · the exact file that is published'),
        el('code', 'pb-sha', ` SHA-256 ${s.review.sha256.slice(0, 12)}…`));
      if (s.review.renderedAt) meta.append(el('span', 'muted', ` · rendered ${when(s.review.renderedAt)}`));
    }
  }
  function paintChanges(s) {
    const ul = $('#pbChanges');
    ul.replaceChildren();
    for (const [k, v, href] of changes(s)) {
      const li = el('li');
      li.append(el('span', 'pb-ch-k', k), el('span', 'pb-ch-v', v));
      if (href) { const a = link(href, 'Open'); a.className = 'pb-link pb-ch-link'; li.append(a); }
      ul.append(li);
    }
    $('#pbChangesBox').hidden = !ul.children.length;
  }
  function refusalAction(r) {
    if (r.code === 'not_rendered' || r.code === 'render_stale') return btn('Render it first', 'secondary pb-act', () => { close(); window.studioEdit?.render?.(); });
    if (r.code === 'article_review_required') return btn('Draft the article with Claude', 'primary pb-act pb-prepare', prepare);
    if (r.code === 'recovery_required') return btn('Undo the unfinished publish…', 'secondary pb-act', () => askUndo(true));
    if (/_not_connected$/.test(r.code) && $('#svConnBtn')) return btn('Open Connectors', 'secondary pb-act', () => { close(); $('#svConnBtn').click(); });
    return null;
  }
  function paintRefusals(s) {
    const ul = $('#pbRefusals');
    ul.replaceChildren();
    for (const r of s.refusals || []) {
      const li = el('li', 'pb-refusal'); li.dataset.code = r.code;
      li.append(el('span', null, r.message));
      const a = refusalAction(r);
      if (a) li.append(a);
      ul.append(li);
    }
    $('#pbStop').hidden = !ul.children.length;
  }
  function paintArticle(s) {
    const box = $('#pbArticle'), body = $('#pbArticleBody');
    body.replaceChildren();
    const t = s.article?.template;
    if (pb.preparing) {
      const row = el('div', 'pb-claude');
      const i = el('img', 'cc-claude-mark'); i.src = 'icons/status/claude-connected.svg'; i.alt = ''; i.setAttribute('aria-hidden', 'true');
      row.append(i, el('span', 'pb-claude-text', 'Claude is drafting…'), el('span', 'pb-claude-time muted', '0:00'));
      body.append(row, el('p', 'muted', 'Claude writes the article text from the narration. This only prepares text to read here: nothing is uploaded or published.'));
    } else if (t?.bodyHtml && s.plan?.article === 'create') {
      const m = s.article.model, model = m?.actual || m?.requested || 'Claude';
      const who = el('p', 'pb-article-by');
      const i = el('img', 'pb-claude-mark-static'); i.src = 'icons/status/claude-connected.svg'; i.alt = '';
      who.append(i, el('span', null, `Drafted by ${model}${s.article.preparedAt ? ` · ${when(s.article.preparedAt)}` : ''}`));
      body.append(who, articlePreview(s.article), el('p', 'muted pb-article-note', 'This exact text becomes a new draft article in Pylon. Read it; if it is wrong, draft it again.'));
      if (!publishing() && !s.published?.current) body.append(btn('Draft it again', 'link-btn pb-redraft', prepare));
    }
    box.hidden = !body.children.length;
  }
  function paintDrawn(s) {
    const ul = $('#pbDrawn');
    ul.replaceChildren();
    for (const d of s.drawn || []) {
      const li = el('li');
      li.append(el('span', 'pb-drawn-tag', d.label || 'Drawn, not captured'), el('span', null, ` Slide ${d.slide}${d.reason ? `: ${d.reason}` : ''}`));
      ul.append(li);
    }
    $('#pbDrawnBox').hidden = !ul.children.length;
    const notes = $('#pbNotices');                                   // the drawn-slides notice is the card above already
    notes.replaceChildren(...(s.notices || []).filter((n) => !(ul.children.length && /drawn, not captured/i.test(n))).map((n) => el('li', null, n)));
    notes.hidden = !notes.children.length;
  }
  // "Replace lesson": this project takes over a published classic lesson (same Drive file, same Pylon article). Said in
  // its own card and again as the first sentence to tick (replaces_lesson), so it is never a surprise.
  function paintReplaces(s) {
    const r = s.plan?.replaces, box = $('#pbReplaces');
    if (!box) return;
    box.hidden = !r;
    if (!r) return;
    const c = (s.confirm || []).find((x) => x.code === 'replaces_lesson');
    $('#pbReplacesText').textContent = c?.message || `This replaces the published lesson "${r.title || r.name}" (same Drive link, same Pylon article).`;
  }
  function paintConfirms(s) {
    const host = $('#pbConfirms'), was = new Set(boxes().filter((c) => c.checked).map((c) => c.dataset.token));
    host.replaceChildren();
    for (const c of s.confirm || []) {
      const l = el('label', 'pb-check'), i = el('input');
      i.type = 'checkbox'; i.dataset.token = c.token || ''; i.dataset.code = c.code; i.disabled = !c.token; i.checked = !!c.token && was.has(c.token);
      i.onchange = gate;
      l.append(i, el('span', null, c.message));
      host.append(l);
    }
  }
  function paintProgress(s) {
    const j = s.job || {}, on = j.status === 'publishing';
    $('#pbProgress').hidden = !on;
    if (!on) return;
    const skip = new Set([...(s.plan?.article === 'none' || s.plan?.article === 'unchanged' ? ['pylon'] : []), ...(s.plan?.sheet === 'none' ? ['sheet'] : [])]);
    const list = STAGES.filter(([k]) => !skip.has(k));
    const at = list.findIndex(([, label]) => label === j.stage);
    const ol = $('#pbStages');
    ol.replaceChildren(...list.map(([k, label], i) => { const li = el('li', i < at ? 'done' : i === at ? 'now' : 'todo', label); li.dataset.stage = k; return li; }));
    $('#pbStageNow').textContent = at >= 0 ? `${j.stage}…` : `${j.stage || 'Starting'}…`;
    $('#pbFill').style.width = `${Math.round(((at < 0 ? 0 : at + 0.5) / list.length) * 100)}%`;
  }
  function stepsList(steps) {
    const ul = el('ul', 'pb-undo-steps');
    for (const [k, r] of Object.entries(steps || {})) {
      const li = el('li', `pb-undo-${r?.outcome || 'unknown'}`); li.dataset.step = k;
      li.append(el('span', 'pb-undo-what', WHAT[k] || k), el('span', 'pb-undo-out', OUTCOME[r?.outcome] || r?.outcome || 'Unknown'));
      if (r?.note) li.append(el('span', 'pb-undo-note muted', r.note));
      ul.append(li);
    }
    return ul;
  }
  function paintResult(s) {
    const box = $('#pbResult');
    box.replaceChildren(); box.className = 'pb-result';
    const j = s.job || {};
    if (pb.result) {                                                   // the answer of an Unpublish just pressed
      const r = pb.result;
      box.classList.add(r.ok ? 'ok' : 'bad');
      box.append(el('strong', null, r.ok ? 'Unpublished' : 'Unpublish did not finish'), el('p', null, r.message || r.error || ''));
      if (r.steps) box.append(stepsList(r.steps));
      if (!r.ok && r.steps) box.append(el('p', 'pb-guide', 'Whatever is marked “Not put back” or “Unknown” needs a look by hand. Press Unpublish again once it is fixed, or ask for help before publishing over it.'));
    } else if (j.status === 'published' || (s.published?.current && j.status !== 'failed')) {
      const links = j.result?.links || s.published?.links || {};
      box.classList.add('ok');
      const draftArt = s.published?.article?.live === false;
      const whenTxt = s.published?.publishedAt ? `${when(s.published.publishedAt)}${s.published.by ? ` by ${s.published.by}` : ''}` : '';
      box.append(el('strong', null, draftArt ? 'Uploaded, Pylon article is a draft' : 'Published'),
        el('p', null, draftArt ? `Uploaded${whenTxt ? ` ${whenTxt}` : ''}. The video is on Google Drive and in the Pylon article, which is still a draft: publish it in Pylon to make it live.`
          : whenTxt ? `Published ${whenTxt}. This exact video is live.` : 'This exact video is live.'));
      const row = el('div', 'pb-links');
      if (links.drive) row.append(link(links.drive, 'Open on Google Drive'));
      if (links.pylon) row.append(link(links.pylon, 'Open the Pylon article'));
      if (row.children.length) box.append(row);
      for (const n of j.result?.notes || []) box.append(el('p', 'muted', n));
    } else if (j.status === 'failed') {
      box.classList.add('bad');
      box.append(el('strong', null, 'Publishing failed'), el('p', 'pb-error', j.error || 'The publish stopped.'));
      if (j.steps) { box.append(el('p', 'muted', 'What was put back:')); box.append(stepsList(j.steps)); }
      const bad = Object.values(j.steps || {}).some((r) => r && r.ok === false);
      if (bad || (s.refusals || []).some((r) => r.code === 'recovery_required')) box.append(el('p', 'pb-guide', 'Not everything was put back. Use “Undo the unfinished publish” below to try again; anything still marked “Not put back” or “Unknown” needs a look by hand. Nothing new can be published until that is done.'));
    }
    box.hidden = !box.children.length;
  }
  function paint() {
    const s = pb.s;
    if (!s) return;
    const live = s.published, busy = publishing();
    const articleDraft = live?.article?.live === false;   // Studio leaves the Pylon article a draft until someone publishes it there
    $('#pbTitle').textContent = busy ? 'Publishing…' : live?.current && s.job?.status !== 'failed' ? (articleDraft ? 'This version is uploaded' : 'This version is published') : 'Publish this video';
    $('#pbSub').textContent = [s.plan?.title, s.plan?.module, s.plan ? (s.plan.language === 'es' ? 'Spanish (video only)' : s.plan.output === 'video+article' ? 'English · video and article' : 'English · video only') : ''].filter(Boolean).join(' · ') || s.id || '';
    const chip = $('#pbChip');
    chip.textContent = busy ? 'Publishing' : live?.current ? (articleDraft ? 'Pylon draft' : 'Published') : live ? 'An older version is published' : s.ready ? 'Ready to publish' : 'Not ready';
    chip.dataset.state = busy ? 'busy' : live?.current ? 'live' : s.ready ? 'ready' : 'stop';
    paintVideo(s); paintChanges(s); paintRefusals(s); paintArticle(s); paintDrawn(s); paintReplaces(s); paintConfirms(s); paintProgress(s); paintResult(s);
    const showGo = !(live?.current && s.job?.status !== 'failed') || !!pb.result;
    // Once this version is live the plan is about a next publish that would change nothing: only the result is shown.
    if (!showGo) for (const sel of ['#pbChangesBox', '#pbStop', '#pbArticle', '#pbDrawnBox', '#pbNotices', '#pbReplaces']) $(sel).hidden = true;
    const phase = busy ? 'busy' : !showGo ? 'live' : s.job?.status === 'failed' ? 'failed' : pb.result ? 'undone' : 'plan';
    if (phase !== pb.phase) { pb.phase = phase; $('.pb-right').scrollTop = 0; }
    $('#pbReviewedRow').hidden = !showGo || busy;
    $('#pbConfirmBox').hidden = !showGo || busy;
    $('#pbConfirms').hidden = !(s.confirm || []).length;
    $('#pbGo').hidden = !showGo;
    $('#pbGo').textContent = busy ? 'Publishing…' : 'Publish';
    $('#pbUnpublish').hidden = !live?.canUnpublish || busy || !!pb.result?.ok;
    $('#pbUnpublish').disabled = pb.undoing;
    gate();
  }

  // ---------------------------------------------------------------- loading and polling
  async function load(gen = pb.gen) {
    const s = await ask(route());
    if (!current(gen)) return null;
    if (s.enabled === false) throw new Error('Publishing is switched off on this Mac (KBS_STUDIO_V2).');
    pb.s = s; paint();
    return s;
  }
  function poll(gen = pb.gen) {
    clearTimeout(pb.timer);
    pb.timer = setTimeout(async () => {
      if (!current(gen)) return;
      let l = null;
      try { l = await ask(route('?light=1')); } catch { /* the bridge may be busy: ask again */ }
      if (!current(gen)) return;
      if (l?.job) { pb.s = { ...pb.s, job: l.job, published: l.published ?? pb.s.published, interrupted: l.interrupted }; paint(); }
      if (!l || l.job?.status === 'publishing') { poll(gen); return; }
      try { await load(gen); } catch (e) { say(e.message, 'bad'); return; }
      if (!current(gen)) return;
      say('');
    }, 1500);
  }
  async function open(id) {
    if (!id || DRAFT_ID.test(id)) { toast?.('Save this draft first, then publish it from the Library.'); return; }
    const gen = ++pb.gen;
    Object.assign(pb, { id, s: null, busy: false, preparing: false, undoing: false, result: null, phase: null });
    clearTimeout(pb.timer); clearInterval(pb.tick);
    try { window.studioEdit?.review?.pause(); } catch { /* none */ }
    try { $('#edVideo').pause(); } catch { /* none */ }
    $('#pbSheet').hidden = false; $('#pbAsk').hidden = true;
    for (const sel of ['#pbStop', '#pbArticle', '#pbDrawnBox', '#pbProgress', '#pbResult', '#pbChangesBox', '#pbConfirmBox', '#pbReplaces']) $(sel).hidden = true;
    $('#pbReviewed').checked = false; $('#pbConfirms').replaceChildren();
    $('#pbVideo').hidden = true; $('#pbVideo').removeAttribute('src'); $('#pbVideoMeta').replaceChildren(); $('#pbNoVideo').hidden = false;
    $('#pbTitle').textContent = 'Publish this video'; $('#pbSub').textContent = window.studioEdit?.title || id;
    $('#pbChip').textContent = 'Checking'; $('#pbChip').dataset.state = 'busy';
    $('#pbGo').disabled = true; $('#pbUnpublish').hidden = true;
    say('Checking what publishing would change… (this only reads)');
    $('#pbClose').focus();
    try { await load(gen); if (current(gen)) say(''); } catch (e) { if (current(gen)) say(e.message, 'bad'); return; }
    if (current(gen) && publishing()) poll(gen);
  }
  function close() {
    pb.gen++;
    clearTimeout(pb.timer); clearInterval(pb.tick);
    try { $('#pbVideo').pause(); } catch { /* none */ }
    $('#pbSheet').hidden = true;
    window.dispatchEvent(new Event('studio-publish-changed'));
    $('#edPublish')?.focus();
  }

  // ---------------------------------------------------------------- actions
  async function prepare() {
    const s = pb.s, gen = pb.gen;
    if (!s?.review || pb.preparing) return;
    pb.preparing = true; say(''); paint();
    const t0 = Date.now();
    pb.tick = setInterval(() => { const n = $('#pbArticle .pb-claude-time'); if (n) n.textContent = mmss((Date.now() - t0) / 1000); }, 1000);
    try {
      const next = await post(route('/prepare'), { revision: s.revision, version: s.version, sha256: s.review.sha256 });
      if (!current(gen)) return;
      pb.s = next;
    } catch (e) {
      if (!current(gen)) return;
      say(e.message, 'bad');
    } finally { clearInterval(pb.tick); if (current(gen)) { pb.preparing = false; paint(); } }
  }
  async function publish() {
    const s = pb.s, gen = pb.gen;
    if ($('#pbGo').disabled || !s?.ready) return;
    const tokens = boxes().filter((c) => c.checked && c.dataset.token).map((c) => c.dataset.token);
    pb.busy = true; pb.result = null; gate(); say('Starting…');
    try {
      const r = await post(route(), { revision: s.revision, version: s.version, sha256: s.review.sha256, reviewSha256: s.reviewManifest.sha256, reviewedOutputs: $('#pbReviewed').checked === true, confirm: tokens });
      if (!current(gen)) return;
      pb.busy = false;
      pb.s = { ...pb.s, job: r.job || { status: 'publishing', stage: 'Starting' } };
      say(''); paint(); poll(gen);
    } catch (e) {
      if (!current(gen)) return;
      pb.busy = false;
      try { await load(gen); } catch { /* keep what is shown */ }
      if (current(gen)) say(e.message, 'bad');
    }
  }
  // The confirmation names everything an Unpublish puts back, before anything is sent.
  function askUndo(unfinished = false) {
    const s = pb.s;
    if (!s) return;
    pb.asking = unfinished;
    $('#pbAskTitle').textContent = unfinished ? 'Undo the unfinished publish?' : 'Unpublish this video?';
    const live = s.published, links = live?.links || {};
    $('#pbAskWhy').textContent = unfinished ? 'An earlier publish of this video stopped half way. Studio puts back everything it had changed:'
      : `${live?.publishedAt ? `Published ${when(live.publishedAt)}${live.by ? ` by ${live.by}` : ''}. ` : ''}Studio puts back everything this publish changed:`;
    const items = [
      ['The video on Google Drive', 'goes back to the video it replaced, or the new file is removed', links.drive],
      ['The Pylon article', 'the new draft is removed, or the old video is put back in it', links.pylon],
      ['The shared script', 'goes back to the one before, or is removed if this publish added it'],
      ['The Academy sheet link', 'cleared, if this publish filled it in'],
      ['The project saved for the team', 'goes back to the copy before this publish'],
      ['The drift baseline on this Mac', 'removed, so drift checks the earlier video again'],
    ];
    const ul = $('#pbAskList'); ul.replaceChildren();
    for (const [k, v, href] of items) { const li = el('li'); li.append(el('strong', null, k), el('span', null, `: ${v}.`)); if (href) li.append(el('span', null, ' '), link(href, 'Open')); ul.append(li); }
    $('#pbAsk').hidden = false;
    $('#pbAskGo').textContent = unfinished ? 'Undo it' : 'Unpublish';
    $('#pbAskNo').textContent = unfinished ? 'Not now' : 'Keep it published';
    $('#pbAskNo').focus();
  }
  async function undoNow() {
    const gen = pb.gen;
    $('#pbAsk').hidden = true;
    pb.undoing = true; paint(); say('Putting the previous version back…');
    let r;
    try {
      const res = await fetch(`${BRIDGE}/motion/${enc(pb.id)}/unpublish`, { method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) });
      r = await res.json().catch(() => null) || { ok: false, error: `The bridge answered with an error (HTTP ${res.status}).` };
    } catch { r = { ok: false, error: 'The bridge did not answer. Nothing is known to have been undone; check again in a moment.' }; }
    if (!current(gen)) return;
    pb.undoing = false;
    pb.result = { ok: r.ok === true, message: r.message || '', error: r.error || '', steps: r.steps || null };
    try { await load(gen); } catch { paint(); }
    if (current(gen)) { say(''); $('#pbDone').focus(); }
  }

  // ---------------------------------------------------------------- wiring
  $('#pbClose').onclick = close;
  $('#pbDone').onclick = close;
  $('#pbGo').onclick = publish;
  $('#pbUnpublish').onclick = () => askUndo(false);
  $('#pbAskNo').onclick = () => { $('#pbAsk').hidden = true; $('#pbUnpublish').focus(); };
  $('#pbAskGo').onclick = undoNow;
  $('#pbReviewed').onchange = gate;
  $('#pbVideo').addEventListener('loadedmetadata', () => {
    const v = $('#pbVideo'); v.dataset.duration = String(v.duration || '');
    if (pb.s && pb.s.review?.duration == null) paintVideo(pb.s);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || $('#pbSheet').hidden) return;
    if (!$('#pbAsk').hidden) $('#pbAskNo').click(); else close();
  });
  $('#pbSheet').addEventListener('mousedown', (e) => { if (e.target === $('#pbSheet') && $('#pbAsk').hidden) close(); });
  $('#edPublish')?.addEventListener('click', () => {
    const ed = window.studioEdit;
    if ($('#edOpen').dataset.mode !== 'edit' || !ed?.id) { toast?.('Publish opens for a saved video. Save this draft first, then open it from the Library.'); return; }
    if (ed.busy) { toast?.('A render or a voicing is running. Publish it when that has finished.'); return; }
    open(ed.id);
  });
  $('#edPubDetails')?.addEventListener('click', () => { const ed = window.studioEdit; if (ed?.id) open(ed.id); });
  window.studioPublish = { open, close, get state() { return pb.s; }, articleBlocks };
})();
