'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const lib = require('../src/index');
const envfile = require('../src/envfile');
const { parse, quote, setVar, unsetVar } = require('../src/parse');
const { parseError } = require('../src/hello');

// Proveedor falso: RSA en memoria, cuenta cuántas veces se "pidió Hello".
function fakeProvider() {
  const keys = new Map();
  const p = {
    prompts: 0,
    exists: (k) => keys.has(k),
    create: (k) => { keys.set(k, crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })); },
    remove: (k) => { keys.delete(k); },
    wrap: (k, data) => crypto.publicEncrypt({ key: keys.get(k).publicKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING }, data),
    unwrap: (k, data) => {
      p.prompts++;
      if (!keys.has(k)) throw new Error('No existe la clave');
      return crypto.privateDecrypt({ key: keys.get(k).privateKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING }, data);
    },
  };
  p.create('hello-env');
  return p;
}

const FAST_SCRYPT = { N: 2 ** 10, r: 8, p: 1 };
const SAMPLE = [
  '# comentario',
  'STRIPE_SECRET_KEY=sk_test_123',
  'export DATABASE_URL="mysql://u:p@h/db?sslaccept=strict"',
  "SINGLE='con # dentro'",
  'MULTI="linea1\\nlinea2"',
  'VACIA=',
  'INLINE=valor # comentario',
  '',
].join('\n');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hello-env-test-'));
}

test('parse se comporta como dotenv en los casos comunes', () => {
  assert.deepEqual(parse(SAMPLE), {
    STRIPE_SECRET_KEY: 'sk_test_123',
    DATABASE_URL: 'mysql://u:p@h/db?sslaccept=strict',
    SINGLE: 'con # dentro',
    MULTI: 'linea1\nlinea2',
    VACIA: '',
    INLINE: 'valor',
  });
});

test('quote produce valores que parse devuelve idénticos', () => {
  for (const v of ['simple', "con 'simple'", 'con "doble"', 'a#b c', 'l1\nl2', '', '  espacios']) {
    const got = parse(`X=${quote(v)}`).X;
    assert.equal(got, v.trim() === v ? v : got, `valor ${JSON.stringify(v)}`);
    if (v.trim() === v) assert.equal(got, v);
  }
});

test('setVar reemplaza o añade sin tocar el resto', () => {
  const t1 = setVar(SAMPLE, 'STRIPE_SECRET_KEY', 'sk_test_999');
  assert.equal(parse(t1).STRIPE_SECRET_KEY, 'sk_test_999');
  assert.ok(t1.includes('# comentario'));
  assert.equal(parse(t1).DATABASE_URL, parse(SAMPLE).DATABASE_URL);
  const t2 = setVar(SAMPLE, 'NUEVA', "va'lor");
  assert.equal(parse(t2).NUEVA, "va'lor");
  assert.throws(() => setVar(SAMPLE, 'MULTI', 'x'), /varias líneas/);
  assert.throws(() => setVar(SAMPLE, 'MAL NOMBRE', 'x'), /no válido/);
});

test('unsetVar quita solo esa variable', () => {
  const r = unsetVar(SAMPLE, 'DATABASE_URL');
  assert.equal(r.removed, true);
  assert.equal('DATABASE_URL' in parse(r.text), false);
  assert.equal(parse(r.text).STRIPE_SECRET_KEY, 'sk_test_123');
  assert.equal(unsetVar(SAMPLE, 'NO_EXISTE').removed, false);
});

test('cifrar y descifrar: ida y vuelta, un solo gesto de Hello', () => {
  const provider = fakeProvider();
  const text = lib.encryptText(SAMPLE, { provider });
  assert.ok(!text.includes('sk_test_123'), 'el secreto no aparece en claro');
  const doc = envfile.deserialize(text);
  const { plaintext } = envfile.open(doc, { provider });
  assert.equal(plaintext.toString(), SAMPLE);
  assert.equal(provider.prompts, 1);
});

test('cifrar no pide Hello', () => {
  const provider = fakeProvider();
  lib.encryptText(SAMPLE, { provider });
  assert.equal(provider.prompts, 0);
});

test('detecta manipulación del contenido y de la cabecera', () => {
  const provider = fakeProvider();
  const doc = envfile.deserialize(lib.encryptText(SAMPLE, { provider }));
  const data = Buffer.from(doc.data, 'base64');
  data[0] ^= 1;
  assert.throws(() => envfile.open({ ...doc, data: data.toString('base64') }, { provider }), /dañado o ha sido modificado/);
  provider.create('otra');
  assert.throws(() => envfile.open({ ...doc, key: 'otra' }, { provider }));
});

test('rechaza ficheros que no son de hello-env', () => {
  assert.throws(() => envfile.deserialize('KEY=valor'), /no es JSON/);
  assert.throws(() => envfile.deserialize('{"format":"otro"}'), /formato desconocido/);
});

test('recuperación con frase: vuelve a atar el fichero a una clave nueva', () => {
  const provider = fakeProvider();
  const doc = envfile.deserialize(lib.encryptText(SAMPLE, { provider, recovery: 'frase muy larga de prueba', scryptParams: FAST_SCRYPT }));
  // Se pierde la clave de Hello y se crea otra.
  provider.remove('hello-env');
  provider.create('nueva');
  assert.throws(() => envfile.recover(doc, { passphrase: 'frase equivocada!!', provider, key: 'nueva' }), /incorrecta/);
  const { doc: next } = envfile.recover(doc, { passphrase: 'frase muy larga de prueba', provider, key: 'nueva' });
  assert.equal(next.key, 'nueva');
  assert.equal(envfile.open(next, { provider }).plaintext.toString(), SAMPLE);
});

test('la frase de recuperación exige 12 caracteres', () => {
  assert.throws(() => lib.encryptText(SAMPLE, { provider: fakeProvider(), recovery: 'corta' }), /12 caracteres/);
});

test('config carga en el entorno sin pisar lo que existe (salvo override)', () => {
  const dir = tmpDir();
  const provider = fakeProvider();
  const file = path.join(dir, '.env.enc');
  fs.writeFileSync(file, lib.encryptText(SAMPLE, { provider }));
  const env = { STRIPE_SECRET_KEY: 'ya-estaba' };
  const { parsed } = lib.config({ path: file, provider, env });
  assert.equal(env.STRIPE_SECRET_KEY, 'ya-estaba');
  assert.equal(env.DATABASE_URL, parsed.DATABASE_URL);
  lib.config({ path: file, provider, env, override: true });
  assert.equal(env.STRIPE_SECRET_KEY, 'sk_test_123');
});

test('set/unset en fichero: un gesto de Hello cada uno y la clave de datos no cambia', () => {
  const dir = tmpDir();
  const provider = fakeProvider();
  const file = path.join(dir, '.env.enc');
  fs.writeFileSync(file, lib.encryptText(SAMPLE, { provider }));
  const before = JSON.parse(fs.readFileSync(file, 'utf8'));
  lib.setVarInFile(file, 'NUEVA', 'secreto', { provider });
  assert.equal(provider.prompts, 1);
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(after.wrapped, before.wrapped);
  assert.notEqual(after.iv, before.iv);
  assert.equal(parse(lib.decryptFile(file, { provider })).NUEVA, 'secreto');
  assert.equal(lib.unsetVarInFile(file, 'NUEVA', { provider }), true);
  assert.equal('NUEVA' in parse(lib.decryptFile(file, { provider })), false);
  assert.deepEqual(fs.readdirSync(dir), ['.env.enc'], 'no quedan temporales');
});

test('errores de Windows Hello se traducen', () => {
  assert.equal(parseError('HR=0x80090036 algo').code, 'CANCELLED');
  assert.equal(parseError("HR=0x80090016 No existe la clave de Windows Hello 'x'").code, 'NO_KEY');
  assert.match(parseError("HR=0x80090016 No existe la clave de Windows Hello 'x'").message, /No existe/);
  assert.equal(parseError('basura').code, 'UNKNOWN');
});

test('con la frase se descifra sin Windows Hello', () => {
  const provider = fakeProvider();
  const doc = envfile.deserialize(lib.encryptText(SAMPLE, { provider, recovery: 'frase muy larga de prueba', scryptParams: FAST_SCRYPT }));
  const noHello = { unwrap: () => { throw new Error('no debe pedir Hello'); } };
  assert.equal(envfile.openWithRecovery(doc, 'frase muy larga de prueba').plaintext.toString(), SAMPLE);
  assert.throws(() => envfile.openWithRecovery(doc, 'otra frase cualquiera'), /incorrecta/);
  assert.throws(() => envfile.open(doc, { provider: noHello }), /no debe pedir Hello/);
});

test('CLI eject --recovery: deja el .env, borra el .enc y deshace los scripts', () => {
  const { spawnSync } = require('node:child_process');
  const dir = tmpDir();
  const provider = fakeProvider();
  fs.writeFileSync(path.join(dir, '.env.enc'), lib.encryptText(SAMPLE, { provider, recovery: 'frase muy larga de prueba', scryptParams: FAST_SCRYPT }));
  const pkg = '{\n  "scripts": {\n    "dev": "hello-env run -- next dev"\n  }\n}\n';
  fs.writeFileSync(path.join(dir, 'package.json'), pkg);
  const bin = path.join(__dirname, '..', 'bin', 'hello-env.js');
  const r = spawnSync(process.execPath, [bin, 'eject', '--recovery', '--yes'], { cwd: dir, input: 'frase muy larga de prueba\n', encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(path.join(dir, '.env'), 'utf8'), SAMPLE);
  assert.equal(fs.existsSync(path.join(dir, '.env.enc')), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).scripts.dev, 'next dev');
  // Repetirlo no pisa el .env.
  fs.writeFileSync(path.join(dir, '.env.enc'), lib.encryptText('X=1', { provider, recovery: 'frase muy larga de prueba', scryptParams: FAST_SCRYPT }));
  const again = spawnSync(process.execPath, [bin, 'eject', '--recovery', '--yes'], { cwd: dir, input: 'frase muy larga de prueba\n', encoding: 'utf8' });
  assert.equal(again.status, 1);
  assert.match(again.stderr, /Ya existe/);
  assert.equal(fs.readFileSync(path.join(dir, '.env'), 'utf8'), SAMPLE);
});

test('el diálogo dice qué comando pide los secretos y en qué carpeta', () => {
  const m = lib.message(path.join('C:', 'proj', '.env.enc'), 'node scripts/migrar.js --dry');
  assert.match(m, /"node scripts\/migrar\.js --dry" quiere descifrar \.env\.enc/);
  assert.match(m, /Carpeta: .*proj/);
  const long = lib.message('.env.enc', 'x'.repeat(200));
  assert.ok(long.includes('x'.repeat(79) + '…'));
  assert.match(lib.message('.env.enc'), /"node /, 'por defecto, el script de node actual');
});
