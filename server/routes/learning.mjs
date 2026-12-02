/** Endpoint belajar siswa: modul, aktivitas, attempt, respons langkah, refleksi, progres. */
import { json } from '../lib/db.mjs';
import { AppError, notFound, validationError } from '../lib/errors.mjs';
import { intParam, parse, v } from '../lib/validate.mjs';
import { FEEDBACK_CODES } from './codes.mjs';
import {
  activeDays,
  activityStatuses,
  defaultModule,
  moduleUnits,
  reflectionCount,
  resumePoint,
  unitStatuses,
} from '../services/progress.mjs';

const MAX_RESPONSE_BYTES = 4096;
const MAX_TEXT = 500;

const attemptOut = (a) => ({
  id: a.id,
  client_id: a.client_id,
  activity_id: a.activity_id,
  status: a.status,
  last_step_key: a.last_step_key,
});

/** Waktu dari klien dipakai bila wajar (≤ 7 hari ke belakang, tidak di masa depan) — antrean offline. */
export function saneTime(t) {
  const now = Date.now();
  if (!t) return new Date(now);
  const ms = t.getTime();
  return ms >= now - 7 * 86_400_000 && ms <= now + 5 * 60_000 ? t : new Date(now);
}

async function ownAttempt(db, user, clientId) {
  const a = await db.one('SELECT * FROM attempts WHERE client_id = $1', [clientId]);
  if (!a || a.user_id !== user.id) throw notFound('Percobaan tidak ditemukan.');
  return a;
}

const clientId = () => v.str({ min: 8, max: 36 });

export default [
  {
    method: 'GET',
    path: '/modules',
    auth: 'any',
    async handler({ db }) {
      return db.q(
        `SELECT m.slug, m.title, m.grade, (SELECT count(*)::int FROM units u WHERE u.module_id = m.id) AS unit_count,
                m.content_version
           FROM modules m WHERE m.is_published ORDER BY m.id`,
      );
    },
  },
  {
    method: 'GET',
    path: '/modules/:slug',
    auth: 'any',
    async handler({ db, params }) {
      const m = await db.one('SELECT * FROM modules WHERE slug = $1 AND is_published', [params.slug]);
      if (!m) throw notFound('Modul tidak ditemukan.');
      const units = await moduleUnits(db, m.id);
      const glossary = await db.q(
        'SELECT key, term, definition, example FROM glossary_terms WHERE module_id = $1 ORDER BY id',
        [m.id],
      );
      return {
        slug: m.slug,
        title: m.title,
        description: m.description,
        content_version: m.content_version,
        units: units.map((u) => ({
          slug: u.slug,
          order_index: u.order_index,
          title: u.title,
          goal: u.goal,
          is_optional: u.is_optional,
          activities: u.activities.map((a) => ({ id: a.id, slug: a.slug, phase: a.phase, title: a.title, is_required: a.is_required })),
        })),
        glossary,
      };
    },
  },
  {
    method: 'GET',
    path: '/activities/:id',
    auth: 'any',
    async handler({ db, params, user }) {
      const a = await db.one('SELECT * FROM activities WHERE id = $1', [intParam(params.id, 'activity_id')]);
      if (!a) throw notFound('Aktivitas tidak ditemukan.');
      const unit = await db.one('SELECT * FROM units WHERE id = $1', [a.unit_id]);
      const module = await db.one('SELECT slug, content_version FROM modules WHERE id = $1', [unit.module_id]);
      const siblings = await db.q('SELECT id FROM activities WHERE unit_id = $1 ORDER BY order_index, id', [unit.id]);
      const idx = siblings.findIndex((s) => s.id === a.id);
      const current = await db.one(
        `SELECT * FROM attempts WHERE user_id = $1 AND activity_id = $2 AND status = 'in_progress'
          ORDER BY updated_at DESC, id DESC LIMIT 1`,
        [user.id, a.id],
      );
      return {
        id: a.id,
        slug: a.slug,
        phase: a.phase,
        title: a.title,
        literacy_processes: a.literacy_processes,
        indicators: a.indicators,
        content: a.content,
        content_version: module.content_version,
        unit: { slug: unit.slug, title: unit.title, order_index: unit.order_index },
        module_slug: module.slug,
        position: { index: idx + 1, total: siblings.length },
        next_activity_id: idx + 1 < siblings.length ? siblings[idx + 1].id : null,
        current_attempt: current ? attemptOut(current) : null,
      };
    },
  },
  {
    method: 'GET',
    path: '/me/progress',
    auth: 'student',
    async handler({ db, user, query }) {
      // tz = Date.getTimezoneOffset() perangkat (WIB = -420).
      const tz = query.has('tz') ? intParam(query.get('tz'), 'tz') : -420;
      if (tz < -840 || tz > 840) throw validationError([{ field: 'tz', issue: 'di luar rentang -840..840' }]);
      const m = await defaultModule(db);
      const units = await moduleUnits(db, m.id);
      const statuses = await unitStatuses(db, user.id, units);
      const required = statuses.filter((u) => !u.is_optional);
      return {
        module_slug: m.slug,
        units: statuses,
        completed_units: required.filter((u) => u.status === 'completed').length,
        total_required_units: required.length,
        activities: await activityStatuses(db, user.id, units),
        reflections: await reflectionCount(db, user.id),
        active_days: await activeDays(db, user.id, tz),
      };
    },
  },
  {
    method: 'GET',
    path: '/me/resume',
    auth: 'student',
    async handler({ db, user }) {
      const m = await defaultModule(db);
      return resumePoint(db, user.id, await moduleUnits(db, m.id));
    },
  },
  {
    method: 'POST',
    path: '/attempts',
    auth: 'student',
    body: true,
    status: 201,
    async handler({ db, user, body }) {
      const p = parse(body, {
        client_id: clientId(),
        activity_id: v.int(),
        content_version: v.str({ max: 20 }),
        started_at: v.datetime({ optional: true, nullable: true }),
      });
      const existing = await db.one('SELECT * FROM attempts WHERE client_id = $1', [p.client_id]);
      if (existing) {
        if (existing.user_id !== user.id || existing.activity_id !== p.activity_id) {
          throw new AppError('CLIENT_ID_CONFLICT', 'client_id sudah dipakai.', 409);
        }
        return attemptOut(existing);
      }
      if (!(await db.one('SELECT id FROM activities WHERE id = $1', [p.activity_id]))) throw notFound('Aktivitas tidak ditemukan.');
      const a = await db.one(
        `INSERT INTO attempts (client_id, user_id, activity_id, content_version, started_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, now())
         ON CONFLICT (client_id) DO NOTHING RETURNING *`,
        [p.client_id, user.id, p.activity_id, p.content_version, saneTime(p.started_at)],
      );
      // Dua kiriman bersamaan dengan client_id sama: yang kalah membaca baris pemenang (idempoten).
      return attemptOut(a || (await db.one('SELECT * FROM attempts WHERE client_id = $1', [p.client_id])));
    },
  },
  {
    method: 'PATCH',
    path: '/attempts/:client_id',
    auth: 'student',
    body: true,
    async handler({ db, user, body, params }) {
      const p = parse(body, {
        last_step_key: v.str({ max: 40, optional: true, nullable: true }),
        status: v.oneOf(['in_progress', 'completed'], { optional: true, nullable: true }),
        completed_at: v.datetime({ optional: true, nullable: true }),
      });
      const a = await ownAttempt(db, user, params.client_id);
      const completing = p.status === 'completed' && a.status !== 'completed';
      const updated = await db.one(
        `UPDATE attempts SET last_step_key = COALESCE($2, last_step_key),
                status = CASE WHEN $3 THEN 'completed' ELSE status END,
                completed_at = CASE WHEN $3 THEN $4 ELSE completed_at END,
                updated_at = now()
          WHERE id = $1 RETURNING *`,
        [a.id, p.last_step_key, completing, completing ? saneTime(p.completed_at) : null],
      );
      return attemptOut(updated);
    },
  },
  {
    method: 'POST',
    path: '/attempts/:client_id/responses',
    auth: 'student',
    body: true,
    status: 201,
    async handler({ db, user, body, params }) {
      const p = parse(body, {
        client_id: clientId(),
        step_key: v.str({ max: 40 }),
        step_type: v.str({ max: 30 }),
        try_number: v.int({ min: 1, max: 100 }),
        response: v.object(),
        is_correct: v.bool({ optional: true, nullable: true }),
        feedback_code: v.str({ max: 30, optional: true, nullable: true }),
        hint_level_max: v.int({ min: 0, max: 3, default: 0 }),
        solution_revealed: v.bool({ default: false }),
        answered_at: v.datetime({ optional: true, nullable: true }),
      });
      const a = await ownAttempt(db, user, params.client_id);
      const dup = await db.one('SELECT id, attempt_id FROM step_responses WHERE client_id = $1', [p.client_id]);
      if (dup) {
        if (dup.attempt_id !== a.id) throw new AppError('CLIENT_ID_CONFLICT', 'client_id sudah dipakai.', 409);
        return { id: dup.id };
      }
      const act = await db.one('SELECT content FROM activities WHERE id = $1', [a.activity_id]);
      const stepKeys = new Set((act.content.steps || []).map((s) => s.key));
      const details = [];
      if (!stepKeys.has(p.step_key)) details.push({ field: 'step_key', issue: 'tidak ada di konten aktivitas' });
      if (p.feedback_code && !FEEDBACK_CODES.has(p.feedback_code)) details.push({ field: 'feedback_code', issue: 'kode tidak dikenal' });
      if (JSON.stringify(p.response).length > MAX_RESPONSE_BYTES) details.push({ field: 'response', issue: 'terlalu besar' });
      if (details.length) throw validationError(details);

      return db.tx(async (t) => {
        const r = await t.one(
          `INSERT INTO step_responses (client_id, attempt_id, step_key, step_type, try_number, response, is_correct,
                                       feedback_code, hint_level_max, solution_revealed, answered_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
           ON CONFLICT (client_id) DO NOTHING RETURNING id`,
          [p.client_id, a.id, p.step_key, p.step_type, p.try_number, json(p.response), p.is_correct,
            p.feedback_code, p.hint_level_max, p.solution_revealed, saneTime(p.answered_at)],
        );
        await t.q('UPDATE attempts SET last_step_key = $2, updated_at = now() WHERE id = $1', [a.id, p.step_key]);
        return { id: r ? r.id : (await t.one('SELECT id FROM step_responses WHERE client_id = $1', [p.client_id])).id };
      });
    },
  },
  {
    method: 'POST',
    path: '/reflections',
    auth: 'student',
    body: true,
    status: 201,
    async handler({ db, user, body }) {
      const p = parse(body, {
        client_id: clientId(),
        unit_slug: v.str({ max: 50 }),
        prompt_key: v.str({ max: 40 }),
        explanation: v.str({ max: 500, optional: true, nullable: true }),
        transfer: v.str({ max: 300, optional: true, nullable: true }), // RMT: transendensi
        confidence: v.int({ min: 1, max: 4, optional: true, nullable: true }),
        skipped: v.bool({ default: false }),
      });
      const dup = await db.one('SELECT id, user_id FROM reflections WHERE client_id = $1', [p.client_id]);
      if (dup) {
        if (dup.user_id !== user.id) throw new AppError('CLIENT_ID_CONFLICT', 'client_id sudah dipakai.', 409);
        return { id: dup.id };
      }
      const unit = await db.one('SELECT id FROM units WHERE slug = $1', [p.unit_slug]);
      if (!unit) throw notFound('Unit tidak ditemukan.');
      if (!p.skipped && !(p.explanation || '').trim()) {
        throw new AppError('VALIDATION_ERROR', 'Penjelasan kosong.', 422, [
          { field: 'explanation', issue: 'wajib diisi bila tidak dilewati' },
        ]);
      }
      const r = await db.one(
        `INSERT INTO reflections (client_id, user_id, unit_id, prompt_key, explanation, transfer, confidence, skipped)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (client_id) DO NOTHING RETURNING id`,
        [
          p.client_id, user.id, unit.id, p.prompt_key,
          p.skipped ? null : p.explanation.trim().slice(0, MAX_TEXT),
          p.skipped || !p.transfer ? null : p.transfer.trim().slice(0, 300),
          p.skipped ? null : p.confidence,
          p.skipped,
        ],
      );
      return { id: r ? r.id : (await db.one('SELECT id FROM reflections WHERE client_id = $1', [p.client_id])).id };
    },
  },
];
