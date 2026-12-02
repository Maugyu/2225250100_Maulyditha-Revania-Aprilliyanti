/** Area peneliti: kelas, progres, buka/tutup asesmen, diagnostik, ekspor CSV, penilaian rubrik, AI peneliti. */
import { json } from '../lib/db.mjs';
import { AppError, notFound } from '../lib/errors.mjs';
import { intParam, parse, v } from '../lib/validate.mjs';
import * as ai from '../services/ai.mjs';
import { PHASE_OF_CODE, classDiagnostics } from '../services/diagnostics.mjs';
import { DATASETS, buildCsv } from '../services/export.mjs';
import { defaultModule, moduleUnits, unitStatuses } from '../services/progress.mjs';

const INDICATORS = ['F1', 'F2', 'F3', 'E1', 'E2', 'E3', 'I1', 'I2'];

async function classOr404(db, code) {
  const c = await db.one('SELECT * FROM classes WHERE code = $1', [String(code).toUpperCase()]);
  if (!c) throw notFound('Kelas tidak ditemukan.');
  return c;
}

/** Batas panggilan AI peneliti per jam — dihitung dari log di basis data (berlaku lintas instans serverless). */
async function checkResearcherRate(db, userId, limit) {
  const r = await db.one(
    "SELECT count(*)::int AS n FROM ai_logs WHERE researcher_id = $1 AND created_at > now() - interval '1 hour'",
    [userId],
  );
  if (r.n >= limit) throw new AppError('AI_RATE_LIMIT', `Batas ${limit} pertanyaan AI per jam tercapai. Coba lagi nanti.`, 429);
}

const toggleShape = { is_open: v.bool() };

export default [
  {
    method: 'GET',
    path: '/researcher/classes',
    auth: 'researcher',
    handler: ({ db }) =>
      db.q(
        `SELECT c.code, c.label, (SELECT count(*)::int FROM users u WHERE u.class_id = c.id) AS student_count,
                c.ai_student_enabled
           FROM classes c ORDER BY c.code`,
      ),
  },
  {
    method: 'GET',
    path: '/researcher/classes/:code/progress',
    auth: 'researcher',
    async handler({ db, params }) {
      const c = await classOr404(db, params.code);
      const m = await defaultModule(db);
      const units = await moduleUnits(db, m.id);
      const users = await db.q(
        `SELECT u.id, u.username,
                (SELECT COALESCE(sum(sr.hint_level_max), 0)::int FROM step_responses sr
                   JOIN attempts a ON a.id = sr.attempt_id WHERE a.user_id = u.id) AS hints_used,
                (SELECT max(a.updated_at) FROM attempts a WHERE a.user_id = u.id) AS last_active_at
           FROM users u WHERE u.class_id = $1 ORDER BY u.username`,
        [c.id],
      );
      const students = [];
      for (const u of users) {
        const statuses = await unitStatuses(db, u.id, units);
        students.push({
          username: u.username,
          units: Object.fromEntries(statuses.map((s) => [s.slug, s.status])),
          hints_used: u.hints_used,
          last_active_at: u.last_active_at,
        });
      }
      const assessments = await db.q(
        `SELECT a.id, a.slug, a.kind, a.title, COALESCE(ca.is_open, false) AS is_open,
                (SELECT count(*)::int FROM assessment_submissions s JOIN users u ON u.id = s.user_id
                  WHERE u.class_id = $1 AND s.assessment_id = a.id AND s.status = 'submitted') AS submitted
           FROM assessments a LEFT JOIN class_assessments ca ON ca.assessment_id = a.id AND ca.class_id = $1
          ORDER BY a.id`,
        [c.id],
      );
      return {
        class_code: c.code,
        label: c.label,
        ai_student_enabled: c.ai_student_enabled,
        units: units.map((u) => ({ slug: u.slug, title: u.title, order_index: u.order_index })),
        students,
        assessments,
      };
    },
  },
  {
    method: 'PATCH',
    path: '/researcher/classes/:code/assessments/:id',
    auth: 'researcher',
    body: true,
    async handler({ db, params, body }) {
      const p = parse(body, toggleShape);
      const c = await classOr404(db, params.code);
      const id = intParam(params.id, 'assessment_id');
      if (!(await db.one('SELECT id FROM assessments WHERE id = $1', [id]))) throw notFound('Asesmen tidak ditemukan.');
      const r = await db.one(
        `INSERT INTO class_assessments (class_id, assessment_id, is_open, opened_at, closed_at)
         VALUES ($1, $2, $3, CASE WHEN $3 THEN now() END, CASE WHEN $3 THEN NULL ELSE now() END)
         ON CONFLICT (class_id, assessment_id) DO UPDATE SET is_open = EXCLUDED.is_open,
           opened_at = CASE WHEN EXCLUDED.is_open THEN now() ELSE class_assessments.opened_at END,
           closed_at = CASE WHEN EXCLUDED.is_open THEN class_assessments.closed_at ELSE now() END
         RETURNING is_open`,
        [c.id, id, p.is_open],
      );
      return { is_open: r.is_open };
    },
  },
  {
    method: 'GET',
    path: '/researcher/classes/:code/diagnostics',
    auth: 'researcher',
    async handler({ db, params }) {
      // Diagnostik RMT: profil fungsi kognitif (Input/Elaborasi/Output) + asesmen dinamis.
      const c = await classOr404(db, params.code);
      return { class_code: c.code, mapping: PHASE_OF_CODE, students: await classDiagnostics(db, c.id) };
    },
  },
  {
    method: 'PATCH',
    path: '/researcher/classes/:code/ai',
    auth: 'researcher',
    body: true,
    async handler({ db, params, body }) {
      // Izinkan "Tanya Gari" untuk kelas ini (setelah persetujuan & pendampingan orang tua — ADR-018).
      const p = parse(body, toggleShape);
      const c = await classOr404(db, params.code);
      const r = await db.one('UPDATE classes SET ai_student_enabled = $2 WHERE id = $1 RETURNING ai_student_enabled', [c.id, p.is_open]);
      return { ai_student_enabled: r.ai_student_enabled };
    },
  },
  {
    method: 'GET',
    path: /^\/researcher\/export\/(?<dataset>[^/]+)\.csv$/,
    auth: 'researcher',
    async handler({ db, params, query }) {
      if (!DATASETS.includes(params.dataset)) throw notFound('Dataset tidak dikenal.');
      if (!query.get('class_code')) throw new AppError('VALIDATION_ERROR', 'Data yang dikirim tidak valid.', 422, [{ field: 'class_code', issue: 'wajib diisi' }]);
      const c = await classOr404(db, query.get('class_code'));
      const body = await buildCsv(db, params.dataset, c.id);
      return new Response(body, {
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="${c.code}_${params.dataset}.csv"`,
        },
      });
    },
  },
  {
    method: 'GET',
    path: '/researcher/scoring/queue',
    auth: 'researcher',
    async handler({ db, user, query }) {
      // Jawaban terkirim, diacak per penilai (penilaian buta): identitas disembunyikan bila blind.
      const assessmentId = query.get('assessment_id') ? intParam(query.get('assessment_id'), 'assessment_id') : null;
      const blind = !['false', '0'].includes((query.get('blind') || 'true').toLowerCase());
      const rows = await db.q(
        `SELECT ir.id AS item_response_id, u.username, asm.kind AS assessment_kind, it.item_key, it.prompt,
                it.indicators, ir.response, ir.auto_scores
           FROM item_responses ir JOIN assessment_submissions s ON s.id = ir.submission_id
           JOIN users u ON u.id = s.user_id JOIN assessment_items it ON it.id = ir.item_id
           JOIN assessments asm ON asm.id = s.assessment_id
          WHERE s.status = 'submitted' AND ($1::int IS NULL OR s.assessment_id = $1)
          ORDER BY ir.id`,
        [assessmentId],
      );
      const mine = await db.q('SELECT item_response_id, indicator, score, note FROM rubric_scores WHERE rater_id = $1', [user.id]);
      const out = rows.map((r) => ({
        item_response_id: r.item_response_id,
        username: blind ? null : r.username,
        assessment_kind: blind ? null : r.assessment_kind,
        item_key: r.item_key,
        prompt: r.prompt,
        indicators: r.indicators,
        response: r.response,
        auto_scores: r.auto_scores,
        my_scores: Object.fromEntries(
          mine.filter((s) => s.item_response_id === r.item_response_id).map((s) => [s.indicator, { score: s.score, note: s.note }]),
        ),
      }));
      return ai.seededShuffle(out, user.id);
    },
  },
  {
    method: 'PUT',
    path: '/researcher/scoring/:id',
    auth: 'researcher',
    body: true,
    async handler({ db, user, params, body }) {
      const p = parse(body, {
        scores: v.arrayOf(
          v.shape({
            indicator: v.oneOf(INDICATORS),
            score: v.int({ min: 0, max: 3 }),
            note: v.str({ max: 500, optional: true, nullable: true }),
          }),
          { min: 1, max: 8 },
        ),
      });
      const ir = await db.one(
        'SELECT ir.id, it.indicators FROM item_responses ir JOIN assessment_items it ON it.id = ir.item_id WHERE ir.id = $1',
        [intParam(params.id, 'item_response_id')],
      );
      if (!ir) throw notFound('Jawaban tidak ditemukan.');
      for (const e of p.scores) {
        if (!ir.indicators.includes(e.indicator)) {
          throw new AppError('VALIDATION_ERROR', 'Indikator tidak sesuai butir.', 422, [{ field: 'indicator', issue: e.indicator }]);
        }
      }
      await db.tx(async (t) => {
        for (const e of p.scores) {
          await t.q(
            `INSERT INTO rubric_scores (item_response_id, indicator, score, rater_id, note, scored_at)
             VALUES ($1, $2, $3, $4, $5, now())
             ON CONFLICT (item_response_id, indicator, rater_id)
             DO UPDATE SET score = EXCLUDED.score, note = EXCLUDED.note, scored_at = now()`,
            [ir.id, e.indicator, e.score, user.id, e.note],
          );
        }
      });
      return { saved: p.scores.length };
    },
  },

  // ---------------------------------------------------------------- AI peneliti (ADR-016)
  {
    method: 'GET',
    path: '/researcher/ai/status',
    auth: 'researcher',
    handler: ({ settings }) => ({ enabled: settings.aiEnabled, model: settings.aiEnabled ? settings.geminiModel : null }),
  },
  {
    method: 'POST',
    path: '/researcher/ai/score-suggestion/:id',
    auth: 'researcher',
    async handler({ db, user, params, settings, fetchImpl }) {
      // Saran skor rubrik dari AI. TIDAK disimpan sebagai skor — peneliti yang memutuskan.
      const ir = await db.one(
        `SELECT ir.id, ir.response, it.prompt, it.indicators, it.answer_key FROM item_responses ir
           JOIN assessment_items it ON it.id = ir.item_id JOIN assessment_submissions s ON s.id = ir.submission_id
          WHERE ir.id = $1 AND s.status = 'submitted'`,
        [intParam(params.id, 'item_response_id')],
      );
      if (!ir) throw notFound('Jawaban terkirim tidak ditemukan.');
      if (!settings.aiEnabled) throw new AppError('AI_UNAVAILABLE', 'Fitur AI belum aktif. Isi GEMINI_API_KEY di pengaturan server.', 503);
      await checkResearcherRate(db, user.id, settings.aiCallsPerHour);
      const prompt = ai.buildScorePrompt(ir.prompt, ir.response, ir.indicators, ir.answer_key);
      const raw = await ai.callGeminiJson(ai.SCORE_SYSTEM, prompt, ai.SCORE_SCHEMA, settings, fetchImpl);
      const result = ai.cleanSuggestions(raw, ir.indicators);
      await db.q(
        "INSERT INTO ai_logs (researcher_id, kind, item_response_id, model, output) VALUES ($1, 'score_suggestion', $2, $3, $4)",
        [user.id, ir.id, settings.geminiModel, json(result)],
      );
      return { ...result, model: settings.geminiModel };
    },
  },
  {
    method: 'POST',
    path: '/researcher/ai/reflection-summary',
    auth: 'researcher',
    async handler({ db, user, query, settings, fetchImpl }) {
      // Ringkasan tema refleksi satu kelas untuk satu unit. Teks dikirim tanpa kode siswa, diacak.
      const c = await classOr404(db, query.get('class_code') || '');
      const unit = await db.one('SELECT id, slug, title FROM units WHERE slug = $1', [query.get('unit_slug') || '']);
      if (!unit) throw notFound('Unit tidak ditemukan.');
      let rows = (
        await db.q(
          `SELECT r.explanation, r.confidence FROM reflections r JOIN users u ON u.id = r.user_id
            WHERE u.class_id = $1 AND r.unit_id = $2 AND NOT r.skipped AND r.explanation IS NOT NULL AND r.explanation <> ''
            ORDER BY r.id`,
          [c.id, unit.id],
        )
      ).map((r) => [r.explanation, r.confidence]);
      if (rows.length < 3) throw new AppError('NOT_ENOUGH_DATA', 'Minimal 3 refleksi diperlukan agar ringkasan bermakna.', 400);
      rows = ai.seededShuffle(rows, rows.length).slice(0, 80);
      const lastAct = await db.one('SELECT content FROM activities WHERE unit_id = $1 ORDER BY order_index DESC, id DESC LIMIT 1', [unit.id]);
      const steps = lastAct?.content?.steps || [];
      if (!settings.aiEnabled) throw new AppError('AI_UNAVAILABLE', 'Fitur AI belum aktif. Isi GEMINI_API_KEY di pengaturan server.', 503);
      await checkResearcherRate(db, user.id, settings.aiCallsPerHour);
      const prompt = ai.buildSummaryPrompt(unit.title, steps[steps.length - 1]?.prompt || '', rows);
      const raw = await ai.callGeminiJson(ai.SUMMARY_SYSTEM, prompt, ai.SUMMARY_SCHEMA, settings, fetchImpl);
      const result = {};
      for (const k of ['understood', 'misconceptions', 'confidence_pattern', 'teaching_suggestions']) result[k] = raw?.[k] ?? null;
      result.reflection_count = rows.length;
      await db.q(
        "INSERT INTO ai_logs (researcher_id, kind, scope, model, output) VALUES ($1, 'reflection_summary', $2, $3, $4)",
        [user.id, `${c.code}/${unit.slug}`, settings.geminiModel, json(result)],
      );
      return { ...result, model: settings.geminiModel };
    },
  },
];
