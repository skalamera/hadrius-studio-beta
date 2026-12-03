// M7 phase C: every Motion drift hold, in plain English for the weekly report, the Updates panel and Slack text.
// Pure and import-safe. A hold is an operational stop: nothing was changed, nobody has to re-record anything because of
// it, and the video is checked again next week. Codes come from motion-contracts.MOTION_HOLD_CODES.
import { MOTION_HOLD_CODES } from './motion-contracts.mjs';

const SETUP = new Set(['motion_baseline_missing', 'motion_baseline_invalid', 'motion_baseline_stale', 'motion_live_record_mismatch',
  'motion_published_inputs_missing', 'motion_input_hash_mismatch', 'motion_library_unavailable', 'motion_engine_unbound', 'motion_engine_mismatch',
  'motion_unknown_engine', 'motion_article_state_unavailable', 'motion_output_exists', 'motion_unsafe_path', 'motion_symlink_forbidden',
  'motion_workers_unpinned', 'motion_policy_unapproved', 'motion_probe_render_failed', 'motion_drift_disabled', 'motion_script_fingerprint_drift',
  'motion_renderer_changed', 'motion_profile_mismatch', 'motion_result_invalid']);

export const MOTION_HOLD_TEXT = Object.freeze({
  motion_replay_prerequisite_unverified: 'Drift could not check this video automatically. In Studio, a slide was copied or moved so that it now plays after a step that was recorded later. Replaying the recording in slide order would not reach the screen that slide shows, so the whole video was skipped instead of guessing.',
  motion_structure_mismatch: 'The script drift would replay is not the script of the published video (slides were added, removed or reordered since it was published). Drift only checks a video against its own published version, so it was skipped. Publish the current version from Studio first.',
  motion_scene_mapping_invalid: 'A slide of the published video is not linked to exactly one recorded step, so drift cannot tell which screen to check for it.',
  motion_drawn_change_unproved: 'The change found touches a slide that was drawn in Studio, not captured. Drawn slides are not checked by drift and cannot be repaired from a new screenshot.',
  motion_narration_repair_unsupported: 'The change found also needs different narration. Automatic narration repair of Motion videos is not available yet (deferred), so this video was held. A person can update the narration in Studio.',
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
