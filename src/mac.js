'use strict';
// Proveedor de macOS: clave P-256 en el Secure Enclave, atada a Touch ID
// (o a la contraseña del Mac si no hay Touch ID). Cada descifrado la pide.
//
// Envolver la clave de datos no necesita el chip: es ECIES con la clave pública
// (ECDH con una clave efímera + HKDF-SHA256 + AES-256-GCM). Desenvolver hace el
// ECDH dentro del Secure Enclave, y eso es lo que pide Touch ID.
//
// Blob envuelto: "HESE1" | huella de la clave (8) | pública efímera (65) | iv (12) | tag (16) | cifrado
// La clave vive en ~/.hello-env/keys/NOMBRE.json: la pública y el blob del
// Secure Enclave (inservible fuera de este Mac).
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { HelloError } = require('./hello-error');

const SOURCE = path.join(__dirname, 'mac', 'hello-env-se.swift');
const KEY_NAME = /^[A-Za-z0-9_.-]{1,64}$/;
const MAGIC = Buffer.from('HESE1');
const INFO = Buffer.from('hello-env/se/1');
const FP_LEN = 8;
const PUB_LEN = 65;

const MESSAGES = {
  CANCELLED: 'Cancelado en Touch ID',
  NOT_ENROLLED: 'Este Mac no tiene contraseña ni Touch ID configurados',
  NOT_SUPPORTED: 'Este Mac no tiene Secure Enclave (hace falta Apple Silicon o un Mac Intel con chip T2)',
};
const NO_TOOLS = 'Faltan las herramientas de línea de comandos de Xcode. Instálalas con: xcode-select --install';
const OTHER_DEVICE = 'Este .enc se cifró en otro equipo o con otra clave. Ábrelo con la frase de recuperación: hello-env recover';

const isMacBlob = (blob) => Buffer.isBuffer(blob) && blob.length > MAGIC.length && blob.subarray(0, MAGIC.length).equals(MAGIC);

function parseMacError(stderr) {
  const m = /ERR=([A-Z_]+)\s*([\s\S]*)/.exec(stderr || '');
  if (!m) return new HelloError((stderr || 'Fallo desconocido en el Secure Enclave').trim(), 'UNKNOWN');
  const code = m[1];
  if (code === 'WRONG_DEVICE') return new HelloError(OTHER_DEVICE, code);
  return new HelloError(MESSAGES[code] || m[2].trim() || code, code);
}

// --- El programa en Swift: se compila una vez por versión del fuente. ---

const cacheDir = () => path.join(os.homedir(), 'Library', 'Caches', 'hello-env');

function binaryPath() {
  const hash = crypto.createHash('sha256').update(fs.readFileSync(SOURCE)).digest('hex').slice(0, 16);
  return path.join(cacheDir(), `hello-env-se-${hash}`);
}

// xcode-select -p no abre el instalador (xcrun sí lo haría si faltan las herramientas).
const toolsInstalled = () => spawnSync('/usr/bin/xcode-select', ['-p'], { stdio: 'ignore' }).status === 0;

function ensureBinary() {
  const bin = binaryPath();
  if (fs.existsSync(bin)) return bin;
  if (!toolsInstalled()) throw new HelloError(NO_TOOLS, 'NO_TOOLS');
  fs.mkdirSync(cacheDir(), { recursive: true, mode: 0o700 });
  const tmp = `${bin}.${process.pid}.tmp`;
  const r = spawnSync('/usr/bin/xcrun', ['swiftc', '-O', '-o', tmp, SOURCE], { encoding: 'utf8' });
  if (r.error) throw r.error;
  if (r.status !== 0) {
    try { fs.unlinkSync(tmp); } catch { /* no llegó a crearse */ }
    throw new HelloError(`No se pudo compilar el ayudante de macOS:\n${(r.stderr || '').trim()}`, 'BUILD_FAILED');
  }
  fs.chmodSync(tmp, 0o700);
  fs.renameSync(tmp, bin);
  return bin;
}

const swiftHelper = {
  ready: () => fs.existsSync(binaryPath()) || toolsInstalled(),
  install: () => { spawn('/usr/bin/xcode-select', ['--install'], { detached: true, stdio: 'ignore' }).unref(); },
  run(op, args = [], input = '') {
    const r = spawnSync(ensureBinary(), [op, ...args], { input, encoding: 'utf8', maxBuffer: 1 << 20 });
    if (r.error) throw r.error;
    if (r.status !== 0) throw parseMacError(r.stderr);
    return r.stdout.trim();
  },
};

// Quién lanzó esto, para el diálogo de Touch ID: "zsh > npm > node".
function ancestry() {
  try {
    const r = spawnSync('/bin/ps', ['-A', '-o', 'pid=,ppid=,comm='], { encoding: 'utf8' });
    const byPid = new Map();
    for (const line of (r.stdout || '').split('\n')) {
      const m = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
      if (m) byPid.set(Number(m[1]), { ppid: Number(m[2]), name: path.basename(m[3].trim()).replace(/^-/, '') });
    }
    const names = [];
    let pid = process.pid;
    for (let i = 0; i < 10 && byPid.has(pid) && pid > 1; i++) {
      const p = byPid.get(pid);
      if (['launchd', 'login', 'loginwindow', 'sshd'].includes(p.name)) break;
      if (names[names.length - 1] !== p.name) names.push(p.name);
      pid = p.ppid;
    }
    return names.reverse().join(' > ');
  } catch { return ''; }
}

const fingerprint = (pub) => crypto.createHash('sha256').update(pub).digest().subarray(0, FP_LEN);
const deriveKek = (secret, ephPub, pub) =>
  Buffer.from(crypto.hkdfSync('sha256', secret, Buffer.concat([ephPub, pub]), INFO, 32));

function createMacProvider({ keysDir = path.join(os.homedir(), '.hello-env', 'keys'), helper = swiftHelper, who = ancestry } = {}) {
  const keyFile = (key) => {
    if (!KEY_NAME.test(key)) throw new HelloError(`Nombre de clave no válido: ${key}`, 'BAD_KEY_NAME');
    return path.join(keysDir, `${key}.json`);
  };
  const load = (key) => {
    let text;
    try { text = fs.readFileSync(keyFile(key), 'utf8'); } catch (e) {
      if (e.code === 'ENOENT') throw new HelloError(`No existe la clave '${key}' en este Mac. Ejecuta primero: hello-env init`, 'NO_KEY');
      throw e;
    }
    const k = JSON.parse(text);
    return { pub: Buffer.from(k.pub, 'base64'), se: k.se };
  };

  const provider = {
    name: 'macos-secure-enclave',
    label: 'Touch ID',
    setupHint: 'Instala las herramientas de línea de comandos de Xcode (se abre el instalador; tarda unos minutos).',
    // false = faltan las herramientas para compilar el ayudante (se pueden instalar);
    // sin Secure Enclave no hay nada que esperar: error.
    supported() {
      if (!helper.ready()) return false;
      if (helper.run('supported') !== 'yes') throw new HelloError(MESSAGES.NOT_SUPPORTED, 'NOT_SUPPORTED');
      return true;
    },
    assertSupported() {
      if (!provider.supported()) throw new HelloError(NO_TOOLS, 'NOT_SET_UP');
    },
    openSetup: () => helper.install(),
    exists: (key) => fs.existsSync(keyFile(key)),
    create(key, message) {
      const file = keyFile(key);
      if (fs.existsSync(file)) throw new HelloError(`La clave '${key}' ya existe`, 'KEY_EXISTS');
      const made = JSON.parse(helper.run('create', ['--reason', message || `hello-env: crear la clave '${key}'`]));
      fs.mkdirSync(keysDir, { recursive: true, mode: 0o700 });
      const doc = { format: 'hello-env-key/1', alg: 'secure-enclave-p256', pub: made.pub, se: made.se };
      fs.writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    },
    remove(key) {
      try { fs.unlinkSync(keyFile(key)); } catch (e) {
        if (e.code === 'ENOENT') throw new HelloError(`No existe la clave '${key}'`, 'NO_KEY');
        throw e;
      }
    },
    wrap(key, data) {
      const { pub } = load(key);
      const eph = crypto.createECDH('prime256v1');
      const ephPub = eph.generateKeys();
      const kek = deriveKek(eph.computeSecret(pub), ephPub, pub);
      const iv = crypto.randomBytes(12);
      const c = crypto.createCipheriv('aes-256-gcm', kek, iv);
      c.setAAD(MAGIC);
      const ct = Buffer.concat([c.update(data), c.final()]);
      return Buffer.concat([MAGIC, fingerprint(pub), ephPub, iv, c.getAuthTag(), ct]);
    },
    unwrap(key, blob, message) {
      if (!isMacBlob(blob) || blob.length < MAGIC.length + FP_LEN + PUB_LEN + 28) throw new HelloError(OTHER_DEVICE, 'WRONG_DEVICE');
      const { pub, se } = load(key);
      let o = MAGIC.length;
      const fp = blob.subarray(o, (o += FP_LEN));
      // Antes de pedir Touch ID: si no es esta clave, no tiene sentido molestar.
      if (!fp.equals(fingerprint(pub))) throw new HelloError(OTHER_DEVICE, 'WRONG_DEVICE');
      const ephPub = blob.subarray(o, (o += PUB_LEN));
      const iv = blob.subarray(o, (o += 12));
      const tag = blob.subarray(o, (o += 16));
      const ct = blob.subarray(o);
      const chain = who();
      const base = message || 'hello-env quiere descifrar tus .env';
      const reason = chain ? `${base}\nLanzado desde: ${chain}` : base;
      const secret = Buffer.from(helper.run('agree', ['--reason', reason], JSON.stringify({ se, peer: ephPub.toString('base64') })), 'base64');
      const d = crypto.createDecipheriv('aes-256-gcm', deriveKek(secret, ephPub, pub), iv);
      d.setAAD(MAGIC);
      d.setAuthTag(tag);
      try { return Buffer.concat([d.update(ct), d.final()]); } catch {
        throw new HelloError(OTHER_DEVICE, 'WRONG_DEVICE');
      }
    },
  };
  return provider;
}

module.exports = { createMacProvider, macProvider: createMacProvider(), isMacBlob, parseMacError, ancestry };
