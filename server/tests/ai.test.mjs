/** Port backend/tests/test_ai.py + test_tutor.py — Gemini disimulasikan, tanpa jaringan sungguhan. */
import { describe, expect, it } from 'vitest';
import { jsonReply, setup, textReply, uid } from './helpers.mjs';
import { leaksAnswer, redact, splitChoices } from '../services/tutor.mjs';

async function submittedItemResponse(t) {
  const hr = await t.login('PENELITI-UJI');
  const hs = await t.login('UJI-01');
  const pre = (await t.call('GET', '/me/assessments', { token: hs })).json.find((a) => a.kind === 'pre');
  await t.call('PATCH', `/researcher/classes/UJI/assessments/${pre.id}`, { token: hr, body: { is_open: true } });
  const sub = (await t.call('POST', `/assessments/${pre.id}/submissions`, { token: hs })).json;
  const resp = { model: { m: '3', c: '2' }, tafsir: { text: '3 itu tambahan kuota tiap voucer' } };
  await t.call('PUT', `/submissions/${sub.id}/responses/${sub.items[0].id}`, { token: hs, body: { response: resp } });
  await t.call('POST', `/submissions/${sub.id}/submit`, { token: hs });
  return (await t.call('GET', '/researcher/scoring/queue', { token: hr })).json[0].item_response_id;
}

describe('AI peneliti (ADR-016)', () => {
  it('status & nonaktif tanpa kunci', async () => {
    const t = await setup();
    const hr = await t.login('PENELITI-UJI');
    expect((await t.call('GET', '/researcher/ai/status', { token: hr })).json.enabled).toBe(false);
    const r = await t.call('POST', `/researcher/ai/score-suggestion/${await submittedItemResponse(t)}`, { token: hr });
    expect(r.status).toBe(503);
    expect(r.json.error.code).toBe('AI_UNAVAILABLE');
  });

  it('siswa tidak bisa memakai AI peneliti', async () => {
    const t = await setup({ ai: true });
    const hs = await t.login();
    expect((await t.call('GET', '/researcher/ai/status', { token: hs })).status).toBe(403);
    expect((await t.call('POST', '/researcher/ai/score-suggestion/1', { token: hs })).status).toBe(403);
  });

  it('saran skor dibersihkan, privat, dan tidak tersimpan sebagai skor', async () => {
    const t = await setup({ ai: true });
    const irid = await submittedItemResponse(t);
    t.gemini.queue.push([200, jsonReply({
      suggestions: [
        { indicator: 'F3', score: 3, reason: 'Model benar.' },
        { indicator: 'I1', score: 2, reason: 'Tanpa satuan.' },
        { indicator: 'E3', score: 2, reason: 'Bukan indikator butir ini' },
        { indicator: 'I2', score: 7, reason: 'Di luar rentang' },
      ],
      overall_note: 'ok',
    })]);
    const hr = await t.login('PENELITI-UJI');
    const r = await t.call('POST', `/researcher/ai/score-suggestion/${irid}`, { token: hr });
    expect(r.status).toBe(200);
    expect(Object.fromEntries(r.json.suggestions.map((s) => [s.indicator, s.score]))).toEqual({ F3: 3, I1: 2 });
    const sent = JSON.stringify(t.gemini.calls[0].body);
    expect(sent).not.toContain('UJI-01');
    expect(sent).not.toContain('kunci-uji'); // kunci hanya di header
    expect(t.gemini.calls[0].headers['x-goog-api-key']).toBe('kunci-uji');
    expect(t.gemini.calls[0].url).toContain('utama:generateContent');
    const q = (await t.call('GET', '/researcher/scoring/queue', { token: hr })).json;
    expect(q[0].my_scores).toEqual({});
    const csv = (await t.call('GET', '/researcher/export/rubric_scores.csv?class_code=UJI', { token: hr })).text;
    expect(csv.trim().split('\n')).toHaveLength(1);
  });

  it('galat dari Google ramah pengguna', async () => {
    const t = await setup({ ai: true });
    const irid = await submittedItemResponse(t);
    t.gemini.queue.push([403, { error: { message: 'API key not valid' } }]);
    const r = await t.call('POST', `/researcher/ai/score-suggestion/${irid}`, { token: await t.login('PENELITI-UJI') });
    expect(r.status).toBe(502);
    expect(r.json.error.message).toContain('Kunci API');
  });

  it('batas panggilan per jam', async () => {
    const t = await setup({ ai: true, env: { AI_CALLS_PER_HOUR: '2' } });
    const irid = await submittedItemResponse(t);
    t.gemini.queue.push([200, jsonReply({ suggestions: [] })], [200, jsonReply({ suggestions: [] })]);
    const hr = await t.login('PENELITI-UJI');
    const codes = [];
    for (let i = 0; i < 3; i += 1) codes.push((await t.call('POST', `/researcher/ai/score-suggestion/${irid}`, { token: hr })).status);
    expect(codes).toEqual([200, 200, 429]);
  });

  it('ringkasan refleksi butuh ≥ 3 refleksi', async () => {
    const t = await setup({ ai: true });
    const hs = await t.login();
    const hr = await t.login('PENELITI-UJI');
    const path = '/researcher/ai/reflection-summary?class_code=UJI&unit_slug=u2-gradien';
    expect((await t.call('POST', path, { token: hr })).status).toBe(400);
    for (const text of ['karena m negatif', 'garisnya turun karena gradien negatif', 'c itu kemiringan']) {
      await t.call('POST', '/reflections', { token: hs, body: { client_id: uid(), unit_slug: 'u2-gradien', prompt_key: 'jelaskan-u2', explanation: text, confidence: 3 } });
    }
    t.gemini.queue.push([200, jsonReply({ understood: ['m negatif berarti turun'], misconceptions: ['1 dari 3 menukar m dan c'], confidence_pattern: 'yakin tinggi umumnya benar', teaching_suggestions: ['latihan makna c'] })]);
    const r = await t.call('POST', path, { token: hr });
    expect(r.status).toBe(200);
    expect(r.json.reflection_count).toBe(3);
    expect(r.json.misconceptions).toHaveLength(1);
  });
});

async function ojek(t, token) {
  const m = (await t.call('GET', '/modules/pgl', { token })).json;
  return m.units.find((u) => u.slug === 'u3-ymxc').activities[2].id; // u3-konteks
}
const enableClass = async (t, on = true) =>
  t.call('PATCH', '/researcher/classes/UJI/ai', { token: await t.login('PENELITI-UJI'), body: { is_open: on } });
const ask = (t, token, activity_id, extra = {}) =>
  t.call('POST', '/ai/ask', { token, body: { activity_id, step_key: 'hitung', question: 'Aku bingung cara mulainya', supervised: true, ...extra } });

describe('Tanya Gari (ADR-018/020/021)', () => {
  it('nonaktif sampai peneliti mengizinkan kelas', async () => {
    const t = await setup({ ai: true });
    const hs = await t.login();
    expect((await t.call('GET', '/me/ai', { token: hs })).json.available).toBe(false);
    expect((await ask(t, hs, await ojek(t, hs))).json.error.code).toBe('AI_NOT_ALLOWED');
    await enableClass(t);
    expect((await t.call('GET', '/me/ai', { token: hs })).json.available).toBe(true);
  });

  it('wajib konfirmasi pendampingan', async () => {
    const t = await setup({ ai: true });
    await enableClass(t);
    const hs = await t.login();
    const r = await ask(t, hs, await ojek(t, hs), { supervised: false });
    expect(r.status).toBe(403);
    expect(r.json.error.code).toBe('AI_SUPERVISION_REQUIRED');
  });

  it('kunci jawaban tidak dikirim & data pribadi dihapus', async () => {
    const t = await setup({ ai: true });
    await enableClass(t);
    const hs = await t.login();
    const r = await ask(t, hs, await ojek(t, hs), {
      step_key: 'model',
      question: 'namaku budi, wa 081234567890, gimana nyusun modelnya?',
      history: [{ role: 'siswa', text: 'halo' }, { role: 'gari', text: 'Halo! Ada yang bisa dibantu?' }],
      current_answer: { m: '5000', c: '2500' },
    });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ reply: 'Coba cek tandanya dulu, ya!', choices: [], status: 'ok' });
    const sent = JSON.stringify(t.gemini.calls[0].body);
    expect(sent).not.toContain('081234567890');
    expect(sent).toContain('[nomor dihapus]');
    expect(sent).not.toContain('UJI-01');
    expect(sent).not.toContain('"answer"');
    expect(sent).not.toContain('solution');
    expect(t.gemini.calls[0].body.safetySettings[0].threshold).toBe('BLOCK_LOW_AND_ABOVE');
  });

  it('jawaban akhir diganti petunjuk', async () => {
    const t = await setup({ ai: true });
    await enableClass(t);
    t.gemini.queue.push([200, textReply('Biayanya adalah Rp25.000, jadi uangnya cukup.')]);
    const hs = await t.login();
    const r = (await ask(t, hs, await ojek(t, hs), { question: 'kasih tau jawabannya dong' })).json;
    expect(r.status).toBe('leak_replaced');
    expect(r.reply).not.toContain('25.000');
    expect(r.reply).toContain('Substitusi');
  });

  it('konten terblokir dijawab ramah', async () => {
    const t = await setup({ ai: true });
    await enableClass(t);
    t.gemini.queue.push([200, { promptFeedback: { blockReason: 'SAFETY' } }]);
    const hs = await t.login();
    const r = (await ask(t, hs, await ojek(t, hs), { question: 'topik tidak pantas' })).json;
    expect(r.status).toBe('blocked');
    expect(r.reply).toContain('orang tua');
  });

  it('pindah ke model cadangan saat model utama sibuk atau habis waktu', async () => {
    const t = await setup({ ai: true });
    await enableClass(t);
    t.gemini.queue.push([503, { error: { message: 'high demand' } }]);
    const hs = await t.login();
    expect((await ask(t, hs, await ojek(t, hs))).status).toBe(200);
    expect(t.gemini.calls[0].url).toContain('utama:generateContent');
    expect(t.gemini.calls[1].url).toContain('cadangan:generateContent');
    t.gemini.queue.push(Object.assign(new Error('timeout'), { name: 'TimeoutError' }));
    expect((await ask(t, hs, await ojek(t, hs))).status).toBe(200);
  });

  it('model utama macet: cadangan ikut dipanggil, dan model yang menjawab tercatat', async () => {
    const t = await setup({ ai: true, env: { AI_HEDGE_MS: '30' } });
    await enableClass(t);
    const hs = await t.login();
    t.gemini.queue.push('macet');
    const r = await ask(t, hs, await ojek(t, hs));
    expect(r.status).toBe(200);
    expect(Object.keys(r.json).sort()).toEqual(['choices', 'reply', 'status']); // model tidak dikirim ke siswa
    expect((await t.db.one('SELECT model FROM ai_chats')).model).toBe('cadangan');
  });

  it('semua model macet: berhenti di tenggat dengan pesan ramah, tidak tercatat sebagai percakapan', async () => {
    const t = await setup({ ai: true, env: { AI_HEDGE_MS: '10', AI_DEADLINE_MS: '80' } });
    await enableClass(t);
    const hs = await t.login();
    const act = await ojek(t, hs);
    t.gemini.queue.push('macet', 'macet');
    const r = await ask(t, hs, act);
    expect(r.status).toBe(502);
    expect(r.json.error.message).toContain('sedang lambat');
    expect((await t.db.one('SELECT count(*)::int AS n FROM ai_chats')).n).toBe(0);
  });

  it('semua model sibuk sesaat: dicoba sekali lagi; kuota habis tidak diulang', async () => {
    const t = await setup({ ai: true });
    await enableClass(t);
    const hs = await t.login();
    const act = await ojek(t, hs);
    const busy = [503, { error: { message: 'high demand' } }];
    t.gemini.queue.push(busy, busy);
    expect((await ask(t, hs, act)).status).toBe(200);
    expect(t.gemini.calls).toHaveLength(3);
    const quota = [429, { error: { message: 'quota' } }];
    t.gemini.queue.push(quota, quota);
    const r = await ask(t, hs, act);
    expect(r.status).toBe(503);
    expect(r.json.error.code).toBe('AI_BUSY');
    expect(r.json.error.message).toContain('1 menit');
    expect(t.gemini.calls).toHaveLength(5);
  });

  it('model tanpa dukungan "minimal" diulang dengan tingkat berpikir "low"', async () => {
    const t = await setup({ ai: true });
    await enableClass(t);
    const hs = await t.login();
    t.gemini.queue.push([400, { error: { message: 'Thinking level MINIMAL is not supported for this model.' } }]);
    expect((await ask(t, hs, await ojek(t, hs))).status).toBe(200);
    expect(t.gemini.calls.map((c) => [c.url.includes('utama'), c.body.generationConfig.thinkingConfig.thinkingLevel])).toEqual([[true, 'minimal'], [true, 'low']]);
  });

  it('percakapan tercatat & bisa diekspor peneliti', async () => {
    const t = await setup({ ai: true });
    await enableClass(t);
    const hs = await t.login();
    await ask(t, hs, await ojek(t, hs), { question: 'mulai dari mana?' });
    const csv = (await t.call('GET', '/researcher/export/ai_chats.csv?class_code=UJI', { token: await t.login('PENELITI-UJI') })).text;
    expect(csv).toContain('UJI-01');
    expect(csv).toContain('mulai dari mana?');
  });

  it('batas pertanyaan siswa per jam (dari riwayat di basis data)', async () => {
    const t = await setup({ ai: true, env: { AI_STUDENT_CALLS_PER_HOUR: '2' } });
    await enableClass(t);
    const hs = await t.login();
    const act = await ojek(t, hs);
    const codes = [];
    for (let i = 0; i < 3; i += 1) codes.push((await ask(t, hs, act)).status);
    expect(codes).toEqual([200, 200, 429]);
  });

  it('pilihan balasan diurai & disaring; kode umpan balik masuk konteks & divalidasi', async () => {
    const t = await setup({ ai: true });
    await enableClass(t);
    const hs = await t.login();
    const act = await ojek(t, hs);
    t.gemini.queue.push([200, textReply('Apa yang berubah tiap 1 km? 🤔\nPILIHAN: Tarifnya bertambah | Totalnya 25.000 | Masih bingung')]);
    const r = (await ask(t, hs, act)).json;
    expect(r.reply).toBe('Apa yang berubah tiap 1 km? 🤔');
    expect(r.choices).toEqual(['Tarifnya bertambah', 'Masih bingung']);
    expect((await ask(t, hs, act, { feedback_code: 'SIGN_FLIP' })).status).toBe(200);
    expect(JSON.stringify(t.gemini.calls.at(-1).body)).toContain('tanda positif/negatif tertukar');
    expect((await ask(t, hs, act, { feedback_code: 'NGAWUR' })).status).toBe(422);
  });

  it('obrolan umum dari bilah samping: terjaga, tercatat, ditolak saat asesmen', async () => {
    const t = await setup({ ai: true });
    const hs = await t.login();
    const chat = (body = {}) => t.call('POST', '/ai/chat', { token: hs, body: { question: 'Apa itu gradien?', supervised: true, ...body } });
    expect((await chat()).json.error.code).toBe('AI_NOT_ALLOWED');
    await enableClass(t);
    expect((await chat({ supervised: false })).json.error.code).toBe('AI_SUPERVISION_REQUIRED');
    t.gemini.queue.push([200, textReply('Gradien itu kemiringan garis. Naik atau turun?\nPILIHAN: Iya positif | Contoh lain dong')]);
    const r = await chat({ history: [{ role: 'gari', text: 'Hai!' }] });
    expect(r.json.choices).toEqual(['Iya positif', 'Contoh lain dong']);
    expect(JSON.stringify(t.gemini.calls.at(-1).body)).toContain('MODE OBROLAN UMUM');
    const hr = await t.login('PENELITI-UJI');
    expect((await t.call('GET', '/researcher/export/ai_chats.csv?class_code=UJI', { token: hr })).text).toContain('(obrolan umum)');

    const pre = (await t.call('GET', '/me/assessments', { token: hs })).json[0];
    await t.call('PATCH', `/researcher/classes/UJI/assessments/${pre.id}`, { token: hr, body: { is_open: true } });
    const sub = (await t.call('POST', `/assessments/${pre.id}/submissions`, { token: hs })).json;
    expect((await chat()).json.error.code).toBe('AI_DURING_ASSESSMENT');
    await t.call('POST', `/submissions/${sub.id}/submit`, { token: hs });
    expect((await chat()).status).toBe(200);
  });

  it('fungsi bantu', () => {
    expect(redact('email a.b@c.com no 08123456789')).toBe('email [email dihapus] no [nomor dihapus]');
    const step = { type: 'numeric', answer: '25000' };
    expect(leaksAnswer('totalnya 25.000 rupiah', step)).toBe(true);
    expect(leaksAnswer('jawabannya 25000', step)).toBe(true);
    expect(leaksAnswer('ingat 2500 per km dikali jaraknya', step)).toBe(false);
    expect(leaksAnswer('gradien 2 artinya naik', { type: 'numeric', answer: '2' })).toBe(false);
    expect(splitChoices('Halo!', step)).toEqual(['Halo!', []]);
    expect(splitChoices('Coba lagi.\n**PILIHAN:** "Aku coba" | Aku coba | Contoh lain', step)).toEqual(['Coba lagi.', ['Aku coba', 'Contoh lain']]);
  });
});
