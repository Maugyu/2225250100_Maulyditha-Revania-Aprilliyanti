/** Asesmen literasi pretes/postes (F-14). Kunci jawaban TIDAK PERNAH dikirim ke siswa (PP-09). */
import { json } from '../lib/db.mjs';
import { AppError, notFound } from '../lib/errors.mjs';
import { intParam, parse, v } from '../lib/validate.mjs';
import { autoScoreItem } from '../services/scoring.mjs';

async function isOpen(db, user, assessmentId) {
  const ca = await db.one('SELECT is_open FROM class_assessments WHERE class_id = $1 AND assessment_id = $2', [
    user.class_id,
    assessmentId,
  ]);
  return Boolean(ca?.is_open);
}

async function submissionOut(db, sub) {
  const a = await db.one('SELECT id, slug, kind, title, instructions FROM assessments WHERE id = $1', [sub.assessment_id]);
  // Hanya kolom publik — answer_key sengaja tidak dipilih.
  const items = await db.q(
    'SELECT id, item_key, prompt FROM assessment_items WHERE assessment_id = $1 ORDER BY order_index, id',
    [a.id],
  );
  const responses = await db.q('SELECT item_id, response FROM item_responses WHERE submission_id = $1', [sub.id]);
  return {
    id: sub.id,
    status: sub.status,
    assessment: a,
    items,
    responses: Object.fromEntries(responses.map((r) => [String(r.item_id), r.response])),
    submitted_at: sub.submitted_at,
  };
}

async function ownSubmission(db, user, id) {
  const sub = await db.one('SELECT * FROM assessment_submissions WHERE id = $1', [intParam(id, 'submission_id')]);
  if (!sub || sub.user_id !== user.id) throw notFound('Asesmen tidak ditemukan.');
  return sub;
}

export default [
  {
    method: 'GET',
    path: '/me/assessments',
    auth: 'student',
    async handler({ db, user }) {
      const rows = await db.q(
        `SELECT a.id, a.slug, a.kind, a.title,
                (SELECT count(*)::int FROM assessment_items i WHERE i.assessment_id = a.id) AS item_count,
                COALESCE(ca.is_open, false) AS is_open, s.id AS submission_id, s.status AS submission_status
           FROM assessments a
           LEFT JOIN class_assessments ca ON ca.assessment_id = a.id AND ca.class_id = $2
           LEFT JOIN assessment_submissions s ON s.assessment_id = a.id AND s.user_id = $1
          ORDER BY a.kind DESC, a.id`,
        [user.id, user.class_id],
      );
      return rows;
    },
  },
  {
    method: 'POST',
    path: '/assessments/:id/submissions',
    auth: 'student',
    status: 201,
    async handler({ db, user, params }) {
      const a = await db.one('SELECT id FROM assessments WHERE id = $1', [intParam(params.id, 'assessment_id')]);
      if (!a) throw notFound('Asesmen tidak ditemukan.');
      const existing = await db.one('SELECT * FROM assessment_submissions WHERE user_id = $1 AND assessment_id = $2', [user.id, a.id]);
      if (existing) return submissionOut(db, existing);
      if (!(await isOpen(db, user, a.id))) throw new AppError('ASSESSMENT_CLOSED', 'Asesmen belum dibuka.', 403);
      const sub =
        (await db.one(
          `INSERT INTO assessment_submissions (user_id, assessment_id) VALUES ($1, $2)
           ON CONFLICT (user_id, assessment_id) DO NOTHING RETURNING *`,
          [user.id, a.id],
        )) || (await db.one('SELECT * FROM assessment_submissions WHERE user_id = $1 AND assessment_id = $2', [user.id, a.id]));
      return submissionOut(db, sub);
    },
  },
  {
    method: 'GET',
    path: '/submissions/:id',
    auth: 'student',
    async handler({ db, user, params }) {
      return submissionOut(db, await ownSubmission(db, user, params.id));
    },
  },
  {
    method: 'PUT',
    path: '/submissions/:id/responses/:item_id',
    auth: 'student',
    body: true,
    async handler({ db, user, params, body }) {
      const p = parse(body, { response: v.object() });
      const sub = await ownSubmission(db, user, params.id);
      if (sub.status === 'submitted') throw new AppError('ASSESSMENT_ALREADY_SUBMITTED', 'Jawaban sudah dikirim.', 400);
      if (!(await isOpen(db, user, sub.assessment_id))) throw new AppError('ASSESSMENT_CLOSED', 'Asesmen sudah ditutup.', 403);
      const item = await db.one('SELECT id, assessment_id FROM assessment_items WHERE id = $1', [intParam(params.item_id, 'item_id')]);
      if (!item || item.assessment_id !== sub.assessment_id) throw notFound('Butir tidak ditemukan.');
      const r = await db.one(
        `INSERT INTO item_responses (submission_id, item_id, response, updated_at) VALUES ($1, $2, $3, now())
         ON CONFLICT (submission_id, item_id) DO UPDATE SET response = EXCLUDED.response, updated_at = now()
         RETURNING updated_at`,
        [sub.id, item.id, json(p.response)],
      );
      return { saved_at: r.updated_at };
    },
  },
  {
    method: 'POST',
    path: '/submissions/:id/submit',
    auth: 'student',
    async handler({ db, user, params }) {
      const sub = await ownSubmission(db, user, params.id);
      if (sub.status === 'submitted') throw new AppError('ASSESSMENT_ALREADY_SUBMITTED', 'Jawaban sudah dikirim.', 400);
      return db.tx(async (t) => {
        const rows = await t.q(
          `SELECT ir.id, ir.response, it.answer_key FROM item_responses ir JOIN assessment_items it ON it.id = ir.item_id
            WHERE ir.submission_id = $1`,
          [sub.id],
        );
        for (const r of rows) {
          if (r.answer_key) await t.q('UPDATE item_responses SET auto_scores = $2 WHERE id = $1', [r.id, json(autoScoreItem(r.response, r.answer_key))]);
        }
        const done = await t.one(
          "UPDATE assessment_submissions SET status = 'submitted', submitted_at = now() WHERE id = $1 RETURNING status, submitted_at",
          [sub.id],
        );
        return done;
      });
    },
  },
];
