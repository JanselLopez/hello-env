'use strict';
// Proveedor real: habla con Windows Hello a través de src/hello.ps1.
// En macOS se usa src/mac.js (Secure Enclave + Touch ID).
const { spawn, spawnSync } = require('node:child_process');
const path = require('node:path');
const { HelloError } = require('./hello-error');

const SCRIPT = path.join(__dirname, 'hello.ps1');
// Ruta absoluta: no dejar que un powershell.exe del PATH o del cwd intercepte la llamada.
const POWERSHELL = path.join(
  process.env.SystemRoot || 'C:\\Windows',
  'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'
);

const KEY_NAME = /^[A-Za-z0-9_.-]{1,64}$/;

const KNOWN = {
  '0x80090036': ['CANCELLED', 'Cancelado en Windows Hello'],
  '0x80090016': ['NO_KEY', null],
  '0x8009000F': ['KEY_EXISTS', null],
  '0x80090035': ['NOT_ENROLLED', 'Windows Hello no está configurado en este usuario (Configuración > Cuentas > Opciones de inicio de sesión)'],
  '0x80090029': ['NOT_SUPPORTED', 'Windows Hello no admite esta operación en este equipo'],
};


function parseError(stderr) {
  const m = /HR=(0x[0-9A-F]{8})\s*([\s\S]*)/i.exec(stderr || '');
  if (!m) return new HelloError((stderr || 'Fallo desconocido en Windows Hello').trim(), 'UNKNOWN');
  const hr = m[1].toUpperCase().replace('0X', '0x');
  const [code, fixed] = KNOWN[hr] || ['UNKNOWN', null];
  return new HelloError(fixed || `${m[2].trim()} (${hr})`, code, hr);
}

function call(op, key, input, message) {
  if (process.platform !== 'win32') {
    throw new HelloError('hello-env funciona en Windows (Windows Hello) y macOS (Touch ID); este sistema no está soportado', 'NOT_SUPPORTED_OS');
  }
  if (!KEY_NAME.test(key)) throw new HelloError(`Nombre de clave no válido: ${key}`, 'BAD_KEY_NAME');
  const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', SCRIPT, '-Op', op, '-Key', key];
  if (message) args.push('-Message', message);
  const r = spawnSync(POWERSHELL, args, {
    input: input ? input.toString('base64') : '',
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 1 << 20,
  });
  if (r.error) throw r.error;
  if (r.status !== 0) throw parseError(r.stderr);
  return r.stdout.trim();
}

const NOT_SET_UP = 'Windows Hello no está configurado en este usuario. Actívalo en Configuración > Cuentas > Opciones de inicio de sesión (PIN, huella o cara) y vuelve a probar';

function openSignInSettings() {
  const explorer = path.join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe');
  spawn(explorer, ['ms-settings:signinoptions'], { detached: true, stdio: 'ignore' }).unref();
}

// Un .enc cifrado en un Mac lleva la marca "HESE1" (ver mac.js).
const fromMac = (data) => Buffer.isBuffer(data) && data.subarray(0, 5).toString('latin1') === 'HESE1';
const FROM_OTHER_DEVICE = 'Este .enc se cifró en otro equipo (un Mac). Ábrelo con la frase de recuperación: hello-env recover';

const windowsProvider = {
  name: 'windows-hello',
  label: 'Windows Hello',
  setupHint: 'Configura un PIN de Windows Hello (mejor si añades huella o cara) en Configuración > Cuentas > Opciones de inicio de sesión.',
  openSetup: openSignInSettings,
  supported: () => call('supported', 'x') === 'yes',
  assertSupported: () => {
    if (call('supported', 'x') !== 'yes') throw new HelloError(NOT_SET_UP, 'NOT_SET_UP');
  },
  exists: (key) => call('exists', key) === 'yes',
  create: (key, message) => { call('create', key, null, message); },
  remove: (key) => { call('delete', key); },
  wrap: (key, data) => Buffer.from(call('encrypt', key, data), 'base64'),
  unwrap: (key, data, message) => {
    if (fromMac(data)) throw new HelloError(FROM_OTHER_DEVICE, 'WRONG_DEVICE');
    return Buffer.from(call('decrypt', key, data, message), 'base64');
  },
};

// Windows Hello en Windows, Secure Enclave + Touch ID en macOS.
const helloProvider = process.platform === 'darwin' ? require('./mac').macProvider : windowsProvider;

module.exports = { helloProvider, windowsProvider, HelloError, parseError };
