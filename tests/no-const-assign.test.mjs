// Guards against "Assignment to constant variable" at runtime: TypeScript's checker (already a dev dependency) reports
// an assignment to a const, or to a const that shadows an outer let, without running anything. Found the hard way: a
// new `currentPlanStep = ...` in tools/ai-record.mjs hit a same-named const declared inside the turn loop and stopped
// every AI recording on its first decision.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const files = [
  ...fs.readdirSync(path.join(ROOT, 'tools')).filter((f) => f.endsWith('.mjs')).map((f) => path.join('tools', f)),
  ...fs.readdirSync(path.join(ROOT, 'tools', 'drift')).filter((f) => f.endsWith('.mjs')).map((f) => path.join('tools', 'drift', f)),
  ...fs.readdirSync(path.join(ROOT, 'extension')).filter((f) => f.endsWith('.js')).map((f) => path.join('extension', f)),
].map((f) => path.join(ROOT, f));

test('no assignment to a const or an import anywhere in the bridge, tools or extension', () => {
  // One program per file: extension scripts are separate classic scripts (background's `const state` and the panel's
  // `let state` are different globals), and reassigning a function declaration is legal, so only TS2588 (const) and
  // TS2632 (import) count.
  const CONST_WRITES = new Set([2588, 2632]);
  const opts = { allowJs: true, checkJs: true, noEmit: true, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, moduleResolution: ts.ModuleResolutionKind.Bundler, skipLibCheck: true, types: [], noResolve: true };
  const found = files.flatMap((f) => {
    const program = ts.createProgram([f], opts);
    return program.getSemanticDiagnostics(program.getSourceFile(f)).filter((d) => CONST_WRITES.has(d.code))
      .map((d) => `${path.relative(ROOT, d.file.fileName)}:${d.file.getLineAndCharacterOfPosition(d.start).line + 1} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`);
  });
  assert.deepEqual(found, []);
});
