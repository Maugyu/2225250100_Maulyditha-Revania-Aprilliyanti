/**
 * Ekspor CSV peneliti (F-15). Hanya pseudonim; aman dari formula injection.
 * Format sel sengaja SAMA dengan ekspor backend Python (json.dumps, True/False, waktu "YYYY-MM-DD HH:MM:SS+00:00")
 * agar skrip analisis peneliti tetap berlaku.
 */
import { classDiagnostics } from './diagnostics.mjs';

export const DATASETS = [
  'attempts',
  'step_responses',
  'reflections',
  'assessment_responses',
  'rubric_scores',
  'ai_chats',
  'diagnostics',
];
const RISKY = ['=', '+', '-', '@', '\t', '\r'];

/** json.dumps(ensure_ascii=False) ala Python: pemisah ", " dan ": ". */
export function pyJson(value) {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return `[${value.map(pyJson).join(', ')}]`;
  if (typeof value === 'object') {
    return `{${Object.entries(value).map(([k, v]) => `${JSON.stringify(k)}: ${pyJson(v)}`).join(', ')}}`;
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return JSON.stringify(value);
}

/** str(datetime) ala Python untuk waktu UTC. */
export function pyTime(d) {
  const iso = new Date(d).toISOString(); // 2026-12-02T13:44:05.037Z
  const [date, rest] = iso.split('T');
  const [hms, frac] = rest.replace('Z', '').split('.');
  const micro = frac && Number(frac) ? `.${frac.padEnd(6, '0')}` : '';
  return `${date} ${hms}${micro}+00:00`;
}

export function safeCell(value) {
  if (value === null || value === undefined) return '';
  let s;
  if (value instanceof Date) s = pyTime(value);
  else if (typeof value === 'object') s = pyJson(value);
  else if (typeof value === 'boolean') s = value ? 'True' : 'False';
  else s = String(value);
  return RISKY.some((p) => s.startsWith(p)) ? `'${s}` : s;
}

function csvLine(cells) {
  return cells
    .map((c) => (/[",\r\n]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c))
    .join(',');
}

async function rowsFor(db, dataset, classId) {
  const users = 'SELECT id FROM users WHERE class_id = $1';
  switch (dataset) {
    case 'attempts':
      return [
        ['username', 'unit', 'activity', 'status', 'content_version', 'started_at', 'completed_at', 'last_step_key'],
        ...(
          await db.q(
            `SELECT u.username, un.slug AS unit, act.slug AS activity, a.status, a.content_version,
                    a.started_at, a.completed_at, a.last_step_key
               FROM attempts a JOIN users u ON u.id = a.user_id JOIN activities act ON act.id = a.activity_id
               JOIN units un ON un.id = act.unit_id
              WHERE a.user_id IN (${users}) ORDER BY u.username, a.started_at`,
            [classId],
          )
        ).map(Object.values),
      ];
    case 'step_responses':
      return [
        ['username', 'unit', 'activity', 'step_key', 'step_type', 'try_number', 'response', 'is_correct',
          'feedback_code', 'hint_level_max', 'solution_revealed', 'answered_at'],
        ...(
          await db.q(
            `SELECT u.username, un.slug, act.slug, r.step_key, r.step_type, r.try_number, r.response, r.is_correct,
                    r.feedback_code, r.hint_level_max, r.solution_revealed, r.answered_at
               FROM step_responses r JOIN attempts a ON a.id = r.attempt_id JOIN users u ON u.id = a.user_id
               JOIN activities act ON act.id = a.activity_id JOIN units un ON un.id = act.unit_id
              WHERE a.user_id IN (${users}) ORDER BY u.username, r.answered_at`,
            [classId],
          )
        ).map(Object.values),
      ];
    case 'reflections':
      return [
        ['username', 'unit', 'prompt_key', 'explanation', 'transfer', 'confidence', 'skipped', 'created_at'],
        ...(
          await db.q(
            `SELECT u.username, un.slug, r.prompt_key, r.explanation, r.transfer, r.confidence, r.skipped, r.created_at
               FROM reflections r JOIN users u ON u.id = r.user_id JOIN units un ON un.id = r.unit_id
              WHERE r.user_id IN (${users}) ORDER BY r.id`,
            [classId],
          )
        ).map(Object.values),
      ];
    case 'assessment_responses':
      return [
        ['item_response_id', 'username', 'assessment', 'item_key', 'status', 'response', 'auto_scores', 'updated_at'],
        ...(
          await db.q(
            `SELECT ir.id, u.username, asm.slug, it.item_key, s.status, ir.response, ir.auto_scores, ir.updated_at
               FROM item_responses ir JOIN assessment_submissions s ON s.id = ir.submission_id
               JOIN users u ON u.id = s.user_id JOIN assessment_items it ON it.id = ir.item_id
               JOIN assessments asm ON asm.id = s.assessment_id
              WHERE s.user_id IN (${users}) ORDER BY ir.id`,
            [classId],
          )
        ).map(Object.values),
      ];
    case 'rubric_scores':
      return [
        ['item_response_id', 'username', 'item_key', 'indicator', 'score', 'rater', 'note', 'scored_at'],
        ...(
          await db.q(
            `SELECT ir.id, u.username, it.item_key, rs.indicator, rs.score, rt.username AS rater, rs.note, rs.scored_at
               FROM rubric_scores rs JOIN item_responses ir ON ir.id = rs.item_response_id
               JOIN assessment_submissions s ON s.id = ir.submission_id JOIN users u ON u.id = s.user_id
               JOIN assessment_items it ON it.id = ir.item_id JOIN users rt ON rt.id = rs.rater_id
              WHERE s.user_id IN (${users}) ORDER BY rs.id`,
            [classId],
          )
        ).map(Object.values),
      ];
    case 'ai_chats':
      return [
        ['username', 'unit', 'activity', 'step_key', 'question', 'reply', 'status', 'model', 'created_at'],
        ...(
          await db.q(
            `SELECT u.username, COALESCE(un.slug, '') AS unit, COALESCE(act.slug, '(obrolan umum)') AS activity,
                    COALESCE(c.step_key, '') AS step_key, c.question, c.reply, c.status, c.model, c.created_at
               FROM ai_chats c JOIN users u ON u.id = c.user_id
               LEFT JOIN activities act ON act.id = c.activity_id LEFT JOIN units un ON un.id = act.unit_id
              WHERE c.user_id IN (${users}) ORDER BY u.username, c.created_at`,
            [classId],
          )
        ).map(Object.values),
      ];
    case 'diagnostics':
      return [
        ['username', 'err_input', 'err_elaborasi', 'err_output', 'dominant_phase', 'top_codes', 'mandiri',
          'dimediasi', 'dibuka_pembahasan'],
        ...(await classDiagnostics(db, classId)).map((s) => [
          s.username, s.errors.input, s.errors.elaborasi, s.errors.output, s.dominant_phase,
          s.top_codes.join(' '), s.dynamic.mandiri, s.dynamic.dimediasi, s.dynamic.dibuka,
        ]),
      ];
    default:
      return null;
  }
}

export async function buildCsv(db, dataset, classId) {
  const rows = await rowsFor(db, dataset, classId);
  const lines = rows.map((row, i) => csvLine(i === 0 ? row : row.map(safeCell)));
  return `﻿${lines.join('\r\n')}\r\n`; // BOM agar Excel membaca UTF-8
}
