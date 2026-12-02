/**
 * Akses basis data dengan SQL langsung (parameter $1, $2, … — aman dari SQL injection).
 * Dua penggerak dengan antarmuka sama { q, one, tx, exec }:
 *  - pgDb(url): PostgreSQL sungguhan (Neon) lewat `pg` — dipakai Netlify Functions & CLI.
 *  - pgliteDb(pglite): PostgreSQL WASM di dalam proses — dipakai tes & server lokal.
 * Kolom JSON dikirim sebagai teks: selalu bungkus dengan json(…).
 */
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

export const json = (value) => (value === null || value === undefined ? null : JSON.stringify(value));

function wrap(run, { tx = null, exec = null, close = async () => {} } = {}) {
  return {
    q: (text, params = []) => run(text, params),
    one: async (text, params = []) => (await run(text, params))[0] ?? null,
    tx,
    exec,
    close,
  };
}

export function pgliteDb(pglite) {
  const run = async (text, params) => (await pglite.query(text, params)).rows;
  return wrap(run, {
    tx: (fn) => pglite.transaction((t) => fn(wrap(async (text, params) => (await t.query(text, params)).rows))),
    exec: (sql) => pglite.exec(sql),
    close: () => pglite.close(),
  });
}

export async function pgDb(url) {
  const { default: pg } = await import('pg');
  // max kecil: tiap instans fungsi serverless cukup 1–2 koneksi; Neon membatasi jumlah koneksi.
  const pool = new pg.Pool({ connectionString: url, max: 2, idleTimeoutMillis: 10_000, connectionTimeoutMillis: 8_000 });
  const run = async (text, params) => (await pool.query(text, params)).rows;
  return wrap(run, {
    tx: async (fn) => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn(wrap(async (text, params) => (await client.query(text, params)).rows));
        await client.query('COMMIT');
        return result;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
    exec: (sql) => pool.query(sql), // banyak pernyataan tanpa parameter (protokol simple query)
    close: () => pool.end(),
  });
}

/** Terapkan server/schema.sql (idempoten). */
export async function applySchema(db) {
  const sql = await readFile(fileURLToPath(new URL('../schema.sql', import.meta.url)), 'utf8');
  await db.exec(sql);
}
