#!/usr/bin/env node
// Builds assets/drawn-icons/lucide-icons.json: the fixed set of the Hadrius app's real icons that drawn screens may use
// (owner decision 2026-12-02). Run by hand when the frontend's icon usage changes; the product never runs it.
//
//   node tools/motion-drawn-icons-build.mjs [--frontend ~/Documents/Projects/hadrius_frontend] [--max 240]
//
// Source of truth, read only (nothing in the frontend checkout is written):
//  - which icons: every `import { ... } from "lucide-react"` in apps/hadrius-app/src and packages/ui/src, counted by the
//    number of files that import each one. Every icon the app shell (sidebar, nav bars, header) imports is always kept;
//    the rest are kept by usage count, most used first, up to --max.
//  - the drawings: the installed lucide-react package the frontend pins (pnpm-workspace.yaml catalog), its
//    dist/esm/icons/<name>.mjs __iconData.node arrays. Only plain geometry is kept (see motion-drawn-icons.mjs
//    ICON_TAGS / ICON_ATTRS); anything else stops the build.
// The JSON records the package name, version, license (ISC, text included), the frontend commit and the counts.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkIconNode, ICON_FILE } from './motion-drawn-icons.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const opt = (flag, dflt) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : dflt);
const FRONTEND = path.resolve(opt('--frontend', path.join(os.homedir(), 'Documents', 'Projects', 'hadrius_frontend')).replace(/^~/, os.homedir()));
const MAX = Number(opt('--max', '240'));
const SCAN = ['apps/hadrius-app/src', 'packages/ui/src'];
const SHELL = 'apps/hadrius-app/src/app_shell/';

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out); else if (/\.(tsx?|jsx?)$/.test(e.name)) out.push(p);
  }
  return out;
}

// The pinned lucide-react version and its installed folder.
const workspace = fs.readFileSync(path.join(FRONTEND, 'pnpm-workspace.yaml'), 'utf8');
const version = /^\s*"?lucide-react"?\s*:\s*"?([\d.]+)"?\s*$/m.exec(workspace)?.[1];
if (!version) throw new Error('lucide-react is not pinned in the frontend catalog (pnpm-workspace.yaml)');
const pnpm = path.join(FRONTEND, 'node_modules', '.pnpm');
const pkgDir = fs.readdirSync(pnpm).filter((d) => d.startsWith(`lucide-react@${version}`)).map((d) => path.join(pnpm, d, 'node_modules', 'lucide-react'))
  .find((d) => fs.existsSync(path.join(d, 'package.json')));
if (!pkgDir) throw new Error(`lucide-react ${version} is not installed in the frontend checkout`);
const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
if (pkg.version !== version) throw new Error(`installed lucide-react is ${pkg.version}, the catalog pins ${version}`);

// Export name (Users, UsersIcon, LucideUsers) -> icon file name (users).
const exportsFile = fs.readFileSync(path.join(pkgDir, 'dist', 'esm', 'lucide-react.mjs'), 'utf8');
const fileOf = new Map();
for (const m of exportsFile.matchAll(/export \{([^}]*)\} from '\.\/icons\/([a-z0-9-]+)\.mjs';/g)) {
  for (const part of m[1].split(',')) { const a = /default as (\w+)/.exec(part.trim()); if (a) fileOf.set(a[1], m[2]); }
}

// Usage: files importing each icon.
const counts = new Map(), shell = new Set(), aliases = new Map();
for (const base of SCAN) {
  for (const file of walk(path.join(FRONTEND, base))) {
    const src = fs.readFileSync(file, 'utf8');
    const rel = path.relative(FRONTEND, file);
    const seen = new Set();
    for (const m of src.matchAll(/import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*["']lucide-react["']/g)) {
      for (const raw of m[1].split(',')) {
        const imported = raw.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0].trim();
        const name = fileOf.get(imported);
        if (!name || seen.has(name)) continue;
        seen.add(name);
        counts.set(name, (counts.get(name) || 0) + 1);
        if (rel.startsWith(SHELL)) shell.add(name);
        const kebab = imported.replace(/^Lucide/, '').replace(/Icon$/, '').replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/([A-Z])([A-Z][a-z])/g, '$1-$2').toLowerCase();
        if (kebab !== name) aliases.set(kebab, name);
      }
    }
  }
}
const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
const keep = new Set([...shell]);
for (const [name] of ranked) { if (keep.size >= Math.max(MAX, shell.size)) break; keep.add(name); }

const icons = {};
for (const name of [...keep].sort()) {
  const src = fs.readFileSync(path.join(pkgDir, 'dist', 'esm', 'icons', `${name}.mjs`), 'utf8');
  const at = src.search(/\bnode:\s*\[/);
  if (at < 0) throw new Error(`no icon data in ${name}.mjs`);
  const start = src.indexOf('[', at);
  let depth = 0, end = -1, inStr = false;
  for (let i = start; i < src.length; i++) {
    const c = src[i];
    if (inStr) { if (c === '\\') i++; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true; else if (c === '[') depth++; else if (c === ']' && --depth === 0) { end = i; break; }
  }
  if (end < 0) throw new Error(`icon data in ${name}.mjs does not close`);
  // The node array is a JS literal of [tag, {attr: "value", key: "..."}] pairs; turn it into JSON without evaluating it.
  const json = src.slice(start, end + 1).replace(/(\{|,)\s*([a-zA-Z][\w-]*)\s*:/g, '$1"$2":');
  const node = JSON.parse(json).map(([tag, attrs]) => [tag, Object.fromEntries(Object.entries(attrs).filter(([k]) => k !== 'key'))]);
  checkIconNode(name, node);
  icons[name] = { uses: counts.get(name) || 0, shell: shell.has(name), node };
}
const usedAliases = Object.fromEntries([...aliases.entries()].filter(([a, n]) => keep.has(n) && !keep.has(a)).sort());
let commit = null;
try { commit = execFileSync('git', ['-C', FRONTEND, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(); } catch { /* not a git checkout */ }
const out = {
  schema: 1,
  generatedBy: 'tools/motion-drawn-icons-build.mjs',
  generatedAt: new Date().toISOString(),
  source: { repo: 'hadrius_frontend', commit, scanned: SCAN, shell: SHELL, rule: `every app-shell icon, then the most imported icons (files importing each), up to ${MAX}` },
  package: { name: 'lucide-react', version: pkg.version, license: pkg.license, licenseText: fs.readFileSync(path.join(pkgDir, 'LICENSE'), 'utf8').trim(), homepage: 'https://lucide.dev' },
  svg: { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' },
  count: Object.keys(icons).length,
  aliases: usedAliases,
  icons,
};
fs.mkdirSync(path.dirname(ICON_FILE), { recursive: true });
fs.writeFileSync(ICON_FILE, `${JSON.stringify(out, null, 1)}\n`);
console.log(`${out.count} icons (${shell.size} from the app shell, ${counts.size} distinct icons imported in total) -> ${path.relative(ROOT, ICON_FILE)}; lucide-react ${pkg.version} (${pkg.license}); ${Object.keys(usedAliases).length} aliases`);
