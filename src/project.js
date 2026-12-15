'use strict';
// Cambios en ficheros del proyecto que hacen `hello-env init` y `eject`.
// Todo es texto -> texto: no se reformatea nada que no haga falta tocar.

// --- Ficheros .env del proyecto ---------------------------------------------

const ENV_NAME = /^\.env(?:\.([A-Za-z0-9_.-]+))?$/;
// Plantillas que se suben a git: no son secretos.
const TEMPLATE = /(?:^|\.)(?:example|sample|template|defaults|dist|schema)$/;

// "" para .env, "local" para .env.local, "production.local" para .env.production.local
function suffixOf(name) {
  const base = name.endsWith('.enc') ? name.slice(0, -4) : name;
  const m = ENV_NAME.exec(base);
  return m ? (m[1] || '') : null;
}

function rank(name) {
  const s = suffixOf(name);
  if (s === '') return '0';
  if (s === 'local') return '1';
  return `2${s}`;
}

const byRank = (a, b) => (rank(a) < rank(b) ? -1 : rank(a) > rank(b) ? 1 : 0);

// .env en claro con secretos: .env, .env.local, .env.prod… (no plantillas ni .enc).
function findEnvFiles(names) {
  return names.filter((n) => {
    if (n.endsWith('.enc') || n.endsWith('.tmp')) return false;
    const s = suffixOf(n);
    return s !== null && !TEMPLATE.test(s);
  }).sort(byRank);
}

function findEncFiles(names) {
  return names.filter((n) => n.endsWith('.enc') && suffixOf(n) !== null && !TEMPLATE.test(suffixOf(n))).sort(byRank);
}

// Respuesta a "¿cuáles cifro?": números o nombres separados por comas o espacios.
// Vacío = todos, "n" o "0" = ninguno. null si algo no se entiende.
function parseSelection(answer, files) {
  const a = String(answer).trim();
  if (a === '' || /^(?:s|si|sí|y|yes|todos|all)$/i.test(a)) return files;
  if (/^(?:n|no|0|ninguno)$/i.test(a)) return [];
  const chosen = new Set();
  for (const t of a.split(/[\s,]+/).filter(Boolean)) {
    const f = /^\d+$/.test(t) ? files[Number(t) - 1] : files.find((x) => x === t);
    if (!f) return null;
    chosen.add(f);
  }
  return files.filter((f) => chosen.has(f));
}

// --- Qué ficheros carga cada script (convención de Next y Vite) ----------------

const MODES = {
  development: ['', 'local', 'development', 'dev', 'development.local', 'dev.local'],
  production: ['', 'local', 'production', 'prod', 'production.local', 'prod.local'],
  test: ['', 'test', 'test.local'],
};

const SCRIPT_MODE = {
  dev: 'development',
  start: 'production',
  build: 'production',
  serve: 'production',
  preview: 'production',
  test: 'test',
};

// Ficheros .enc que debe cargar un script, en orden: cada uno pisa a los anteriores.
function filesForScript(scriptName, encFiles) {
  const mode = SCRIPT_MODE[scriptName];
  if (!mode) return [];
  const bySuffix = new Map(encFiles.map((f) => [suffixOf(f), f]));
  return MODES[mode].filter((s) => bySuffix.has(s)).map((s) => bySuffix.get(s));
}

// --- .gitignore ------------------------------------------------------------

// Añade al .gitignore las líneas que falten. No interpreta patrones complejos:
// solo mira si la línea exacta ya está.
function ensureGitignore(text, lines = ['.env', '.env.enc']) {
  const current = new Set(String(text || '').split(/\r?\n/).map((l) => l.trim()));
  const missing = [...new Set(lines)].filter((l) => !current.has(l));
  if (missing.length === 0) return { text, added: [] };
  const base = text || '';
  const eol = base.includes('\r\n') ? '\r\n' : '\n';
  const sep = base === '' || base.endsWith('\n') ? '' : eol;
  const block = [`# hello-env: secretos en claro y cifrados con la clave de este equipo`, ...missing].join(eol);
  return { text: `${base}${sep}${base === '' ? '' : eol}${block}${eol}`, added: missing };
}

// --- Scripts de package.json -------------------------------------------------

// Scripts que necesitan variables, con los ficheros que deben cargar:
// los que aún no pasan por hello-env, y los que ya pasan pero les falta algún
// fichero nuevo de su modo (se añade; nunca se quita uno puesto a mano).
function wrappableScripts(pkg, encFiles = ['.env.enc']) {
  const scripts = (pkg && pkg.scripts) || {};
  const out = [];
  for (const name of Object.keys(SCRIPT_MODE)) {
    const value = scripts[name];
    if (typeof value !== 'string') continue;
    const wanted = filesForScript(name, encFiles);
    if (wanted.length === 0) continue;
    if (!/\bhello-env\b/.test(value)) { out.push({ name, files: wanted }); continue; }
    const w = parseWrapped(value);
    if (!w) continue; // usa hello-env de otra forma: no se toca
    const missing = wanted.filter((f) => !w.files.includes(f));
    if (missing.length === 0) continue;
    const files = [...wanted, ...w.files.filter((f) => !wanted.includes(f))];
    out.push({ name, files, cmd: w.cmd, override: w.override });
  }
  return out;
}

function wrapCommand(cmd, files = ['.env.enc'], { override = false } = {}) {
  const list = [].concat(files);
  const f = list.length === 1 && list[0] === '.env.enc' ? '' : list.map((x) => ` -f ${x}`).join('');
  return `hello-env run${f}${override ? ' --override' : ''} -- ${cmd}`;
}

// El valor que tendrá un script tras wrapScriptsInText.
function wrappedValue(pkg, { name, files, cmd, override }) {
  return wrapCommand(cmd || pkg.scripts[name], files, { override });
}

// Recibe entradas de wrappableScripts y cambia solo el valor de esos scripts.
function wrapScriptsInText(pkgText, entries) {
  const pkg = JSON.parse(pkgText);
  const changes = entries.map((e) => ({ name: e.name, from: pkg.scripts[e.name], to: wrappedValue(pkg, e) }));
  return applyScriptChanges(pkgText, changes);
}

// Reconoce "hello-env run [-f F]... [--override] -- CMD".
const WRAPPED = /^\s*(?:npx\s+)?hello-env\s+run((?:\s+(?:(?:-f|--file)\s+\S+|--override))*)\s+--\s+([\s\S]+)$/;

function parseWrapped(value) {
  const m = WRAPPED.exec(String(value));
  if (!m) return null;
  const files = [...m[1].matchAll(/(?:-f|--file)\s+(\S+)/g)].map((x) => x[1]);
  return { files: files.length ? files : ['.env.enc'], override: /--override/.test(m[1]), cmd: m[2] };
}

// Quita `removed` de los scripts; si a un script no le queda ninguno, vuelve al comando original.
function unwrapScriptsInText(pkgText, removedFiles = ['.env.enc'], samePath = (a, b) => a === b) {
  const removed = [].concat(removedFiles);
  const pkg = JSON.parse(pkgText);
  const changes = [];
  for (const [name, value] of Object.entries(pkg.scripts || {})) {
    const w = typeof value === 'string' ? parseWrapped(value) : null;
    if (!w) continue;
    const left = w.files.filter((f) => !removed.some((r) => samePath(r, f)));
    if (left.length === w.files.length) continue;
    changes.push({ name, from: value, to: left.length ? wrapCommand(w.cmd, left, { override: w.override }) : w.cmd });
  }
  return { text: applyScriptChanges(pkgText, changes), changed: changes };
}

function applyScriptChanges(pkgText, changes) {
  let text = pkgText;
  for (const { name, from, to } of changes) {
    const re = new RegExp(`("${escapeRe(name)}"\\s*:\\s*)${escapeRe(JSON.stringify(from))}`);
    if (!re.test(text)) throw new Error(`No encontré el script "${name}" en package.json`);
    text = text.replace(re, (_, head) => head + JSON.stringify(to));
  }
  const check = JSON.parse(text);
  for (const { name, to } of changes) {
    if (check.scripts[name] !== to) throw new Error(`El cambio del script "${name}" no salió como se esperaba`);
  }
  return text;
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

module.exports = {
  findEnvFiles,
  findEncFiles,
  parseSelection,
  filesForScript,
  ensureGitignore,
  wrappableScripts,
  wrapCommand,
  wrapScriptsInText,
  wrappedValue,
  parseWrapped,
  unwrapScriptsInText,
};
