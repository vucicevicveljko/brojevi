// AES-256-GCM with a key derived from the page password. File: 16 bytes salt, 12 bytes iv, ciphertext of the gzipped JSON.
import { webcrypto as c, randomBytes } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
export const ROUNDS = 600000;

async function key(password, salt) {
  if (!password || password.length < 16) throw new Error('PAGE_PASSWORD is missing or shorter than 16 characters');
  const raw = await c.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
  return c.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: ROUNDS }, raw, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
// the salt stays the same between runs, so a phone that remembers its key can open every later file
export async function seal(value, password, salt = randomBytes(16)) {
  const iv = randomBytes(12), body = gzipSync(JSON.stringify(value));
  return Buffer.concat([salt, iv, Buffer.from(await c.subtle.encrypt({ name: 'AES-GCM', iv }, await key(password, salt), body))]);
}
export async function open(file, password) {
  const salt = file.subarray(0, 16);
  const body = await c.subtle.decrypt({ name: 'AES-GCM', iv: file.subarray(16, 28) }, await key(password, salt), file.subarray(28));
  return { salt, value: JSON.parse(gunzipSync(Buffer.from(body)).toString('utf8')) };
}
