'use strict';
// Proveedor de macOS con el Secure Enclave simulado: el "ayudante" hace el
// ECDH en Node con una clave P-256 normal. Prueba todo lo que no es Swift:
// formato del blob, fichero de la clave, errores y el uso desde index.js.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createMacProvider, isMacBlob, parseMacError } = require('../src/mac');
const { windowsProvider } = require('../src/hello');
const lib = require('../src/index');

function fakeEnclave() {
  const h = {
    prompts: 0,
    reasons: [],
    cancel: false,
    ready: () => true,
    install: () => {},
    run(op, args = [], input = '') {
      const reason = args[args.indexOf('--reason') + 1];
      if (op === 'supported') return 'yes';
      if (op === 'create') {
        h.prompts++;
        const ecdh = crypto.createECDH('prime256v1');
        const pub = ecdh.generateKeys();
        return JSON.stringify({ pub: pub.toString('base64'), se: ecdh.getPrivateKey().toString('base64') });
      }
      if (op === 'agree') {
        h.prompts++;
        h.reasons.push(reason);
        if (h.cancel) throw parseMacError('ERR=CANCELLED Cancelado en Touch ID');
        const { se, peer } = JSON.parse(input);
        const ecdh = crypto.createECDH('prime256v1');
        ecdh.setPrivateKey(Buffer.from(se, 'base64'));
        return ecdh.computeSecret(Buffer.from(peer, 'base64')).toString('base64');
      }
      throw new Error(`op ${op}`);
    },
  };
  return h;
}

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hello-env-mac-'));
  const helper = fakeEnclave();
  const provider = createMacProvider({ keysDir: path.join(dir, 'keys'), helper, who: () => 'zsh > npm > node' });
  return { dir, helper, provider };
}

test('mac: crear, envolver y desenvolver pide Touch ID solo al abrir', () => {
  const { helper, provider } = setup();
  assert.equal(provider.exists('k'), false);
  provider.create('k', 'crear');
  assert.equal(provider.exists('k'), true);
  helper.prompts = 0;
  const dataKey = crypto.randomBytes(32);
  const blob = provider.wrap('k', dataKey);
  assert.equal(helper.prompts, 0, 'envolver no pide Touch ID');
  assert.ok(isMacBlob(blob));
  assert.deepEqual(provider.unwrap('k', blob, 'hello-env: "npm run dev" quiere descifrar .env.enc'), dataKey);
  assert.equal(helper.prompts, 1);
  assert.match(helper.reasons[0], /quiere descifrar \.env\.enc\nLanzado desde: zsh > npm > node/);
});

test('mac: el fichero de la clave es privado y no se pisa', { skip: process.platform === 'win32' && 'permisos POSIX' }, () => {
  const { dir, provider } = setup();
  provider.create('k');
  const st = fs.statSync(path.join(dir, 'keys', 'k.json'));
  assert.equal(st.mode & 0o777, 0o600);
});

test('mac: crear una clave que ya existe falla; borrar la quita', () => {
  const { provider } = setup();
  provider.create('k');
  assert.throws(() => provider.create('k'), { code: 'KEY_EXISTS' });
  provider.remove('k');
  assert.equal(provider.exists('k'), false);
  assert.throws(() => provider.remove('k'), { code: 'NO_KEY' });
  assert.throws(() => provider.wrap('k', Buffer.alloc(32)), { code: 'NO_KEY' });
});

test('mac: nombres de clave raros se rechazan', () => {
  const { provider } = setup();
  assert.throws(() => provider.exists('../x'), { code: 'BAD_KEY_NAME' });
});

test('mac: blob de otra clave u otro Mac se rechaza sin pedir Touch ID', () => {
  const a = setup();
  const b = setup();
  a.provider.create('k');
  b.provider.create('k');
  const blob = a.provider.wrap('k', crypto.randomBytes(32));
  b.helper.prompts = 0;
  assert.throws(() => b.provider.unwrap('k', blob, 'm'), { code: 'WRONG_DEVICE' });
  assert.equal(b.helper.prompts, 0);
});

test('mac: blob de Windows (RSA) se rechaza con mensaje de usar la frase', () => {
  const { provider } = setup();
  provider.create('k');
  assert.throws(() => provider.unwrap('k', crypto.randomBytes(256), 'm'), /frase de recuperación/);
});

test('mac: blob manipulado no se acepta', () => {
  const { provider } = setup();
  provider.create('k');
  const blob = provider.wrap('k', crypto.randomBytes(32));
  blob[blob.length - 1] ^= 1;
  assert.throws(() => provider.unwrap('k', blob, 'm'), { code: 'WRONG_DEVICE' });
});

test('mac: cancelar en Touch ID da CANCELLED', () => {
  const { helper, provider } = setup();
  provider.create('k');
  const blob = provider.wrap('k', crypto.randomBytes(32));
  helper.cancel = true;
  assert.throws(() => provider.unwrap('k', blob, 'm'), { code: 'CANCELLED', message: 'Cancelado en Touch ID' });
});

test('mac: sin herramientas de Xcode supported() es false; sin Secure Enclave, error', () => {
  const { provider, helper } = setup();
  helper.ready = () => false;
  assert.equal(provider.supported(), false);
  assert.throws(() => provider.assertSupported(), { code: 'NOT_SET_UP' });
  helper.ready = () => true;
  const run = helper.run;
  helper.run = (op, ...r) => (op === 'supported' ? 'no' : run(op, ...r));
  assert.throws(() => provider.supported(), { code: 'NOT_SUPPORTED' });
});

test('mac: errores del ayudante en Swift', () => {
  assert.equal(parseMacError('ERR=NOT_ENROLLED x').code, 'NOT_ENROLLED');
  assert.match(parseMacError('ERR=WRONG_DEVICE x').message, /hello-env recover/);
  assert.equal(parseMacError('algo raro').code, 'UNKNOWN');
});

test('mac: index.js cifra y abre varios ficheros con un solo Touch ID', () => {
  const { dir, helper, provider } = setup();
  provider.create('hello-env');
  const a = path.join(dir, '.env.enc');
  const b = path.join(dir, '.env.local.enc');
  lib.encryptFiles([{ text: 'A=1\n', output: a }, { text: 'B=2\n', output: b }], { provider });
  helper.prompts = 0;
  const env = {};
  lib.config({ path: [a, b], provider, env, who: 'npm run dev' });
  assert.deepEqual(env, { A: '1', B: '2' });
  assert.equal(helper.prompts, 1);
});

test('mac: con la frase se pasa un .enc de Windows a Mac (recover)', () => {
  const { dir, helper, provider } = setup();
  provider.create('hello-env');
  // "Windows": cualquier proveedor RSA; aquí uno en memoria.
  const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const win = {
    wrap: (k, d) => crypto.publicEncrypt(rsa.publicKey, d),
    unwrap: (k, d) => crypto.privateDecrypt(rsa.privateKey, d),
  };
  const file = path.join(dir, '.env.enc');
  const phrase = 'frase de recuperación larga';
  lib.encryptFiles([{ text: 'SECRETO=si\n', output: file }], { provider: win, recovery: phrase, scryptParams: { N: 1024, r: 8, p: 1 } });
  assert.throws(() => lib.decryptFile(file, { provider }), { code: 'WRONG_DEVICE' });
  lib.recoverFile(file, phrase, { provider });
  helper.prompts = 0;
  assert.equal(lib.decryptFile(file, { provider }), 'SECRETO=si\n');
  assert.equal(helper.prompts, 1);
});

test('windows: un blob de Mac se rechaza antes de llamar a Hello', () => {
  const blob = Buffer.concat([Buffer.from('HESE1'), crypto.randomBytes(120)]);
  assert.throws(() => windowsProvider.unwrap('hello-env', blob, 'm'), { code: 'WRONG_DEVICE' });
});
