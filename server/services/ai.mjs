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

/** Panggil generateContent; coba model cadangan bila sibuk/habis waktu. Kembalikan teks. */
export async function generate(body, settings, fetchImpl = fetch) {
  if (!settings.aiEnabled) {
    throw new AppError('AI_UNAVAILABLE', 'Fitur AI belum aktif. Isi GEMINI_API_KEY di pengaturan server.', 503);
  }
  const deadline = Date.now() + settings.aiDeadlineMs;
  let lastError = null;
  for (const [i, model] of settings.models.entries()) {
    const remaining = deadline - Date.now();
    if (remaining < 800) break; // tidak cukup waktu untuk model berikutnya
    // Sisakan waktu untuk model cadangan: model selain yang terakhir memakai ±60% sisa tenggat.
    const isLast = i === settings.models.length - 1;
    const budget = isLast ? remaining : Math.min(remaining, Math.max(3000, Math.round(remaining * 0.6)));
    let res;
    try {
      res = await fetchImpl(API_URL(model), {
        method: 'POST',
        headers: { 'x-goog-api-key': settings.geminiApiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(budget),
      });
    } catch (e) {
      console.warn(`Gemini (${model}) tidak dapat dihubungi: ${e?.name || 'Error'}`);
      lastError = new AppError('AI_ERROR', 'Layanan AI sedang lambat atau tidak dapat dihubungi. Coba lagi sebentar lagi.', 502);
      continue;
    }
    if (res.status !== 200) {
      let detail = '';
      try {
        detail = String((await res.json())?.error?.message || '').slice(0, 200);
      } catch {
        /* abaikan */
      }
      // Jangan pernah mencatat kunci API; cukup status & pesan ringkas dari Google.
      console.warn(`Gemini (${model}) menolak permintaan: ${res.status} ${detail}`);
      lastError = new AppError(
        'AI_ERROR',
        HINTS[res.status] || 'Layanan AI sedang sibuk. Coba lagi sebentar lagi.',
        502,
        detail ? [{ field: 'gemini', issue: detail }] : null,
      );
      if (RETRYABLE.has(res.status)) continue;
      throw lastError;
    }
    const data = await res.json();
    if (data?.promptFeedback?.blockReason) throw new Blocked();
    const cand = data?.candidates?.[0];
    if (!cand?.content?.parts) {
      if (['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII'].includes(cand?.finishReason)) throw new Blocked();
      lastError = new AppError('AI_ERROR', 'Jawaban AI tidak dapat dibaca. Coba lagi.', 502);
      continue;
    }
    if (['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII'].includes(cand.finishReason)) throw new Blocked();
    return cand.content.parts.filter((p) => !p.thought).map((p) => p.text || '').join('');
  }
  throw lastError || new AppError('AI_ERROR', 'Layanan AI sedang bermasalah.', 502);
}

/** Keluaran JSON terstruktur (fitur peneliti). */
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
  let text;
  try {
    text = await generate(body, settings, fetchImpl);
  } catch (e) {
    if (e instanceof Blocked) throw new AppError('AI_BLOCKED', 'Permintaan diblokir filter keamanan AI.', 422);
    throw e;
  }
  try {
    return JSON.parse(text);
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
