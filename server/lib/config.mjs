/** Konfigurasi dari variabel lingkungan (padanan backend/app/core/config.py). */

export const DEV_SECRET = 'dev-only-secret-change-me-please-0123456789';

export function loadSettings(env = process.env) {
  // Nilai yang ditempel di dashboard sering membawa spasi atau tanda kutip pembungkus.
  const clean = (v) => String(v || '').trim().replace(/^(["'])(.*)\1$/, '$2').trim();
  const num = (v, d) => (v === undefined || v === '' ? d : Number(v));
  const s = {
    env: env.ENV || 'development',
    // Ekstensi Neon di Netlify menyediakan NETLIFY_DATABASE_URL; DATABASE_URL tetap diutamakan.
    databaseUrl: clean(env.DATABASE_URL) || clean(env.NETLIFY_DATABASE_URL),
    jwtSecret: clean(env.JWT_SECRET) || DEV_SECRET,
    jwtExpireMinutes: num(env.JWT_EXPIRE_MINUTES, 480),
    geminiApiKey: clean(env.GEMINI_API_KEY),
    // Fungsi Netlify sinkron dibatasi 60 detik: model cepat lebih dulu, cadangan bila sibuk (tenggat AI 25 detik).
    geminiModel: env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
    geminiFallbackModels: env.GEMINI_FALLBACK_MODELS ?? 'gemini-3.6-flash',
    // Saran skor & ringkasan peneliti: utamakan ketelitian, bukan kecepatan (ADR-024).
    geminiResearcherModel: env.GEMINI_RESEARCHER_MODEL || 'gemini-3.6-flash',
    aiDeadlineMs: num(env.AI_DEADLINE_MS, 25000),
    aiHedgeMs: num(env.AI_HEDGE_MS, 3500), // model cadangan ikut dipanggil bila model utama belum menjawab
    aiResearcherDeadlineMs: 45000,
    aiResearcherHedgeMs: 15000,
    aiCallsPerHour: num(env.AI_CALLS_PER_HOUR, 60),
    aiStudentCallsPerHour: num(env.AI_STUDENT_CALLS_PER_HOUR, 20),
  };
  s.isProduction = s.env === 'production';
  s.aiEnabled = Boolean(s.geminiApiKey);
  s.models = [...new Set([s.geminiModel, ...s.geminiFallbackModels.split(',').map((m) => m.trim()).filter(Boolean)])];
  s.researcherModels = [...new Set([s.geminiResearcherModel, ...s.models])];
  return s;
}

/**
 * Pengaman produksi (DEPLOYMENT_GUIDE §4c): daftar variabel yang bermasalah.
 * Hanya NAMA variabel & jenis masalahnya, tidak pernah isinya, karena ikut dikirim di respons 503.
 */
export function configProblems(s) {
  if (!s.isProduction) return [];
  const out = [];
  if (!s.databaseUrl) out.push({ field: 'DATABASE_URL', issue: 'belum diisi' });
  else if (!['postgresql://', 'postgres://'].some((x) => s.databaseUrl.startsWith(x))) {
    out.push({ field: 'DATABASE_URL', issue: 'harus diawali postgresql://' });
  }
  if (s.jwtSecret === DEV_SECRET) out.push({ field: 'JWT_SECRET', issue: 'belum diisi' });
  else if (s.jwtSecret.length < 32) out.push({ field: 'JWT_SECRET', issue: 'kurang dari 32 karakter' });
  return out;
}
