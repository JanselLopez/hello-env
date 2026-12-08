'use strict';
// Prueba contra Windows Hello o Touch ID de verdad. Pide 3 gestos (crear, descifrar, descifrar)
// con una clave aparte, "hello-env-selftest", que se borra al final.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { helloProvider: h } = require('../src/hello');

const KEY = 'hello-env-selftest';

function step(msg) { console.error(`\n> ${msg}`); }

try {
  h.assertSupported();
  if (h.exists(KEY)) { step('Quedó una clave de una prueba anterior; se borra'); h.remove(KEY); }

  step(`1/3 Confirma con ${h.label} para CREAR la clave de prueba`);
  h.create(KEY, 'hello-env: prueba, crear clave');
  assert.equal(h.exists(KEY), true);

  const secret = crypto.randomBytes(32);
  let t = Date.now();
  const wrapped = h.wrap(KEY, secret);
  console.error(`  cifrar: sin gesto, ${wrapped.length} bytes, ${Date.now() - t} ms`);

  step(`2/3 Confirma con ${h.label} para DESCIFRAR`);
  t = Date.now();
  assert.deepEqual(h.unwrap(KEY, wrapped, 'hello-env: prueba, descifrar (1)'), secret);
  console.error(`  descifrado correcto (${Date.now() - t} ms)`);

  step(`3/3 Debe volver a pedir ${h.label} (sin caché del gesto)`);
  t = Date.now();
  assert.deepEqual(h.unwrap(KEY, wrapped, 'hello-env: prueba, descifrar (2)'), secret);
  console.error(`  descifrado correcto (${Date.now() - t} ms)`);

  console.error(`\nOK: ${h.label} cifra sin gesto y pide gesto en cada descifrado.`);
} catch (e) {
  console.error(`\nFALLO: ${e.code || ''} ${e.message}`);
  process.exitCode = 1;
} finally {
  try { if (h.exists(KEY)) { h.remove(KEY); console.error('Clave de prueba borrada.'); } } catch (e) { console.error(`No se pudo borrar la clave de prueba: ${e.message}`); }
}
