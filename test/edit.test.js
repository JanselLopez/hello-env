'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const lib = require('../src/index');
const { pickEditor, quoteArg, editText, diffVars } = require('../src/edit');
const { parseSelection } = require('../src/project');

const BIN = path.join(__dirname, '..', 'bin', 'hello-env.js');
const NODE = `"${process.execPath}"`;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hello-env-test-'));

// Un "editor" que es un script de Node; `body` recibe f (la ruta) y t (el texto).
function fakeEditor(dir, body) {
  const script = path.join(dir, 'editor con espacio.js');
  fs.writeFileSync(script, `const fs=require('fs');const f=process.argv[2];const t=fs.readFileSync(f,'utf8');${body}`);
  return `${NODE} "${script}"`;
}

function fakeProvider() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const p = {
    prompts: 0,
    wrap: (k, d) => crypto.publicEncrypt(publicKey, d),
    unwrap: (k, d) => { p.prompts++; return crypto.privateDecrypt(privateKey, d); },
  };
  return p;
}

test('selección: números, nombres, todos, ninguno y errores', () => {
  const files = ['.env', '.env.local', '.env.prod'];
  assert.deepEqual(parseSelection('', files), files);
  assert.deepEqual(parseSelection('3', files), ['.env.prod']);
  assert.deepEqual(parseSelection('3, 1', files), ['.env', '.env.prod']);
  assert.deepEqual(parseSelection('.env.prod', files), ['.env.prod']);
  assert.deepEqual(parseSelection('n', files), []);
  assert.equal(parseSelection('4', files), null);
  assert.equal(parseSelection('1,otro', files), null);
});

test('init pregunta cuáles cifrar y repite si no entiende la respuesta', () => {
  const code = `
    const { chooseFiles, closeInput } = require(${JSON.stringify(BIN)});
    chooseFiles(['.env', '.env.prod']).then((r) => { closeInput(); process.stdout.write(JSON.stringify(r)); });
  `;
  const r = spawnSync(process.execPath, ['-e', code], { input: '7\n2\n', encoding: 'utf8' });
  assert.deepEqual(JSON.parse(r.stdout), ['.env.prod']);
  assert.match(r.stderr, /2\) \.env\.prod/);
  assert.match(r.stderr, /No entiendo "7"/);
});

test('editor: orden de preferencia y --wait', () => {
  assert.equal(pickEditor({ env: {}, platform: 'win32' }).command, 'notepad');
  assert.equal(pickEditor({ env: {}, platform: 'darwin' }).command, 'nano');
  assert.equal(pickEditor({ env: { EDITOR: 'vim', VISUAL: 'code' } }).command, 'code --wait');
  assert.equal(pickEditor({ env: { EDITOR: 'code -w' } }).command, 'code -w');
  assert.equal(pickEditor({ editor: 'vim', env: { EDITOR: 'code' } }).command, 'vim');
  const full = pickEditor({ editor: '"C:\\Archivos x\\code.cmd" -n', env: {} });
  assert.equal(full.command, '"C:\\Archivos x\\code.cmd" -n --wait');
  assert.equal(full.keepsHistory, true);
});

test('citar argumentos para sh y cmd', () => {
  assert.equal(quoteArg('a$(b);c', 'darwin'), "'a$(b);c'");
  assert.equal(quoteArg("it's", 'darwin'), `'it'\\''s'`);
  assert.equal(quoteArg('src/a.js', 'darwin'), 'src/a.js');
  assert.equal(quoteArg('a b', 'win32'), '"a b"');
});

test('editText: devuelve lo guardado, sin BOM, y no deja la copia en claro', async () => {
  const dir = tmp();
  const work = tmp();
  const command = fakeEditor(dir, `fs.writeFileSync(f,'\\uFEFF'+t+'B=2\\n');fs.writeFileSync(f+'~',t);`);
  const out = await editText('A=1\n', { name: '.env.prod', command, tmpdir: work });
  assert.equal(out, 'A=1\nB=2\n');
  assert.deepEqual(fs.readdirSync(work), []);
});

test('editText: si el editor falla, error y copia borrada', async () => {
  const work = tmp();
  const command = fakeEditor(tmp(), 'process.exit(3)');
  await assert.rejects(editText('A=1\n', { command, tmpdir: work }), /terminó con error 3/);
  assert.deepEqual(fs.readdirSync(work), []);
});

test('editText: editor que vuelve al instante, espera al usuario antes de leer', async () => {
  const work = tmp();
  const command = fakeEditor(tmp(), '');
  const out = await editText('A=1\n', {
    command,
    tmpdir: work,
    waitForUser: async () => {
      const [d] = fs.readdirSync(work);
      fs.writeFileSync(path.join(work, d, '.env'), 'A=9\n');
    },
  });
  assert.equal(out, 'A=9\n');
});

test('editFile: un gesto, conserva la frase y no pisa cambios ajenos', async () => {
  const provider = fakeProvider();
  const file = path.join(tmp(), '.env.prod.enc');
  const recovery = 'frase de prueba larga';
  lib.encryptFiles([{ text: 'A=1\n', output: file }], { provider, recovery, scryptParams: { N: 1024, r: 8, p: 1 } });
  assert.equal(await lib.editFile(file, async (t) => `${t}B=2\n`, { provider }), true);
  assert.equal(provider.prompts, 1);
  assert.equal(lib.decryptFile(file, { recovery }), 'A=1\nB=2\n');
  assert.equal(await lib.editFile(file, async (t) => t, { provider }), false);
  await assert.rejects(lib.editFile(file, async () => {
    lib.setVarInFile(file, 'C', '3', { provider });
    return 'X=1\n';
  }, { provider }), /cambió mientras/);
  assert.match(lib.decryptFile(file, { provider }), /C=/);
});

test('hello-env edit: resumen con nombres y sin valores', () => {
  const dir = tmp();
  const command = fakeEditor(dir, `fs.writeFileSync(f,'A=secreto-nuevo\\nC=3\\n')`);
  const code = `
    const crypto = require('crypto');
    const lib = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'index.js'))});
    const { editEnc, parseArgs, closeInput } = require(${JSON.stringify(BIN)});
    const k = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const provider = { wrap: (n, d) => crypto.publicEncrypt(k.publicKey, d), unwrap: (n, d) => crypto.privateDecrypt(k.privateKey, d) };
    lib.encryptFiles([{ text: 'A=secreto-viejo\\nB=2\\n', output: '.env.prod.enc' }], { provider });
    editEnc(parseArgs(['.env.prod', '--editor', ${JSON.stringify(command)}]), { provider }).then(() => {
      closeInput();
      process.stdout.write(lib.decryptFile('.env.prod.enc', { provider }));
    });
  `;
  const r = spawnSync(process.execPath, ['-e', code], { cwd: dir, input: '\n', encoding: 'utf8' });
  assert.equal(r.stdout, 'A=secreto-nuevo\nC=3\n', r.stderr);
  assert.match(r.stderr, /Añadidas: C/);
  assert.match(r.stderr, /Cambiadas: A/);
  assert.match(r.stderr, /Quitadas: B/);
  assert.doesNotMatch(r.stderr, /secreto/);
});

test('diffVars', () => {
  assert.deepEqual(diffVars({ a: '1', b: '2' }, { b: '3', c: '4' }), { added: ['c'], removed: ['a'], changed: ['b'] });
});
