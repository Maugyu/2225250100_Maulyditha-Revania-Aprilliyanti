/** Pemandu penyiapan online: pembersihan alamat Neon, variabel Netlify, dan akun yang aman diulang. */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { describe, expect, it } from 'vitest';
import { configProblems, loadSettings } from '../lib/config.mjs';
import { pgliteDb } from '../lib/db.mjs';
import { cleanNeonUrl, netlifyVariables, prepareDatabase, readGeminiKey } from '../setup-online.mjs';

const URL_OK = 'postgresql://u:rahasia@ep-x.ap-southeast-1.aws.neon.tech/neondb?sslmode=require';

describe('siapkan-online', () => {
  it('menerima alamat Neon dalam berbagai bentuk salinan', () => {
    for (const raw of [URL_OK, `  "${URL_OK}" `, `psql '${URL_OK}'`, `DATABASE_URL=${URL_OK}`]) expect(cleanNeonUrl(raw).url).toBe(URL_OK);
  });

  it('menolak alamat keliru dengan pesan yang bisa ditindaklanjuti', () => {
    expect(cleanNeonUrl('').error).toMatch(/postgresql/);
    expect(cleanNeonUrl('postgresql://u:********@h/db').error).toMatch(/Show password/);
    expect(cleanNeonUrl('postgresql://u@h/db').error).toMatch(/kata sandi/);
  });

  it('membaca kunci Gemini & menghasilkan variabel yang lolos pengaman produksi', () => {
    expect(readGeminiKey('ENV=x\r\nGEMINI_API_KEY="abc"\r\n')).toBe('abc');
    expect(readGeminiKey('GEMINI_API_KEY=\nGEMINI_MODEL=x')).toBe('');
    expect(loadSettings({ DATABASE_URL: ` "${URL_OK}" ` }).databaseUrl).toBe(URL_OK); // kutip & spasi ikut tertempel
    const text = netlifyVariables({ url: URL_OK, geminiKey: 'abc' });
    const env = Object.fromEntries(text.trim().split('\n').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
    expect(env.DATABASE_URL).toBe(URL_OK);
    expect(configProblems(loadSettings({ ...env, ENV: 'production' }))).toEqual([]);
  });

  it('membuat akun sekali saja walau dijalankan dua kali', async () => {
    const pg = new PGlite();
    const open = async () => ({ db: { ...pgliteDb(pg), close: async () => {} }, local: false });
    const dir = await mkdtemp(path.join(os.tmpdir(), 'jg-'));
    try {
      const logs = [];
      const opts = { open, classCode: 'KLS8A', count: 2, log: (m) => logs.push(m), out: path.join(dir, 'akun.csv') };
      await prepareDatabase(opts);
      expect(logs.join('\n')).toMatch(/PENELITI-01 dibuat/);
      const before = await readFile(opts.out, 'utf8');
      await prepareDatabase(opts);
      expect(await readFile(opts.out, 'utf8')).toBe(before);
      expect((await pgliteDb(pg).one('SELECT count(*)::int AS n FROM users')).n).toBe(3);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
