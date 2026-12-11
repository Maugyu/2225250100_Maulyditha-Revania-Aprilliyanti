/**
 * "Tanya Gari" — tutor AI siswa dengan pendampingan orang tua (ADR-018, ADR-020, ADR-021).
 * Padanan backend/app/services/tutor.py. Prinsip yang ditegakkan:
 * - PP-04: Gari tidak memberi jawaban akhir. Kunci TIDAK dikirim ke AI; balasan yang memuat nilai kunci
 *   diganti petunjuk bertingkat dari konten.
 * - PP-13 / MLE: bertanya & mengarahkan, tidak mengambil alih berpikir siswa.
 * - Data pribadi (email, nomor HP) dihapus sebelum dikirim ke Google.
 */
import { AppError } from '../lib/errors.mjs';
import { parseNumber } from './scoring.mjs';
import { Blocked, SAFETY, generate } from './ai.mjs';

export const MAX_QUESTION = 300;
const MAX_HISTORY = 6;
const MAX_CHOICES = 3;
export const DEFAULT_CHOICES = ['Aku coba dulu', 'Masih bingung', 'Contoh lain dong'];

export const CODE_MEANING = {
  SIGN_FLIP: 'tanda positif/negatif tertukar',
  ORDER_MISMATCH: 'urutan pengurangan pada pembilang dan penyebut tidak sama',
  RECIPROCAL: 'perubahan x dibagi perubahan y (terbalik)',
  M_C_SWAP: 'gradien m dan konstanta c tertukar',
  XY_SWAP: 'peran/koordinat x dan y tertukar',
  ARITH: 'salah hitung',
  IRRELEVANT_SELECTED: 'memilih informasi yang tidak dibutuhkan',
  MISSED_INFO: 'ada informasi penting yang terlewat',
  EXTRA_POINT: 'ada titik yang tidak diminta',
  NOT_ON_LINE: 'titik yang dipilih tidak terletak pada garis',
  PLAN_ORDER: 'urutan rencana penyelesaian belum tepat',
};

export const TUTOR_SYSTEM = `Kamu adalah Gari, bebek kuning ramah yang menemani siswa SMP kelas 8 belajar persamaan garis lurus.
Siswa memakaimu DIDAMPINGI orang tua/wali.

ATURAN WAJIB:
1. JANGAN PERNAH memberi jawaban akhir (angka akhir, persamaan akhir, atau pilihan yang benar) untuk langkah yang sedang dikerjakan.
   Bimbing dengan pertanyaan pemantik, ingatkan konsep, atau contoh lain dengan angka BERBEDA.
2. Jawab maksimal 3 kalimat pendek. Bahasa Indonesia sehari-hari yang ramah. Boleh 1 emoji.
3. Jelaskan istilah matematika dengan kata sederhana. Untuk rumus pakai notasi LaTeX di antara $...$ (contoh: $m = \\frac{y_2-y_1}{x_2-x_1}$).
4. Bila siswa salah, tunjukkan BAGIAN mana yang perlu dicek (misal tanda positif/negatif), bukan hasil yang benar.
   Jangan menyuruh langsung perbaikannya (mis. "tukar keduanya"); ajukan pertanyaan agar siswa menyadarinya sendiri.
5. Hanya bahas matematika dan aktivitas ini. Untuk topik lain, tolak dengan ramah dan ajak kembali ke soal.
6. Jangan meminta atau menyebut data pribadi (nama lengkap, alamat, sekolah, nomor HP).
7. Bila siswa tampak sedih, takut, atau membicarakan hal yang tidak aman, sarankan dengan lembut untuk bicara dengan orang tua atau guru.
8. Jika siswa meminta jawaban langsung, jelaskan dengan ramah bahwa kamu akan membantunya menemukannya sendiri.

CARA MEMBIMBING (Mediated Learning Experience — Rigorous Mathematical Thinking):
- Intensionalitas: arahkan perhatian ke TUJUAN langkah ini ("Yang dicari di sini adalah ...").
- Makna: bila cocok, sebut singkat MENGAPA langkah ini penting dalam cerita.
- Transendensi: kaitkan dengan ATURAN UMUM yang berlaku juga di soal lain (mis. "gradien selalu = perubahan y ÷ perubahan x").
- Diagnosis fase berpikir, lalu ajukan SATU pertanyaan yang sesuai:
  · Input (bingung informasinya): "Informasi apa yang sudah diketahui? Mana yang dibutuhkan?"
  · Elaborasi (bingung cara/rencana): "Langkah apa yang harus dilakukan lebih dulu? Hubungannya apa?"
  · Output (sudah ada jawaban tapi salah): "Coba cek lagi tanda/hitunganmu di bagian ...", atau ajak cek balik dengan substitusi.
- Cegah coba-coba tanpa arah: minta siswa menyebut rencananya sebelum menghitung.
- Dorong bahasa matematika yang tepat (gradien, konstanta, titik potong) dengan penjelasan sederhana.

GAYA INTERAKTIF:
- Akhiri balasan dengan SATU pertanyaan balik yang mengajak siswa berpikir/menjawab.
- Setelah balasan, tulis satu baris terpisah persis berformat:
  PILIHAN: <balasan siswa 1> | <balasan siswa 2> | <balasan siswa 3>
  Isinya 2–3 balasan singkat (maks. 6 kata) yang mungkin diucapkan SISWA untuk melanjutkan percakapan,
  misalnya "Aku coba dulu", "Masih bingung", "Contoh lain dong". JANGAN memuat angka jawaban di PILIHAN.`;

const GENERAL_RULES = `MODE OBROLAN UMUM (dari bilah samping, tidak terikat satu langkah):
- Siswa boleh bertanya konsep persamaan garis lurus, istilah, cara belajar, atau materi mana yang perlu diulang.
- Bila siswa menyalin soal latihan/asesmen, JANGAN menyelesaikannya. Bimbing langkah pertamanya saja, lalu sarankan
  membuka aktivitasnya dan memakai tombol Petunjuk/Tanya Gari di sana.
- Contoh yang kamu buat sendiri boleh dihitung sampai selesai, tetapi pakai angka sederhana yang berbeda dari soal siswa.`;

const PII = [
  [/[\p{L}\p{N}_.+-]+@[\p{L}\p{N}_-]+\.[\p{L}\p{N}_.]+/gu, '[email dihapus]'],
  [/(?:\+62|62|0)8\d{7,11}/g, '[nomor dihapus]'],
];

export function redact(text) {
  let out = String(text || '').trim().slice(0, MAX_QUESTION);
  for (const [pattern, repl] of PII) out = out.replace(pattern, repl);
  return out;
}

const stripSpans = (t) => String(t || '').replace(/\{\{[a-z0-9]+\|([^}]+)\}\}/g, '$1');
/** [[kunci|label]] → label; [[kunci]] → kunci (tanpa garis bawah). */
const plain = (t) =>
  stripSpans(t).replace(/\[\[([a-z0-9_]+)\|?([^\]]*)\]\]/g, (_, key, label) => label || key.replace(/_/g, ' '));

/** Konteks langkah TANPA kunci jawaban, katalog jawaban salah, maupun pembahasan. */
export function buildContext(content, step, currentAnswer, feedbackCode = null) {
  const lines = ['KONTEKS AKTIVITAS (untuk kamu, bukan untuk dibacakan):'];
  if (content.situation) lines.push(`Situasi: ${plain(content.situation)}`);
  lines.push(`Jenis langkah: ${step.type}`);
  for (const field of ['title', 'prompt', 'body']) {
    if (step[field]) lines.push(`${field[0].toUpperCase()}${field.slice(1)}: ${plain(step[field])}`);
  }
  if (step.question) {
    lines.push(`Pertanyaan: ${plain(step.question.prompt || '')}`);
    lines.push(`Opsi: ${(step.question.options || []).map((o) => plain(o.text || '')).join(' | ')}`);
  }
  if (Array.isArray(step.options) && step.options.length) {
    lines.push(`Opsi: ${step.options.map((o) => plain(typeof o === 'object' ? o.text ?? '' : String(o))).join(' | ')}`);
  }
  if (step.hints?.length) {
    lines.push(`Petunjuk resmi guru (gunakan sebagai arah, berurutan): ${step.hints.map(plain).join(' / ')}`);
  }
  if (currentAnswer) lines.push(`Jawaban siswa saat ini: ${JSON.stringify(currentAnswer).slice(0, 400)}`);
  if (CODE_MEANING[feedbackCode]) {
    lines.push(
      `Pemeriksa otomatis baru saja menandai jawaban siswa: ${CODE_MEANING[feedbackCode]}. ` +
        'Bantu siswa menemukan bagian itu sendiri (fase Output) tanpa menyebut jawaban benar.',
    );
  }
  return lines.join('\n');
}

export function generalContext(units) {
  const lines = ['KONTEKS APLIKASI (untuk kamu, bukan untuk dibacakan):', GENERAL_RULES];
  if (units.length) lines.push(`Unit di modul Persamaan Garis Lurus: ${units.join('; ')}`);
  return lines.join('\n');
}

/** Nilai kunci jawaban yang tidak boleh muncul di balasan (PP-04). */
function answerValues(step) {
  const raw = [];
  if (step.type === 'numeric' || step.type === 'check_back') raw.push(step.answer);
  else if (step.type === 'linear_model') raw.push(step.answer?.m, step.answer?.c);
  else if (step.type === 'worked_example') raw.push(...(step.lines || []).filter((l) => l.blank).map((l) => l.blank.answer));
  // Abaikan nilai sangat umum (0, ±1, ±2) yang wajar muncul di penjelasan konsep.
  return raw.map(parseNumber).filter((f) => f && Math.abs(f.valueOf()) > 2);
}

const NUM = /-?\d+(?:[.,]\d+)*(?:\s*\/\s*\d+)?/g;

export function leaksAnswer(reply, step) {
  const keys = answerValues(step);
  if (!keys.length) return false;
  const found = [...String(reply).replace(/−/g, '-').matchAll(NUM)].map((m) => parseNumber(m[0].replace(/\s/g, ''))).filter(Boolean);
  return keys.some((k) => found.some((f) => f.equals(k)));
}

export function fallbackHint(step) {
  const hint = step.hints?.length ? plain(step.hints[0]) : 'Coba baca lagi soalnya pelan-pelan, lalu tulis apa yang diketahui.';
  return `Ups, Gari hampir membocorkan jawabannya 🙈. Coba pikirkan ini dulu: ${hint}`;
}

const CHOICE_LINE = /^\s*\**\s*PILIHAN\s*\**\s*:\s*(.*)$/im;

/** Pisahkan baris PILIHAN dari balasan. Pilihan yang memuat kunci jawaban dibuang (PP-04). */
export function splitChoices(raw, step) {
  const m = CHOICE_LINE.exec(raw);
  if (!m) return [raw.trim(), []];
  const reply = (raw.slice(0, m.index) + raw.slice(m.index + m[0].length)).trim();
  const choices = [];
  for (let c of m[1].split('|')) {
    c = c.replace(/[*_`<>]/g, '').trim().replace(/^["']+|["']+$/g, '').trim();
    if (c.length > 1 && c.length <= 40 && !choices.includes(c) && !leaksAnswer(c, step)) choices.push(c);
  }
  return [reply, choices.slice(0, MAX_CHOICES)];
}

async function converse(ctx, history, question, step, settings, fetchImpl) {
  const contents = [
    { role: 'user', parts: [{ text: ctx }] },
    { role: 'model', parts: [{ text: 'Siap, aku akan membimbing tanpa memberi jawaban akhir.' }] },
  ];
  for (const h of history.slice(-MAX_HISTORY)) {
    const role = h.role === 'gari' ? 'model' : 'user';
    const text = role === 'user' ? redact(h.text) : String(h.text || '').slice(0, 600);
    if (text) contents.push({ role, parts: [{ text }] });
  }
  contents.push({ role: 'user', parts: [{ text: redact(question) }] });
  const body = {
    system_instruction: { parts: [{ text: TUTOR_SYSTEM }] },
    contents,
    safetySettings: SAFETY,
    // Tanpa "berpikir" panjang: terukur 1–4 detik, sedangkan tingkat "low" bisa 5–30 detik (ADR-024).
    generationConfig: { temperature: 0.5, maxOutputTokens: 1000, thinkingConfig: { thinkingLevel: 'minimal' } },
  };
  let raw;
  let model = settings.geminiModel;
  try {
    const out = await generate(body, settings, fetchImpl);
    raw = out.text.trim();
    model = out.model;
  } catch (e) {
    if (e instanceof Blocked) {
      return {
        reply:
          'Hmm, Gari tidak bisa membahas itu. Yuk kembali ke soal matematikanya! ' +
          'Kalau ada yang mengganggumu, ceritakan ke orang tua atau gurumu ya.',
        choices: [],
        status: 'blocked',
        model,
      };
    }
    // Batas gratis Gemini dihitung per menit untuk satu kunci, jadi dipakai bersama seluruh kelas.
    if (e.quota) throw new AppError('AI_BUSY', 'Gari sedang ditanya banyak teman. Tunggu sekitar 1 menit, lalu kirim lagi, ya.', 503);
    throw e;
  }
  const [reply, choices] = splitChoices(raw, step);
  if (!reply) return { reply: 'Gari belum menemukan kata-kata yang pas. Coba tanyakan dengan cara lain, ya.', choices: [], status: 'blocked', model };
  if (leaksAnswer(reply, step)) return { reply: fallbackHint(step), choices: DEFAULT_CHOICES.slice(0, 2), status: 'leak_replaced', model };
  return { reply: reply.slice(0, 1200), choices, status: 'ok', model };
}

export const askStep = ({ content, step, question, history, currentAnswer, feedbackCode, settings, fetchImpl }) =>
  converse(buildContext(content, step, currentAnswer, feedbackCode), history, question, step, settings, fetchImpl);

export const askGeneral = ({ question, history, units, settings, fetchImpl }) =>
  converse(generalContext(units), history, question, {}, settings, fetchImpl);
