'use strict';
// Abre un texto descifrado en el editor del usuario y devuelve lo que guardó.
// Mientras se edita existe una copia en claro, en una carpeta temporal privada
// (fuera del proyecto). Se borra siempre: al terminar, si algo falla o con Ctrl+C.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const BOM = '\uFEFF';

// Editores que vuelven al instante si no se les pide esperar.
const WAIT_FLAG = { code: '--wait', 'code-insiders': '--wait', codium: '--wait', cursor: '--wait', windsurf: '--wait', zed: '--wait', subl: '--wait' };
// Guardan por su cuenta una copia de cada fichero guardado ("historial local").
const KEEPS_HISTORY = ['code', 'code-insiders', 'codium', 'cursor', 'windsurf'];

// Nombre del programa en una línea de comandos: '"C:\\x y\\code.cmd" -n' -> "code"
function programOf(command) {
  const m = /^\s*(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(command);
  const program = m ? m[1] || m[2] || m[3] : '';
  return program.split(/[\\/]/).pop().replace(/\.(?:exe|cmd|bat)$/i, '').toLowerCase();
}

// --editor, VISUAL, EDITOR o el del sistema.
function pickEditor({ editor, env = process.env, platform = process.platform } = {}) {
  let command = editor || env.VISUAL || env.EDITOR || (platform === 'win32' ? 'notepad' : 'nano');
  const program = programOf(command);
  const flag = WAIT_FLAG[program];
  if (flag && !/\s(?:--wait|-w)(?:\s|$)/.test(command)) command += ` ${flag}`;
  return { command, program, keepsHistory: KEEPS_HISTORY.includes(program) };
}

// Cita un argumento para el shell que usa spawn({ shell: true }).
function quoteArg(arg, platform = process.platform) {
  if (platform !== 'win32') return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
  if (arg === '') return '""';
  if (!/[\s"&|<>^%]/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '""')}"`;
}

function wipe(dir) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const n of names) {
    const f = path.join(dir, n);
    try { fs.writeFileSync(f, Buffer.alloc(fs.statSync(f).size)); } catch { /* se borra igual */ }
  }
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

function launch(command, file) {
  return new Promise((resolve, reject) => {
    const child = spawn(`${command} ${quoteArg(file)}`, { stdio: 'inherit', shell: true });
    child.on('error', reject);
    child.on('exit', (code) => resolve(code));
  });
}

// `waitForUser` se llama cuando el editor vuelve sin que se sepa si se acabó de
// editar: el Bloc de notas, por ejemplo, pasa el fichero a una ventana ya abierta
// y termina al instante.
async function editText(text, { name = '.env', command, waitForUser, tmpdir = os.tmpdir() }) {
  const dir = fs.mkdtempSync(path.join(tmpdir, 'hello-env-edit-'));
  const onExit = () => { try { wipe(dir); } catch { /* ya salimos */ } };
  const onSignal = () => process.exit(130); // dispara onExit
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  process.on('exit', onExit);
  for (const s of signals) process.on(s, onSignal);
  try {
    const file = path.join(dir, name.replace(/[^\w.-]/g, '_'));
    fs.writeFileSync(file, text, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    const read = () => {
      const t = fs.readFileSync(file, 'utf8');
      return t.startsWith(BOM) && !text.startsWith(BOM) ? t.slice(1) : t;
    };
    const start = Date.now();
    const code = await launch(command, file);
    if (code !== 0) throw new Error(`El editor (${command}) terminó con error ${code}; no se guarda nada. Elige otro con --editor`);
    if (waitForUser && (Date.now() - start < 3000 || read() === text)) await waitForUser();
    return read();
  } finally {
    try {
      wipe(dir);
    } catch (e) {
      console.error(`OJO: no se pudo borrar la copia en claro. Bórrala a mano: ${dir} (${e.message})`);
    }
    process.removeListener('exit', onExit);
    for (const s of signals) process.removeListener(s, onSignal);
  }
}

// Qué variables cambian entre dos .env ya interpretados. Solo nombres, nunca valores.
function diffVars(before, after) {
  const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  return {
    added: Object.keys(after).filter((k) => !has(before, k)),
    removed: Object.keys(before).filter((k) => !has(after, k)),
    changed: Object.keys(after).filter((k) => has(before, k) && before[k] !== after[k]),
  };
}

module.exports = { pickEditor, quoteArg, editText, diffVars };
