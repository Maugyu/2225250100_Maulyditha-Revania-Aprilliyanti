/**
 * Diagnostik RMT (Kinard & Kozulin, 2008) dari data proses latihan — padanan backend/app/services/diagnostics.py.
 * 1. Profil fungsi kognitif (Feuerstein): kode kesalahan → fase Input · Elaborasi · Output.
 * 2. Asesmen dinamis: hasil akhir tiap langkah = mandiri · dimediasi (setelah petunjuk) · dibuka (pembahasan).
 * CATATAN: pemetaan kode → fase adalah HIPOTESIS kerja peneliti, belum divalidasi.
 */

export const PHASE_OF_CODE = {
  MISSED_INFO: 'input',
  IRRELEVANT_SELECTED: 'input',
  XY_SWAP: 'input',
  NOT_ON_LINE: 'input',
  M_C_SWAP: 'elaborasi',
  ORDER_MISMATCH: 'elaborasi',
  RECIPROCAL: 'elaborasi',
  PLAN_ORDER: 'elaborasi',
  SIGN_FLIP: 'output',
  ARITH: 'output',
  EXTRA_POINT: 'output',
};
const PHASES = ['input', 'elaborasi', 'output'];

export function studentProfile(rows) {
  const phases = { input: 0, elaborasi: 0, output: 0 };
  const codes = new Map();
  const final = new Map();
  for (const r of rows) {
    if (r.is_correct === false && PHASE_OF_CODE[r.feedback_code]) {
      phases[PHASE_OF_CODE[r.feedback_code]] += 1;
      codes.set(r.feedback_code, (codes.get(r.feedback_code) || 0) + 1);
    }
    if (r.is_correct !== null && r.is_correct !== undefined) {
      const key = `${r.attempt_id}|${r.step_key}`;
      const prev = final.get(key);
      if (!prev || new Date(r.answered_at) >= new Date(prev.answered_at)) final.set(key, r);
    }
  }
  const dynamic = { mandiri: 0, dimediasi: 0, dibuka: 0 };
  for (const r of final.values()) {
    if (r.solution_revealed) dynamic.dibuka += 1;
    else if (r.is_correct && r.hint_level_max === 0) dynamic.mandiri += 1;
    else if (r.is_correct) dynamic.dimediasi += 1;
  }
  const total = PHASES.reduce((n, p) => n + phases[p], 0);
  // Seri: fase lebih awal didahulukan (sama dengan max() Python atas urutan PHASES).
  const dominant = total ? PHASES.reduce((best, p) => (phases[p] > phases[best] ? p : best), PHASES[0]) : null;
  // Urutan stabil: frekuensi menurun, seri mengikuti kemunculan pertama (Counter.most_common).
  const top = [...codes.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([c]) => c);
  return { errors: phases, dominant_phase: dominant, top_codes: top, dynamic };
}

export async function classDiagnostics(db, classId) {
  const rows = await db.q(
    `SELECT sr.attempt_id, sr.step_key, sr.is_correct, sr.feedback_code, sr.hint_level_max,
            sr.solution_revealed, sr.answered_at, u.username
       FROM step_responses sr JOIN attempts a ON a.id = sr.attempt_id JOIN users u ON u.id = a.user_id
      WHERE u.class_id = $1 ORDER BY sr.id`,
    [classId],
  );
  const students = await db.q('SELECT username FROM users WHERE class_id = $1 ORDER BY username', [classId]);
  return students.map(({ username }) => ({
    username,
    ...studentProfile(rows.filter((r) => r.username === username)),
  }));
}
