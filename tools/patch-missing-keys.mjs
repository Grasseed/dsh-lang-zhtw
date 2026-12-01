// patch-missing-keys.mjs — additive drift fixer for the dsh-lang-zhtw plugin.
//
// Motivation: the plugin dictionary was extracted from an older DSH build; newer
// builds register additional keys (e.g. settings.foldedReplies.*), which fall
// back to Simplified per the language-pack design. A full re-extract via
// tools/extract-dicts4.mjs mis-resolves many register sites in readable lib
// bundles, so this tool instead follows the *source convention* those bundles
// preserve. Two shapes are seen:
//   A) `export const NS = '<ns>'` immediately before `export const zh = {…}`.
//   B) a single `const NS = \`<ns>\`` and a single `const zh = {…}` anywhere in
//      the file, applied via `locale.register(NS, {zh,en,…})`.
// With one declaration of each the pairing is unambiguous, so A's adjacency
// distance is not required (B is harvested regardless of distance); a file with
// more than one NS or zh still needs the proximity, since distance is what makes
// the pairing safe. Each harvested dictionary is then gated through two trust
// checks:
//   (a) most of its keys already live under that namespace in the plugin, or
//   (b) none of its keys live anywhere in the plugin (brand-new module).
// Dictionaries failing both checks are mispairing artifacts and are dropped.
// Surviving missing keys are converted through the same OpenCC (cn -> twp) +
// POLISH pipeline used by build-plugin.mjs. Purely additive: no existing entry
// changes.
//
// Usage: node tools/patch-missing-keys.mjs <unpacked-dsh-root> [plugin-dir]
import fs from 'node:fs';
import path from 'node:path';
import OpenCC from 'opencc-js';

const ROOT = process.argv[2] ?? '/tmp/dsh-asar-x/dsh';
const PKG = path.resolve(process.argv[3] ?? path.join(import.meta.dirname, '..'));
const MAX_DIST = 800; // chars between `const NS = '<x>'` and `const zh = {`

// ---------- literal scanner (same as extract-dicts4.mjs) ----------
function scanLiteral(src, i) {
  const open = src[i];
  if (open !== '{' && open !== '[') return null;
  const close = open === '{' ? '}' : ']';
  let depth = 0, quote = null, esc = false;
  for (let j = i; j < src.length; j++) {
    const c = src[j];
    if (quote) {
      if (esc) { esc = false; continue; }
      if (c === '\\') { esc = true; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
    if (c === '/' && src[j + 1] === '/') { j = src.indexOf('\n', j); if (j < 0) break; continue; }
    if (c === '/' && src[j + 1] === '*') { j = src.indexOf('*/', j); if (j < 0) break; j++; continue; }
    if (c === open) depth++;
    else if (c === close) { depth--; if (!depth) return { text: src.slice(i, j + 1), end: j }; }
  }
  return null;
}

function evalLiteral(text) {
  try { return new Function('return (' + text + ');')(); } catch { return null; }
}

function decodeJs(raw) {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c !== '\\') { out += c; continue; }
    const n = raw[++i];
    switch (n) {
      case 'n': out += '\n'; break;
      case 'r': out += '\r'; break;
      case 't': out += '\t'; break;
      case '0': out += '\0'; break;
      case '\\': out += '\\'; break;
      case '`': out += '`'; break;
      case '"': out += '"'; break;
      case "'": out += "'"; break;
      case '\n': break; // line-continuation inside string
      default: out += '\\' + n;
    }
  }
  return out;
}

function pairsFromText(text) {
  // Match `key:` followed by a string in any of the three JS quote styles.
  // Used when evalLiteral fails (dictionary references identifiers such as
  // shared EXAMPLE constants). Trust-gates elsewhere prevent cross-namespace
  // pollution; values with `${...}` interpolation are skipped.
  const KEY = /(?:"((?:[^"\\]|\\[\s\S])*)"|'((?:[^'\\]|\\[\s\S])*)'|([A-Za-z_$][\w$]*))/.source;
  const VAL = /(?:"((?:[^"\\]|\\[\s\S])*)"|'((?:[^'\\]|\\[\s\S])*)'|`((?:[^`\\]|\\[\s\S])*)`)/.source;
  const re = new RegExp(KEY + String.raw`\s*:\s*` + VAL, 'g');
  const out = {};
  for (const m of text.matchAll(re)) {
    const key = m[1] ?? m[2] ?? m[3];
    const rawVal = m[4] ?? m[5] ?? m[6];
    if (rawVal == null) continue;
    const val = decodeJs(rawVal);
    if (!key || val.includes('${')) continue;
    if (!/[一-鿿]/.test(val)) continue;
    out[key] = val;
  }
  return Object.keys(out).length ? out : null;
}

// ---------- harvest via adjacent NS/zh pairs ----------
// Convention A (older readable bundles): `const NS = '<ns>'` physically close to
// `const zh = {…}`.
// Convention B (newer compact bundles): a single `const NS = `ns`` plus a single
// `const zh={…}` anywhere in the file, registered via register(NS, {zh,en,…}).
// A file with exactly one of each needs no proximity; multiple declarations still
// require the adjacency distance, otherwise pairing is ambiguous and unsafe.
function walk(dir, acc = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' && dir !== ROOT) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, acc);
    else if (p.includes('/node_modules/@deepseek-ai/') && p.includes('/lib/') && /\.js$/.test(p)) acc.push(p);
  }
  return acc;
}

const harvested = []; // { ns, dict, dist, relaxed, file }
for (const f of walk(ROOT)) {
  const src = fs.readFileSync(f, 'utf8');
  if (!src.includes('const NS') || !src.includes('const zh')) continue;
  const nsDecls = [...src.matchAll(/(?:export\s+)?const\s+NS\s*=\s*(['"`])([a-z][A-Za-z0-9._-]*)\1/g)]
    .map((m) => ({ at: m.index, end: m.index + m[0].length, ns: m[2] }));
  if (!nsDecls.length) continue;
  const zhDecls = [...src.matchAll(/(?:export\s+)?const\s+zh\s*=\s*/g)];
  const relaxed = nsDecls.length === 1 && zhDecls.length === 1;
  for (const m of zhDecls) {
    let at = m.index + m[0].length;
    while (/\s/.test(src[at] ?? 'x')) at++;
    while (src.startsWith('/*', at)) {
      const end = src.indexOf('*/', at + 2);
      if (end < 0) break;
      at = end + 2;
      while (/\s/.test(src[at])) at++;
    }
    if (src[at] !== '{') continue;
    let ns;
    let dist;
    if (relaxed) {
      // Exactly one NS and one zh in the file: unambiguous, so declaration order
      // does not matter (compact bundles often define the dictionaries before the
      // namespace constant). The trust-gates below still decide acceptance.
      ns = nsDecls[0].ns;
      dist = 0;
    } else {
      const decl = nsDecls.filter((d) => d.end <= m.index).pop();
      if (!decl) continue;
      dist = m.index - decl.end;
      if (dist > MAX_DIST) continue;
      ns = decl.ns;
    }
    const lit = scanLiteral(src, at);
    if (!lit) continue;
    let val = evalLiteral(lit.text) ?? pairsFromText(lit.text);
    if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
    harvested.push({ ns, dict: val, dist, relaxed, file: f });
  }
}
console.log(`harvest: zh-dict-pairs=${harvested.length}`);

// must-see: the drift that prompted this tool
const must = ['settings.foldedReplies.title', 'settings.foldedReplies.description', 'settings.foldedReplies.all', 'settings.foldedReplies.final'];

// ---------- load plugin dictionaries ----------
const clientPath = path.join(PKG, 'client.js');
const clientSrc = fs.readFileSync(clientPath, 'utf8');
const dStart = clientSrc.indexOf('const DICTIONARIES = {');
if (dStart < 0) { console.error('DICTIONARIES not found in client.js'); process.exit(1); }
const plugin = eval('(' + scanLiteral(clientSrc, clientSrc.indexOf('{', dStart)).text + ')');
const pluginKeyLoc = new Map(); // key -> Set(ns)
for (const [ns, d] of Object.entries(plugin)) for (const k of Object.keys(d)) (pluginKeyLoc.get(k) ?? pluginKeyLoc.set(k, new Set()).get(k)).add(ns);
let pluginKeys = 0; for (const d of Object.values(plugin)) pluginKeys += Object.keys(d).length;
console.log(`plugin: namespaces=${Object.keys(plugin).length} keys=${pluginKeys}`);

// ---------- trust-gate each harvested dictionary ----------
const accepted = new Map(); // ns -> { key -> zh value }  (only from trusted dicts)
for (const h of harvested) {
  const sameNs = plugin[h.ns] ?? {};
  const pluginCovered = Object.keys(h.dict).filter((k) => pluginKeyLoc.has(k));
  const sameNsCovered = Object.keys(h.dict).filter((k) => k in sameNs);
  const foreignLocs = new Set(pluginCovered.flatMap((k) => [...pluginKeyLoc.get(k)]).filter((ns) => ns !== h.ns));
  const isNewModule = pluginCovered.length === 0;
  const trusted = sameNsCovered.length >= 5 || (isNewModule && (h.dist <= 400 || h.relaxed));
  const verdict = trusted ? 'accept' : 'reject';
  const mustHere = must.filter((k) => k in h.dict);
  console.log(`[${verdict}] ns=${h.ns} keys=${Object.keys(h.dict).length} sameNsCovered=${sameNsCovered.length} foreignNs=[${[...foreignLocs].join(',')}] dist=${h.dist}${mustHere.length ? ' *DRIFT* ' + mustHere.join(',') : ''}  ${path.relative(ROOT, h.file)}`);
  if (!trusted) continue;
  const target = (accepted.get(h.ns) ?? accepted.set(h.ns, new Map()).get(h.ns));
  for (const [k, v] of Object.entries(h.dict)) {
    if (typeof v === 'string' || typeof v === 'object') target.set(k, v);
  }
}

// ---------- diff and convert ----------
const converter = OpenCC.Converter({ from: 'cn', to: 'twp' });
const POLISH = [
  ['計劃', '計畫'],
  ['許可權', '權限'],
  ['擴充套件', '擴展'],
];
function convert(v) {
  if (typeof v === 'string') {
    let t = converter(v);
    for (const [a, b] of POLISH) t = t.split(a).join(b);
    return t;
  }
  if (Array.isArray(v)) return v.map(convert);
  if (v && typeof v === 'object') {
    const o = {};
    for (const [k, inner] of Object.entries(v)) o[k] = convert(inner);
    return o;
  }
  return v;
}

const additions = {};
let added = 0;
for (const [ns, dict] of accepted) {
  const have = plugin[ns] ?? {};
  for (const [k, v] of dict) {
    if (typeof k !== 'string' || k in have) continue;
    (additions[ns] ??= {})[k] = v;
    added++;
  }
}
console.log(`missing keys: ${added} across ${Object.keys(additions).length} namespaces`);
for (const [ns, dict] of Object.entries(additions)) {
  console.log('  ns', ns, `(${Object.keys(dict).length}):`, Object.keys(dict).slice(0, 25).join(', ') + (Object.keys(dict).length > 25 ? ' …' : ''));
}
if (added === 0) { console.log('nothing to patch'); process.exit(0); }

// ---------- emit patched client.js ----------
function literalEnd(src, i) {
  let depth = 0, quote = null, esc = false;
  for (let j = i; j < src.length; j++) {
    const c = src[j];
    if (quote) {
      if (esc) { esc = false; continue; }
      if (c === '\\') { esc = true; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (!depth) return j; }
  }
  return -1;
}

let out = clientSrc;
for (const [ns, dict] of Object.entries(additions)) {
  const conv = {};
  for (const [k, v] of Object.entries(dict)) conv[k] = convert(v);
  const pairsText = Object.entries(conv).map(([k, v]) => `${JSON.stringify(k)}:${JSON.stringify(v)}`).join(',');
  const blockRe = new RegExp(`\\t\\t\\t${JSON.stringify(ns)}: \\{`);
  const mm = out.match(blockRe);
  if (mm) {
    const objStart = out.indexOf('{', mm.index);
    const end = literalEnd(out, objStart);
    out = out.slice(0, end) + (out[end - 1] === '\n' ? ',\n' : ',') + pairsText + out.slice(end);
  } else {
    const ds = out.indexOf('const DICTIONARIES = {');
    const objStart = out.indexOf('{', ds);
    const end = literalEnd(out, objStart);
    out = out.slice(0, end) + `\n\t\t\t${JSON.stringify(ns)}: {${pairsText}},` + out.slice(end);
  }
}
fs.writeFileSync(clientPath, out);

const reSrc = fs.readFileSync(clientPath, 'utf8');
const parsed = eval('(' + scanLiteral(reSrc, reSrc.indexOf('{', reSrc.indexOf('const DICTIONARIES = {'))).text + ')');
console.log(`patched client.js OK; namespaces=${Object.keys(parsed).length}`);
for (const k of must) {
  const owner = Object.entries(parsed).find(([, d]) => k in d);
  console.log('check', k, '=>', owner ? `ns=${owner[0]} value=${JSON.stringify(owner[1][k])}` : 'MISSING');
}
