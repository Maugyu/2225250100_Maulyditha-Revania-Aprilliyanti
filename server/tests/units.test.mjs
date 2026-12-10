/** Unit: penilaian otomatis, diagnostik RMT, ekspor, keamanan token, validator konten, CLI, path Netlify. */
import { describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { apiPath } from '../app.mjs';
import { applySchema, pgliteDb } from '../lib/db.mjs';
import { createAccessToken, decodeAccessToken, generatePin, hashPin, verifyPin } from '../lib/security.mjs';
import { autoScoreItem, parseNumber, scoreIdentify } from '../services/scoring.mjs';
import { PHASE_OF_CODE } from '../services/diagnostics.mjs';
import { pyTime, safeCell } from '../services/export.mjs';
import { validateUnit, wordCount } from '../services/seed.mjs';
import { FEEDBACK_CODES } from '../routes/codes.mjs';
import { runCli } from '../cli.mjs';
import { setup, uid } from './helpers.mjs';

describe('penilaian otomatis', () => {
  it.each([['2', 2], ['-3/4', -0.75], ['0,5', 0.5], ['5.000', 5000], ['4/2', 2]])('parseNumber %s', (raw, val) => {
    expect(parseNumber(raw).valueOf()).toBe(val);
  });
  it('identify', () => {
    expect(scoreIdentify(['a', 'b'], ['a', 'b'])).toBe(3);
    expect(scoreIdentify(['a', 'b', 'c'], ['a', 'b'])).toBe(2);
    expect(scoreIdentify(['a'], ['a', 'b'])).toBe(1);
    expect(scoreIdentify([], ['a', 'b'])).toBe(0);
  });
  it('model benar tetapi variabel tertukar = 2; tanda salah = 2', () => {
    const key = { var: { type: 'define_variables', x: 'a', y: 'b' }, model: { type: 'linear_model', m: '3', c: '2', indicator: 'F3' }, hit: { type: 'numeric', value: '14', indicator: 'E2' } };
    expect(autoScoreItem({ var: { x: 'b', y: 'a' }, model: { m: '3', c: '2' }, hit: { value: '-14' } }, key)).toEqual({ F3: 2, E2: 2 });
  });
});

describe('diagnostik RMT', () => {
  it('setiap kode berfase adalah kode umpan balik yang dikenal', () => {
    for (const c of Object.keys(PHASE_OF_CODE)) expect(FEEDBACK_CODES.has(c)).toBe(true);
    expect(new Set(Object.values(PHASE_OF_CODE))).toEqual(new Set(['input', 'elaborasi', 'output']));
  });

  it('profil kelas: fase & asesmen dinamis', async () => {
    const t = await setup();
    const hs = await t.login();
    const m = (await t.call('GET', '/modules/pgl', { token: hs })).json;
    const cid = uid();
    await t.call('POST', '/attempts', { token: hs, body: { client_id: cid, activity_id: m.units[2].activities[1].id, content_version: 'x' } });
    const resp = (step, ok, code = null, hint = 0, revealed = false, n = 1) =>
      t.call('POST', `/attempts/${cid}/responses`, { token: hs, body: { client_id: uid(), step_key: step, step_type: 'numeric', try_number: n, response: { value: 'x' }, is_correct: ok, feedback_code: code, hint_level_max: hint, solution_revealed: revealed } });
    await resp('latihan-1', false, 'ORDER_MISMATCH');
    await resp('latihan-1', true, null, 0, false, 2);
    await resp('latihan-2', false, 'SIGN_FLIP');
    await resp('latihan-2', false, 'SIGN_FLIP', 1, false, 2);
    await resp('latihan-2', true, null, 2, false, 3);
    await resp('contoh-2', false, 'ARITH', 0, true);
    const hr = await t.login('PENELITI-UJI');
    const data = (await t.call('GET', '/researcher/classes/UJI/diagnostics', { token: hr })).json;
    const s = data.students.find((x) => x.username === 'UJI-01');
    expect(s.errors).toEqual({ input: 0, elaborasi: 1, output: 3 });
    expect(s.dominant_phase).toBe('output');
    expect(s.top_codes[0]).toBe('SIGN_FLIP');
    expect(s.dynamic).toEqual({ mandiri: 1, dimediasi: 1, dibuka: 1 });
    expect(data.students.find((x) => x.username === 'UJI-02').dominant_phase).toBeNull();
    expect((await t.call('GET', '/researcher/export/diagnostics.csv?class_code=UJI', { token: hr })).text).toContain('UJI-01,0,1,3,output');
    expect((await t.call('GET', '/researcher/classes/UJI/diagnostics', { token: hs })).status).toBe(403);
  });

  it('refleksi transendensi tersimpan & terekspor', async () => {
    const t = await setup();
    const hs = await t.login();
    await t.call('POST', '/reflections', { token: hs, body: { client_id: uid(), unit_slug: 'u3-ymxc', prompt_key: 'jelaskan-u3', explanation: 'm itu per km, c itu biaya awal', transfer: 'tarif parkir: masuk 2000 lalu 1000 per jam', confidence: 3 } });
    const text = (await t.call('GET', '/researcher/export/reflections.csv?class_code=UJI', { token: await t.login('PENELITI-UJI') })).text;
    expect(text).toContain('tarif parkir');
  });
});

describe('ekspor', () => {
  it('safeCell & format Python', () => {
    expect(safeCell('=1+1')).toBe("'=1+1");
    expect(safeCell('-3')).toBe("'-3");
    expect(safeCell({ F1: 3, E2: 2 })).toBe('{"F1": 3, "E2": 2}');
    expect(safeCell(true)).toBe('True');
    expect(safeCell(null)).toBe('');
    expect(pyTime(new Date('2026-12-02T13:44:05.000Z'))).toBe('2026-12-02 13:44:05+00:00');
    expect(pyTime(new Date('2026-12-02T13:44:05.037Z'))).toBe('2026-12-02 13:44:05.037000+00:00');
  });
});

describe('keamanan', () => {
  it('hash PIN & token', async () => {
    const h = await hashPin('123456');
    expect(await verifyPin('123456', h)).toBe(true);
    expect(await verifyPin('000000', h)).toBe(false);
    expect(await verifyPin('123456', 'bukan-hash')).toBe(false);
    expect(generatePin()).toMatch(/^\d{6}$/);
    const { token } = createAccessToken(7, 'student', 'rahasia', 10);
    expect(decodeAccessToken(token, 'rahasia')).toMatchObject({ sub: '7', role: 'student' });
    expect(decodeAccessToken(token, 'rahasia-lain')).toBeNull();
    const expired = createAccessToken(7, 'student', 'rahasia', -1).token;
    expect(decodeAccessToken(expired, 'rahasia')).toBeNull();
    const [, p, s] = token.split('.');
    const none = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    expect(decodeAccessToken(`${none}.${p}.${s}`, 'rahasia')).toBeNull();
  });

  it('produksi menolak rahasia bawaan & tanpa basis data', async () => {
    const t = await setup({ env: { ENV: 'production' } });
    const r = await t.call('GET', '/health');
    expect(r.status).toBe(503);
    expect(r.json.error.code).toBe('SERVER_NOT_CONFIGURED');
    expect(r.json.error.details).toEqual([
      { field: 'DATABASE_URL', issue: 'belum diisi' },
      { field: 'JWT_SECRET', issue: 'belum diisi' },
    ]);
  });

  it('galat konfigurasi menyebut nama variabel, tidak pernah isinya', async () => {
    const t = await setup({ env: { ENV: 'production', DATABASE_URL: 'alamat-keliru', JWT_SECRET: 'pendek-sekali' } });
    const r = await t.call('GET', '/health');
    expect(r.json.error.details.map((d) => d.field)).toEqual(['DATABASE_URL', 'JWT_SECRET']);
    expect(r.text).not.toContain('alamat-keliru');
    expect(r.text).not.toContain('pendek-sekali');
  });
});

describe('validator konten (PP-01, PP-05, PP-08)', () => {
  it('menandai istilah tanpa glosarium, situasi panjang, metadata hilang', () => {
    const unit = {
      slug: 'ux', order_index: 1, title: 'T', goal: 'G',
      activities: [{ slug: 'a', phase: 'guided', title: 'A', literacy_processes: [], indicators: ['F1'], content: { situation: `${'kata '.repeat(81)}[[asing]]`, steps: [{ key: 's1', type: 'info' }] } }],
    };
    const problems = validateUnit(unit, new Set(['gradien']));
    expect(problems.some((p) => p.includes('PP-05'))).toBe(true);
    expect(problems.some((p) => p.includes('PP-08'))).toBe(true);
    expect(problems.some((p) => p.includes('PP-01'))).toBe(true);
    expect(wordCount('Lihat {{s1|Rp5.000}} dan [[gradien|kemiringan]]')).toBe(4);
  });
});

describe('CLI & Netlify', () => {
  const memoryDb = async () => ({ db: pgliteDb(new PGlite()), local: false });

  it('perintah demo ditolak untuk basis data online', async () => {
    expect((await runCli(['demo'], { open: memoryDb })).code).toBe(1);
  });

  it('setup membuat tabel & memuat konten; aman diulang', async () => {
    const pg = new PGlite();
    const open = async () => ({ db: { ...pgliteDb(pg), close: async () => {} }, local: false });
    expect((await runCli(['setup'], { open })).out).toMatch(/7 unit/);
    expect((await runCli(['setup'], { open })).code).toBe(0);
    const r = await runCli(['create-researcher', '--username', 'peneliti-01', '--pin', '9876543210'], { open });
    expect(r.out).toContain('PENELITI-01');
    const db = pgliteDb(pg);
    await applySchema(db);
    expect((await db.one("SELECT role FROM users WHERE username = 'PENELITI-01'")).role).toBe('researcher');
  });

  it('path API dari Netlify dikenali', () => {
    expect(apiPath('/api/v1/auth/login')).toBe('/auth/login');
    expect(apiPath('/.netlify/functions/api/v1/health')).toBe('/health');
    expect(apiPath('/beranda')).toBeNull();
  });
});
