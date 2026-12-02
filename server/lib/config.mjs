/** Konfigurasi dari variabel lingkungan (padanan backend/app/core/config.py). */

export const DEV_SECRET = 'dev-only-secret-change-me-please-0123456789';

export function loadSettings(env = process.env) {
  const num = (v, d) => (v === undefined || v === '' ? d : Number(v));
  const s = {
    env: env.ENV || 'development',
    // Ekstensi Neon di Netlify menyediakan NETLIFY_DATABASE_URL; DATABASE_URL tetap diutamakan.
    databaseUrl: env.DATABASE_URL || env.NETLIFY_DATABASE_URL || '',
    jwtSecret: env.JWT_SECRET || DEV_SECRET,
    jwtExpireMinutes: num(env.JWT_EXPIRE_MINUTES, 480),
    geminiApiKey: (env.GEMINI_API_KEY || '').trim(),
    // Fungsi Netlify sinkron dibatasi 60 detik: model cepat lebih dulu, cadangan bila sibuk (tenggat AI 20 detik).
    geminiModel: env.GEMINI_MODEL || 'gemini-3.6-flash',
    geminiFallbackModels: env.GEMINI_FALLBACK_MODELS ?? 'gemini-3.5-flash-lite',
    aiDeadlineMs: num(env.AI_DEADLINE_MS, 20000),
    aiCallsPerHour: num(env.AI_CALLS_PER_HOUR, 60),
    aiStudentCallsPerHour: num(env.AI_STUDENT_CALLS_PER_HOUR, 20),
  };
  s.isProduction = s.env === 'production';
  s.aiEnabled = Boolean(s.geminiApiKey);
  s.models = [...new Set([s.geminiModel, ...s.geminiFallbackModels.split(',').map((m) => m.trim()).filter(Boolean)])];
  return s;
}

/** Pengaman produksi: rahasia JWT wajib acak & panjang (DEPLOYMENT_GUIDE §2). */
export function configProblem(s) {
  if (s.isProduction && (s.jwtSecret === DEV_SECRET || s.jwtSecret.length < 32)) {
    return 'JWT_SECRET produksi wajib acak, ≥ 32 karakter.';
  }
  if (!s.databaseUrl && s.isProduction) return 'DATABASE_URL belum diisi.';
  return null;
}
