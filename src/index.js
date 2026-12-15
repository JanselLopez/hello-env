'use strict';
const fs = require('node:fs');
const path = require('node:path');
const envfile = require('./envfile');
const { parse, setVar, unsetVar } = require('./parse');
const { helloProvider, HelloError } = require('./hello');

const DEFAULT_KEY = 'hello-env';
const DEFAULT_FILE = '.env.enc';

const MAX_WHO = 80;

// Qué está pidiendo los secretos, para enseñarlo en el diálogo de Windows Hello.
// Por defecto, el script de Node que nos cargó (uso como librería).
function defaultWho() {
  const script = process.argv[1] ? path.relative(process.cwd(), process.argv[1]) || process.argv[1] : '';
  return ['node', script, ...process.argv.slice(2)].filter(Boolean).join(' ');
}

function message(files, who = defaultWho()) {
  const list = [].concat(files);
  const w = String(who).replace(/\s+/g, ' ').trim();
  const shown = w.length > MAX_WHO ? `${w.slice(0, MAX_WHO - 1)}…` : w;
  const names = list.map((f) => path.basename(f)).join(', ');
  return `hello-env: "${shown}" quiere descifrar ${names}\nCarpeta: ${path.resolve(path.dirname(list[0]))}`;
}

function readDoc(file) {
  return envfile.deserialize(fs.readFileSync(file, 'utf8'));
}

// Escribe en un temporal del mismo directorio y renombra: nunca queda un fichero a medias.
function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// Abre varios ficheros. Los que comparten clave de datos (mismo grupo) se abren
// con un solo gesto de Windows Hello. Con `recovery` (la frase) no se usa Hello.
function openFiles(files, { provider = helloProvider, recovery, who } = {}) {
  const docs = files.map(readDoc);
  const keys = new Map();
  return docs.map((doc, i) => {
    let dataKey = keys.get(doc.wrapped);
    let plaintext;
    if (dataKey) {
      plaintext = envfile.decryptWith(doc, dataKey);
    } else {
      const sameGroup = files.filter((_, j) => docs[j].wrapped === doc.wrapped);
      const opened = recovery != null
        ? envfile.openWithRecovery(doc, recovery)
        : envfile.open(doc, { provider, message: message(sameGroup, who) });
      dataKey = opened.dataKey;
      plaintext = opened.plaintext;
      keys.set(doc.wrapped, dataKey);
    }
    return { file: files[i], doc, dataKey, text: plaintext.toString('utf8') };
  });
}

function decryptFiles(files, opts) {
  return openFiles(files, opts).map((o) => o.text);
}

function decryptFile(file = DEFAULT_FILE, opts) {
  return decryptFiles([file], opts)[0];
}

function hasRecovery(file = DEFAULT_FILE) {
  return Boolean(readDoc(file).recovery);
}

// Uso como dotenv: require('hello-env').config()
// `path` puede ser una lista: cada fichero pisa las variables de los anteriores.
function config({ path: files = DEFAULT_FILE, override = false, provider = helloProvider, env = process.env, who } = {}) {
  const parsed = {};
  for (const text of decryptFiles([].concat(files), { provider, who })) Object.assign(parsed, parse(text));
  for (const [k, v] of Object.entries(parsed)) {
    if (override || !Object.prototype.hasOwnProperty.call(env, k)) env[k] = v;
  }
  return { parsed };
}

function encryptText(plaintext, { key = DEFAULT_KEY, recovery, provider = helloProvider, scryptParams } = {}) {
  return envfile.serialize(envfile.seal(plaintext, { provider, key, recovery, scryptParams }).doc);
}

function encryptFile(input, output, opts = {}) {
  encryptFiles([{ input, output }], opts);
}

// Cifra varios ficheros en un mismo grupo (una clave de datos, una frase).
// Con `joinWith` (un .enc existente) se añaden a su grupo: pide Hello para abrirlo.
// Con `texts` se cifra ese contenido en vez de leer `input`.
function encryptFiles(pairs, { key = DEFAULT_KEY, recovery, provider = helloProvider, scryptParams, joinWith, who } = {}) {
  let group;
  if (joinWith) {
    const [{ doc, dataKey }] = openFiles([joinWith], { provider, who });
    group = envfile.groupOf(doc, dataKey);
  } else {
    group = envfile.newGroup({ provider, key, recovery, scryptParams });
  }
  for (const { input, output, text } of pairs) {
    const plaintext = text != null ? text : fs.readFileSync(input, 'utf8');
    writeAtomic(output, envfile.serialize(envfile.sealIn(group, plaintext)));
  }
  return { joined: Boolean(joinWith), recovery: Boolean(group.header.recovery) };
}

// Descifra una vez (un gesto de Hello), aplica el cambio y vuelve a cifrar.
function updateFile(file, change, { provider = helloProvider, who } = {}) {
  const [{ doc, dataKey, text }] = openFiles([file], { provider, who });
  const next = change(text);
  if (next == null) return false;
  writeAtomic(file, envfile.serialize(envfile.reseal(doc, dataKey, next)));
  return true;
}

// Como updateFile, pero `change` puede tardar (abre un editor). Un solo gesto:
// la clave de datos se queda en memoria hasta volver a cifrar.
async function editFile(file, change, { provider = helloProvider, who } = {}) {
  const before = fs.readFileSync(file, 'utf8');
  const [{ doc, dataKey, text }] = openFiles([file], { provider, who });
  const next = await change(text);
  if (next == null || next === text) return false;
  if (fs.readFileSync(file, 'utf8') !== before) {
    throw new Error(`${file} cambió mientras lo editabas; no lo piso. Vuelve a editarlo`);
  }
  writeAtomic(file, envfile.serialize(envfile.reseal(doc, dataKey, next)));
  return true;
}

function setVarInFile(file, name, value, opts) {
  return updateFile(file, (text) => setVar(text, name, value), opts);
}

function unsetVarInFile(file, name, opts) {
  let removed = false;
  updateFile(file, (text) => {
    const r = unsetVar(text, name);
    removed = r.removed;
    return r.removed ? r.text : null;
  }, opts);
  return removed;
}

// Vuelve a atar a Hello los ficheros con la frase. Los de un mismo grupo
// comparten envoltorio nuevo, así que siguen abriéndose con un solo gesto.
function recoverFiles(files, passphrase, { key, provider = helloProvider } = {}) {
  const groups = new Map();
  const out = files.map((file) => {
    const doc = readDoc(file);
    const g = groups.get(doc.wrapped);
    const r = envfile.recover(doc, { passphrase, provider, key, dataKey: g && g.dataKey, wrapped: g && g.wrapped });
    if (!g) groups.set(doc.wrapped, { dataKey: r.dataKey, wrapped: r.doc.wrapped });
    return { file, doc: r.doc };
  });
  for (const { file, doc } of out) writeAtomic(file, envfile.serialize(doc));
}

function recoverFile(file, passphrase, opts) {
  recoverFiles([file], passphrase, opts);
}

module.exports = {
  DEFAULT_KEY,
  DEFAULT_FILE,
  config,
  parse,
  decryptFile,
  decryptFiles,
  hasRecovery,
  encryptText,
  encryptFile,
  encryptFiles,
  editFile,
  setVarInFile,
  unsetVarInFile,
  recoverFile,
  recoverFiles,
  helloProvider,
  HelloError,
  message,
};
