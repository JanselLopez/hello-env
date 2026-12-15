'use strict';
// Editor de texto mínimo en la terminal para `hello-env edit`. El texto solo vive
// en la memoria de este proceso: no hay fichero temporal, copia de respaldo ni
// historial. Usa la pantalla alternativa, así que al salir no queda en el scroll.
const readline = require('node:readline');

const MAX_UNDO = 500;
const BOM = '﻿';

const isControl = (cp) => cp < 0x20 || (cp >= 0x7f && cp < 0xa0);

// Columnas que ocupa un carácter (aproximado: CJK y emoji ocupan dos).
function charWidth(cp) {
  if (cp >= 0x300 && cp <= 0x36f) return 0;
  return (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3)
    || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0x1f300 && cp <= 0x1faff) ? 2 : 1;
}

function widthOf(s) {
  let w = 0;
  for (const ch of s) w += charWidth(ch.codePointAt(0));
  return w;
}

// Trozo visible de una línea. Los caracteres de control se pintan como "·":
// un valor no puede mandar secuencias de escape a la terminal.
function visible(line, left, cols) {
  let out = '';
  let col = 0;
  for (const ch of line) {
    const cp = ch.codePointAt(0);
    const w = charWidth(cp);
    if (col >= left) {
      if (col + w - left > cols) break;
      out += ch === '\t' ? ' ' : isControl(cp) ? '·' : ch;
    }
    col += w;
  }
  return out;
}

class TextBuffer {
  constructor(text) {
    this.bom = text.startsWith(BOM) ? BOM : '';
    const body = text.slice(this.bom.length);
    this.eol = body.includes('\r\n') ? '\r\n' : '\n';
    this.original = text;
    this.lines = body.split(/\r?\n/);
    this.start = this.lines.join('\n');
    this.x = 0;
    this.y = 0;
    this.undoStack = [];
    this.typing = false;
  }

  get line() { return this.lines[this.y]; }
  get changed() { return this.lines.join('\n') !== this.start; }
  // Sin cambios devuelve el original byte a byte (aunque mezclara saltos de línea).
  get text() { return this.changed ? this.bom + this.lines.join(this.eol) : this.original; }

  // Guarda un punto de deshacer. Lo tecleado seguido cuenta como un solo paso.
  mark(typing = false) {
    if (!(typing && this.typing)) {
      this.undoStack.push({ lines: this.lines.slice(), x: this.x, y: this.y });
      if (this.undoStack.length > MAX_UNDO) this.undoStack.shift();
    }
    this.typing = typing;
  }

  undo() {
    const s = this.undoStack.pop();
    if (s) Object.assign(this, s);
    this.typing = false;
    return Boolean(s);
  }

  insert(s) {
    this.mark(true);
    this.lines[this.y] = this.line.slice(0, this.x) + s + this.line.slice(this.x);
    this.x += s.length;
  }

  newline() {
    this.mark();
    const rest = this.line.slice(this.x);
    this.lines[this.y] = this.line.slice(0, this.x);
    this.lines.splice(this.y + 1, 0, rest);
    this.y++;
    this.x = 0;
  }

  // Ancho en unidades de string del carácter antes / después del cursor (emoji = 2).
  before() { const c = this.line.codePointAt(this.x - 2); return this.x >= 2 && c > 0xffff ? 2 : 1; }
  after() { return this.line.codePointAt(this.x) > 0xffff ? 2 : 1; }

  backspace() {
    if (this.x === 0 && this.y === 0) return;
    this.left();
    this.del();
  }

  del() {
    if (this.x < this.line.length) {
      const n = this.after();
      this.mark();
      this.lines[this.y] = this.line.slice(0, this.x) + this.line.slice(this.x + n);
    } else if (this.y < this.lines.length - 1) {
      this.mark();
      this.lines[this.y] += this.lines[this.y + 1];
      this.lines.splice(this.y + 1, 1);
    }
  }

  deleteLine() {
    this.mark();
    this.lines.splice(this.y, 1);
    if (this.lines.length === 0) this.lines.push('');
    this.y = Math.min(this.y, this.lines.length - 1);
    this.x = 0;
  }

  left() {
    this.typing = false;
    if (this.x > 0) this.x -= this.before();
    else if (this.y > 0) { this.y--; this.x = this.line.length; }
  }

  right() {
    this.typing = false;
    if (this.x < this.line.length) this.x += this.after();
    else if (this.y < this.lines.length - 1) { this.y++; this.x = 0; }
  }

  moveTo(y, x = this.x) {
    this.typing = false;
    this.y = Math.max(0, Math.min(y, this.lines.length - 1));
    this.x = Math.max(0, Math.min(x, this.line.length));
    // No quedarse en medio de un emoji.
    const c = this.line.charCodeAt(this.x);
    if (this.x > 0 && c >= 0xdc00 && c <= 0xdfff) this.x--;
  }

  // Siguiente aparición desde el cursor, dando la vuelta. Sin distinguir mayúsculas.
  find(query) {
    const q = query.toLowerCase();
    if (!q) return false;
    for (let i = 0; i <= this.lines.length; i++) {
      const y = (this.y + i) % this.lines.length;
      const at = this.lines[y].toLowerCase().indexOf(q, i === 0 ? this.x + 1 : 0);
      if (at !== -1) { this.moveTo(y, at); return true; }
    }
    return false;
  }
}

const HELP = '^S guardar y salir  ^X salir  ^F buscar  ^Z deshacer  ^K borrar línea';

// Edita `text` y devuelve lo guardado, o null si se sale sin guardar.
function editInTerminal(text, { name = '.env', input = process.stdin, output = process.stdout } = {}) {
  if (!input.isTTY || !output.isTTY) {
    return Promise.reject(new Error('edit necesita una terminal interactiva'));
  }
  const buf = new TextBuffer(text);
  let top = 0;
  let left = 0;
  let mode = 'edit'; // edit | find | exit
  let query = '';
  let notice = '';
  let afterCR = false;
  let scheduled = false;
  let finished = false;

  return new Promise((resolve) => {
    const size = () => ({ cols: Math.max(10, (output.columns || 80) - 1), rows: Math.max(1, (output.rows || 24) - 2) });

    const render = () => {
      scheduled = false;
      if (finished) return;
      const { cols, rows } = size();
      if (buf.y < top) top = buf.y;
      if (buf.y >= top + rows) top = buf.y - rows + 1;
      const col = widthOf(buf.line.slice(0, buf.x));
      if (col < left) left = Math.max(0, col - 10);
      if (col >= left + cols) left = col - cols + 10;
      const bar = (s) => `\x1b[7m${visible(s, 0, cols).padEnd(cols)}\x1b[0m\x1b[K`;
      const out = [bar(` hello-env: ${name}${buf.changed ? ' *' : ''}   línea ${buf.y + 1}/${buf.lines.length}   (solo en memoria)`)];
      for (let i = 0; i < rows; i++) {
        const l = buf.lines[top + i];
        out.push(`${l === undefined ? '\x1b[2m~\x1b[0m' : visible(l, left, cols)}\x1b[K`);
      }
      const foot = mode === 'exit' ? ' ¿Guardar los cambios?  s = guardar   n = descartar   otra tecla = seguir editando'
        : mode === 'find' ? ` Buscar: ${query}` : ` ${notice || HELP}`;
      out.push(bar(foot));
      const cursor = mode === 'find' ? [rows + 2, Math.min(cols, widthOf(foot) + 1)] : [buf.y - top + 2, col - left + 1];
      output.write(`\x1b[?25l\x1b[H${out.join('\r\n')}\x1b[${cursor[0]};${cursor[1]}H\x1b[?25h`);
    };
    // Al pegar llegan muchas teclas seguidas: se pinta una vez por tanda.
    const schedule = () => { if (!scheduled) { scheduled = true; setImmediate(render); } };

    const restore = () => {
      if (finished) return;
      finished = true;
      input.removeListener('keypress', onKey);
      input.removeListener('end', onEnd);
      output.removeListener('resize', schedule);
      process.removeListener('exit', restore);
      process.removeListener('SIGINT', onInterrupt);
      for (const s of ['SIGTERM', 'SIGHUP']) process.removeListener(s, onSignal);
      // Este orden importa: quitar el modo raw ANTES de salir de la pantalla
      // alternativa tumba la consola de Windows (visto en la build 26300).
      output.write('\x1b[?2004l\x1b[2J\x1b[H\x1b[?1049l');
      if (input.setRawMode) input.setRawMode(false);
      input.pause();
    };
    const onInterrupt = () => onKey('', { name: 'c', ctrl: true }); // por si Ctrl+C llega como señal
    const onSignal = () => process.exit(143); // "exit" restaura la terminal
    const finish = (result) => { restore(); resolve(result); };
    const onEnd = () => finish(null);

    const editKey = (str, key) => {
      const { rows } = size();
      if (key.ctrl) {
        switch (key.name) {
          case 's': finish(buf.text); return;
          case 'x': case 'c': case 'q':
            if (buf.changed) mode = 'exit'; else finish(null);
            return;
          case 'z': if (!buf.undo()) notice = 'Nada que deshacer'; return;
          case 'k': buf.deleteLine(); return;
          case 'f': mode = 'find'; return;
          case 'home': buf.moveTo(0, 0); return;
          case 'end': buf.moveTo(buf.lines.length, Infinity); return;
          default: return;
        }
      }
      switch (key.name) {
        case 'up': buf.moveTo(buf.y - 1); return;
        case 'down': buf.moveTo(buf.y + 1); return;
        case 'left': buf.left(); return;
        case 'right': buf.right(); return;
        case 'home': buf.moveTo(buf.y, 0); return;
        case 'end': buf.moveTo(buf.y, Infinity); return;
        case 'pageup': buf.moveTo(buf.y - rows); return;
        case 'pagedown': buf.moveTo(buf.y + rows); return;
        case 'backspace': buf.backspace(); return;
        case 'delete': buf.del(); return;
        case 'return': case 'enter': buf.newline(); return;
        case 'f3': if (query && !buf.find(query)) notice = `No está: ${query}`; return;
        default:
          if (str && !key.meta && (str === '\t' || !isControl(str.codePointAt(0)))) buf.insert(str);
      }
    };

    const findKey = (str, key) => {
      if (key.name === 'return' || key.name === 'enter') {
        mode = 'edit';
        if (query) notice = buf.find(query) ? 'F3 = siguiente' : `No está: ${query}`;
      } else if (key.name === 'escape' || (key.ctrl && ['c', 'x'].includes(key.name))) {
        mode = 'edit';
      } else if (key.name === 'backspace') {
        query = Array.from(query).slice(0, -1).join('');
      } else if (str && !key.ctrl && !key.meta && !isControl(str.codePointAt(0))) {
        query += str;
      }
    };

    function onKey(str, key = {}) {
      if (finished) return;
      // Un pegado de Windows trae \r\n: es un solo salto de línea.
      if (key.name === 'enter' && afterCR) { afterCR = false; return; }
      afterCR = key.name === 'return';
      notice = '';
      if (mode === 'find') findKey(str, key);
      else if (mode === 'exit') {
        mode = 'edit';
        if (/^[sy]$/i.test(str || '') || (key.ctrl && key.name === 's')) finish(buf.text);
        else if (/^n$/i.test(str || '')) finish(null);
      } else editKey(str, key);
      if (!finished) schedule();
    }

    process.on('exit', restore);
    process.on('SIGINT', onInterrupt);
    for (const s of ['SIGTERM', 'SIGHUP']) process.on(s, onSignal);
    readline.emitKeypressEvents(input);
    if (input.setRawMode) input.setRawMode(true);
    input.on('keypress', onKey);
    input.on('end', onEnd);
    output.on('resize', schedule);
    output.write('\x1b[?1049h\x1b[?2004h\x1b[2J');
    input.resume();
    render();
  });
}

module.exports = { TextBuffer, editInTerminal, visible };
