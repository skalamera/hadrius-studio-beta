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
// Uses studio.js globals: $, BRIDGE, toast. studio.js calls window.studioReplaces.show(draftId, reviewHandle) / hide().
(() => {
  'use strict';
  const st = { id: null, handle: null, info: null, busy: false, picking: false, confirming: false, error: '', gen: 0, timer: null };
  const enc = encodeURIComponent;
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = String(text); return n; };
  const btn = (text, cls, onclick) => { const b = el('button', cls, text); b.type = 'button'; b.onclick = onclick; return b; };
  const anchor = (href, text) => { const a = el('a', 'pb-link', text); if (/^https:\/\//.test(String(href || ''))) { a.href = href; a.target = '_blank'; a.rel = 'noopener noreferrer'; } return a; };
  const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, (c) => (c ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (c / 4)))).toString(16)));
  const card = () => $('#edReplaces');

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
    if (st.busy || !st.id) return;
    st.busy = true; st.error = ''; paint();
    const gen = st.gen;
    try {
      try { await st.handle?.flush?.(); } catch { /* the review shows why; the link still asks for fresh tokens */ }
      const now = await ask(`/motion/${enc(st.id)}/replaces`);
      await ask(`/motion/${enc(st.id)}/replaces`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision: now.revision, version: now.version, operationId: uuid(), name }) });
      if (gen !== st.gen) return;
      st.picking = false;
      try { await st.handle?.reload?.(); } catch { /* the review reloads itself on its next look */ }
      if (typeof toast === 'function') toast(name ? 'Linked: this draft replaces that lesson when you publish it. Nothing was published.' : 'This draft no longer replaces a lesson.');
    } catch (e) { if (gen === st.gen) st.error = e.message; }
    finally { if (gen === st.gen) { st.busy = false; await load(gen); } }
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
    if (!s) { c.hidden = !st.error; return; }
    c.hidden = false;
    c.dataset.state = 'superseded';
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

  function paint() {
    const c = card(), body = $('#edReplacesBody'), chip = $('#edReplacesChip'), err = $('#edReplacesError');
    if (!c) return;
    const i = st.info;
    body.replaceChildren();
    err.hidden = !st.error; err.textContent = st.error;
    if (i && i.draft === false) return paintSaved(c, body, chip, i);
    if (!i || (!i.canLink && !i.linked)) { c.hidden = !st.error; chip.hidden = true; return; }
    c.hidden = false;
    chip.hidden = !i.linked;
    c.dataset.state = i.linked ? 'linked' : i.suggestion ? 'suggested' : 'none';
    delete c.dataset.kind;
    if (i.linked) {
      const l = i.linked;
      const p = el('p', 'ed-replaces-text');
      if (l.engine === 'motion') {
        c.dataset.kind = 'reshoot';
        p.classList.add('ed-replaces-reshoot');
        p.append('This re-shoot replaces the current Motion video of ', el('strong', null, `“${l.title || l.name}”`), ' (the current version is kept aside and can be restored). Publish updates it in place:');
      } else p.append('This draft replaces the published lesson ', el('strong', null, `“${l.title || l.name}”`), '. It saves under that lesson\'s name, and Publish updates it in place:');
      const ul = el('ul', 'ed-replaces-where');
      const a = el('li'); a.append('Same Google Drive link '); a.append(anchor(l.driveVideoUrl, 'Open')); ul.append(a);
      const b = el('li'); if (l.pylonArticleId) { b.append('Same Pylon article '); b.append(anchor(l.pylonArticleUrl, 'Open')); } else b.textContent = 'The lesson has no Pylon article; only its video is replaced.'; ul.append(b);
      body.append(p, ul);
      const sup = l.supersedes;
      if (sup) body.append(el('p', sup.replaceable ? 'ed-replaces-superseded' : 'ed-replaces-error', sup.sentence));
      body.append(el('p', 'muted', 'Publish shows this again and asks before anything is replaced.'));
      const undo = btn('Don\'t replace it', 'link-btn ed-replaces-unlink', () => link(null));
      undo.disabled = st.busy;
      body.append(undo);
      return;
    }
    if (i.suggestion) {
      const s = i.suggestion;
      const p = el('p', 'ed-replaces-text');
      if (s.engine === 'motion') p.append('This looks like a re-shoot of ', el('strong', null, `“${s.title || s.name}”`), ', which is already a published Motion video.');
      else p.append('This looks like a re-shoot of the published lesson ', el('strong', null, `“${s.title || s.name}”`), '.');
      const go = btn(st.busy ? 'Linking…' : `Replace lesson “${s.title || s.name}”`, 'primary ed-replaces-go', () => link(s.name));
      go.disabled = st.busy;
      body.append(p);
      if (s.supersedes?.sentence) body.append(el('p', 'ed-replaces-superseded', s.supersedes.sentence));
      if (s.reshoot?.sentence) body.append(el('p', 'ed-replaces-superseded', s.reshoot.sentence));
      body.append(go, el('p', 'muted', 'Without this, Publish makes a new lesson next to the old one.'));
    } else body.append(el('p', 'muted', 'Publishing makes a new lesson. If this video re-shoots a published one, link it so the lesson is updated in place.'));
    if (!st.picking) { body.append(btn(i.suggestion ? 'Replace a different lesson…' : 'Replace an existing lesson…', 'link-btn ed-replaces-pick', () => { st.picking = true; paint(); $('#edReplacesName')?.focus(); })); return; }
    const row = el('div', 'ed-replaces-row');
    const input = el('input'); input.id = 'edReplacesName'; input.type = 'text'; input.placeholder = 'Lesson name, e.g. How-to-add-a-user'; input.spellcheck = false; input.autocomplete = 'off';
    const go = btn(st.busy ? 'Linking…' : 'Replace', 'secondary ed-replaces-link', () => { const v = input.value.trim(); if (v) link(v); });
    go.disabled = st.busy;
    input.onkeydown = (e) => { if (e.key === 'Enter') go.click(); };
    row.append(input, go);
    body.append(row, el('p', 'muted', 'The lesson\'s name is its script name (as in the Library). Studio reads its Google Drive video and Pylon article from it.'));
  }

  window.studioReplaces = {
    show(id, handle) {
      st.gen++; clearInterval(st.timer);
      Object.assign(st, { id, handle, info: null, busy: false, picking: false, confirming: false, error: '' });
      if (!card()) return;
      card().hidden = true;
      load();
      // The suggestion follows the title: look again now and then while this draft is open (GET only).
      st.timer = setInterval(() => { if (!st.busy && !st.picking && !st.confirming && !document.hidden && st.info?.draft !== false) load(); }, 8000);
    },
    hide() {
      st.gen++; clearInterval(st.timer);
      Object.assign(st, { id: null, handle: null, info: null, busy: false, picking: false, confirming: false, error: '' });
      if (card()) card().hidden = true;
    },
    refresh: () => load(),
    state: () => ({ id: st.id, info: st.info, error: st.error }),
  };
})();
