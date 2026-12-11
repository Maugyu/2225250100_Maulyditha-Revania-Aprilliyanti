/** Perlengkapan tes: PostgreSQL WASM (pglite) baru per tes + konten asli + akun uji (padanan backend/tests/conftest.py). */
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import bcrypt from 'bcryptjs';
import { createApp } from '../app.mjs';
import { loadSettings } from '../lib/config.mjs';
import { applySchema, pgliteDb } from '../lib/db.mjs';
import { seedModule } from '../services/seed.mjs';
import { CONTENT_DIR } from '../cli.mjs';

export const PIN = '111222';
// Hash berbiaya rendah khusus tes agar cepat; verifikasi tetap memakai bcrypt sungguhan.
const PIN_HASH = bcrypt.hashSync(PIN, 4);
export const uid = () => randomUUID();

export async function makeDb() {
  const db = pgliteDb(new PGlite());
  await applySchema(db);
  await seedModule(db, CONTENT_DIR);
  const c = await db.one("INSERT INTO classes (code, label) VALUES ('UJI', 'Kelas uji') RETURNING id");
  for (const [username, role, classId] of [['UJI-01', 'student', c.id], ['UJI-02', 'student', c.id], ['PENELITI-UJI', 'researcher', null]]) {
    await db.q('INSERT INTO users (username, pin_hash, role, class_id) VALUES ($1, $2, $3, $4)', [username, PIN_HASH, role, classId]);
  }
  return db;
}

/** Gemini palsu: mencatat panggilan & mengembalikan antrean respons (tanpa jaringan sungguhan). */
export function fakeGemini() {
  const calls = [];
  const queue = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    const next = queue.shift() || [200, textReply('Coba cek tandanya dulu, ya!')];
    if (next === 'macet') {
      // Gemini tidak pernah menjawab sampai dibatalkan.
      return new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(new DOMException('batal', 'AbortError'))));
    }
    if (next instanceof Error) throw next;
    const [status, payload] = next;
    return new Response(JSON.stringify(payload), { status });
  };
  return { calls, queue, fetchImpl };
}

export const textReply = (text, finishReason = 'STOP') => ({ candidates: [{ content: { parts: [{ text }] }, finishReason }] });
export const jsonReply = (obj) => textReply(JSON.stringify(obj));

export async function setup({ ai = false, env = {} } = {}) {
  const db = await makeDb();
  const gemini = fakeGemini();
  const settings = loadSettings({
    ENV: 'development',
    GEMINI_API_KEY: ai ? 'kunci-uji' : '',
    GEMINI_MODEL: 'utama',
    GEMINI_FALLBACK_MODELS: 'cadangan',
    GEMINI_RESEARCHER_MODEL: 'utama',
    ...env,
  });
  const app = createApp({ db, settings, fetchImpl: gemini.fetchImpl });

  async function call(method, path, { token, body, raw } = {}) {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await app.handle(
      new Request(`http://uji.local/api/v1${path}`, { method, headers, body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined) }),
    );
    // ignoreBOM: pertahankan BOM UTF-8 agar tes bisa memastikan CSV tetap terbaca Excel.
    const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(await res.arrayBuffer());
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* bukan JSON (mis. CSV) */
    }
    return { status: res.status, json, text, headers: res.headers };
  }

  async function login(username = 'UJI-01') {
    const r = await call('POST', '/auth/login', { body: { username, pin: PIN } });
    if (r.status !== 200) throw new Error(`login gagal: ${r.text}`);
    return r.json.access_token;
  }

  return { db, app, call, login, gemini, settings };
}
