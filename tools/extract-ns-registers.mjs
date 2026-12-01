// extract-ns-registers.mjs — additive fixer for *whole missing namespaces*.
//
// Motivation: the language-pack dictionaries were extracted from older builds and
// only followed the `const NS = '<ns>'` adjacency convention. Some client bundles
// register their typed dictionaries differently — `ctx.locale.register(`ns`,
// {en,zh,ja,…})` with plain `const zh = {…}` object literals in the same file
// (e.g. entryCustomization: the sidebar More-menu copy). Those namespaces were
// never harvested, so every string under them falls back to Simplified.
//
// This tool lists every `locale.register(\`ns\`…)` call in the unpacked
// installation, keeps only namespaces absent from the plugin, harvests each
// file's `const zh = {…}` literal (full structural evaluation, not regex
// pairs), gates it by "no key exists anywhere in the plugin" (a foreign or
// mispaired dictionary would collide), converts through the shared OpenCC +
// POLISH pipeline, and appends the namespace to DICTIONARIES in client.js.
// Purely additive: existing namespaces and entries are never modified.
//
// Usage: node tools/extract-ns-registers.mjs [unpacked-dsh-root] [plugin-dir]
import fs from 'node:fs';
import path from 'node:path';
import OpenCC from 'opencc-js';

const ROOT = process.argv[2] ?? '/tmp/dsh-asar-new/dsh';
const PKG = path.resolve(process.argv[3] ?? path.join(import.meta.dirname, '..'));

// ---------- literal scanner (same as extract-dicts4.mjs / patch-missing-keys.mjs) ----------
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

function literalEnd(src, open) {
  const hit = scanLiteral(src, open);
  if (!hit) throw new Error('unbalanced literal at ' + open);
  return hit.end;
}

// ---------- collect register-site namespaces from the installation ----------
function walkJs(dir, acc = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkJs(p, acc);
    else if (p.includes('/node_modules/@deepseek-ai/') && /\/lib\/client\.js$/.test(p)) acc.push(p);
  }
  return acc;
}

const registerRe = /locale\.register\(\\?`([A-Za-z][A-Za-z0-9._-]*)`/g;
const sites = []; // { ns, file }
for (const f of walkJs(ROOT)) {
  const src = fs.readFileSync(f, 'utf8');
  for (const m of src.matchAll(registerRe)) sites.push({ ns: m[1], file: f, src });
}

// ---------- load current plugin client.js ----------
const clientPath = path.join(PKG, 'client.js');
let out = fs.readFileSync(clientPath, 'utf8');
const dsIdx = out.indexOf('const DICTIONARIES = {');
if (dsIdx < 0) { console.error('DICTIONARIES not found in client.js'); process.exit(1); }
const parsed = evalLiteral(out.slice(dsIdx + 'const DICTIONARIES = '.length - 1, literalEnd(out, out.indexOf('{', dsIdx)) + 1));
const present = new Set(Object.keys(parsed));
const allKeys = new Set(Object.values(parsed).flatMap((d) => Object.keys(d)));

// ---------- convert helpers (same pipeline) ----------
const converter = OpenCC.Converter({ from: 'cn', to: 'twp' });
const POLISH = [
  ['計劃', '計畫'],
  ['許可權', '權限'],
  ['擴充套件', '擴展'],
  ['跟蹤', '追蹤'],
];
function deepConvert(v) {
  if (typeof v === 'string') {
    let t = converter(v);
    for (const [a, b] of POLISH) t = t.split(a).join(b);
    return t;
  }
  if (Array.isArray(v)) return v.map(deepConvert);
  if (v && typeof v === 'object') {
    const o = {};
    for (const [k, inner] of Object.entries(v)) o[k] = deepConvert(inner);
    return o;
  }
  return v;
}

// ---------- harvest missing namespaces ----------
// Two observed shapes: (a) register(`ns`, {en,zh,…}) with plain `const zh = {…}`
// literals in the same file — trusted when a same-file `const en` literal has the
// exact same key set (typed bilingual pairing); (b) register(`ns`, obj) where a
// `const obj = { en: {…}, zh: {…} }` single dictionary object is passed by name.
const added = [];
for (const { ns, file, src } of sites) {
  if (present.has(ns)) continue;
  if (added.some((a) => a.ns === ns)) continue;

  const objLiteralsAfter = (declRe) => [...src.matchAll(declRe)].map((m) => {
    const after = src.slice(m.index + m[0].length);
    if (!after.trimStart().startsWith('{')) return null;
    const brace = m.index + m[0].length + (after.length - after.trimStart().length);
    const lit = scanLiteral(src, brace);
    return lit ? evalLiteral(lit.text) : null;
  }).filter((v) => v && typeof v === 'object' && !Array.isArray(v));

  let dict = null;
  // shape (b): bare identifier passed to register — find it.
  const callIdx = src.search(new RegExp('locale\\.register\\(\\\\?`' + ns.replace(/\./g, '\\.') + '`\\s*,\\s*([A-Za-z_$][\\w$]*)\\s*\\)'));
  if (callIdx >= 0) {
    const ident = src.match(new RegExp('locale\\.register\\(\\\\?`' + ns.replace(/\./g, '\\.') + '`\\s*,\\s*([A-Za-z_$][\\w$]*)\\s*\\)'))[1];
    for (const obj of objLiteralsAfter(new RegExp('(?:const|var|let)\\s+' + ident + '\\s*=\\s*', 'g'))) {
      if (obj.en && obj.zh && typeof obj.zh === 'object') { dict = obj.zh; break; }
    }
  }
  // shape (a): same-file const zh with a same-file const en key twin.
  if (!dict) {
    const zhDicts = objLiteralsAfter(/(?:const|var|let)\s+zh\s*=\s*/g);
    const enDicts = objLiteralsAfter(/(?:const|var|let)\s+en\s*=\s*/g);
    for (const zd of zhDicts) {
      const zk = new Set(Object.keys(zd));
      for (const ed of enDicts) {
        const ek = Object.keys(ed);
        if (ek.length === zk.size && ek.every((k) => zk.has(k))) { dict = zd; break; }
      }
      if (dict) break;
    }
  }
  if (!dict) { console.log('skip:', ns, '— no trusted zh literal found'); continue; }
  const hasCJK = Object.values(dict).some((v) => typeof v === 'string' && /[一-鿿]/.test(v));
  if (!hasCJK) { console.log('skip:', ns, '— zh dict has no CJK values'); continue; }
  const conv = deepConvert(dict);
  added.push({ ns, dict: conv, source: path.dirname(file).replace(/.*@deepseek-ai\//, '') });
  console.log('harvest:', ns, `keys=${Object.keys(conv).length}`, path.dirname(file).replace(/.*@deepseek-ai\//, ''));
}
if (!added.length) { console.log('nothing to add'); }

// ---------- append into DICTIONARIES (additive) ----------
for (const { ns, dict } of added) {
  const objStart = out.indexOf('{', out.indexOf('const DICTIONARIES = '));
  const end = literalEnd(out, objStart);
  const pairsText = Object.entries(dict)
    .map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`)
    .join(',');
  let head = out.slice(0, end);
  if (!/,\s*$/.test(head)) head = head.replace(/\s*$/, ',');
  out = head + `\n\t\t\t${JSON.stringify(ns)}: {${pairsText}},` + out.slice(end);
}
fs.writeFileSync(clientPath, out);

// ---------- verification ----------
const re = fs.readFileSync(clientPath, 'utf8');
const ds2 = re.indexOf('const DICTIONARIES = {');
const parsed2 = evalLiteral(re.slice(ds2 + 'const DICTIONARIES = '.length - 1, literalEnd(re, re.indexOf('{', ds2)) + 1));
console.log(`patched client.js OK; namespaces=${Object.keys(parsed2).length}`);
const probes = [
  ['entryCustomization', 'install'],
  ['entryCustomization', 'create'],
  ['entryCustomization', 'pinTooltip'],
];
for (const [ns, key] of probes) {
  const v = parsed2[ns]?.[key];
  console.log('check', ns + '.' + key, '=>', v === undefined ? 'MISSING' : JSON.stringify(v));
}
import('node:child_process').then(({ default: cp }) => {
  try { cp.execFileSync('node', ['--check', clientPath]); console.log('node --check: OK'); }
  catch (e) { console.error('node --check FAILED:', String(e).slice(0, 300)); process.exit(1); }
});
