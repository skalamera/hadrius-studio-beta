// Drawn screens: the server-owned set of the Hadrius app's real icons (owner decision 2026-12-02).
//
// Claude never writes SVG. A drawn screen names an icon with an empty placeholder, <span data-icon="users"></span>, and
// tools/motion-drawn.mjs swaps in the vetted drawing AFTER the HTML passed validation, building the <svg> with DOM calls
// from this file's data (never by parsing markup). Unknown names refuse with the closest known names, so the chat can
// ask Claude once to fix them.
//
// The data is assets/drawn-icons/lucide-icons.json, generated from the frontend's installed lucide-react package by
// tools/motion-drawn-icons-build.mjs (package, version, ISC license text and frontend commit are recorded in it). Every
// icon is re-checked when loaded: only plain geometry elements and attributes, numeric/path-command values.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const ICON_FILE = path.join(ROOT, 'assets', 'drawn-icons', 'lucide-icons.json');
export const ICON_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const ICON_TAGS = Object.freeze(['path', 'circle', 'rect', 'line', 'polyline', 'polygon', 'ellipse']);
const NUM = /^-?(?:\d+(?:\.\d+)?|\.\d+)$/;
export const ICON_ATTRS = Object.freeze({
  d: /^[MmLlHhVvCcSsQqTtAaZz0-9.,\s-]{1,4000}$/,
  points: /^[0-9.,\s-]{1,2000}$/,
  fill: /^(?:currentColor|none)$/,                      // lucide fills a few dots (key-round) with the stroke color
  ...Object.fromEntries(['cx', 'cy', 'r', 'rx', 'ry', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'width', 'height'].map((a) => [a, NUM])),
});
// The fixed presentation every icon gets (lucide's defaults); the drawn HTML can size it and set its color only.
export const SVG_ATTRS = Object.freeze({ viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false', width: '100%', height: '100%' });

/** Throws unless node is a list of [allowed tag, {allowed attr: safe value}] pairs. */
export function checkIconNode(name, node) {
  if (typeof name !== 'string' || !ICON_NAME.test(name) || name.length > 60) throw new Error(`icon name ${JSON.stringify(name)} is not a plain name`);
  if (!Array.isArray(node) || !node.length || node.length > 40) throw new Error(`icon ${name} has no drawing or too many parts`);
  for (const part of node) {
    if (!Array.isArray(part) || part.length !== 2 || !ICON_TAGS.includes(part[0]) || !part[1] || typeof part[1] !== 'object' || Array.isArray(part[1])) throw new Error(`icon ${name} has a part that is not plain geometry`);
    for (const [k, v] of Object.entries(part[1])) {
      if (!Object.hasOwn(ICON_ATTRS, k) || typeof v !== 'string' || !ICON_ATTRS[k].test(v)) throw new Error(`icon ${name} has the attribute ${k} with a value that is not plain geometry`);
    }
  }
  return node;
}

let cached = null;
/** The validated icon set: { names:[...], node(name), resolve(name), aliases, meta }. Throws when the asset is damaged. */
export function iconSet(file = ICON_FILE) {
  if (cached && cached.file === file) return cached.set;
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (doc?.schema !== 1 || !doc.icons || typeof doc.icons !== 'object') throw new Error('the drawn icon set is damaged');
  const icons = new Map();
  for (const [name, v] of Object.entries(doc.icons)) icons.set(name, checkIconNode(name, v?.node));
  const aliases = new Map(Object.entries(doc.aliases || {}).filter(([a, n]) => ICON_NAME.test(a) && icons.has(n)));
  const resolve = (name) => (typeof name !== 'string' ? null : icons.has(name) ? name : aliases.get(name) || null);
  const set = {
    names: [...icons.keys()].sort(),
    aliases: Object.fromEntries(aliases),
    resolve,
    node: (name) => { const n = resolve(name); return n ? icons.get(n) : null; },
    meta: { package: doc.package?.name, version: doc.package?.version, license: doc.package?.license, commit: doc.source?.commit || null, count: icons.size },
    // Only what the page needs to draw the named icons: { name: node } for the given names that exist.
    subset: (names) => Object.fromEntries([...new Set(names)].map((n) => [n, icons.get(resolve(n))]).filter(([, v]) => v)),
  };
  cached = { file, set };
  return set;
}

function distance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}

/** Up to k known icon names closest to an unknown one (shared words first, then edit distance). */
export function closeIconNames(name, set = iconSet(), k = 4) {
  const want = String(name || '').toLowerCase().slice(0, 60);
  const words = new Set(want.split(/[^a-z0-9]+/).filter(Boolean));
  return set.names.map((n) => {
    const shared = n.split('-').filter((w) => words.has(w)).length;
    return { n, score: (n.includes(want) || want.includes(n) ? -5 : 0) - shared * 3 + distance(want, n) / Math.max(want.length, n.length, 1) * 4 };
  }).sort((a, b) => a.score - b.score || a.n.localeCompare(b.n)).slice(0, k).map((x) => x.n);
}

/** The compact list for the prompt: every name, most used first, space separated. */
export function iconPromptList(file = ICON_FILE) {
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  const set = iconSet(file);
  return set.names.slice().sort((a, b) => (doc.icons[b].shell - doc.icons[a].shell) || (doc.icons[b].uses - doc.icons[a].uses) || a.localeCompare(b)).join(' ');
}
