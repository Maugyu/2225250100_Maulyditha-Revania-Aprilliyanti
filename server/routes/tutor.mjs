/** "Tanya Gari" untuk siswa (ADR-018, ADR-020, ADR-021). Tidak tersedia di asesmen (PP-09). */
import { AppError, notFound, validationError } from '../lib/errors.mjs';
import { parse, v } from '../lib/validate.mjs';
import { FEEDBACK_CODES } from './codes.mjs';
import { MAX_QUESTION, askGeneral, askStep, redact } from '../services/tutor.mjs';

const turn = v.shape({ role: v.oneOf(['siswa', 'gari']), text: v.str({ max: 1200 }) });
const common = {
  question: v.str({ min: 2, max: MAX_QUESTION }),
  history: v.arrayOf(turn, { max: 12, default: [] }),
  supervised: v.bool(), // siswa mengonfirmasi sedang didampingi orang tua/wali
};

const available = (settings, user) => settings.aiEnabled && Boolean(user.ai_student_enabled);

function guard(settings, user, supervised) {
  if (!settings.aiEnabled) throw new AppError('AI_UNAVAILABLE', 'Tanya Gari belum aktif.', 503);
  if (!available(settings, user)) throw new AppError('AI_NOT_ALLOWED', 'Tanya Gari belum diizinkan untuk kelasmu.', 403);
  if (!supervised) throw new AppError('AI_SUPERVISION_REQUIRED', 'Tanya Gari dipakai bersama orang tua/wali, ya.', 403);
}

/** Batas pertanyaan per jam dihitung dari riwayat ai_chats — berlaku lintas instans serverless. */
async function checkRate(db, userId, limit) {
  const r = await db.one("SELECT count(*)::int AS n FROM ai_chats WHERE user_id = $1 AND created_at > now() - interval '1 hour'", [userId]);
  if (r.n >= limit) throw new AppError('AI_RATE_LIMIT', `Batas ${limit} pertanyaan AI per jam tercapai. Coba lagi nanti.`, 429);
}

/** Simpan percakapan beserta model yang benar-benar menjawab, lalu kembalikan bagian untuk siswa. */
async function logChat(db, user, activityId, stepKey, question, { model, ...result }) {
  await db.q(
    'INSERT INTO ai_chats (user_id, activity_id, step_key, question, reply, status, model) VALUES ($1, $2, $3, $4, $5, $6, $7)',
    [user.id, activityId, stepKey, redact(question), result.reply, result.status, model],
  );
  return result;
}

export default [
  {
    method: 'GET',
    path: '/me/ai',
    auth: 'student',
    handler: ({ settings, user }) => ({ available: available(settings, user), limit_per_hour: settings.aiStudentCallsPerHour }),
  },
  {
    method: 'POST',
    path: '/ai/ask',
    auth: 'student',
    body: true,
    async handler({ db, user, body, settings, fetchImpl }) {
      const p = parse(body, {
        ...common,
        activity_id: v.int(),
        step_key: v.str({ max: 40 }),
        current_answer: v.object({ optional: true, nullable: true }),
        feedback_code: v.str({ max: 30, optional: true, nullable: true }),
      });
      if (p.feedback_code && !FEEDBACK_CODES.has(p.feedback_code)) {
        throw validationError([{ field: 'feedback_code', issue: 'kode umpan balik tidak dikenal' }]);
      }
      guard(settings, user, p.supervised);
      const act = await db.one('SELECT id, content FROM activities WHERE id = $1', [p.activity_id]);
      const step = act?.content?.steps?.find((s) => s.key === p.step_key);
      if (!act || !step) throw notFound('Langkah tidak ditemukan.');
      if (JSON.stringify(p.current_answer ?? '').length > 2000) throw new AppError('VALIDATION_ERROR', 'Jawaban terlalu panjang.', 422);
      await checkRate(db, user.id, settings.aiStudentCallsPerHour);
      const result = await askStep({
        content: act.content,
        step,
        question: p.question,
        history: p.history,
        currentAnswer: p.current_answer,
        feedbackCode: p.feedback_code,
        settings,
        fetchImpl,
      });
      return logChat(db, user, act.id, step.key, p.question, result);
    },
  },
  {
    method: 'POST',
    path: '/ai/chat',
    auth: 'student',
    body: true,
    async handler({ db, user, body, settings, fetchImpl }) {
      const p = parse(body, common);
      guard(settings, user, p.supervised);
      // PP-09: tidak ada bantuan AI selama asesmen yang sedang dikerjakan.
      const open = await db.one("SELECT id FROM assessment_submissions WHERE user_id = $1 AND status = 'in_progress' LIMIT 1", [user.id]);
      if (open) throw new AppError('AI_DURING_ASSESSMENT', 'Selesaikan asesmenmu dulu, ya. Setelah itu Gari siap ngobrol lagi.', 403);
      const units = (
        await db.q(
          "SELECT u.title FROM units u JOIN modules m ON m.id = u.module_id WHERE m.slug = 'pgl' ORDER BY u.order_index",
        )
      ).map((u) => u.title);
      await checkRate(db, user.id, settings.aiStudentCallsPerHour);
      const result = await askGeneral({ question: p.question, history: p.history, units, settings, fetchImpl });
      return logChat(db, user, null, null, p.question, result);
    },
  },
];
