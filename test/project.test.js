'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  ensureGitignore, wrappableScripts, wrapCommand, wrapScriptsInText, wrappedValue,
  parseWrapped, unwrapScriptsInText, findEnvFiles, findEncFiles, filesForScript,
} = require('../src/project');

test('gitignore: añade solo lo que falta y no repite', () => {
  const r = ensureGitignore('node_modules\n.env\n');
  assert.deepEqual(r.added, ['.env.enc']);
  assert.ok(r.text.startsWith('node_modules\n.env\n'));
  assert.ok(r.text.endsWith('.env.enc\n'));
  const again = ensureGitignore(r.text);
  assert.deepEqual(again.added, []);
  assert.equal(again.text, r.text);
});

test('gitignore: vacío, sin salto final y con CRLF', () => {
  assert.deepEqual(ensureGitignore('').added, ['.env', '.env.enc']);
  assert.ok(ensureGitignore('dist').text.startsWith('dist\n\n# hello-env'));
  const crlf = ensureGitignore('dist\r\n').text;
  assert.ok(!/[^\r]\n/.test(crlf), 'mantiene CRLF');
});

test('gitignore: con varios ficheros añade cada uno y su .enc', () => {
  const r = ensureGitignore('.env\n', ['.env', '.env.enc', '.env.prod', '.env.prod.enc']);
  assert.deepEqual(r.added, ['.env.enc', '.env.prod', '.env.prod.enc']);
});

test('detecta los .env con secretos y deja fuera plantillas y .enc', () => {
  const names = ['.env.prod', '.env', 'package.json', '.env.example', '.env.local', '.env.enc',
    '.env.sample', '.env.development.local', '.envrc', '.env.schema', '.env.local.enc', '.env.x.1234.tmp'];
  assert.deepEqual(findEnvFiles(names), ['.env', '.env.local', '.env.development.local', '.env.prod']);
  assert.deepEqual(findEncFiles(names), ['.env.enc', '.env.local.enc']);
});

test('cada script carga los ficheros de su modo, en orden de prioridad', () => {
  const enc = ['.env.enc', '.env.local.enc', '.env.development.enc', '.env.prod.enc', '.env.test.enc', '.env.staging.enc'];
  assert.deepEqual(filesForScript('dev', enc), ['.env.enc', '.env.local.enc', '.env.development.enc']);
  assert.deepEqual(filesForScript('build', enc), ['.env.enc', '.env.local.enc', '.env.prod.enc']);
  assert.deepEqual(filesForScript('test', enc), ['.env.enc', '.env.test.enc']);
  assert.deepEqual(filesForScript('lint', enc), []);
});

test('scripts: elige los de arranque que no pasan ya por hello-env', () => {
  const pkg = { scripts: { dev: 'next dev', build: 'next build', lint: 'eslint .', start: 'hello-env run -- next start' } };
  assert.deepEqual(wrappableScripts(pkg), [
    { name: 'dev', files: ['.env.enc'] },
    { name: 'build', files: ['.env.enc'] },
  ]);
  assert.deepEqual(wrappableScripts({}), []);
  assert.deepEqual(wrappableScripts(pkg, ['.env.prod.enc']).map((e) => [e.name, e.files]), [
    ['start', ['.env.prod.enc', '.env.enc']],
    ['build', ['.env.prod.enc']],
  ], 'dev no carga prod; start ya cambiado recibe el fichero nuevo');
});

test('scripts ya cambiados: añade los ficheros nuevos de su modo, nunca quita', () => {
  const pkg = { scripts: {
    dev: 'hello-env run -- node a.js',
    build: 'hello-env run -f .env.enc -f .env.staging.enc --override -- next build',
    start: 'hello-env run -f .env.enc -f .env.local.enc -f .env.prod.enc -- next start',
    test: 'hello-env decrypt | grep X',
  } };
  const enc = ['.env.enc', '.env.local.enc', '.env.prod.enc', '.env.staging.enc'];
  const entries = wrappableScripts(pkg, enc);
  assert.deepEqual(entries.map((e) => [e.name, wrappedValue(pkg, e)]), [
    ['dev', 'hello-env run -f .env.enc -f .env.local.enc -- node a.js'],
    ['build', 'hello-env run -f .env.enc -f .env.local.enc -f .env.prod.enc -f .env.staging.enc --override -- next build'],
  ], 'start ya está completo y test usa hello-env de otra forma');
  const text = JSON.stringify(pkg, null, 2);
  assert.equal(JSON.parse(wrapScriptsInText(text, entries)).scripts.dev, 'hello-env run -f .env.enc -f .env.local.enc -- node a.js');
});

test('scripts: cambia solo esos valores y respeta el formato', () => {
  const text = '{\n    "name": "x",\n    "scripts": {\n        "dev":   "next dev --port 3000",\n        "lint": "eslint \\"src\\""\n    }\n}\n';
  const out = wrapScriptsInText(text, [{ name: 'dev', files: ['.env.enc'] }]);
  assert.equal(out, text.replace('"next dev --port 3000"', '"hello-env run -- next dev --port 3000"'));
  assert.equal(JSON.parse(out).scripts.lint, 'eslint "src"');
});

test('wrapCommand: -f solo si no es el .env.enc de siempre', () => {
  assert.equal(wrapCommand('next dev', 'prod.env.enc'), 'hello-env run -f prod.env.enc -- next dev');
  assert.equal(wrapCommand('next dev', ['.env.enc']), 'hello-env run -- next dev');
  assert.equal(wrapCommand('next dev', ['.env.enc', '.env.local.enc']), 'hello-env run -f .env.enc -f .env.local.enc -- next dev');
});

test('parseWrapped reconoce varios -f y --override', () => {
  assert.deepEqual(parseWrapped('hello-env run --override -- a && b'), { files: ['.env.enc'], override: true, cmd: 'a && b' });
  assert.deepEqual(parseWrapped('hello-env run -f .env.enc -f .env.local.enc -- next dev'),
    { files: ['.env.enc', '.env.local.enc'], override: false, cmd: 'next dev' });
  assert.equal(parseWrapped('next dev'), null);
});

test('unwrap: deshace wrap, y si quedan ficheros los mantiene', () => {
  const text = '{\n  "scripts": {\n    "dev": "next dev",\n    "build": "next build",\n    "prod": "hello-env run -f prod.env.enc -- node x.js",\n    "lint": "eslint ."\n  }\n}\n';
  const wrapped = wrapScriptsInText(text, [{ name: 'dev', files: ['.env.enc', '.env.local.enc'] }, { name: 'build', files: ['.env.enc'] }]);
  const all = unwrapScriptsInText(wrapped, ['.env.enc', '.env.local.enc']);
  assert.equal(all.text, text);
  assert.deepEqual(all.changed.map((c) => c.name), ['dev', 'build']);
  const some = unwrapScriptsInText(wrapped, ['.env.local.enc']);
  assert.deepEqual(some.changed.map((c) => [c.name, c.to]), [['dev', 'hello-env run -- next dev']]);
  assert.equal(unwrapScriptsInText(text, 'prod.env.enc').changed[0].to, 'node x.js');
});
