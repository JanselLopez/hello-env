'use strict';
// Parser de .env compatible con el de dotenv (v16, licencia BSD-2-Clause),
// para no depender de paquetes externos en algo que maneja secretos.

const LINE = /(?:^|^)\s*(?:export\s+)?([\w.-]+)(?:\s*=\s*?|:\s+?)(\s*'(?:\\'|[^'])*'|\s*"(?:\\"|[^"])*"|\s*`(?:\\`|[^`])*`|[^#\r\n]+)?\s*(?:#.*)?(?:$|$)/mg;

function parse(src) {
  const obj = {};
  const lines = String(src).replace(/\r\n?/mg, '\n');
  let match;
  LINE.lastIndex = 0;
  while ((match = LINE.exec(lines)) != null) {
    const key = match[1];
    let value = (match[2] || '').trim();
    const quote = value[0];
    value = value.replace(/^(['"`])([\s\S]*)\1$/mg, '$2');
    if (quote === '"') {
      value = value.replace(/\\n/g, '\n').replace(/\\r/g, '\r');
    }
    obj[key] = value;
  }
  return obj;
}

// Representa un valor de forma que parse() lo devuelva idéntico.
function quote(value) {
  const v = String(value);
  if (!/[\r\n]/.test(v)) {
    if (!v.includes("'")) return `'${v}'`;
    if (!v.includes('"')) return `"${v}"`;
    if (!v.includes('`')) return `\`${v}\``;
  } else if (!v.includes('"') && !/\\[nr]/.test(v)) {
    return `"${v.replace(/\r/g, '\\r').replace(/\n/g, '\\n')}"`;
  }
  throw new Error('El valor tiene una combinación de comillas y saltos de línea que el formato .env no puede representar');
}

const NAME = /^[\w.-]+$/;

// Cambia o añade NOMBRE en el texto de un .env conservando el resto tal cual.
function setVar(text, name, value) {
  if (!NAME.test(name)) throw new Error(`Nombre de variable no válido: ${name}`);
  const current = parse(text);
  if (name in current && /[\r\n]/.test(current[name])) {
    throw new Error(`${name} tiene un valor de varias líneas; edítalo con decrypt/encrypt`);
  }
  const line = `${name}=${quote(value)}`;
  const re = new RegExp(`^[ \\t]*(?:export[ \\t]+)?${escape(name)}[ \\t]*[=:].*$`, 'm');
  if (re.test(text)) return text.replace(re, () => line);
  const sep = text === '' || text.endsWith('\n') ? '' : '\n';
  return `${text}${sep}${line}\n`;
}

function unsetVar(text, name) {
  const current = parse(text);
  if (!(name in current)) return { text, removed: false };
  if (/[\r\n]/.test(current[name])) {
    throw new Error(`${name} tiene un valor de varias líneas; edítalo con decrypt/encrypt`);
  }
  const re = new RegExp(`^[ \\t]*(?:export[ \\t]+)?${escape(name)}[ \\t]*[=:].*(?:\\r?\\n|$)`, 'mg');
  return { text: text.replace(re, ''), removed: true };
}

function escape(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

module.exports = { parse, quote, setVar, unsetVar };
