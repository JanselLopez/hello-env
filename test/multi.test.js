'use strict';
// Varios .env por proyecto: un solo gesto de Hello para abrir los del mismo grupo.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const lib = require('../src/index');

function fakeProvider() {
  const keys = new Map();
  const p = {
    prompts: 0,
    create: (k) => { keys.set(k, crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })); },
    remove: (k) => { keys.delete(k); },
    wrap: (k, d) => crypto.publicEncrypt({ key: keys.get(k).publicKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING }, d),
    unwrap: (k, d) => { p.prompts++; return crypto.privateDecrypt({ key: keys.get(k).privateKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING }, d); },
  };
  p.create('hello-env');
  return p;
}

const FAST = { N: 2 ** 10, r: 8, p: 1 };
const PHRASE = 'frase muy larga de prueba';

function setup(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hello-env-multi-'));
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
  return { dir, p: (n) => path.join(dir, n) };
}

test('cifrar varios juntos y abrirlos con un solo gesto', () => {
  const provider = fakeProvider();
  const { p } = setup({ '.env': 'A=1\nB=base\n', '.env.local': 'B=local\n', '.env.prod': 'A=prod\n' });
  lib.encryptFiles(['.env', '.env.local', '.env.prod'].map((f) => ({ input: p(f), output: p(`${f}.enc`) })), { provider });
  assert.equal(provider.prompts, 0, 'cifrar no pide Hello');
  const texts = lib.decryptFiles([p('.env.enc'), p('.env.local.enc'), p('.env.prod.enc')], { provider });
  assert.deepEqual(texts, ['A=1\nB=base\n', 'B=local\n', 'A=prod\n']);
  assert.equal(provider.prompts, 1, 'un solo gesto para los tres');
});

test('config con varios ficheros: cada uno pisa a los anteriores', () => {
  const provider = fakeProvider();
  const { p } = setup({ '.env': 'A=1\nB=base\n', '.env.local': 'B=local\n' });
  lib.encryptFiles([{ input: p('.env'), output: p('.env.enc') }, { input: p('.env.local'), output: p('.env.local.enc') }], { provider });
  const env = {};
  lib.config({ path: [p('.env.enc'), p('.env.local.enc')], provider, env });
  assert.deepEqual(env, { A: '1', B: 'local' });
  assert.equal(provider.prompts, 1);
});

test('ficheros cifrados por separado piden un gesto cada uno', () => {
  const provider = fakeProvider();
  const { p } = setup({ '.env': 'A=1\n', '.env.local': 'B=2\n' });
  lib.encryptFile(p('.env'), p('.env.enc'), { provider });
  lib.encryptFile(p('.env.local'), p('.env.local.enc'), { provider });
  lib.decryptFiles([p('.env.enc'), p('.env.local.enc')], { provider });
  assert.equal(provider.prompts, 2);
});

test('añadir un fichero al grupo existente: misma huella y misma frase', () => {
  const provider = fakeProvider();
  const { p } = setup({ '.env': 'A=1\n', '.env.prod': 'A=prod\n' });
  lib.encryptFiles([{ input: p('.env'), output: p('.env.enc') }], { provider, recovery: PHRASE, scryptParams: FAST });
  const r = lib.encryptFiles([{ input: p('.env.prod'), output: p('.env.prod.enc') }], { provider, joinWith: p('.env.enc') });
  assert.equal(r.joined, true);
  assert.equal(r.recovery, true, 'hereda la frase del grupo');
  provider.prompts = 0;
  lib.decryptFiles([p('.env.enc'), p('.env.prod.enc')], { provider });
  assert.equal(provider.prompts, 1);
  assert.deepEqual(lib.decryptFiles([p('.env.enc'), p('.env.prod.enc')], { recovery: PHRASE }), ['A=1\n', 'A=prod\n']);
});

test('set en un fichero no rompe el grupo', () => {
  const provider = fakeProvider();
  const { p } = setup({ '.env': 'A=1\n', '.env.local': 'B=2\n' });
  lib.encryptFiles([{ input: p('.env'), output: p('.env.enc') }, { input: p('.env.local'), output: p('.env.local.enc') }], { provider });
  lib.setVarInFile(p('.env.local.enc'), 'C', '3', { provider });
  provider.prompts = 0;
  assert.deepEqual(lib.decryptFiles([p('.env.enc'), p('.env.local.enc')], { provider }), ['A=1\n', "B=2\nC='3'\n"]);
  assert.equal(provider.prompts, 1);
});

test('recover de varios ficheros: siguen abriéndose con un solo gesto', () => {
  const provider = fakeProvider();
  const { p } = setup({ '.env': 'A=1\n', '.env.local': 'B=2\n' });
  lib.encryptFiles([{ input: p('.env'), output: p('.env.enc') }, { input: p('.env.local'), output: p('.env.local.enc') }],
    { provider, recovery: PHRASE, scryptParams: FAST });
  provider.remove('hello-env');
  provider.create('hello-env');
  lib.recoverFiles([p('.env.enc'), p('.env.local.enc')], PHRASE, { provider });
  provider.prompts = 0;
  assert.deepEqual(lib.decryptFiles([p('.env.enc'), p('.env.local.enc')], { provider }), ['A=1\n', 'B=2\n']);
  assert.equal(provider.prompts, 1);
});

test('CLI eject --recovery con varios ficheros', () => {
  const provider = fakeProvider();
  const { dir, p } = setup({ '.env': 'A=1\n', '.env.local': 'B=2\n' });
  lib.encryptFiles([{ input: p('.env'), output: p('.env.enc') }, { input: p('.env.local'), output: p('.env.local.enc') }],
    { provider, recovery: PHRASE, scryptParams: FAST });
  fs.unlinkSync(p('.env'));
  fs.unlinkSync(p('.env.local'));
  fs.writeFileSync(p('package.json'), '{\n  "scripts": {\n    "dev": "hello-env run -f .env.enc -f .env.local.enc -- next dev"\n  }\n}\n');
  const bin = path.join(__dirname, '..', 'bin', 'hello-env.js');
  const r = spawnSync(process.execPath, [bin, 'eject', '--recovery', '--yes'], { cwd: dir, input: `${PHRASE}\n`, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(p('.env'), 'utf8'), 'A=1\n');
  assert.equal(fs.readFileSync(p('.env.local'), 'utf8'), 'B=2\n');
  assert.equal(fs.existsSync(p('.env.enc')) || fs.existsSync(p('.env.local.enc')), false);
  assert.equal(JSON.parse(fs.readFileSync(p('package.json'), 'utf8')).scripts.dev, 'next dev');
});
