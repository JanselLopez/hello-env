'use strict';
// Formato .env.enc (JSON):
// - El contenido se cifra con AES-256-GCM y una clave de datos aleatoria.
// - La clave de datos va envuelta con la clave RSA de Windows Hello ("wrapped").
//   Envolver no pide Hello; desenvolver sí.
// - Opcional: una copia de la clave de datos envuelta con una frase de
//   recuperación (scrypt), por si se pierde la clave de Hello.
const crypto = require('node:crypto');

const FORMAT = 'hello-env/1';
const ALG = 'AES-256-GCM';
const SCRYPT = { N: 2 ** 17, r: 8, p: 1 };

const b64 = (buf) => Buffer.from(buf).toString('base64');
const unb64 = (s) => Buffer.from(String(s || ''), 'base64');

function gcmSeal(key, plaintext, aad) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  if (aad) c.setAAD(aad);
  const data = Buffer.concat([c.update(plaintext), c.final()]);
  return { iv: b64(iv), tag: b64(c.getAuthTag()), data: b64(data) };
}

function gcmOpen(key, box, aad) {
  const d = crypto.createDecipheriv('aes-256-gcm', key, unb64(box.iv));
  if (aad) d.setAAD(aad);
  d.setAuthTag(unb64(box.tag));
  return Buffer.concat([d.update(unb64(box.data)), d.final()]);
}

function headerAad(doc) {
  return Buffer.from(JSON.stringify({ format: doc.format, alg: doc.alg, key: doc.key }));
}

function scryptKey(passphrase, salt, params) {
  const { N, r, p } = params;
  return crypto.scryptSync(String(passphrase).normalize('NFKC'), salt, 32, {
    N, r, p, maxmem: 256 * N * r + 1024 * 1024,
  });
}

function makeRecovery(dataKey, passphrase, params = SCRYPT) {
  if (!passphrase || String(passphrase).length < 12) {
    throw new Error('La frase de recuperación debe tener al menos 12 caracteres');
  }
  const salt = crypto.randomBytes(16);
  const kek = scryptKey(passphrase, salt, params);
  const box = gcmSeal(kek, dataKey, Buffer.from('hello-env/recovery'));
  return { kdf: 'scrypt', N: params.N, r: params.r, p: params.p, salt: b64(salt), iv: box.iv, tag: box.tag, wrapped: box.data };
}

function validate(doc) {
  if (!doc || doc.format !== FORMAT) throw new Error('No es un fichero de hello-env (formato desconocido)');
  if (doc.alg !== ALG) throw new Error(`Algoritmo no soportado: ${doc.alg}`);
  return doc;
}

// Cifra un texto nuevo: crea una clave de datos y la envuelve con Hello.
// Un "grupo" son los ficheros de un proyecto que comparten clave de datos:
// abrir varios a la vez pide Windows Hello una sola vez.
function newGroup({ provider, key, recovery, scryptParams }) {
  const dataKey = crypto.randomBytes(32);
  return {
    dataKey,
    header: {
      format: FORMAT,
      alg: ALG,
      key,
      wrapped: b64(provider.wrap(key, dataKey)),
      recovery: recovery ? makeRecovery(dataKey, recovery, scryptParams) : null,
    },
  };
}

// El grupo de un fichero ya abierto (para añadirle ficheros nuevos).
function groupOf(doc, dataKey) {
  const { format, alg, key, wrapped, recovery } = doc;
  return { dataKey, header: { format, alg, key, wrapped, recovery } };
}

function sealIn(group, plaintext) {
  return reseal({ ...group.header }, group.dataKey, plaintext);
}

function seal(plaintext, opts) {
  const group = newGroup(opts);
  return { doc: sealIn(group, plaintext), dataKey: group.dataKey };
}

// Vuelve a cifrar con la misma clave de datos (no pide Hello).
function reseal(doc, dataKey, plaintext) {
  const box = gcmSeal(dataKey, Buffer.from(plaintext), headerAad(doc));
  return { ...doc, iv: box.iv, tag: box.tag, data: box.data };
}

// Descifra: pide Windows Hello para desenvolver la clave de datos.
function open(doc, { provider, message }) {
  validate(doc);
  const dataKey = provider.unwrap(doc.key, unb64(doc.wrapped), message);
  return { plaintext: decryptWith(doc, dataKey), dataKey };
}

function decryptWith(doc, dataKey) {
  try {
    return gcmOpen(dataKey, doc, headerAad(doc));
  } catch {
    throw new Error('El fichero cifrado está dañado o ha sido modificado');
  }
}

// Abre el fichero con la frase de recuperación, sin Windows Hello.
function openWithRecovery(doc, passphrase) {
  validate(doc);
  const rec = doc.recovery;
  if (!rec) throw new Error('Este fichero no tiene frase de recuperación');
  let dataKey;
  try {
    const kek = scryptKey(passphrase, unb64(rec.salt), rec);
    dataKey = gcmOpen(kek, { iv: rec.iv, tag: rec.tag, data: rec.wrapped }, Buffer.from('hello-env/recovery'));
  } catch {
    throw new Error('Frase de recuperación incorrecta');
  }
  return { plaintext: decryptWith(doc, dataKey), dataKey };
}

// Recupera con la frase y vuelve a envolver la clave de datos con Hello.
// `wrapped` permite reutilizar el mismo envoltorio para todo un grupo.
function recover(doc, { passphrase, provider, key, dataKey: known, wrapped }) {
  const opened = known ? { plaintext: decryptWith(doc, known), dataKey: known } : openWithRecovery(doc, passphrase);
  const k = key || doc.key;
  const next = { ...doc, key: k, wrapped: wrapped || b64(provider.wrap(k, opened.dataKey)) };
  return { doc: reseal(next, opened.dataKey, opened.plaintext), plaintext: opened.plaintext, dataKey: opened.dataKey };
}

function serialize(doc) {
  return JSON.stringify(doc, null, 2) + '\n';
}

function deserialize(text) {
  let doc;
  try { doc = JSON.parse(text); } catch { throw new Error('No es un fichero de hello-env (no es JSON)'); }
  return validate(doc);
}

module.exports = { FORMAT, seal, newGroup, groupOf, sealIn, reseal, open, openWithRecovery, decryptWith, recover, serialize, deserialize };
