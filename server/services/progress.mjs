/** Struktur modul, status unit/aktivitas, hari aktif, dan titik lanjut belajar (F-02, F-13). */
import { AppError } from '../lib/errors.mjs';

export async function defaultModule(db) {
  const m = await db.one('SELECT * FROM modules WHERE is_published ORDER BY id LIMIT 1');
  if (!m) throw new AppError('NOT_FOUND', 'Belum ada modul.', 404);
  return m;
}

/** Unit (urut order_index) beserta aktivitasnya (urut order_index). */
export async function moduleUnits(db, moduleId) {
  const units = await db.q('SELECT * FROM units WHERE module_id = $1 ORDER BY order_index, id', [moduleId]);
  const acts = await db.q(
    `SELECT a.id, a.unit_id, a.slug, a.phase, a.title, a.is_required, a.order_index
       FROM activities a JOIN units u ON u.id = a.unit_id
      WHERE u.module_id = $1 ORDER BY a.order_index, a.id`,
    [moduleId],
  );
  for (const u of units) u.activities = acts.filter((a) => a.unit_id === u.id);
  return units;
}

async function attemptSets(db, userId) {
  const rows = await db.q('SELECT activity_id, status FROM attempts WHERE user_id = $1', [userId]);
  return {
    done: new Set(rows.filter((r) => r.status === 'completed').map((r) => r.activity_id)),
    touched: new Set(rows.map((r) => r.activity_id)),
  };
}

export async function unitStatuses(db, userId, units) {
  const { done, touched } = await attemptSets(db, userId);
  return units.map((unit) => {
    const required = unit.activities.filter((a) => a.is_required).map((a) => a.id);
    let status = 'not_started';
    if (required.length && required.every((id) => done.has(id))) status = 'completed';
    else if (unit.activities.some((a) => touched.has(a.id))) status = 'in_progress';
    return {
      slug: unit.slug,
      status,
      is_optional: unit.is_optional,
      activities_done: unit.activities.filter((a) => done.has(a.id)).length,
      activities_total: unit.activities.length,
    };
  });
}

export async function activityStatuses(db, userId, units) {
  const { done, touched } = await attemptSets(db, userId);
  const out = {};
  for (const unit of units) {
    for (const a of unit.activities) {
      out[a.slug] = done.has(a.id) ? 'completed' : touched.has(a.id) ? 'in_progress' : 'not_started';
    }
  }
  return out;
}

/** Tanggal (zona waktu perangkat) saat siswa menjawab langkah atau menulis refleksi. tz = getTimezoneOffset(). */
export async function activeDays(db, userId, tzOffsetMinutes, days = 14) {
  const since = new Date(Date.now() - days * 86_400_000);
  const rows = await db.q(
    `SELECT sr.answered_at AS t FROM step_responses sr JOIN attempts a ON a.id = sr.attempt_id
      WHERE a.user_id = $1 AND sr.answered_at >= $2
     UNION ALL
     SELECT created_at AS t FROM reflections WHERE user_id = $1 AND created_at >= $2`,
    [userId, since],
  );
  const out = new Set(rows.map((r) => new Date(new Date(r.t).getTime() - tzOffsetMinutes * 60_000).toISOString().slice(0, 10)));
  return [...out].sort();
}

export async function reflectionCount(db, userId) {
  const r = await db.one('SELECT count(*)::int AS n FROM reflections WHERE user_id = $1 AND NOT skipped', [userId]);
  return r.n;
}

export async function resumePoint(db, userId, units) {
  const latest = await db.one(
    `SELECT a.last_step_key, act.id AS activity_id, act.title AS activity_title, u.title AS unit_title
       FROM attempts a JOIN activities act ON act.id = a.activity_id JOIN units u ON u.id = act.unit_id
      WHERE a.user_id = $1 AND a.status = 'in_progress' ORDER BY a.updated_at DESC, a.id DESC LIMIT 1`,
    [userId],
  );
  if (latest) {
    return {
      activity_id: latest.activity_id,
      step_key: latest.last_step_key,
      unit_title: latest.unit_title,
      activity_title: latest.activity_title,
      is_new: false,
    };
  }
  const { done } = await attemptSets(db, userId);
  for (const unit of units) {
    if (unit.is_optional) continue;
    for (const act of unit.activities) {
      if (!done.has(act.id)) {
        return { activity_id: act.id, step_key: null, unit_title: unit.title, activity_title: act.title, is_new: done.size === 0 };
      }
    }
  }
  return { activity_id: null, step_key: null, unit_title: null, activity_title: null, is_new: false };
}
