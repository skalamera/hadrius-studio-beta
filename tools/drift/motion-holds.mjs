// M7 phase C: every Motion drift hold, in plain English for the weekly report, the Updates panel and Slack text.
// Pure and import-safe. A hold is an operational stop: nothing was changed, nobody has to re-record anything because of
// it, and the video is checked again next week. Codes come from motion-contracts.MOTION_HOLD_CODES.
import { MOTION_HOLD_CODES } from './motion-contracts.mjs';

const SETUP = new Set(['motion_baseline_missing', 'motion_baseline_invalid', 'motion_baseline_stale', 'motion_live_record_mismatch',
  'motion_published_inputs_missing', 'motion_input_hash_mismatch', 'motion_library_unavailable', 'motion_engine_unbound', 'motion_engine_mismatch',
  'motion_unknown_engine', 'motion_article_state_unavailable', 'motion_output_exists', 'motion_unsafe_path', 'motion_symlink_forbidden',
  'motion_workers_unpinned', 'motion_policy_unapproved', 'motion_probe_render_failed', 'motion_drift_disabled', 'motion_script_fingerprint_drift',
  'motion_renderer_changed', 'motion_profile_mismatch', 'motion_result_invalid', 'motion_article_mismatch', 'motion_article_shape',
  'motion_voice_credits_unavailable', 'motion_voice_allowance_exceeded', 'motion_voice_spend_unresolved', 'motion_asr_unavailable']);

export const MOTION_HOLD_TEXT = Object.freeze({
  motion_replay_prerequisite_unverified: 'Drift could not check this video automatically. In Studio, a slide was copied or moved so that it now plays after a step that was recorded later. Replaying the recording in slide order would not reach the screen that slide shows, so the whole video was skipped instead of guessing.',
  motion_structure_mismatch: 'The script drift would replay is not the script of the published video (slides were added, removed or reordered since it was published). Drift only checks a video against its own published version, so it was skipped. Publish the current version from Studio first.',
  motion_scene_mapping_invalid: 'A slide of the published video is not linked to exactly one recorded step, so drift cannot tell which screen to check for it.',
  motion_drawn_change_unproved: 'The change found touches a slide that was drawn in Studio, not captured. Drawn slides are not checked by drift and cannot be repaired from a new screenshot.',
  motion_narration_repair_unsupported: 'The change found also needs different narration, and automatic narration repair could not be used for it, so this video was held. A person can update the narration in Studio.',
  motion_target_move_unsupported: 'The button or field the video highlights moved on the page. Moving the highlight automatically is not supported for Motion videos yet, so this video was held.',
  motion_capture_missing: "Today's screenshot for a changed slide is missing, so there is nothing to put in the video.",
  motion_capture_geometry_unverified: 'The new screenshot could not be fitted to the slide the same way the published slide was (for example the slide was edited in Studio after it was captured), so it was not used.',
  motion_noop: 'The new screenshots are identical to the published slides: there is nothing to repair.',
  motion_patch_invalid: 'The change would alter which button or field the slide highlights, which is not a screenshot-only repair.',
  motion_control_not_baseline: 'Rendering the published video again, unchanged, did not reproduce it exactly on this Mac, so a repaired version could not be proven to change only the affected slides. No repair was rendered.',
  motion_protected_frame_changed: 'The repaired video changed parts of the video outside the affected slides, so it was not offered for approval.',
  motion_soundtrack_changed_or_unproved: "The repaired video's sound is not identical to the published video's, so it was not offered for approval.",
  motion_candidate_not_adopted: 'The repaired video does not show the new screenshot where it should, so it was not offered for approval.',
  motion_scope_expansion_required: 'Replacing this slide would also change unrelated parts of the video (camera or pointer movement elsewhere), so it was held.',
  motion_localized_baseline_mapping_required: 'Spanish Motion videos are not repaired automatically yet.',
  motion_language_unsupported: 'Only English Motion videos are repaired automatically.',
  motion_baseline_missing: 'This Motion video has no published baseline on this Mac. Drift repairs only videos published from this Mac with Studio.',
  motion_baseline_stale: 'The video was published again since this Mac recorded its baseline (or the shared library names another version). Open the latest version in Studio on this Mac first.',
  motion_script_fingerprint_drift: 'The shared script changed since the video was published, so drift cannot tell what is live.',
  motion_published_inputs_missing: 'The files the published video was made from are not all on this Mac, so it cannot be re-rendered and proven.',
  motion_library_unavailable: 'The shared library could not be read for this video, so its published engine is unknown. It was skipped rather than treated as a classic video.',
  motion_article_state_unavailable: "The video's Pylon article could not be read during the weekly check, so the exact article change could not be bound for approval.",
  motion_release_stale: 'Something changed since this update was certified (the video on Drive, the Pylon article, the shared script or the baseline). Nothing was published; the next weekly check makes a new update.',
  motion_project_edited: 'The video was edited in Studio after the update was certified. Nothing was published, so those edits are not overwritten.',
  motion_preview_unbound: 'This update was not posted with its exact certified video and release, so its approval covers nothing that can be published.',
  motion_drift_disabled: 'Motion drift updates are turned off on this Mac (KBS_DRIFT_MOTION), so this Motion update was not executed.',
  motion_publish_failed: 'Publishing the certified update failed; everything that had already changed was put back where possible.',
  motion_promotion_failed: 'The update was published, but it could not be made the new drift baseline. The next automatic update of this video is held until that is fixed.',
  motion_article_mismatch: 'The shared script links a different Pylon article than the one this video was published with, so drift does not know which article to update. Publish the video again from Studio to link the right article.',
  motion_article_shape: 'The Pylon article of this video cannot be updated automatically right now: it has edits that are not published yet, is waiting for review in Pylon, or does not hold exactly one video. Finish or fix that in Pylon.',
  motion_article_text_ambiguous: 'The narration that changed appears more than once in the Pylon article (or inside its formatting), so drift cannot tell which place in the article to update.',
  motion_article_changed: 'The Pylon article was edited, published or unpublished after this update was certified. Nothing was published; the next weekly check makes a new update from the current article.',
  motion_narration_review_unverified: 'The narration rewrite was not independently confirmed (an author and a separate check against today\'s screen, keeping the same meaning), so it was not voiced.',
  motion_narration_mapping_invalid: 'The narration change does not match the published video exactly (wrong line, a slide without narration, narration being added or removed, or a separate on-screen caption), so it was held instead of guessing.',
  motion_voice_unproven: 'The published video\'s voice could not be proven from its own takes (or the new take is not in that voice), so no line was voiced in a different voice.',
  motion_voice_credits_unavailable: 'ElevenLabs has no characters left for this narration (or its balance could not be read), so nothing was voiced and nothing was spent.',
  motion_voice_allowance_exceeded: 'Voicing the new narration needs more ElevenLabs characters than were confirmed for automatic repairs, so nothing was voiced.',
  motion_voice_spend_unresolved: 'Voicing the new narration stopped after ElevenLabs may have charged for it. The charge is kept in the spend journal; nothing further will be voiced for this video until it is checked.',
  motion_narration_audio_unproved: 'The repaired soundtrack could not be proven: the unchanged narration, the music or the mix did not come out exactly as in the published video at their new positions.',
  motion_take_format_mismatch: 'The new narration take does not match the format or loudness of the video\'s other takes, so it was not used.',
  motion_transcript_failed: 'Listening to the repaired video (offline speech recognition) did not hear the new narration clearly enough, or still heard words of the old narration, so it was not offered for approval.',
  motion_asr_unavailable: 'The offline speech check could not run on this Mac (model or Python missing), so the new narration could not be checked.',
  motion_candidate_not_reproducible: 'Rendering the repaired video again from its certified files did not give the same video, so it could not be proven and was not offered for approval.',
  motion_retime_scope_unproved: 'The new narration changes the length of its slide, and the later slides could not be proven to move unchanged (whole frames, same timing and pictures), so it was held.',
  // M7 extension C
  motion_feature_removed: 'A feature this video shows was removed from the app, so drift did not draw or repair it. This video may need to be retired or re-recorded.',
  motion_unreachable_unconfirmed: 'Drift could not reach a screen of this video, and the evidence does not show whether the feature still exists or was removed from the app. A screen that may be gone is never drawn, so the video was held.',
  motion_draw_limit: 'More screens of this video could not be reached than drift draws for one video (6), so it was held instead of making most of the video drawn.',
  motion_draw_failed: 'A screen drift could not reach could not be drawn from the app\'s code (no captured screen to ground it, or the drawing was refused), so the video was held.',
  motion_structure_unproved: 'The video\'s slides were added, removed or reordered, and the result could not be proven to keep every other slide exactly as published (same picture, timing and narration at its new position), so it was held.',
  motion_added_step_unreviewed: 'The app has a new step, but its narration was not written and independently confirmed by the narration review, so no new line was voiced and the video was held.',
});

const GENERIC = 'A check needed to repair or publish this Motion video automatically did not pass, so it was held.';

export const holdStatus = (code) => (SETUP.has(code) ? 'setup_required' : 'evidence_pending');

/** Plain-English sentence(s) for a hold, naming the slide when the detail names one. */
export function motionHoldSentence(code, detail = null) {
  const base = MOTION_HOLD_TEXT[code] || GENERIC;
  const slide = /\bslide (s\d+)\b/.exec(String(detail || ''))?.[1];
  return slide ? `${base} (slide ${slide})` : base;
}
export const motionHoldMessage = (code, detail = null) => `${motionHoldSentence(code, detail)} Nothing was changed; it will be checked again next week.`;

/** Partial coverage wording: never "all checked" when a drawn or unverified slide exists. */
export function coverageText(c) {
  if (!c) return null;
  const parts = [`${c.checkedCaptured} captured slide${c.checkedCaptured === 1 ? '' : 's'} checked`];
  if (c.drawnNotChecked) parts.push(`${c.drawnNotChecked} drawn, not checked`);
  if (c.unverified) parts.push(`${c.unverified} not verified`);
  return `${parts.join('; ')}${c.allChecked ? '' : ' (partial coverage)'}`;
}

export const knownHoldCodes = () => MOTION_HOLD_CODES.filter((c) => MOTION_HOLD_TEXT[c]);

// M7 extension C: /** The plain list of drawn / added / cut / moved slides for the Approve card and Slack text. */
export function structureSummary(release) {
  const s = release?.narration?.mode === 'structure' ? release.narration.structure : null;
  if (!s) return null;
  const by = (op) => s.ops.filter((o) => o.op === op).map((o) => o.sceneId);
  const parts = [];
  if (s.drawn.length) parts.push(`Drawn, not captured: slide${s.drawn.length === 1 ? '' : 's'} ${s.drawn.join(', ')} (drift could not reach ${s.drawn.length === 1 ? 'that screen' : 'those screens'} today, so ${s.drawn.length === 1 ? 'it was' : 'they were'} drawn from the app's code and labelled "Drawn, not captured")`);
  if (by('insert').length) parts.push(`Added: slide${by('insert').length === 1 ? '' : 's'} ${by('insert').join(', ')} (a new step in the app, narrated in the video's own voice)`);
  if (by('remove').length) parts.push(`Cut: slide${by('remove').length === 1 ? '' : 's'} ${by('remove').join(', ')} (that step is no longer part of the flow)`);
  if (by('move').length) parts.push(`Moved: slide${by('move').length === 1 ? '' : 's'} ${by('move').join(', ')} (the app's order changed)`);
  if (by('retime').length) parts.push(`Lengthened by under 0.1 s so later slides start on whole frames: ${by('retime').join(', ')}`);
  return parts;
}
