'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const { TextBuffer, editInTerminal, visible } = require('../src/tui');

const K = { up: '\x1b[A', down: '\x1b[B', right: '\x1b[C', left: '\x1b[D', end: '\x1b[F', home: '\x1b[H', del: '\x1b[3~', back: '\x7f', f3: '\x1bOR', ctrl: (c) => String.fromCharCode(c.charCodeAt(0) - 96) };

// Terminal simulada: manda las teclas y devuelve el resultado y lo pintado.
async function session(text, keys, { cols = 60, rows = 10 } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const raw = [];
  let screen = '';
  Object.assign(input, { isTTY: true, setRawMode: (v) => raw.push(v) });
  Object.assign(output, { isTTY: true, columns: cols, rows });
  output.on('data', (d) => { screen += d; });
  const done = editInTerminal(text, { name: '.env.prod', input, output });
  for (const k of keys) { input.write(k); await new Promise((r) => setImmediate(() => setImmediate(r))); }
  const result = await done;
  await new Promise(setImmediate);
  return { result, screen, raw };
}

test('tui: escribir, guardar y dejar la terminal como estaba', async () => {
  const r = await session('A=1\nB=2\n', [K.down, K.end, '2', '3', K.ctrl('s')]);
  assert.equal(r.result, 'A=1\nB=223\n');
  assert.deepEqual(r.raw, [true, false]);
  assert.ok(r.screen.startsWith('\x1b[?1049h'));
  assert.ok(r.screen.endsWith('\x1b[?1049l'));
});

test('tui: Enter, Backspace, Supr y borrar línea', async () => {
  assert.equal((await session('A=1\nB=2\nC=3', [K.end, '\r', 'N=9', K.ctrl('s')])).result, 'A=1\nN=9\nB=2\nC=3');
  assert.equal((await session('A=1\nB=2', [K.down, K.back, K.ctrl('s')])).result, 'A=1B=2');
  assert.equal((await session('A=1\nB=2', [K.del, K.ctrl('s')])).result, '=1\nB=2');
  assert.equal((await session('A=1\nB=2\nC=3', [K.down, K.ctrl('k'), K.ctrl('s')])).result, 'A=1\nC=3');
});

test('tui: salir sin cambios no pregunta; con cambios, s guarda, n descarta, otra sigue', async () => {
  assert.equal((await session('A=1', [K.ctrl('x')])).result, null);
  assert.equal((await session('A=1', [K.end, '2', K.ctrl('x'), 'n'])).result, null);
  assert.equal((await session('A=1', [K.end, '2', K.ctrl('c'), 's'])).result, 'A=12');
  assert.equal((await session('A=1', [K.end, '2', K.ctrl('x'), 'z', '3', K.ctrl('s')])).result, 'A=123');
});

test('tui: deshacer', async () => {
  const r = await session('A=1\nB=2', [K.ctrl('k'), K.ctrl('z'), K.end, 'x', 'y', K.ctrl('z'), K.ctrl('s')]);
  assert.equal(r.result, 'A=1\nB=2');
});

test('tui: buscar', async () => {
  const r = await session('A=1\nB=2\nSTRIPE_KEY=x\nB_STRIPE=y', [K.ctrl('f'), 'stripe', '\r', K.ctrl('k'), K.ctrl('s')]);
  assert.equal(r.result, 'A=1\nB=2\nB_STRIPE=y');
  const next = await session('S=1\nS=2\nS=3', [K.ctrl('f'), 's=', '\r', K.f3, K.ctrl('k'), K.ctrl('s')]);
  assert.equal(next.result, 'S=1\nS=2');
});

test('tui: pegar varias líneas, también con saltos de Windows', async () => {
  assert.equal((await session('', ['A=1\r\nB=2\r\nC=3', K.ctrl('s')])).result, 'A=1\nB=2\nC=3');
  assert.equal((await session('', ['\x1b[200~A=1\nB=2\x1b[201~', K.ctrl('s')])).result, 'A=1\nB=2');
});

test('tui: conserva CRLF y BOM; sin cambios, byte a byte', async () => {
  assert.equal((await session('﻿A=1\r\nB=2\r\n', ['X', K.ctrl('s')])).result, '﻿XA=1\r\nB=2\r\n');
  const mixed = 'A=1\r\nB=2\nC=3';
  assert.equal((await session(mixed, [K.ctrl('s')])).result, mixed);
});

test('tui: emoji y acentos se borran enteros', async () => {
  assert.equal((await session('A=ñ😀', [K.end, K.back, K.ctrl('s')])).result, 'A=ñ');
  assert.equal((await session('😀B', [K.right, 'x', K.ctrl('s')])).result, '😀xB');
});

test('tui: un valor no puede mandar secuencias de escape a la terminal', async () => {
  const evil = 'A=\x1b]0;pwned\x07';
  const r = await session(evil, [K.ctrl('x')]);
  assert.ok(!r.screen.includes('\x1b]0;'));
  assert.ok(r.screen.includes('A=·]0;pwned·'));
});

test('tui: líneas largas y ficheros más altos que la pantalla', async () => {
  const long = `K=${'a'.repeat(200)}FIN`;
  const r = await session(`${long}\n${Array.from({ length: 50 }, (_, i) => `V${i}=x`).join('\n')}`, [K.end, '!', '\x1b[6~', K.ctrl('s')]);
  assert.ok(r.result.startsWith(`${long}!\n`));
  assert.ok(r.screen.includes('FIN!'));
  assert.equal(visible('abcdef', 2, 3), 'cde');
});

test('tui: sin terminal, error', async () => {
  await assert.rejects(editInTerminal('A=1', { input: new PassThrough(), output: new PassThrough() }), /terminal interactiva/);
});

test('TextBuffer: borrar la última línea deja el buffer usable', () => {
  const b = new TextBuffer('A=1');
  b.deleteLine();
  b.insert('B');
  assert.equal(b.text, 'B');
});
