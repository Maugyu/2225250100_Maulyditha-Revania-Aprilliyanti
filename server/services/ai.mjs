/**
 * Klien Gemini (REST) — padanan backend/app/services/ai.py.
 * Aturan: kunci API hanya di header & variabel lingkungan; tidak pernah dicatat atau dikirim ke frontend.
 * Seluruh percobaan (termasuk model cadangan) dibatasi tenggat agar fungsi Netlify tidak melewati batas waktunya.
 */
import { AppError } from '../lib/errors.mjs';

const API_URL = (model) => `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
const RETRYABLE = new Set([429, 500, 503, 504]);
const HINTS = {
  400: 'Permintaan ditolak — periksa nama model (GEMINI_MODEL).',
  401: 'Kunci API tidak valid.',
  403: 'Kunci API tidak punya izin / tidak valid.',
  404: 'Model tidak ditemukan — periksa GEMINI_MODEL.',
  429: 'Kuota Gemini habis atau terlalu sering. Coba lagi nanti.',
};

// Filter keamanan ketat — pengguna mencakup siswa (ADR-018).
export const SAFETY = ['HARM_CATEGORY_HARASSMENT', 'HARM_CATEGORY_HATE_SPEECH', 'HARM_CATEGORY_SEXUALLY_EXPLICIT', 'HARM_CATEGORY_DANGEROUS_CONTENT'].map(
  (category) => ({ category, threshold: 'BLOCK_LOW_AND_ABOVE' }),
);

export class Blocked extends Error {}

const SLOW = 'Layanan AI sedang lambat atau tidak dapat dihubungi. Coba lagi sebentar lagi.';
const BLOCK_REASONS = ['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII'];

/** Galat sementara: layak dicoba dengan model lain (atau model yang sama sekali lagi bila `again`). */
function transient(message, { again = false, quota = false, details = null } = {}) {
  return Object.assign(new AppError('AI_ERROR', message, 502, details), { transient: true, again, quota });
}

/** Satu panggilan ke satu model. Mengembalikan teks; melempar Blocked, galat sementara, atau galat tetap. */
async function callModel(model, body, settings, fetchImpl, signal) {
  let res;
  let data;
  try {
    res = await fetchImpl(API_URL(model), {
      method: 'POST',
      headers: { 'x-goog-api-key': settings.geminiApiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    data = await res.json().catch((e) => {
      if (signal.aborted) throw e;
      return null;
    });
  } catch (e) {
    if (!signal.aborted) console.warn(`Gemini (${model}) tidak dapat dihubungi: ${e?.name || 'Error'}`);
    throw transient(SLOW, { again: true });
  }
  if (res.status !== 200) {
    const detail = String(data?.error?.message || '').slice(0, 200);
    const thinking = body.generationConfig?.thinkingConfig;
    if (res.status === 400 && thinking?.thinkingLevel === 'minimal' && /thinking level/i.test(detail)) {
      // Sebagian model (mis. gemini-3.8-flash) tidak mendukung "minimal": ulangi dengan tingkat terendah berikutnya.
      const generationConfig = { ...body.generationConfig, thinkingConfig: { thinkingLevel: 'low' } };
      return callModel(model, { ...body, generationConfig }, settings, fetchImpl, signal);
    }
    // Jangan pernah mencatat kunci API; cukup status & pesan ringkas dari Google.
    console.warn(`Gemini (${model}) menolak permintaan: ${res.status} ${detail}`);
    const message = HINTS[res.status] || 'Layanan AI sedang sibuk. Coba lagi sebentar lagi.';
    const details = detail ? [{ field: 'gemini', issue: detail }] : null;
    // Kuota habis (429) tidak pulih dalam hitungan detik: pindah model, jangan ulangi model yang sama.
    if (RETRYABLE.has(res.status)) throw transient(message, { again: res.status !== 429, quota: res.status === 429, details });
    throw new AppError('AI_ERROR', message, 502, details);
  }
  const cand = data?.candidates?.[0];
  if (data?.promptFeedback?.blockReason || BLOCK_REASONS.includes(cand?.finishReason)) throw new Blocked();
  if (!cand?.content?.parts) {
    console.warn(`Gemini (${model}) membalas kosong (${cand?.finishReason || 'tanpa alasan'})`);
    throw transient('Jawaban AI tidak dapat dibaca. Coba lagi.', { again: true });
  }
  return cand.content.parts.filter((p) => !p.thought).map((p) => p.text || '').join('');
}

/**
 * Panggil Gemini dan kembalikan { text, model } dari model yang lebih dulu berhasil.
 * Kecepatan Gemini sangat berubah-ubah (1–30 detik), jadi model cadangan ikut dipanggil bila model sebelumnya
 * gagal ATAU belum menjawab dalam aiHedgeMs; panggilan yang kalah dibatalkan. Seluruhnya dibatasi aiDeadlineMs.
 */
export function generate(body, settings, fetchImpl = fetch) {
  if (!settings.aiEnabled) {
    return Promise.reject(new AppError('AI_UNAVAILABLE', 'Fitur AI belum aktif. Isi GEMINI_API_KEY di pengaturan server.', 503));
  }
  return new Promise((resolve, reject) => {
    const abort = new AbortController();
    const plan = settings.models.map((model) => ({ model, retry: false }));
    let running = 0;
    let done = false;
    let hedge = null;
    let lastError = null;

    const finish = (settle, value) => {
      if (done) return;
      done = true;
      clearTimeout(hedge);
      clearTimeout(deadline);
      settle(value);
      abort.abort();
    };
    const deadline = setTimeout(() => finish(reject, lastError || transient(SLOW)), settings.aiDeadlineMs);

    const startNext = () => {
      clearTimeout(hedge);
      if (done || !plan.length) return;
      const { model, retry } = plan.shift();
      running += 1;
      const t0 = Date.now();
      if (plan.length) hedge = setTimeout(startNext, settings.aiHedgeMs);
      callModel(model, body, settings, fetchImpl, abort.signal).then(
        (text) => {
          if (!done) console.info(`Gemini (${model}) menjawab dalam ${Date.now() - t0} ms`);
          finish(resolve, { text, model });
        },
        (e) => {
          running -= 1;
          if (done) return;
          if (!e.transient) {
            finish(reject, e);
            return;
          }
          if (!lastError?.quota) lastError = e; // "kuota habis" lebih berguna bagi pengguna daripada "sibuk"
          if (e.again && !retry) plan.push({ model, retry: true });
          if (plan.length) startNext();
          else if (!running) finish(reject, lastError);
        },
      );
    };
    startNext();
  });
}

/** Keluaran JSON terstruktur (fitur peneliti): { data, model }. Boleh lebih lama agar saran skor lebih teliti. */
export async function callGeminiJson(system, prompt, schema, settings, fetchImpl) {
  const body = {
    system_instruction: { parts: [{ text: system }] },
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    safetySettings: SAFETY,
    generationConfig: {
      temperature: 0.2,
      responseMimeType: 'application/json',
      responseSchema: schema,
      thinkingConfig: { thinkingLevel: 'low' },
    },
  };
  const patient = { ...settings, models: settings.researcherModels, aiDeadlineMs: settings.aiResearcherDeadlineMs, aiHedgeMs: settings.aiResearcherHedgeMs };
  let out;
  try {
    out = await generate(body, patient, fetchImpl);
  } catch (e) {
    if (e instanceof Blocked) throw new AppError('AI_BLOCKED', 'Permintaan diblokir filter keamanan AI.', 422);
    throw e;
  }
  try {
    return { data: JSON.parse(out.text), model: out.model };
  } catch {
    throw new AppError('AI_ERROR', 'Jawaban AI tidak dapat dibaca. Coba lagi.', 502);
  }
}

// ---------------------------------------------------------------- AI peneliti (ADR-016)

export const RUBRIC = {
  F1: ['Memahami informasi', ['tidak/menandai sebagian besar info tak relevan', 'sebagian info penting + ada tak relevan', 'semua info penting, ≤1 tak relevan', 'semua info penting & hanya yang relevan']],
  F2: ['Mengidentifikasi masalah', ['kosong/keliru', 'diketahui sebagian benar, ditanya keliru', 'benar dengan sedikit ketidaktepatan', 'lengkap, tepat, dengan satuan']],
  F3: ['Merumuskan model', ['tidak ada/tidak berkaitan', 'variabel ada tetapi model salah (mis. m & c tertukar)', 'model benar, definisi variabel kurang lengkap', 'variabel bersatuan & model benar']],
  E1: ['Memilih strategi', ['tidak tampak', 'kurang sesuai tetapi ada upaya', 'sesuai tetapi tidak efisien/lengkap', 'sesuai, efisien, beralasan']],
  E2: ['Konsep & prosedur', ['salah total', 'benar sebagian; ada kesalahan konsep', 'prosedur benar; salah hitung kecil (mis. tanda)', 'prosedur & hitungan benar']],
  E3: ['Penalaran', ['tidak ada/tidak matematis', "mengulang prosedur tanpa 'mengapa'", 'alasan benar tetapi tidak lengkap', 'alasan benar, runtut, lengkap']],
  I1: ['Menafsirkan hasil', ['tidak/salah', 'angka tanpa makna konteks', 'dalam konteks, satuan/arah kurang tepat', 'tepat dalam konteks dengan satuan & arah']],
  I2: ['Mengevaluasi dalam konteks', ['tidak mengevaluasi', "'masuk akal/tidak' tanpa alasan", 'beralasan, belum menyebut batas model', 'beralasan + batas model/verifikasi']],
};

export const SCORE_SYSTEM =
  'Anda membantu peneliti pendidikan matematika menilai jawaban siswa SMP kelas VIII tentang persamaan ' +
  'garis lurus memakai rubrik analitik literasi matematika (PISA: formulate, employ, interpret & evaluate). ' +
  'Beri skor 0–3 hanya untuk indikator yang diminta, berdasarkan deskriptor rubrik. Nilai isi dan penalaran, ' +
  'bukan ejaan atau gaya bahasa. Jika jawaban kosong untuk indikator itu, skor 0. Alasan maksimal 2 kalimat, ' +
  'bahasa Indonesia, merujuk bagian jawaban siswa. Anda hanya memberi saran; peneliti yang memutuskan.';

export const SUMMARY_SYSTEM =
  'Anda membantu peneliti pendidikan matematika membaca refleksi siswa SMP (penjelasan dengan bahasa sendiri ' +
  '+ tingkat keyakinan 1–4). Ringkas secara deskriptif dan hati-hati: jangan menggeneralisasi ke semua siswa, ' +
  'jangan mengarang kutipan, jangan menilai individu. Tulis dalam bahasa Indonesia.';

export const SCORE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    suggestions: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: { indicator: { type: 'STRING' }, score: { type: 'INTEGER' }, reason: { type: 'STRING' } },
        required: ['indicator', 'score', 'reason'],
      },
    },
    overall_note: { type: 'STRING' },
  },
  required: ['suggestions'],
};

export const SUMMARY_SCHEMA = {
  type: 'OBJECT',
  properties: {
    understood: { type: 'ARRAY', items: { type: 'STRING' } },
    misconceptions: { type: 'ARRAY', items: { type: 'STRING' } },
    confidence_pattern: { type: 'STRING' },
    teaching_suggestions: { type: 'ARRAY', items: { type: 'STRING' } },
  },
  required: ['understood', 'misconceptions', 'confidence_pattern', 'teaching_suggestions'],
};

const stripSpans = (text) => String(text || '').replace(/\{\{[a-z0-9]+\|([^}]+)\}\}/g, '$1');

/** Prompt penilaian. TIDAK memuat kode siswa/kelas (minimisasi data). */
export function buildScorePrompt(prompt, response, indicators, answerKey) {
  const lines = [`MASALAH: ${prompt.title || ''}`, `SITUASI: ${stripSpans(prompt.situation || '')}`, '', 'SUB-SOAL DAN JAWABAN SISWA:'];
  for (const step of prompt.steps || []) {
    const ans = (response || {})[step.key];
    lines.push(`- [${step.key}] ${step.prompt || ''}`);
    lines.push(`  Jawaban siswa: ${ans ? JSON.stringify(ans) : '(kosong)'}`);
  }
  if (answerKey) lines.push('', `KUNCI (bagian yang dapat dicek otomatis): ${JSON.stringify(answerKey)}`);
  lines.push('', 'RUBRIK untuk indikator yang diminta (skor 0/1/2/3):');
  for (const ind of indicators) {
    const [name, levels] = RUBRIC[ind];
    lines.push(`${ind} ${name}: ${levels.map((d, i) => `${i}=${d}`).join(' | ')}`);
  }
  lines.push('', `Beri saran skor untuk indikator: ${indicators.join(', ')}.`);
  return lines.join('\n');
}

/** Validasi keluaran AI: hanya indikator butir, skor 0–3, alasan dipangkas. */
export function cleanSuggestions(raw, indicators) {
  const seen = {};
  for (const s of Array.isArray(raw?.suggestions) ? raw.suggestions : []) {
    const ind = String(s?.indicator ?? '').toUpperCase().trim();
    const score = Number.parseInt(s?.score, 10);
    if (Number.isNaN(score)) continue;
    if (indicators.includes(ind) && !(ind in seen) && score >= 0 && score <= 3) {
      seen[ind] = { indicator: ind, score, reason: String(s.reason ?? '').slice(0, 400) };
    }
  }
  return {
    suggestions: indicators.filter((i) => i in seen).map((i) => seen[i]),
    overall_note: raw && typeof raw === 'object' ? String(raw.overall_note ?? '').slice(0, 500) : '',
  };
}

export function buildSummaryPrompt(unitTitle, reflectionPrompt, rows) {
  const lines = [`UNIT: ${unitTitle}`, `PERTANYAAN REFLEKSI: ${reflectionPrompt}`, `JUMLAH REFLEKSI: ${rows.length}`, '', 'REFLEKSI (anonim, urutan acak):'];
  rows.forEach(([text, conf], i) => lines.push(`${i + 1}. (yakin ${conf || '-'}/4) ${text}`));
  lines.push(
    '',
    'Tulis: (1) pemahaman yang tampak, (2) miskonsepsi/kesulitan yang muncul (sebut berapa refleksi), ' +
      '(3) pola hubungan tingkat keyakinan dengan ketepatan penjelasan, (4) maksimal 3 saran tindak lanjut ' +
      'pembelajaran. Masing-masing butir singkat.',
  );
  return lines.join('\n');
}

/** Pengacak deterministik (mulberry32) — urutan antrean penilaian buta stabil per penilai. */
export function seededShuffle(list, seed) {
  let a = seed >>> 0;
  const rand = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const out = [...list];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}
