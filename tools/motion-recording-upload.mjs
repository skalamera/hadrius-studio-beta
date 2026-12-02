// Hadrius Studio Motion (M6): put a published video's original captures where drift's replay looks for them.
// Drift reads every captured step's `media.pre` from the recording store (Drive Hadrius Academy/_recordings/<id>/, mirrored
// to out/_recordings/<id>/). A Motion project owns its originals (step.motionCapture); a copied slide's capture
// (step_motion_sNN.png) exists only there. This materializes each one from the FROZEN approved inputs under its media.pre
// name, uploads them (additive: names already on Drive are skipped by the store) and reads every one back by SHA-256.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const sha256 = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

/** deps: uploadRecording(id, dir, files), downloadRecording(id, dir, files). Returns upload(projectScript, { jdir, snapshot, name }). */
export function createMotionRecordingUploader({ uploadRecording, downloadRecording }) {
  return async function uploadMotionRecordings(script, { jdir, snapshot, name }) {
    const id = script.recording?.id;
    const steps = (script.steps || []).filter((st) => st?.capture !== false && st?.media?.pre && st.motionSceneId);
    if (!steps.length) return { files: 0 };
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(id)) throw new Error('The script\'s recording id is not valid, so its captures could not be shared.');
    const files = [...new Set(steps.map((st) => String(st.media.pre)))];
    if (files.some((f) => path.basename(f) !== f || f.startsWith('.') || !/^[\w.-]+\.png$/.test(f))) throw new Error('A capture name in the script is not valid.');
    const sourceDir = path.join(jdir, 'recording-upload'), readbackDir = path.join(jdir, 'recording-readback');
    fs.mkdirSync(sourceDir, { recursive: true });
    for (const file of files) {
      const step = steps.find((st) => st.media.pre === file), capture = step.motionCapture;
      if (typeof capture !== 'string' || !/^assets\/captures\/[\w.-]+\.png$/.test(capture)) throw new Error(`Slide ${step.motionSceneId} has no original screenshot in this project.`);
      const source = snapshot[`out/_motion/${name}/${capture}`];
      if (!source || !fs.existsSync(source)) throw new Error(`The original screenshot of slide ${step.motionSceneId} was not part of what was reviewed.`);
      fs.copyFileSync(source, path.join(sourceDir, file));
    }
    await uploadRecording(id, sourceDir, files);                  // throws; never a catch-and-log
    fs.mkdirSync(readbackDir, { recursive: true });
    await downloadRecording(id, readbackDir, files);
    for (const file of files) {
      const back = path.join(readbackDir, file);
      if (!fs.existsSync(back) || sha256(back) !== sha256(path.join(sourceDir, file))) throw new Error(`The capture ${file} did not read back intact from Google Drive.`);
    }
    return { files: files.length };
  };
}
