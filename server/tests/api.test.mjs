/** Port backend/tests/test_api.py — kontrak API harus identik dengan backend FastAPI. */
import { describe, expect, it } from 'vitest';
import { setup, uid } from './helpers.mjs';

const containsKey = (obj, key) =>
  Array.isArray(obj) ? obj.some((v) => containsKey(v, key)) : obj && typeof obj === 'object' ? key in obj || Object.values(obj).some((v) => containsKey(v, key)) : false;

async function firstActivity(t, token) {
  const m = (await t.call('GET', '/modules/pgl', { token })).json;
  return (await t.call('GET', `/activities/${m.units[1].activities[0].id}`, { token })).json;
}

describe('API (PostgreSQL)', () => {
  it('health', async () => {
    const t = await setup();
    expect((await t.call('GET', '/health')).json.status).toBe('ok');
  });

  it('login berhasil dan /auth/me', async () => {
    const t = await setup();
    const token = await t.login();
    expect((await t.call('GET', '/auth/me', { token })).json).toEqual({ username: 'UJI-01', role: 'student', class_code: 'UJI' });
  });

  it('PIN salah: pesan generik sama untuk kode tidak dikenal', async () => {
    const t = await setup();
    const r = await t.call('POST', '/auth/login', { body: { username: 'UJI-01', pin: '000000' } });
    expect(r.status).toBe(401);
    expect(r.json.error.code).toBe('INVALID_CREDENTIALS');
    const r2 = await t.call('POST', '/auth/login', { body: { username: 'TIDAK-ADA', pin: '000000' } });
    expect(r2.json.error.message).toBe(r.json.error.message);
  });

  it('login dibatasi setelah 5 kegagalan (tersimpan di basis data)', async () => {
    const t = await setup();
    for (let i = 0; i < 5; i += 1) await t.call('POST', '/auth/login', { body: { username: 'UJI-02', pin: '000000' } });
    expect((await t.call('POST', '/auth/login', { body: { username: 'UJI-02', pin: '111222' } })).status).toBe(429);
  });

  it('butuh token; token palsu ditolak', async () => {
    const t = await setup();
    const r = await t.call('GET', '/modules');
    expect(r.status).toBe(401);
    expect(r.json.error.code).toBe('UNAUTHORIZED');
    const token = await t.login();
    const forged = `${token.split('.').slice(0, 2).join('.')}.AAAA`;
    expect((await t.call('GET', '/modules', { token: forged })).status).toBe(401);
  });

  it('format galat validasi (field asing & terlalu pendek)', async () => {
    const t = await setup();
    const r = await t.call('POST', '/auth/login', { body: { username: 'UJI-01', pin: '1', x: 1 } });
    expect(r.status).toBe(422);
    expect(r.json.error.code).toBe('VALIDATION_ERROR');
    expect(r.json.error.details.map((d) => d.field).sort()).toEqual(['pin', 'x']);
    expect((await t.call('POST', '/auth/login', { raw: '{bukan json' })).status).toBe(422);
  });

  it('endpoint tidak dikenal & metode salah', async () => {
    const t = await setup();
    expect((await t.call('GET', '/tidak-ada')).json.error.code).toBe('NOT_FOUND');
    expect((await t.call('DELETE', '/health')).status).toBe(405);
  });

  it('modul & aktivitas', async () => {
    const t = await setup();
    const token = await t.login();
    const m = (await t.call('GET', '/modules/pgl', { token })).json;
    expect(m.units).toHaveLength(7);
    expect(m.glossary.some((g) => g.key === 'gradien')).toBe(true);
    const act = (await t.call('GET', `/activities/${m.units[2].activities[0].id}`, { token })).json;
    expect(act.content.steps[0].type).toBe('info');
    expect(act.current_attempt).toBeNull();
    expect((await t.call('GET', '/modules', { token })).json[0]).toMatchObject({ slug: 'pgl', unit_count: 7 });
    expect((await t.call('GET', '/activities/abc', { token })).status).toBe(422);
  });

  it('alur attempt idempoten, resume, dan progres', async () => {
    const t = await setup();
    const token = await t.login();
    const act = await firstActivity(t, token);
    const cid = uid();
    const body = { client_id: cid, activity_id: act.id, content_version: act.content_version };
    expect((await t.call('POST', '/attempts', { token, body })).status).toBe(201);
    expect((await t.call('POST', '/attempts', { token, body })).json.client_id).toBe(cid);

    const resp = { client_id: uid(), step_key: 'tabel', step_type: 'numeric', try_number: 1, response: { value: '15' }, is_correct: false, feedback_code: 'ARITH', hint_level_max: 1 };
    const first = await t.call('POST', `/attempts/${cid}/responses`, { token, body: resp });
    expect(first.status).toBe(201);
    // pengiriman ulang (offline) tidak menggandakan data
    const again = await t.call('POST', `/attempts/${cid}/responses`, { token, body: resp });
    expect(again.json.id).toBe(first.json.id);
    expect((await t.db.one('SELECT count(*)::int AS n FROM step_responses')).n).toBe(1);

    const resume = (await t.call('GET', '/me/resume', { token })).json;
    expect(resume).toMatchObject({ activity_id: act.id, step_key: 'tabel', is_new: false });

    await t.call('PATCH', `/attempts/${cid}`, { token, body: { status: 'completed' } });
    const prog = (await t.call('GET', '/me/progress?tz=-420', { token })).json;
    expect(prog.units.find((u) => u.slug === 'u1-tabel-grafik').status).toBe('in_progress');
    expect(prog.activities[act.slug]).toBe('completed');
    expect(prog.active_days).toHaveLength(1);
    expect((await t.call('GET', '/me/progress?tz=9999', { token })).status).toBe(422);
  });

  it('tidak bisa menyentuh attempt siswa lain', async () => {
    const t = await setup();
    const h1 = await t.login('UJI-01');
    const act = await firstActivity(t, h1);
    const cid = uid();
    await t.call('POST', '/attempts', { token: h1, body: { client_id: cid, activity_id: act.id, content_version: 'x' } });
    const h2 = await t.login('UJI-02');
    expect((await t.call('PATCH', `/attempts/${cid}`, { token: h2, body: { last_step_key: 'plot' } })).status).toBe(404);
    expect((await t.call('POST', '/attempts', { token: h2, body: { client_id: cid, activity_id: act.id, content_version: 'x' } })).status).toBe(409);
  });

  it('step_key tak dikenal ditolak', async () => {
    const t = await setup();
    const token = await t.login();
    const act = await firstActivity(t, token);
    const cid = uid();
    await t.call('POST', '/attempts', { token, body: { client_id: cid, activity_id: act.id, content_version: 'x' } });
    const r = await t.call('POST', `/attempts/${cid}/responses`, { token, body: { client_id: uid(), step_key: 'tidak-ada', step_type: 'numeric', try_number: 1, response: {} } });
    expect(r.status).toBe(422);
  });

  it('refleksi', async () => {
    const t = await setup();
    const token = await t.login();
    const body = { client_id: uid(), unit_slug: 'u2-gradien', prompt_key: 'jelaskan-u2', explanation: 'Karena m negatif', confidence: 3 };
    expect((await t.call('POST', '/reflections', { token, body })).status).toBe(201);
    const bad = { client_id: uid(), unit_slug: 'u2-gradien', prompt_key: 'x', confidence: 9 };
    expect((await t.call('POST', '/reflections', { token, body: bad })).status).toBe(422);
    const empty = { client_id: uid(), unit_slug: 'u2-gradien', prompt_key: 'x' };
    expect((await t.call('POST', '/reflections', { token, body: empty })).status).toBe(422);
  });

  it('siswa dilarang ke area peneliti; peneliti dilarang ke endpoint siswa', async () => {
    const t = await setup();
    expect((await t.call('GET', '/researcher/classes', { token: await t.login() })).status).toBe(403);
    expect((await t.call('GET', '/me/progress', { token: await t.login('PENELITI-UJI') })).status).toBe(403);
  });

  it('asesmen: kunci tersembunyi, skor otomatis, ekspor, antrean penilaian buta', async () => {
    const t = await setup();
    const hr = await t.login('PENELITI-UJI');
    const hs = await t.login('UJI-01');
    const pre = (await t.call('GET', '/me/assessments', { token: hs })).json.find((a) => a.kind === 'pre');
    expect(pre.is_open).toBe(false);
    expect((await t.call('POST', `/assessments/${pre.id}/submissions`, { token: hs })).status).toBe(403);

    await t.call('PATCH', `/researcher/classes/UJI/assessments/${pre.id}`, { token: hr, body: { is_open: true } });
    const sub = (await t.call('POST', `/assessments/${pre.id}/submissions`, { token: hs })).json;
    expect(containsKey(sub, 'answer_key')).toBe(false);
    const item = sub.items[0];
    const resp = { tandai: { selected: ['s1', 's2'] }, variabel: { x: 'banyak voucer', y: 'total kuota (GB)' }, model: { m: '3', c: '2' }, hitung: { value: '-14' } };
    expect((await t.call('PUT', `/submissions/${sub.id}/responses/${item.id}`, { token: hs, body: { response: resp } })).status).toBe(200);
    expect((await t.call('GET', `/submissions/${sub.id}`, { token: hs })).json.responses[String(item.id)]).toEqual(resp);
    expect((await t.call('POST', `/submissions/${sub.id}/submit`, { token: hs })).status).toBe(200);
    const r = await t.call('PUT', `/submissions/${sub.id}/responses/${item.id}`, { token: hs, body: { response: {} } });
    expect(r.json.error.code).toBe('ASSESSMENT_ALREADY_SUBMITTED');

    const csv = (await t.call('GET', '/researcher/export/assessment_responses.csv?class_code=UJI', { token: hr })).text;
    expect(csv).toContain('"F1"": 3');
    expect(csv).toContain('"F3"": 3');
    expect(csv).toContain('"E2"": 2');

    const queue = (await t.call('GET', '/researcher/scoring/queue', { token: hr })).json;
    expect(queue.length).toBeGreaterThan(0);
    expect(queue[0].username).toBeNull();
    const saved = await t.call('PUT', `/researcher/scoring/${queue[0].item_response_id}`, { token: hr, body: { scores: [{ indicator: 'I1', score: 2, note: 'tanpa satuan' }] } });
    expect(saved.status).toBe(200);
    const again = (await t.call('GET', '/researcher/scoring/queue', { token: hr })).json;
    expect(again.find((q) => q.item_response_id === queue[0].item_response_id).my_scores).toEqual({ I1: { score: 2, note: 'tanpa satuan' } });
    const bad = await t.call('PUT', `/researcher/scoring/${queue[0].item_response_id}`, { token: hr, body: { scores: [{ indicator: 'E3', score: 2 }] } });
    expect(bad.status).toBe(422);

    const prog = (await t.call('GET', '/researcher/classes/UJI/progress', { token: hr })).json;
    expect(prog.assessments.find((a) => a.id === pre.id)).toMatchObject({ is_open: true, submitted: 1 });
    expect(prog.students.map((s) => s.username)).toEqual(['UJI-01', 'UJI-02']);
  });

  it('ekspor CSV aman dari formula injection & berformat sama dengan Python', async () => {
    const t = await setup();
    const hs = await t.login();
    await t.call('POST', '/reflections', { token: hs, body: { client_id: uid(), unit_slug: 'u1-tabel-grafik', prompt_key: 'jelaskan-u1', explanation: '=HYPERLINK("x")', confidence: 2 } });
    const hr = await t.login('PENELITI-UJI');
    const r = await t.call('GET', '/researcher/export/reflections.csv?class_code=UJI', { token: hr });
    expect(r.text).toContain("'=HYPERLINK");
    expect(r.text.charCodeAt(0)).toBe(0xfeff);
    expect(r.text).toContain(',False,');
    expect(r.headers.get('content-disposition')).toBe('attachment; filename="UJI_reflections.csv"');
    expect((await t.call('GET', '/researcher/export/rahasia.csv?class_code=UJI', { token: hr })).status).toBe(404);
  });

  it('API tidak boleh di-cache CDN', async () => {
    const t = await setup();
    const res = await t.call('GET', '/health');
    expect(res.headers.get('cache-control')).toBe('no-store');
  });
});
