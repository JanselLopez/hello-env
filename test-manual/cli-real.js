'use strict';
// Prueba guiada de TODOS los comandos del CLI contra Windows Hello o Touch ID de verdad.
// Usa una clave aparte ("hello-env-smoke") y una carpeta temporal; al final
// borra ambas. Cada paso dice cuántas huellas debe pedir.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const BIN = path.join(__dirname, '..', 'bin', 'hello-env.js');
const LIB = path.join(__dirname, '..', 'src', 'index.js');
const KEY = 'hello-env-smoke';
const PHRASE = 'frase de prueba larga 123';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hello-env-smoke-'));
const file = (n) => path.join(dir, n);
const results = [];

function cli(args, { input } = {}) {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd: dir,
    input: input === undefined ? '' : input,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

function step(n, title, gestures, fn) {
  const g = gestures === 0 ? 'SIN huella' : `${gestures} huella${gestures > 1 ? 's' : ''}`;
  console.log(`\n[${n}] ${title}  ->  espera: ${g}`);
  try {
    fn();
    console.log('    OK');
    results.push([n, title, 'OK']);
  } catch (e) {
    console.log(`    FALLO: ${e.message}`);
    results.push([n, title, `FALLO: ${e.message.split('\n')[0]}`]);
  }
}

const ok = (r) => assert.equal(r.code, 0, (r.err || '').trim() || `código ${r.code}`);

fs.writeFileSync(file('.env'), 'BASE=base\nCOMUN=desde-env\n');
fs.writeFileSync(file('.env.local'), "COMUN=desde-local\nSOLO_LOCAL='si'\n");
fs.writeFileSync(file('.env.staging'), 'STAGING=si\n');
fs.writeFileSync(file('.env.example'), 'BASE=\n');
fs.writeFileSync(file('package.json'), '{\n  "scripts": {\n    "dev": "node app.js"\n  }\n}\n');

console.log(`Carpeta de prueba: ${dir}`);
console.log(`Clave de prueba: ${KEY} (se borra al final)`);

step(1, 'init --yes: crea la clave y cifra .env, .env.local y .env.staging', 2, () => {
  ok(cli(['init', '--key', KEY, '--yes']));
  for (const f of ['.env', '.env.local', '.env.staging']) {
    assert.ok(fs.existsSync(file(`${f}.enc`)), `falta ${f}.enc`);
    assert.ok(!fs.existsSync(file(f)), `${f} sigue en claro`);
  }
  assert.ok(fs.existsSync(file('.env.example')), '.env.example no debía tocarse');
  assert.equal(JSON.parse(fs.readFileSync(file('package.json'), 'utf8')).scripts.dev,
    'hello-env run -f .env.enc -f .env.local.enc -- node app.js');
});

step(2, 'run con dos ficheros: .env.local pisa a .env', 1, () => {
  fs.writeFileSync(file('app.js'), "console.log([process.env.BASE, process.env.COMUN, process.env.SOLO_LOCAL].join('|'));\n");
  const r = cli(['run', '-f', '.env.enc', '-f', '.env.local.enc', '--', 'node', 'app.js']);
  ok(r);
  assert.equal(r.out.trim(), 'base|desde-local|si');
});

step(3, 'set NUEVA en .env.local.enc (valor oculto)', 1, () => {
  ok(cli(['set', 'NUEVA', '-f', '.env.local.enc'], { input: "valor con 'comillas'\n" }));
});

step(4, 'decrypt -f .env.local.enc: aparece NUEVA', 1, () => {
  const r = cli(['decrypt', '-f', '.env.local.enc']);
  ok(r);
  assert.match(r.out, /NUEVA="valor con 'comillas'"/);
});

step(5, 'unset NUEVA', 1, () => {
  const r = cli(['unset', 'NUEVA', '-f', '.env.local.enc']);
  ok(r);
  assert.match(r.err, /quitada/);
});

step(6, 'uso como librería: config() con dos ficheros', 1, () => {
  const code = `const env = {}; require(${JSON.stringify(LIB)}).config({ path: ['.env.enc', '.env.local.enc'], env }); console.log(JSON.stringify(env));`;
  const r = spawnSync(process.execPath, ['-e', code], { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { BASE: 'base', COMUN: 'desde-local', SOLO_LOCAL: 'si' });
});

step(7, 'encrypt --recovery --rm de un fichero suelto', 1, () => {
  fs.writeFileSync(file('suelto.env'), 'SUELTO=1\n');
  ok(cli(['encrypt', 'suelto.env', '--key', KEY, '--recovery', '--rm'], { input: `${PHRASE}\n${PHRASE}\n` }));
  assert.ok(!fs.existsSync(file('suelto.env')));
});

step(8, 'decrypt --recovery: abre con la frase', 0, () => {
  const r = cli(['decrypt', '-f', 'suelto.env.enc', '--recovery'], { input: `${PHRASE}\n` });
  ok(r);
  assert.equal(r.out, 'SUELTO=1\n');
});

step(9, 'decrypt --recovery con frase incorrecta: falla', 0, () => {
  const r = cli(['decrypt', '-f', 'suelto.env.enc', '--recovery'], { input: 'otra frase cualquiera\n' });
  assert.equal(r.code, 1);
  assert.match(r.err, /incorrecta/);
});

step(10, 'recover: vuelve a atar el fichero a Hello con la frase', 0, () => {
  ok(cli(['recover', '-f', 'suelto.env.enc', '--key', KEY], { input: `${PHRASE}\n` }));
});

step(11, 'decrypt tras recover: abre con Hello', 1, () => {
  const r = cli(['decrypt', '-f', 'suelto.env.enc']);
  ok(r);
  assert.equal(r.out, 'SUELTO=1\n');
});

step(12, 'eject --recovery de ese fichero: sin Hello', 0, () => {
  ok(cli(['eject', '-f', 'suelto.env.enc', '--recovery', '--yes'], { input: `${PHRASE}\n` }));
  assert.equal(fs.readFileSync(file('suelto.env'), 'utf8'), 'SUELTO=1\n');
});

step(13, 'eject --recovery de los de init: falla (no tienen frase)', 0, () => {
  const r = cli(['eject', '--recovery', '--yes'], { input: `${PHRASE}\n` });
  assert.equal(r.code, 1);
  assert.match(r.err, /no tiene/);
});

step(14, 'eject de todo: deja los .env en claro y deshace el script', 1, () => {
  ok(cli(['eject', '--key', KEY, '--yes']));
  assert.equal(fs.readFileSync(file('.env'), 'utf8'), 'BASE=base\nCOMUN=desde-env\n');
  assert.equal(fs.readFileSync(file('.env.local'), 'utf8'), "COMUN=desde-local\nSOLO_LOCAL='si'\n");
  assert.equal(fs.readFileSync(file('.env.staging'), 'utf8'), 'STAGING=si\n');
  assert.equal(JSON.parse(fs.readFileSync(file('package.json'), 'utf8')).scripts.dev, 'node app.js');
});

step(15, 'delete-key: borra la clave de prueba', 0, () => {
  ok(cli(['delete-key', '--key', KEY, '--yes']));
});

console.log('\n================ RESUMEN ================');
for (const [n, t, s] of results) console.log(`${String(n).padStart(2)}. ${s === 'OK' ? 'OK   ' : 'FALLO'} ${t}${s === 'OK' ? '' : `\n      ${s}`}`);
const failed = results.filter((r) => r[2] !== 'OK').length;
console.log(`\n${results.length - failed}/${results.length} pasos bien. Huellas esperadas en total: 10.`);
try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* nada */ }
process.exitCode = failed ? 1 : 0;
