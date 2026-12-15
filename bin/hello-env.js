#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { spawn } = require('node:child_process');
const lib = require('../src/index');
const project = require('../src/project');
const { pickEditor, quoteArg, editText, diffVars } = require('../src/edit');
const { editInTerminal } = require('../src/tui');

const HELP = `hello-env: .env cifrados con Windows Hello (Windows) o Touch ID (macOS)

Uso:
  hello-env init [FICHEROS...] [--key NOMBRE] [--yes]
      Deja el proyecto listo, paso a paso y preguntando antes de tocar nada:
      Windows Hello o Touch ID (si falta algo abre la pantalla para configurarlo),
      la clave en el TPM o el Secure Enclave, cifrar los .env (.env, .env.local, .env.prod...),
      .gitignore y scripts de package.json. Sin FICHEROS busca todos los .env*
      menos las plantillas (.env.example...) y te deja elegir cuáles cifrar.
      Para cifrar solo uno: hello-env init .env.prod
      Se puede repetir: lo hecho se salta.
      --yes  acepta lo recomendado sin preguntar (sin frase de recuperación)

  hello-env encrypt [ENTRADA=.env] [-o SALIDA] [--key NOMBRE] [--recovery] [--rm]
      Cifra un .env. SALIDA por defecto: ENTRADA + ".enc".
      --recovery  añade una frase de recuperación (si se pierde la clave de Hello)
      --rm        comprueba que se descifra bien (pide Hello) y borra ENTRADA

  hello-env run [-f .env.enc]... [--override] -- COMANDO [ARGS...]
      Descifra (pide Hello) y ejecuta COMANDO con las variables en su entorno.
      Con varios -f, cada fichero pisa a los anteriores; los cifrados juntos
      se abren con un solo gesto. Sin --override no pisa variables que ya existan.

  hello-env edit [FICHERO] [--editor COMANDO]
      Edita el fichero en la propia terminal y lo vuelve a cifrar al guardar
      (un solo gesto). Vale ".env.prod" o ".env.prod.enc". Todo en memoria: no
      escribe nada en claro en el disco.
      --editor  usa otro editor (notepad, vim, "code"...). Ojo: mientras editas
                hay una copia en claro en una carpeta temporal, que se borra al terminar.
  hello-env set NOMBRE [-f .env.enc]      Pide el valor (oculto) y lo guarda
  hello-env unset NOMBRE [-f .env.enc]    Quita la variable
  hello-env decrypt [-f .env.enc] [--recovery]
      Escribe el .env en claro por stdout (con --recovery, usando la frase y sin Hello).

  hello-env eject [-f FICHERO.enc]... [--recovery] [--yes]
      Deshace init: deja los .env en claro (UTF-8, sin pisar ninguno existente),
      borra los .enc y quita hello-env de los scripts de package.json.
      Sin -f, todos los .env*.enc de la carpeta. Pregunta si borrar la clave
      de Hello (por defecto no).
      --recovery  descifra con la frase, sin Hello ni Touch ID (clave perdida u otro equipo)
  hello-env recover [-f FICHERO.enc]... [--key NOMBRE]
      Abre los ficheros con la frase de recuperación y los vuelve a atar a Hello
      (sin -f, todos los .env*.enc de la carpeta).
  hello-env delete-key [--key NOMBRE] --yes
      Borra la clave de Hello. Los ficheros atados a ella ya no se podrán abrir
      salvo con su frase de recuperación.
`;

function parseArgs(argv) {
  const out = { _: [], rest: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { out.rest = argv.slice(i + 1); break; }
    if (a === '-f' || a === '--file') {
      const f = argv[++i];
      if (!f) throw new Error(`${a} necesita un fichero`);
      (out.files = out.files || []).push(f);
    }
    else if (a === '-o' || a === '--out') out.out = argv[++i];
    else if (a === '--key') out.key = argv[++i];
    else if (a === '--editor') {
      out.editor = argv[++i];
      if (!out.editor) throw new Error('--editor necesita un comando');
    }
    else if (a === '--recovery') out.recovery = true;
    else if (a === '--rm') out.rm = true;
    else if (a === '--override') out.override = true;
    else if (a === '--yes') out.yes = true;
    else if (a === '-h' || a === '--help') out.help = true;
    else if (a.startsWith('-')) throw new Error(`Opción desconocida: ${a}`);
    else out._.push(a);
  }
  return out;
}

// Un único lector de líneas para todo el proceso: con varios, el primero se
// queda con todo lo que llega por stdin cuando no es una terminal.
const input = { rl: null, queue: [], waiters: [], closed: false, muted: false };

function lines() {
  if (!input.rl) {
    const tty = Boolean(process.stdin.isTTY);
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: tty });
    if (tty) input.closed = false; // reabierto después de ceder la terminal al editor
    // Ctrl+C o Ctrl+D en una pregunta es salir, no aceptar la respuesta por defecto.
    if (tty) rl.on('close', () => { if (input.rl === rl) { process.stderr.write('\n'); process.exit(130); } });
    rl._writeToOutput = (s) => { if (!input.muted) process.stderr.write(s); };
    rl.on('line', (l) => { const w = input.waiters.shift(); if (w) w(l); else input.queue.push(l); });
    rl.on('close', () => { input.closed = true; while (input.waiters.length) input.waiters.shift()(''); });
    input.rl = rl;
  }
  return input;
}

function closeInput() {
  const { rl } = input;
  input.rl = null;
  if (rl) rl.close();
}

function readLine(prompt, hidden = false) {
  const st = lines();
  // El lector repinta la línea con su propio prompt al teclear: se lo damos
  // para que no pise la pregunta con su "> " por defecto. En modo oculto la
  // pregunta se escribe aparte y el prompt del lector queda vacío.
  if (hidden) {
    process.stderr.write(prompt);
    st.rl.setPrompt('');
  } else {
    st.rl.setPrompt(prompt);
    st.rl.prompt();
  }
  st.muted = hidden && Boolean(process.stdin.isTTY);
  return new Promise((resolve) => {
    if (st.queue.length) resolve(st.queue.shift());
    else if (st.closed) resolve('');
    else st.waiters.push(resolve);
  }).then((l) => {
    if (st.muted) { st.muted = false; process.stderr.write('\n'); }
    if (!process.stdin.isTTY) process.stderr.write('\n');
    return l;
  });
}

// Lee una línea sin mostrarla en pantalla.
function readSecret(prompt) {
  return readLine(prompt, true);
}

const YES = ['s', 'si', 'sí', 'y', 'yes'];
const NO = ['n', 'no'];

// Sí/no. Una respuesta que no es ni sí ni no se vuelve a preguntar (nunca se toma como "no").
async function ask(question, def = true) {
  for (;;) {
    if (input.closed && input.queue.length === 0) return def;
    const a = (await readLine(`${question} ${def ? '(S/n)' : '(s/N)'} `)).trim().toLowerCase();
    if (a === '') return def;
    if (YES.includes(a)) return true;
    if (NO.includes(a)) return false;
    console.error('  Responde s o n (aquí no se escribe la frase; te la pido justo después).');
  }
}

// Cuáles de los .env encontrados se cifran.
async function chooseFiles(files) {
  files.forEach((f, i) => console.error(`    ${i + 1}) ${f}`));
  for (;;) {
    const a = await readLine('¿Cuáles cifro? (Enter = todos; números o nombres, p. ej. 2 o 1,3; n = ninguno) ');
    const chosen = project.parseSelection(a, files);
    if (chosen) return chosen;
    console.error(`  No entiendo "${a.trim()}". Usa los números de la lista.`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Cómo se llama el gesto en este sistema: "Windows Hello" o "Touch ID".
const HELLO = lib.helloProvider.label || 'Windows Hello';

const WITHOUT_RECOVERY = process.platform === 'darwin' ? [
  '  Sin frase, estos secretos se pierden para siempre si:',
  '    - borras o reinstalas macOS, o cambias de Mac,',
  '    - se estropea la placa (el Secure Enclave va en ella),',
  '    - alguien borra la clave (~/.hello-env/keys).',
  '  En cualquiera de esos casos, ni tú ni nadie podrá volver a abrir el .env.enc.',
] : [
  '  Sin frase, estos secretos se pierden para siempre si:',
  '    - reseteas u olvidas el PIN de Windows Hello,',
  '    - reinstalas Windows o cambias de equipo,',
  '    - se estropea la placa o el chip TPM,',
  '    - alguien borra la clave de Hello.',
  '  En cualquiera de esos casos, ni tú ni nadie podrá volver a abrir el .env.enc.',
];

// Pregunta por la frase; si dice que no, avisa de lo que se pierde y pregunta una vez más.
async function askRecovery(confirm, yes) {
  if (yes) {
    console.error('  --yes: sin frase de recuperación.');
    console.error(WITHOUT_RECOVERY.join('\n'));
    return undefined;
  }
  console.error(`  La frase de recuperación abre el .env.enc si un día pierdes la clave de ${HELLO}.`);
  console.error('  Guárdala en un gestor de contraseñas (por ejemplo 1Password, Bitwarden o KeePass), no en un fichero');
  console.error('  ni en el proyecto. Que sea larga y aleatoria: el gestor puede generártela.');
  if (!(await confirm('¿Añadir frase de recuperación? (recomendado)'))) {
    console.error(WITHOUT_RECOVERY.join('\n'));
    if (await confirm('¿Seguro que sigues sin frase? (n = ponerla ahora)', false)) {
      console.error('  De acuerdo, sin frase de recuperación. Más adelante solo podrás añadirla con eject + init.');
      return undefined;
    }
  }
  for (;;) {
    const a = await readSecret('  Frase de recuperación (mín. 12 caracteres; pégala desde tu gestor de contraseñas): ');
    if (a.length < 12) { console.error('  Demasiado corta.'); continue; }
    const b = await readSecret('  Repítela: ');
    if (a === b) return a;
    console.error('  No coinciden, otra vez.');
  }
}

async function initProject(o, key) {
  if (!process.stdin.isTTY && !o.yes) {
    throw new Error('init es interactivo: ejecútalo en una terminal, o con --yes para aceptar lo recomendado');
  }
  const confirm = (q, def = true) => (o.yes ? Promise.resolve(def) : ask(q, def));
  const hello = lib.helloProvider;
  const here = fs.readdirSync('.');
  const asked = [...new Set([...o._, ...(o.files || [])])];
  const plain = asked.length ? asked : project.findEnvFiles(here);
  for (const f of plain) {
    if (!fs.existsSync(f)) throw new Error(`No existe ${f}`);
    if (f.endsWith('.enc')) throw new Error(`${f} ya está cifrado; pasa el .env en claro`);
  }

  console.error(`\n[1/5] ${HELLO}`);
  if (hello.supported()) {
    console.error('  Configurado.');
  } else {
    console.error(`  Falta configurarlo. ${hello.setupHint}`);
    console.error('  Te abro la pantalla para hacerlo y te espero aquí; Ctrl+C para salir.');
    hello.openSetup();
    const until = Date.now() + 15 * 60 * 1000;
    while (!hello.supported()) {
      if (Date.now() > until) throw new Error(`${HELLO} sigue sin configurar; vuelve a ejecutar hello-env init cuando lo tengas`);
      process.stderr.write('.');
      await sleep(3000);
    }
    console.error(`\n  Listo, ${HELLO} configurado.`);
  }

  console.error(`\n[2/5] Clave '${key}' (${HELLO})`);
  if (hello.exists(key)) {
    console.error('  Ya existe en este equipo.');
  } else {
    console.error(`  Confirma con ${HELLO} para crearla...`);
    hello.create(key, `hello-env: crear la clave '${key}'`);
    console.error(`  Creada. No se puede exportar y pedirá ${HELLO} en cada uso.`);
  }

  console.error('\n[3/5] Ficheros .env');
  const encBefore = project.findEncFiles(here);
  const both = plain.filter((f) => fs.existsSync(`${f}.enc`));
  let todo = plain.filter((f) => !fs.existsSync(`${f}.enc`));
  if (encBefore.length) console.error(`  Ya cifrados: ${encBefore.join(', ')}`);
  for (const f of both) console.error(`  Ojo: ${f} sigue en claro junto a ${f}.enc. No lo toco; bórralo si ya está todo en ${f}.enc.`);
  const found = todo;
  if (todo.length > 1 && asked.length === 0 && !o.yes) {
    console.error('  Sin cifrar:');
    todo = await chooseFiles(todo);
    const left = found.filter((f) => !todo.includes(f));
    if (left.length) console.error(`  Se quedan en claro, sin tocar: ${left.join(', ')}`);
  }
  if (found.length && todo.length === 0) {
    console.error('  Saltado.');
  } else if (todo.length) {
    if (await confirm(`¿Cifrar ${todo.join(', ')} y borrar ${todo.length > 1 ? 'los originales' : 'el original'}?`)) {
      const pairs = todo.map((f) => ({ input: f, output: `${f}.enc` }));
      let recovery;
      if (encBefore.length) {
        console.error(`  Se añaden al mismo cifrado que ${encBefore[0]} (misma huella y misma frase).`);
        console.error(`  Confirma con ${HELLO} para abrirlo...`);
      } else {
        recovery = await askRecovery(confirm, o.yes);
      }
      const r = lib.encryptFiles(pairs, { key, recovery, joinWith: encBefore[0], who: 'hello-env init (añadir ficheros)' });
      console.error(`  Cifrado. Confirma con ${HELLO} para comprobar que se descifra bien...`);
      const back = lib.decryptFiles(pairs.map((p) => p.output), { who: 'hello-env init (comprobar el cifrado)' });
      pairs.forEach((p, i) => {
        if (back[i] !== fs.readFileSync(p.input, 'utf8')) throw new Error(`La comprobación de ${p.output} no coincide; NO se borra nada`);
      });
      for (const p of pairs) fs.unlinkSync(p.input);
      console.error(`  Comprobado. Borrados: ${todo.join(', ')}.${r.recovery ? '' : ' (Sin frase de recuperación.)'}`);
    } else {
      console.error('  Saltado.');
    }
  } else if (encBefore.length === 0 && both.length === 0) {
    if (await confirm('No hay ningún .env. ¿Crear .env.enc vacío para ir añadiendo variables con "hello-env set"?')) {
      const recovery = await askRecovery(confirm, o.yes);
      lib.encryptFiles([{ output: lib.DEFAULT_FILE, text: '' }], { key, recovery });
      console.error('  Creado.');
    } else {
      console.error('  Saltado.');
    }
  } else {
    console.error('  Nada nuevo que cifrar. Usa "hello-env set NOMBRE -f FICHERO.enc" para añadir variables.');
  }
  const encNow = project.findEncFiles(fs.readdirSync('.'));

  console.error('\n[4/5] .gitignore');
  const gi = fs.existsSync('.gitignore') ? fs.readFileSync('.gitignore', 'utf8') : '';
  const plainNames = [...new Set([...plain, ...encNow.map((f) => f.slice(0, -4))])];
  const g = project.ensureGitignore(gi, plainNames.length ? plainNames.flatMap((f) => [f, `${f}.enc`]) : undefined);
  if (g.added.length) {
    fs.writeFileSync('.gitignore', g.text);
    console.error(`  Añadido: ${g.added.join(', ')} (los .enc solo se abren en este equipo, no sirven en git).`);
  } else {
    console.error('  Ya ignora los .env y sus .enc.');
  }

  console.error('\n[5/5] Scripts de package.json');
  if (!fs.existsSync('package.json')) {
    console.error('  No hay package.json; usa "hello-env run -f FICHERO.enc -- COMANDO" a mano.');
  } else {
    const text = fs.readFileSync('package.json', 'utf8');
    const pkg = JSON.parse(text);
    const entries = project.wrappableScripts(pkg, encNow);
    if (entries.length === 0) {
      console.error('  Nada que cambiar.');
    } else {
      for (const e of entries) console.error(`  ${e.name}: ${project.wrappedValue(pkg, e)}`);
      if (await confirm('¿Hacer estos cambios? (cada script carga solo los .env de su modo: dev, producción o test)')) {
        fs.writeFileSync('package.json', project.wrapScriptsInText(text, entries));
        console.error('  Hecho.');
      } else {
        console.error('  Saltado.');
      }
    }
    const used = new Set(entries.flatMap((e) => e.files));
    for (const s of Object.values(pkg.scripts || {})) {
      const w = project.parseWrapped(s);
      if (w) w.files.forEach((f) => used.add(path.normalize(f)));
    }
    const loose = encNow.filter((f) => !used.has(f) && !used.has(path.normalize(f)));
    if (loose.length) console.error(`  Sin script que los cargue: ${loose.join(', ')}. Úsalos con "hello-env run -f FICHERO.enc -- COMANDO".`);
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    if (!deps['hello-env']) console.error('  Ojo: hello-env no está en devDependencies; instálalo para que los scripts lo encuentren.');
  }

  console.error(`\nHecho. Cada vez que arranques, ${HELLO} te pedirá confirmación.`);
  return 0;
}

async function ejectProject(o, key) {
  if (!process.stdin.isTTY && !o.yes) {
    throw new Error('eject es interactivo: ejecútalo en una terminal, o con --yes');
  }
  const confirm = (q, def = true) => (o.yes ? Promise.resolve(def) : ask(q, def));
  const files = o.files || project.findEncFiles(fs.readdirSync('.'));
  if (files.length === 0) throw new Error('No hay ningún .env*.enc en esta carpeta');
  const targets = files.map((f) => (f.endsWith('.enc') ? f.slice(0, -4) : `${f}.plain`));
  files.forEach((f) => { if (!fs.existsSync(f)) throw new Error(`No existe ${f}`); });
  targets.forEach((t) => { if (fs.existsSync(t)) throw new Error(`Ya existe ${t}; muévelo o bórralo antes (no lo piso)`); });

  if (!(await confirm(`Esto deja ${targets.join(', ')} en claro en el disco y borra ${files.join(', ')}. ¿Seguir?`))) return 0;

  console.error(`\n[1/4] Descifrar ${files.join(', ')}`);
  let texts;
  if (o.recovery) {
    const none = files.filter((f) => !lib.hasRecovery(f));
    if (none.length) throw new Error(`${none.join(', ')} no tiene${none.length > 1 ? 'n' : ''} frase de recuperación; usa eject sin --recovery`);
    texts = lib.decryptFiles(files, { recovery: await readSecret('  Frase de recuperación: ') });
  } else {
    console.error(`  Confirma con ${HELLO}...`);
    texts = lib.decryptFiles(files, { who: 'hello-env eject' });
  }

  console.error('\n[2/4] Escribir los .env en claro');
  files.forEach((f, i) => {
    fs.writeFileSync(targets[i], texts[i], { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    if (fs.readFileSync(targets[i], 'utf8') !== texts[i]) throw new Error(`${targets[i]} no coincide con lo descifrado; NO se borra ${f}`);
  });
  files.forEach((f, i) => {
    fs.unlinkSync(f);
    console.error(`  ${targets[i]} escrito y comprobado (${Object.keys(lib.parse(texts[i])).length} variables). ${f} borrado.`);
  });

  console.error('\n[3/4] Scripts de package.json');
  if (fs.existsSync('package.json')) {
    const same = (a, b) => path.resolve(a) === path.resolve(b);
    const { text, changed } = project.unwrapScriptsInText(fs.readFileSync('package.json', 'utf8'), files, same);
    if (changed.length) {
      fs.writeFileSync('package.json', text);
      for (const c of changed) console.error(`  ${c.name}: ${c.to}`);
    } else {
      console.error('  Ninguno usaba hello-env.');
    }
  } else {
    console.error('  No hay package.json.');
  }

  console.error(`\n[4/4] Clave '${key}' (${HELLO})`);
  let keyExists = false;
  try { keyExists = lib.helloProvider.exists(key); } catch { /* sin Hello en este equipo */ }
  if (!keyExists) {
    console.error('  No existe en este equipo.');
  } else if (await confirm(`¿Borrar también la clave '${key}'? Otros proyectos de este equipo que la usen ya no podrán abrirse`, false)) {
    lib.helloProvider.remove(key);
    console.error('  Borrada.');
  } else {
    console.error('  Se queda (la usan los demás proyectos con hello-env).');
  }

  console.error(`\nHecho. ${targets.join(', ')} siguen en .gitignore. Si ya no queda ningún .enc: npm uninstall hello-env`);
  return 0;
}

// Fichero de `edit`: ".env.prod" o ".env.prod.enc". Sin nombre, .env.enc o el único que haya.
function encToEdit(o) {
  const names = [...o._, ...(o.files || [])];
  if (names.length > 1) throw new Error('edit trabaja con un solo fichero');
  if (names.length === 1) {
    const f = names[0].endsWith('.enc') ? names[0] : `${names[0]}.enc`;
    if (!fs.existsSync(f)) throw new Error(`No existe ${f}`);
    return f;
  }
  const all = project.findEncFiles(fs.readdirSync('.'));
  if (all.includes(lib.DEFAULT_FILE)) return lib.DEFAULT_FILE;
  if (all.length === 0) throw new Error('No hay ningún .env*.enc en esta carpeta');
  if (all.length > 1) throw new Error(`Di cuál: hello-env edit FICHERO (${all.join(', ')})`);
  return all[0];
}

async function editEnc(o, opts = {}) {
  const file = encToEdit(o);
  const name = path.basename(file).slice(0, -4);
  const external = async (text) => {
    const { command, program, keepsHistory } = pickEditor(o.editor);
    console.error(`Abriendo ${name} con ${program}. Guarda y cierra para volver a cifrarlo.`);
    console.error('Mientras editas hay una copia en claro en una carpeta temporal; se borra al terminar.');
    if (keepsHistory) {
      console.error(`Ojo: ${program} guarda copias en claro en su historial local. Desactívalo (workbench.localHistory.enabled) o usa --editor con otro.`);
    }
    return editText(text, {
      name,
      command,
      waitForUser: () => readLine('Cuando hayas guardado y cerrado el fichero, pulsa Enter (Ctrl+C = descartar) '),
    });
  };
  // Antes de pedir el gesto: sin terminal no hay dónde editar.
  if (!o.editor && !(process.stdin.isTTY && process.stdout.isTTY)) {
    throw new Error('edit necesita una terminal interactiva. Para cambiar una variable: hello-env set NOMBRE');
  }
  let diff;
  const saved = await lib.editFile(file, async (text) => {
    const next = o.editor ? await external(text) : await editInTerminal(text, { name });
    if (next == null) return null;
    diff = diffVars(lib.parse(text), lib.parse(next));
    if (Object.keys(lib.parse(text)).length && Object.keys(lib.parse(next)).length === 0
      && !(await ask(`${name} se queda sin ninguna variable. ¿Guardarlo así?`, false))) return null;
    return next;
  }, { who: 'hello-env edit', ...opts });
  if (!saved) { console.error(`Sin cambios: ${file} sigue igual.`); return 0; }
  console.error(`${file} cifrado de nuevo.`);
  for (const [label, names] of [['Añadidas', diff.added], ['Cambiadas', diff.changed], ['Quitadas', diff.removed]]) {
    if (names.length) console.error(`  ${label}: ${names.join(', ')}`);
  }
  return 0;
}

async function main(argv) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === 'help' || cmd === '-h' || cmd === '--help') {
    process.stdout.write(HELP);
    return 0;
  }
  const o = parseArgs(rest);
  if (o.help) { process.stdout.write(HELP); return 0; }
  const key = o.key || lib.DEFAULT_KEY;
  const file = (o.files && o.files[0]) || lib.DEFAULT_FILE;
  const single = (name) => {
    if (o.files && o.files.length > 1) throw new Error(`${name} trabaja con un solo fichero; pasa un único -f`);
  };

  switch (cmd) {
    case 'init':
      return initProject(o, key);

    case 'encrypt': {
      single('encrypt');
      const input = o._[0] || '.env';
      const output = o.out || `${input}.enc`;
      if (path.resolve(input) === path.resolve(output)) throw new Error('ENTRADA y SALIDA no pueden ser el mismo fichero');
      if (!fs.existsSync(input)) throw new Error(`No existe ${input}`);
      if (!lib.helloProvider.exists(key)) {
        lib.helloProvider.assertSupported();
        throw new Error(`No existe la clave '${key}'. Ejecuta primero: hello-env init`);
      }
      let recovery;
      if (o.recovery) {
        recovery = await readSecret('Frase de recuperación (mín. 12 caracteres): ');
        const again = await readSecret('Repítela: ');
        if (recovery !== again) throw new Error('Las frases no coinciden');
      }
      lib.encryptFile(input, output, { key, recovery });
      console.error(`Cifrado en ${output}.`);
      if (o.rm) {
        console.error(`Comprobando que se descifra (confirma con ${HELLO})...`);
        const back = lib.decryptFile(output, { who: 'hello-env encrypt --rm (comprobar el cifrado)' });
        if (back !== fs.readFileSync(input, 'utf8')) throw new Error(`La comprobación no coincide; NO se borra ${input}`);
        fs.unlinkSync(input);
        console.error(`Comprobado. ${input} borrado.`);
      } else {
        console.error(`${input} sigue en claro. Bórralo cuando hayas comprobado que funciona (o usa --rm).`);
      }
      if (!recovery) console.error('Sin frase de recuperación: si se pierde la clave de Hello, este fichero no se podrá abrir.');
      return 0;
    }

    case 'run': {
      if (!o.rest || o.rest.length === 0) throw new Error('Falta el comando: hello-env run -- COMANDO');
      const env = { ...process.env };
      lib.config({ path: o.files || [lib.DEFAULT_FILE], override: o.override, env, who: o.rest.join(' ') });
      const commandLine = o.rest.map((a) => quoteArg(a)).join(' ');
      closeInput();
      const child = spawn(commandLine, { stdio: 'inherit', env, shell: true, windowsHide: false });
      return await new Promise((resolve) => {
        child.on('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
        child.on('error', (e) => { console.error(e.message); resolve(1); });
      });
    }

    case 'edit':
      return editEnc(o);

    case 'set': {
      single('set');
      const name = o._[0];
      if (!name) throw new Error('Uso: hello-env set NOMBRE');
      const value = await readSecret(`Valor de ${name}: `);
      lib.setVarInFile(file, name, value, { who: `hello-env set ${name}` });
      console.error(`${name} guardada en ${file}.`);
      return 0;
    }

    case 'unset': {
      single('unset');
      const name = o._[0];
      if (!name) throw new Error('Uso: hello-env unset NOMBRE');
      const removed = lib.unsetVarInFile(file, name, { who: `hello-env unset ${name}` });
      console.error(removed ? `${name} quitada de ${file}.` : `${name} no estaba en ${file}.`);
      return 0;
    }

    case 'decrypt': {
      single('decrypt');
      const recovery = o.recovery ? await readSecret('Frase de recuperación: ') : undefined;
      process.stdout.write(lib.decryptFile(file, { recovery, who: 'hello-env decrypt (todo en claro por pantalla)' }));
      return 0;
    }

    case 'eject':
      return ejectProject(o, key);

    case 'recover': {
      if (!lib.helloProvider.exists(key)) throw new Error(`No existe la clave '${key}'. Ejecuta primero: hello-env init --key ${key}`);
      const targets = o.files || project.findEncFiles(fs.readdirSync('.'));
      if (targets.length === 0) throw new Error('No hay ningún .env*.enc en esta carpeta');
      const passphrase = await readSecret('Frase de recuperación: ');
      lib.recoverFiles(targets, passphrase, { key });
      console.error(`${targets.join(', ')}: vuelven a abrirse con la clave '${key}' (${HELLO}).`);
      return 0;
    }

    case 'delete-key': {
      if (!o.yes) throw new Error(`Esto borra la clave '${key}' para siempre. Repite con --yes si estás seguro.`);
      lib.helloProvider.remove(key);
      console.error(`Clave '${key}' borrada.`);
      return 0;
    }

    default:
      throw new Error(`Comando desconocido: ${cmd}. Usa hello-env help`);
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => { closeInput(); process.exitCode = code; },
    (err) => { closeInput(); console.error(`hello-env: ${err.message}`); process.exitCode = 1; },
  );
}

module.exports = { ask, askRecovery, chooseFiles, editEnc, parseArgs, closeInput };
