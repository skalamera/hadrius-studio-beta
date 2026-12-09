// Studio v2: "Replace lesson" in the Editor for a new draft (Studio page only). Bridge side: tools/motion-review.mjs +
// tools/motion-replace.mjs
//   GET  /motion/:draftId/replaces     { canLink, linked, suggestion, revision, version }   (reads only)
//   POST /motion/:draftId/replaces     { revision, version, operationId, name: <lesson name> | null }
// A re-shoot of a published classic lesson can take that lesson over: the draft takes the lesson's name, Save keeps it,
// and Publish updates the lesson's Google Drive file and the video in its Pylon article in place (the Publish sheet asks
// again, naming the lesson). Studio only SUGGESTS a lesson (same name or same title); nothing is linked until the owner
// presses "Replace lesson …". All text is set with textContent.
// An older converted copy of the lesson on this Mac (a /motion/open conversion of the classic render, old screenshots,
// never published as Motion) does not block the link: the card says it is kept aside and replaced on Save. In a saved
// video that set such a copy aside, the card offers to put it back (POST /motion/:name/superseded/restore) until the
// video is published.
// A re-shoot of a lesson that is ALREADY a published Motion video (its project on this Mac) links the same way: the card
// says the re-shoot replaces the current Motion video (kept aside, restorable), Save moves that version aside and Publish
// replaces the video in the same Drive file and the same Pylon article.
// Save is always the next step; the only choice is WHAT it saves as. While a lesson is suggested and the owner has not
// chosen, the top-bar Save becomes "Save as replacement for “X”" (links, then saves, in one click) with a smaller
// "Save as a new video" next to it (review.js handle.labelSave + handle.guardSave). The card only explains. "Save as a
// new video" is remembered for that draft in this browser (localStorage, key studioReplacesNew:<draftId>): Save goes
// back to plain "Save on this Mac" and the card shrinks to one line with a Change link. A linked draft, and the saved
// video until it is published, show a two-step line: Save on this Mac, then Publish (updates in place).
// Uses studio.js globals: $, BRIDGE, toast. studio.js calls window.studioReplaces.show(draftId, reviewHandle) / hide().
(() => {
  'use strict';
  const st = { id: null, handle: null, info: null, busy: false, picking: false, confirming: false, error: '', gen: 0, timer: null, label: '' };
  const enc = encodeURIComponent;
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = String(text); return n; };
  const btn = (text, cls, onclick) => { const b = el('button', cls, text); b.type = 'button'; b.onclick = onclick; return b; };
  const anchor = (href, text) => { const a = el('a', 'pb-link', text); if (/^https:\/\//.test(String(href || ''))) { a.href = href; a.target = '_blank'; a.rel = 'noopener noreferrer'; } return a; };
  const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, (c) => (c ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (c / 4)))).toString(16)));
  const card = () => $('#edReplaces');
  // "“X”" for the lesson a draft re-shoots: the title links to its published video when the bridge knows it, followed by
  // small "Watch video" and "Pylon article" links (new tab). A missing URL leaves plain text, never a guessed link.
  function lessonRef(text, l) {
    const f = document.createDocumentFragment(), safe = (u) => /^https:\/\//.test(String(u || ''));
    const strong = el('strong');
    if (safe(l?.driveVideoUrl)) { const a = anchor(l.driveVideoUrl, text); a.classList.add('ed-replaces-title-link'); a.title = 'Watch the published video (opens in a new tab)'; strong.append(a); }
    else strong.textContent = text;
    f.append(strong);
    const links = [];
    if (safe(l?.driveVideoUrl)) { const a = anchor(l.driveVideoUrl, 'Watch video'); a.classList.add('ed-replaces-watch'); a.title = 'Opens the published video on Google Drive in a new tab.'; links.push(a); }
    if (safe(l?.pylonArticleUrl)) { const a = anchor(l.pylonArticleUrl, 'Pylon article'); a.classList.add('ed-replaces-article'); a.title = 'Opens the lesson\'s Pylon article in a new tab.'; links.push(a); }
    if (links.length) {
      const span = el('span', 'ed-replaces-lesson-links');
      span.append('(');
      links.forEach((a, k) => { if (k) span.append(' · '); span.append(a); });
      span.append(')');
      f.append(' ', span);
    }
    return f;
  }
  const quoted = (t, max = 40) => { const v = String(t || ''); return `“${v.length > max ? `${v.slice(0, max - 1).trimEnd()}…` : v}”`; };
  // "Keep as a new video": this draft's choice, kept in this browser so a reload does not ask again.
  const NEW_KEY = (id) => `studioReplacesNew:${id}`;
  const keptNew = (id = st.id) => { try { return !!id && !!localStorage.getItem(NEW_KEY(id)); } catch { return false; } };
  function keepNew(on) {
    if (!st.id) return;
    try { if (on) localStorage.setItem(NEW_KEY(st.id), JSON.stringify({ suggestion: st.info?.suggestion?.name || null, at: new Date().toISOString() })); else localStorage.removeItem(NEW_KEY(st.id)); }
    catch { /* no storage: the choice lasts until the page closes */ }
  }
  const undecided = (i = st.info) => !!i && i.draft !== false && !i.linked && !!i.suggestion && !keptNew();
  const TIP = {
    saveReplace: (t) => `Links this draft to ${t}, then saves it on this Mac. Publish later updates the same Drive video and Pylon article. Nothing is published now.`,
    saveNew: 'Publish will create a new Drive video and a new Pylon article.',
    newInstead: 'Save will keep this as its own video. Publish will create a new Drive video and a new Pylon article.',
    pick: 'Choose another published lesson for this draft to replace.',
    unlink: 'Stops replacing this lesson. Publish would then create a new Drive video and a new Pylon article.',
    change: 'Save this draft as a replacement for the lesson again.',
  };
  // The two steps of a re-shoot: [label, 'done' | 'now' | 'todo', note?]
  function checklist(items) {
    const ol = el('ol', 'ed-steps'); ol.setAttribute('aria-label', 'Steps to update the lesson');
    items.forEach(([label, state, note], k) => {
      const li = el('li'); li.dataset.state = state;
      if (state === 'now') li.setAttribute('aria-current', 'step');
      const mark = el('span', 'ed-step-mark', state === 'done' ? '✓' : String(k + 1)); mark.setAttribute('aria-hidden', 'true');
      const what = el('span', 'ed-step-text'); what.append(el('span', 'ed-step-label', label));
      if (state === 'done') what.append(el('span', 'sr-only', ' (done)'));
      if (state === 'now') what.append(el('span', 'sr-only', ' (next)'));
      li.append(mark, what); ol.append(li);
    });
    const now = items.find(([, state, note]) => state === 'now' && note);
    if (!now) return ol;
    const wrap = el('div', 'ed-steps-wrap'), note = el('p', 'ed-step-note', now[2]);
    note.id = 'edStepNote'; ol.setAttribute('aria-describedby', note.id);
    wrap.append(ol, note);
    return wrap;
  }

  async function ask(path, options) {
    let res;
    try { res = await fetch(BRIDGE + path, { cache: 'no-store', ...options }); }
    catch { throw new Error('The bridge did not answer. Check that Studio is running, then try again.'); }
    const body = await res.json().catch(() => null);
    if (res.status === 404 && !body?.error) throw Object.assign(new Error('Replacing a lesson needs the bridge updated. Restart it to use this.'), { old: true });
    if (!res.ok || !body || body.ok === false) throw new Error(body?.error || `The bridge answered with an error (HTTP ${res.status}).`);
    return body;
  }

  async function load(gen = st.gen) {
    if (!st.id) return;
    let info;
    try { info = await ask(`/motion/${enc(st.id)}/replaces`); }
    catch { if (gen !== st.gen) return; st.info = null; paint(); return; }   // an old bridge or a hiccup: no card (the next look retries)
    if (gen !== st.gen) return;
    st.info = info; paint();
  }

  async function link(name) {
    if (st.busy || !st.id) return false;
    st.busy = true; st.error = ''; paint();
    const gen = st.gen;
    let ok = false;
    try {
      try { await st.handle?.flush?.(); } catch { /* the review shows why; the link still asks for fresh tokens */ }
      const now = await ask(`/motion/${enc(st.id)}/replaces`);
      await ask(`/motion/${enc(st.id)}/replaces`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision: now.revision, version: now.version, operationId: uuid(), name }) });
      if (gen !== st.gen) return;
      st.picking = false;
      try { await st.handle?.reload?.(); } catch { /* the review reloads itself on its next look */ }
      if (typeof toast === 'function') toast(name ? 'Linked: this draft replaces that lesson when you publish it. Nothing was published.' : 'This draft no longer replaces a lesson.');
      ok = true;
    } catch (e) { if (gen === st.gen) st.error = e.message; }
    finally { if (gen === st.gen) { st.busy = false; await load(gen); } }
    return ok && gen === st.gen;
  }

  // Undo of a take-over: the older converted copy goes back under the lesson's name; this video is kept aside.
  async function restore() {
    if (st.busy || !st.id) return;
    st.busy = true; st.error = ''; paint();
    const gen = st.gen, id = st.id;
    try {
      try { await st.handle?.flush?.(); } catch { /* fresh tokens below */ }
      const now = await ask(`/motion/${enc(id)}/replaces`);
      const r = await ask(`/motion/${enc(id)}/superseded/restore`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision: now.revision, version: now.version, operationId: uuid() }) });
      if (gen !== st.gen) return;
      st.confirming = false;
      if (typeof toast === 'function') toast(`The ${st.info?.superseded?.how === 'published' ? 'previous version' : 'older copy'} is back. This version is kept in ${r.setAside}. Nothing was published.`);
      st.busy = false;
      if (window.studioEdit?.open) { window.studioEdit.open(id); return; }   // reopen: the Editor shows the older copy now
    } catch (e) { if (gen === st.gen) st.error = e.message; }
    finally { if (gen === st.gen) { st.busy = false; await load(gen); } }
  }

  function paintSaved(c, body, chip, i) {
    const s = i.superseded;
    chip.hidden = true;
    // A saved re-shoot that replaces a lesson and is not published yet: the checklist stops on Publish.
    const ed = window.studioEdit, l = i.linked;
    const toPublish = !!l && ed?.id === st.id && ed?.publishedKnown === true && !ed?.published?.current;
    if (toPublish) {
      c.hidden = false; chip.hidden = false;
      c.dataset.state = 'saved-linked';
      body.append(checklist([['Save', 'done'],
        ['Publish (updates in place)', 'now', `Click Publish… at the top to update ${quoted(l.title || l.name)}: same Drive link and Pylon article. It asks before anything is replaced.`]]));
    }
    if (!s) { c.hidden = !st.error && !toPublish; return; }
    c.hidden = false;
    if (!toPublish) c.dataset.state = 'superseded';
    body.append(el('p', 'ed-replaces-text ed-replaces-superseded', `${s.sentence} It is kept in ${s.path}.`));
    if (!s.canRestore) { body.append(el('p', 'muted', s.why || 'It cannot be put back.')); return; }
    if (!st.confirming) {
      const b = btn(s.how === 'published' ? 'Put the previous version back…' : 'Put the older copy back…', 'link-btn ed-replaces-restore', () => { st.confirming = true; paint(); });
      b.disabled = st.busy;
      body.append(b);
      return;
    }
    body.append(el('p', 'muted', s.how === 'published'
      ? 'This re-shoot is set aside (kept, not deleted) and the previously published Motion video returns under the lesson\'s name. Nothing is published.'
      : 'This video is set aside (kept, not deleted) and the older converted copy returns under the lesson\'s name. Nothing is published.'));
    const row = el('div', 'ed-replaces-row');
    const yes = btn(st.busy ? 'Putting it back…' : 'Put it back', 'secondary ed-replaces-restore-go', () => restore());
    const no = btn('Cancel', 'link-btn ed-replaces-restore-cancel', () => { st.confirming = false; paint(); });
    yes.disabled = no.disabled = st.busy;
    row.append(yes, no);
    body.append(row);
  }

  // What the top-bar Save says: a linked draft names the lesson it replaces.
  // Undecided: "Save as replacement for “X”" + "Save as a new video". Linked: "Save (replaces “X”)". Else plain.
  function label() {
    const i = st.info, draft = i && i.draft !== false;
    let want = null;
    if (draft && i.linked) want = { text: `Save (replaces ${quoted(i.linked.title || i.linked.name, 28)})` };
    else if (undecided(i)) {
      const t = quoted(i.suggestion.title || i.suggestion.name, 28);
      want = { text: `Save as replacement for ${t}`, hint: `Save as replacement for “${i.suggestion.title || i.suggestion.name}” (same Drive link and Pylon article). Or choose Save as a new video to keep it separate.`, title: TIP.saveReplace(`“${i.suggestion.title || i.suggestion.name}”`), alt: { text: 'Save as a new video', title: TIP.saveNew } };
    }
    const sig = JSON.stringify(want);
    if (sig !== st.label) { st.label = sig; try { st.handle?.labelSave?.(want); } catch { /* the review is gone */ } }
  }

  function paint() {
    const c = card(), body = $('#edReplacesBody'), chip = $('#edReplacesChip'), err = $('#edReplacesError');
    if (!c) return;
    const i = st.info;
    body.replaceChildren();
    err.hidden = !st.error; err.textContent = st.error;
    const head = c.querySelector('.ed-replaces-head'), title = $('#edReplacesTitle');
    head.hidden = false;
    if (title) title.textContent = 'Replaces a lesson';
    label();
    if (i && i.draft === false) return paintSaved(c, body, chip, i);
    if (!i || (!i.canLink && !i.linked)) { c.hidden = !st.error; chip.hidden = true; return; }
    c.hidden = false;
    chip.hidden = !i.linked;
    c.dataset.state = i.linked ? 'linked' : i.suggestion ? 'suggested' : 'none';
    delete c.dataset.kind;
    if (i.linked) {
      const l = i.linked;
      body.append(checklist([['Save', 'now', 'Click Save at the top to save it on this Mac. Nothing is published yet.'], ['Publish (updates in place)', 'todo']]));
      const p = el('p', 'ed-replaces-text');
      if (l.engine === 'motion') {
        c.dataset.kind = 'reshoot';
        p.classList.add('ed-replaces-reshoot');
        p.append('This re-shoot replaces the current Motion video of ', lessonRef(`“${l.title || l.name}”`, l), ' (the current version is kept aside and can be restored). Publish updates it in place:');
      } else p.append('This draft replaces the published lesson ', lessonRef(`“${l.title || l.name}”`, l), '. It saves under that lesson\'s name, and Publish updates it in place:');
      const ul = el('ul', 'ed-replaces-where');
      const a = el('li'); a.append('Same Google Drive link '); a.append(anchor(l.driveVideoUrl, 'Open')); ul.append(a);
      const b = el('li'); if (l.pylonArticleId) { b.append('Same Pylon article '); b.append(anchor(l.pylonArticleUrl, 'Open')); } else b.textContent = 'The lesson has no Pylon article; only its video is replaced.'; ul.append(b);
      body.append(p, ul);
      const sup = l.supersedes;
      if (sup) body.append(el('p', sup.replaceable ? 'ed-replaces-superseded' : 'ed-replaces-error', sup.sentence));
      body.append(el('p', 'muted', 'Publish shows this again and asks before anything is replaced.'));
      const undo = btn('Don\'t replace it', 'link-btn ed-replaces-unlink', () => link(null));
      undo.title = TIP.unlink;
      undo.disabled = st.busy;
      body.append(undo);
      return;
    }
    if (i.suggestion && keptNew() && !st.picking) {
      // the owner chose "Save as a new video" for this draft: one line, with a way back
      c.dataset.state = 'new';
      head.hidden = true;
      const line = el('p', 'ed-replaces-text ed-replaces-newline');
      line.append(el('span', null, 'Saving as a new video'), el('span', 'muted', '·'));
      const change = btn('Change', 'link-btn ed-replaces-change', () => { keepNew(false); paint(); });
      change.title = TIP.change;
      line.append(change);
      body.append(line);
      return;
    }
    if (i.suggestion) {
      const s = i.suggestion, t = `“${s.title || s.name}”`;
      c.dataset.state = 'suggested';
      if (title) title.textContent = 'Looks like a re-shoot';
      const p = el('p', 'ed-replaces-text');
      if (s.engine === 'motion') p.append('This looks like a re-shoot of ', lessonRef(t, s), ', which is already a published Motion video.');
      else p.append('This looks like a re-shoot of the published lesson ', lessonRef(t, s), '.');
      p.append(' Saving will replace it (same Drive link and Pylon article; the current version is kept aside and can be restored).');
      body.append(p);
      if (s.supersedes?.sentence) body.append(el('p', 'ed-replaces-superseded', s.supersedes.sentence));
      // s.reshoot.sentence says the same as the line above ("already a published Motion video ... kept aside"), so it isn't repeated.
      const inst = btn('Save as a new video instead', 'link-btn ed-replaces-new', () => {
        keepNew(true); st.picking = false; paint();
        if (typeof toast === 'function') toast('Save will keep this as a new video. Nothing was saved or published yet.');
        card()?.querySelector('.ed-replaces-change')?.focus();
      });
      inst.title = TIP.newInstead; inst.disabled = st.busy;
      const links = el('div', 'ed-replaces-links'); links.append(inst);
      body.append(links);
    } else body.append(el('p', 'muted', 'Publishing makes a new lesson. If this video re-shoots a published one, link it so the lesson is updated in place.'));
    if (!st.picking) {
      const pick = btn(i.suggestion ? 'Replace a different lesson…' : 'Replace an existing lesson…', 'link-btn ed-replaces-pick', () => { st.picking = true; paint(); $('#edReplacesName')?.focus(); });
      pick.title = TIP.pick;
      (body.querySelector('.ed-replaces-links') || body).append(pick);
      return;
    }
    const row = el('div', 'ed-replaces-row');
    const input = el('input'); input.id = 'edReplacesName'; input.type = 'text'; input.placeholder = 'Lesson name, e.g. How-to-add-a-user'; input.spellcheck = false; input.autocomplete = 'off';
    const go = btn(st.busy ? 'Linking…' : 'Replace', 'secondary ed-replaces-link', () => { const v = input.value.trim(); if (v) link(v); });
    go.disabled = st.busy;
    input.onkeydown = (e) => { if (e.key === 'Enter') go.click(); };
    row.append(input, go);
    body.append(row, el('p', 'muted', 'The lesson\'s name is its script name (as in the Library). Studio reads its Google Drive video and Pylon article from it.'));
  }

  // The top-bar Save (review.js guardSave): 'main' while undecided links the suggested lesson first, then saves;
  // 'alt' ("Save as a new video") records that choice, then saves. Resolves true when the Save should go on.
  async function guard(anchorBtn, which = 'main') {
    if (!st.id) return true;
    if (!st.info) await load();
    if (!undecided()) return true;
    if (which === 'alt') { keepNew(true); paint(); return true; }
    return link(st.info.suggestion.name);
  }

  window.studioReplaces = {
    show(id, handle) {
      st.gen++; clearInterval(st.timer);
      try { st.handle?.guardSave?.(null); st.handle?.labelSave?.(null); } catch { /* gone */ }
      Object.assign(st, { id, handle, info: null, busy: false, picking: false, confirming: false, error: '', label: '' });
      try { handle?.guardSave?.(guard); } catch { /* an older review */ }
      if (!card()) return;
      card().hidden = true;
      load();
      // The suggestion follows the title: look again now and then while this draft is open (GET only).
      st.timer = setInterval(() => { if (!st.busy && !st.picking && !st.confirming && !document.hidden && st.info?.draft !== false) load(); }, 8000);
    },
    hide() {
      st.gen++; clearInterval(st.timer);
      try { st.handle?.guardSave?.(null); st.handle?.labelSave?.(null); } catch { /* gone */ }
      Object.assign(st, { id: null, handle: null, info: null, busy: false, picking: false, confirming: false, error: '', label: '' });
      if (card()) card().hidden = true;
    },
    refresh: () => load(),
    repaint: () => paint(),
    state: () => ({ id: st.id, info: st.info, error: st.error, keptNew: keptNew(), undecided: undecided() }),
  };
})();
