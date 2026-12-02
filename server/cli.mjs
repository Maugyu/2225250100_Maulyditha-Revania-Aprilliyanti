#!/usr/bin/env node
/**
 * CLI peneliti untuk basis data online (Neon) — padanan `python -m app.cli` (ADR-013, ADR-023).
 * Pemakaian (PowerShell, dari folder proyek):
 *   $env:DATABASE_URL = "postgresql://..."
 *   npm run cli -- setup                       # buat tabel + muat konten (aman diulang)
 *   npm run cli -- create-researcher --username PENELITI-01
 *   npm run cli -- create-students --class KLS8A --count 30 --label "Kelas 8A"
 * Tanpa DATABASE_URL, perintah memakai basis data lokal (.data/pglite) untuk uji coba di laptop.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { applySchema, pgDb, pgliteDb } from './lib/db.mjs';
import { generatePin, hashPin } from './lib/security.mjs';
import { ContentError, seedModule } from './services/seed.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CONTENT_DIR = path.join(ROOT, 'backend', 'content', 'pgl');
export const LOCAL_DB_DIR = path.join(ROOT, '.data', 'pglite');
const DEMO_PIN = '123456';

export async function openDb(url = process.env.DATABASE_URL || process.env.NETLIFY_DATABASE_URL) {
  if (url) return { db: await pgDb(url), local: false };
  const { PGlite } = await import('@electric-sql/pglite');
  await mkdir(LOCAL_DB_DIR, { recursive: true });
  return { db: pgliteDb(new PGlite(LOCAL_DB_DIR)), local: true };
}

async function getClass(db, code, label) {
  const c = code.toUpperCase();
  return (
    (await db.one('SELECT * FROM classes WHERE code = $1', [c])) ||
    (await db.one('INSERT INTO classes (code, label) VALUES ($1, $2) RETURNING *', [c, label || `Kelas ${c}`]))
  );
}

async function deleteUserData(db, userId) {
  await db.q('DELETE FROM step_responses WHERE attempt_id IN (SELECT id FROM attempts WHERE user_id = $1)', [userId]);
  await db.q('DELETE FROM attempts WHERE user_id = $1', [userId]);
  await db.q('DELETE FROM reflections WHERE user_id = $1', [userId]);
  await db.q('DELETE FROM ai_chats WHERE user_id = $1', [userId]);
  const items = 'SELECT ir.id FROM item_responses ir JOIN assessment_submissions s ON s.id = ir.submission_id WHERE s.user_id = $1';
  await db.q(`DELETE FROM rubric_scores WHERE item_response_id IN (${items})`, [userId]);
  await db.q(`UPDATE ai_logs SET item_response_id = NULL WHERE item_response_id IN (${items})`, [userId]);
  await db.q(`DELETE FROM item_responses WHERE id IN (${items})`, [userId]);
  await db.q('DELETE FROM assessment_submissions WHERE user_id = $1', [userId]);
  await db.q('DELETE FROM users WHERE id = $1', [userId]);
}

const COMMANDS = {
  async setup(db, args) {
    await applySchema(db);
    const m = await seedModule(db, args.positionals[0] || CONTENT_DIR);
    return `Tabel siap. Konten ${m.slug} versi ${m.content_version} dimuat: ${m.units} unit.`;
  },
  async 'seed-content'(db, args) {
    const m = await seedModule(db, args.positionals[0] || CONTENT_DIR);
    return `Konten ${m.slug} versi ${m.content_version} dimuat: ${m.units} unit.`;
  },
  async 'create-students'(db, { values }) {
    if (!values.class || !values.count) throw new Error('Wajib: --class KODE --count N');
    const c = await getClass(db, values.class, values.label);
    const last = await db.one('SELECT username FROM users WHERE class_id = $1 ORDER BY id DESC LIMIT 1', [c.id]);
    const start = last ? Number(last.username.split('-').pop()) + 1 : 1;
    const rows = [];
    for (let i = start; i < start + Number(values.count); i += 1) {
      const username = `${c.code}-${String(i).padStart(2, '0')}`;
      const pin = generatePin();
      await db.q("INSERT INTO users (username, pin_hash, role, class_id) VALUES ($1, $2, 'student', $3)", [username, await hashPin(pin), c.id]);
      rows.push(`${username},${pin}`);
    }
    const out = values.out || path.join(ROOT, 'backend', 'exports', `akun_${c.code}.csv`);
    await mkdir(path.dirname(out), { recursive: true });
    await writeFile(out, `kode_siswa,pin\n${rows.join('\n')}\n`, 'utf8');
    return `${rows.length} akun dibuat. Daftar kode+PIN: ${out}\nBagikan lalu simpan file ini di tempat aman; PIN tidak dapat dilihat lagi.`;
  },
  async 'create-researcher'(db, { values }) {
    if (!values.username) throw new Error('Wajib: --username NAMA');
    const username = values.username.toUpperCase();
    if (await db.one('SELECT id FROM users WHERE username = $1', [username])) throw new Error('Username sudah ada.');
    const pin = values.pin || generatePin(10);
    await db.q("INSERT INTO users (username, pin_hash, role) VALUES ($1, $2, 'researcher')", [username, await hashPin(pin)]);
    return `Peneliti ${username} dibuat. PIN/kata sandi: ${pin}`;
  },
  async 'reset-pin'(db, { values }) {
    const u = await db.one('SELECT id, username FROM users WHERE username = $1', [String(values.username || '').toUpperCase()]);
    if (!u) throw new Error('Pengguna tidak ditemukan.');
    const pin = generatePin();
    await db.q('UPDATE users SET pin_hash = $2 WHERE id = $1', [u.id, await hashPin(pin)]);
    await db.q('DELETE FROM login_failures WHERE username = $1', [u.username]);
    return `PIN baru ${u.username}: ${pin}`;
  },
  async 'delete-student'(db, { values }) {
    const u = await db.one('SELECT id FROM users WHERE username = $1', [String(values.username || '').toUpperCase()]);
    if (!u) throw new Error('Pengguna tidak ditemukan.');
    await db.tx((t) => deleteUserData(t, u.id));
    return 'Data siswa dihapus.';
  },
  async 'delete-class'(db, { values }) {
    const c = await db.one('SELECT id FROM classes WHERE code = $1', [String(values.class || '').toUpperCase()]);
    if (!c) throw new Error('Kelas tidak ditemukan.');
    await db.tx(async (t) => {
      for (const u of await t.q('SELECT id FROM users WHERE class_id = $1', [c.id])) await deleteUserData(t, u.id);
      await t.q('DELETE FROM class_assessments WHERE class_id = $1', [c.id]);
      await t.q('DELETE FROM classes WHERE id = $1', [c.id]);
    });
    return 'Seluruh data kelas dihapus.';
  },
  async demo(db, _args, { local }) {
    // PIN tetap 123456 — HANYA untuk basis data lokal di laptop, tidak pernah untuk Neon/produksi.
    if (!local) throw new Error('Perintah demo hanya untuk basis data lokal, bukan basis data online.');
    const c = await getClass(db, 'DEMO', 'Kelas demo (lokal)');
    for (const [username, role, classId] of [['DEMO-01', 'student', c.id], ['DEMO-02', 'student', c.id], ['PENELITI-DEMO', 'researcher', null]]) {
      if (!(await db.one('SELECT id FROM users WHERE username = $1', [username]))) {
        await db.q('INSERT INTO users (username, pin_hash, role, class_id) VALUES ($1, $2, $3, $4)', [username, await hashPin(DEMO_PIN), role, classId]);
      }
    }
    return `Akun demo siap (PIN ${DEMO_PIN}): DEMO-01, DEMO-02, PENELITI-DEMO.`;
  },
};

export async function runCli(argv, { open = openDb } = {}) {
  const [cmd, ...rest] = argv;
  if (!COMMANDS[cmd]) {
    return { code: 1, out: `Perintah: ${Object.keys(COMMANDS).join(', ')}` };
  }
  const args = parseArgs({
    args: rest,
    allowPositionals: true,
    options: { class: { type: 'string' }, count: { type: 'string' }, label: { type: 'string' }, out: { type: 'string' }, username: { type: 'string' }, pin: { type: 'string' } },
  });
  const { db, local } = await open();
  try {
    if (cmd !== 'setup') await applySchema(db); // skema idempoten: aman & memastikan tabel ada
    return { code: 0, out: await COMMANDS[cmd](db, args, { local }) };
  } catch (e) {
    const msg = e instanceof ContentError ? `GAGAL memuat konten:\n${e.message}` : e.message;
    return { code: 1, out: msg };
  } finally {
    await db.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { code, out } = await runCli(process.argv.slice(2));
  (code ? console.error : console.log)(out);
  process.exit(code);
}
