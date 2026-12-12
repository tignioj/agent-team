import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { databasePath, fail } from './core.js';

// The key stays outside SQLite and its backups. Bind each credential to its
// original destination, including the space, so it cannot be moved to another URL.
let key;
function localKey(create) {
  if (key) return key;
  if (databasePath === ':memory:') return key = randomBytes(32);
  const file = databasePath + '.sources.key';
  if (create) {
    try { writeFileSync(file, randomBytes(32), { mode: 0o600, flag: 'wx' }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  const bytes = readFileSync(file);
  if (bytes.length !== 32) throw new Error('数据源密钥无效');
  return key = bytes;
}

function destination(source) {
  return Buffer.from(JSON.stringify([source.tenant_id, source.space_id, source.id, source.kind, source.url]));
}

export function sealToken(source, token) {
  if (token === '') return null;
  if (typeof token !== 'string' || !/^[!-~]{1,4096}$/.test(token)) fail(400, '请填写不含空格的有效 Bearer 令牌');
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', localKey(true), nonce);
  cipher.setAAD(destination(source));
  return Buffer.concat([nonce, cipher.update(token, 'ascii'), cipher.final(), cipher.getAuthTag()]);
}

export function readToken(source) {
  const bytes = source.token;
  if (bytes === null) return null;
  if (bytes.length < 29) return undefined;
  try {
    const decipher = createDecipheriv('aes-256-gcm', localKey(false), bytes.subarray(0, 12));
    decipher.setAAD(destination(source));
    decipher.setAuthTag(bytes.subarray(-16));
    return Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString('ascii');
  } catch {
    // A missing key or failed authentication must never downgrade to anonymous.
    return undefined;
  }
}
