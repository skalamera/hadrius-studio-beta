// Studio v2 (KBS_STUDIO_V2=1): the Motion settings lists, shared by draft.js (the New video card) and studio-chat.js (the
// plan approval card on the Studio page), so both offer the same voices, modules and Spanish rule. Pure helpers, no DOM.
//  - voices: only ElevenLabs voices this Mac can use (GET /voices, el:<20 chars>, available) narrate a Motion video.
//  - modules: the bridge's list (POST /resolve-module) with the current pick first; '' means "Let Studio choose".
//  - Spanish videos are video only (no Pylon article).
(() => {
  const EL_VOICE = /^el:[A-Za-z0-9]{20}$/;
  const escape = (v = '') => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const count = (n) => Number(n || 0).toLocaleString();

  function voiceChoices(voices, { preferred = null, fallback = null } = {}) {
    const list = (voices || []).filter((v) => v && EL_VOICE.test(v.value) && v.available);
    const pick = list.find((v) => v.value === preferred) || list.find((v) => v.value === fallback) || list[0] || null;
    return { list, pick };
  }
  const voiceOptions = ({ list, pick }) => list.map((v) => `<option value="${escape(v.value)}"${v === pick ? ' selected' : ''}>${escape(v.label)}</option>`).join('');

  function moduleOptions(modules, current) {
    const mods = [...(modules || [])];
    if (current && !mods.includes(current)) mods.unshift(current);
    return (current ? '' : '<option value="" selected>Let Studio choose</option>')
      + mods.map((m) => `<option value="${escape(m)}"${m === current ? ' selected' : ''}>${escape(m)}</option>`).join('');
  }

  // language 'es' forces output 'video' (and the output box is disabled).
  const outputFor = (language, output) => (language === 'es' ? { output: 'video', locked: true } : { output, locked: false });

  function creditsHint(credits, spanish) {
    const left = credits && Number.isFinite(credits.remaining) ? `ElevenLabs has ${count(credits.remaining)} characters left this month.` : 'The ElevenLabs balance is checked when the build starts.';
    return `${left}${spanish ? ' Spanish videos are video only, so no Pylon article is made.' : ''}`;
  }

  window.MotionSettings = Object.freeze({ EL_VOICE, voiceChoices, voiceOptions, moduleOptions, outputFor, creditsHint });
})();
