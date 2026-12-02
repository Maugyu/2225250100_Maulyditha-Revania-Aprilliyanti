/**
 * Hash PIN (bcrypt) dan token JWT HS256 — kompatibel dengan backend FastAPI (PyJWT + bcrypt):
 * hash `$2b$` dari Python dapat diverifikasi di sini, dan token berformat sama.
 */
import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import bcrypt from 'bcryptjs';

const ROUNDS = 12;

export const hashPin = (pin) => bcrypt.hash(pin, ROUNDS);

export async function verifyPin(pin, hash) {
  try {
    return await bcrypt.compare(pin, hash);
  } catch {
    return false;
  }
}

export function generatePin(length = 6) {
  let out = '';
  for (let i = 0; i < length; i += 1) out += String(randomInt(10));
  return out;
}

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const sign = (data, secret) => createHmac('sha256', secret).update(data).digest();

export function createAccessToken(userId, role, secret, expireMinutes) {
  const expiresIn = expireMinutes * 60;
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64url(
    JSON.stringify({ sub: String(userId), role, exp: Math.floor(Date.now() / 1000) + expiresIn }),
  );
  const signature = b64url(sign(`${header}.${payload}`, secret));
  return { token: `${header}.${payload}.${signature}`, expiresIn };
}

/** Kembalikan payload bila tanda tangan & masa berlaku valid; selain itu null. */
export function decodeAccessToken(token, secret) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  const [h, p, s] = parts;
  try {
    const header = JSON.parse(Buffer.from(h, 'base64url').toString());
    if (header.alg !== 'HS256') return null; // tolak "alg: none" & algoritme lain
    const expected = sign(`${h}.${p}`, secret);
    const given = Buffer.from(s, 'base64url');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    const payload = JSON.parse(Buffer.from(p, 'base64url').toString());
    if (typeof payload.exp !== 'number' || payload.exp * 1000 <= Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}
