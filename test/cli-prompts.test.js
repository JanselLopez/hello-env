'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const BIN = path.join(__dirname, '..', 'bin', 'hello-env.js');

// Ejecuta askRecovery con las respuestas dadas por stdin (una por línea).
function recovery(lines, yes = false) {
  const code = `
    const { ask, askRecovery, closeInput } = require(${JSON.stringify(BIN)});
    const confirm = (q, d = true) => ask(q, d);
    askRecovery(confirm, ${yes}).then((r) => { closeInput(); process.stdout.write(JSON.stringify(r ?? null)); });
  `;
  const r = spawnSync(process.execPath, ['-e', code], { input: lines.join('\n') + '\n', encoding: 'utf8' });
  return { value: JSON.parse(r.stdout || 'null'), err: r.stderr };
}

test('frase: explica dónde guardarla y la pide', () => {
  const r = recovery(['s', 'frase larga de prueba', 'frase larga de prueba']);
  assert.equal(r.value, 'frase larga de prueba');
  assert.match(r.err, /1Password, Bitwarden o KeePass/);
});

test('frase: al decir que no, avisa de lo que se pierde y vuelve a preguntar', () => {
  const r = recovery(['n', 'n', 'frase larga de prueba', 'frase larga de prueba']);
  assert.equal(r.value, 'frase larga de prueba', 'con n en la segunda pregunta, la pide');
  assert.match(r.err, /se pierden para siempre/);
  assert.match(r.err, /reinstalas Windows/);
});

test('frase: dos veces que no, sigue sin frase', () => {
  const r = recovery(['n', 's']);
  assert.equal(r.value, null);
  assert.match(r.err, /sin frase de recuperación/);
});

test('frase: con --yes no pregunta y avisa', () => {
  const r = recovery([], true);
  assert.equal(r.value, null);
  assert.match(r.err, /se pierden para siempre/);
});

test('respuesta que no es s/n se vuelve a preguntar', () => {
  const r = recovery(['21jansel', 'n', 's']);
  assert.equal(r.value, null);
  assert.match(r.err, /Responde s o n/);
});
