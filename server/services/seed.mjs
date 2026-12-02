/**
 * Memuat konten JSON (backend/content/pgl) ke basis data secara idempoten — padanan backend/app/services/seed.py
 * dan validator backend/app/schemas/content.py (PP-01, PP-04, PP-05, PP-08).
 */
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { json } from '../lib/db.mjs';

export class ContentError extends Error {}

const STEP_TYPES = new Set(['info', 'choice', 'numeric', 'worked_example', 'explore', 'plot_points', 'read_point',
  'identify_info', 'known_asked', 'define_variables', 'linear_model', 'check_back', 'interpret', 'evaluate',
  'explain', 'reflection', 'plan']);
const PROCESSES = new Set(['formulate', 'employ', 'interpret', 'evaluate', 'reasoning']);
const PHASES = new Set(['hook', 'explore', 'example', 'guided', 'practice', 'context_problem', 'reflect']);
const INDICATORS = new Set(['F1', 'F2', 'F3', 'E1', 'E2', 'E3', 'I1', 'I2']);
const MAX_SITUATION_WORDS = 80;
const TERM_RE = /\[\[([a-z0-9_]+)(?:\|[^\]]+)?\]\]/g;
const SPAN_RE = /\{\{[a-z0-9]+\|([^}]+)\}\}/g;

export function wordCount(text) {
  const p = String(text).replace(SPAN_RE, '$1').replace(TERM_RE, 'x');
  return p.split(/\s+/).filter(Boolean).length;
}

function* walkStrings(obj) {
  if (typeof obj === 'string') yield obj;
  else if (Array.isArray(obj)) for (const v of obj) yield* walkStrings(v);
  else if (obj && typeof obj === 'object') for (const v of Object.values(obj)) yield* walkStrings(v);
}

const termsIn = (s) => [...s.matchAll(TERM_RE)].map((m) => m[1]);

function checkKeys(obj, allowed, where, problems) {
  for (const k of Object.keys(obj)) if (!allowed.includes(k)) problems.push(`${where}: field tidak dikenal '${k}'`);
}

/** Validasi struktur satu unit + aturan pedagogis yang dapat dicek otomatis. */
export function validateUnit(unit, glossaryKeys) {
  const problems = [];
  const u = unit.slug || '?';
  checkKeys(unit, ['slug', 'order_index', 'title', 'goal', 'is_optional', 'activities'], u, problems);
  for (const f of ['slug', 'title', 'goal']) if (typeof unit[f] !== 'string') problems.push(`${u}: '${f}' wajib teks`);
  if (!Number.isInteger(unit.order_index)) problems.push(`${u}: 'order_index' wajib bilangan bulat`);
  if (!Array.isArray(unit.activities) || !unit.activities.length) problems.push(`${u}: minimal 1 aktivitas`);
  for (const act of unit.activities || []) {
    const a = `${u}/${act.slug || '?'}`;
    checkKeys(act, ['slug', 'phase', 'title', 'literacy_processes', 'indicators', 'context_category', 'is_required', 'content'], a, problems);
    if (!PHASES.has(act.phase)) problems.push(`${a}: fase tidak dikenal: ${act.phase}`);
    if (!act.literacy_processes?.length) problems.push(`${a}: literacy_processes wajib (PP-01)`);
    if (!act.indicators?.length) problems.push(`${a}: indicators wajib (PP-01)`);
    for (const p of act.literacy_processes || []) if (!PROCESSES.has(p)) problems.push(`${a}: proses literasi tidak dikenal: ${p}`);
    for (const i of act.indicators || []) if (!INDICATORS.has(i)) problems.push(`${a}: indikator tidak dikenal: ${i}`);
    const content = act.content || {};
    checkKeys(content, ['schema_version', 'situation', 'steps'], a, problems);
    const steps = Array.isArray(content.steps) ? content.steps : [];
    if (!steps.length) problems.push(`${a}: minimal 1 langkah`);
    const keys = steps.map((s) => s.key);
    if (new Set(keys).size !== keys.length) problems.push(`${a}: kunci langkah harus unik`);
    if (content.situation) {
      for (const t of termsIn(content.situation)) if (!glossaryKeys.has(t)) problems.push(`${a}: istilah '${t}' tanpa glosarium (PP-05)`);
      if (wordCount(content.situation) > MAX_SITUATION_WORDS) problems.push(`${a}: situasi > ${MAX_SITUATION_WORDS} kata (PP-08)`);
    }
    for (const step of steps) {
      const w = `${a}/${step.key}`;
      if (!/^[a-z0-9-]{1,40}$/.test(step.key || '')) problems.push(`${w}: kunci langkah tidak valid`);
      if (!STEP_TYPES.has(step.type)) problems.push(`${w}: jenis langkah tidak dikenal: ${step.type}`);
      if ((step.hints || []).length > 3) problems.push(`${w}: petunjuk maksimal 3 level (PP-04)`);
      for (const s of walkStrings(step)) for (const t of termsIn(s)) if (!glossaryKeys.has(t)) problems.push(`${w}: istilah '${t}' tanpa glosarium (PP-05)`);
      if (typeof step.situation === 'string' && wordCount(step.situation) > MAX_SITUATION_WORDS) {
        problems.push(`${w}: situasi > ${MAX_SITUATION_WORDS} kata (PP-08)`);
      }
    }
  }
  return problems;
}

/** Bentuk konten tersimpan sama dengan model_dump() Pydantic: nilai bawaan diisi eksplisit. */
function normalizeContent(content) {
  return {
    schema_version: content.schema_version ?? 1,
    situation: content.situation ?? null,
    steps: content.steps.map((s) => ({ key: s.key, type: s.type, hints: s.hints ?? [], ...s })),
  };
}

async function load(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (e) {
    throw new ContentError(`${path.basename(file)}: JSON tidak valid (${e.message})`);
  }
}

async function jsonFiles(dir) {
  try {
    return (await readdir(dir)).filter((f) => f.endsWith('.json')).sort().map((f) => path.join(dir, f));
  } catch {
    return [];
  }
}

export async function seedModule(db, folder) {
  const mod = await load(path.join(folder, 'module.json'));
  const glossary = await load(path.join(folder, 'glossary.json'));
  const units = await Promise.all((await jsonFiles(path.join(folder, 'units'))).map(load));
  const assessments = await Promise.all((await jsonFiles(path.join(folder, 'assessments'))).map(load));

  for (const f of ['slug', 'title', 'grade', 'pisa_content_category', 'content_version']) {
    if (mod[f] === undefined) throw new ContentError(`module.json tanpa field '${f}'`);
  }
  const keys = new Set(glossary.map((g) => g.key));
  const problems = units.flatMap((u) => validateUnit(u, keys));
  for (const g of glossary) if ((g.definition || '').length > 300) problems.push(`glosarium ${g.key}: definisi > 300 karakter`);
  if (problems.length) throw new ContentError(`Konten melanggar prinsip pedagogis:\n- ${problems.join('\n- ')}`);

  return db.tx(async (t) => {
    const m = await t.one(
      `INSERT INTO modules (slug, title, grade, pisa_content_category, description, content_version, is_published)
       VALUES ($1, $2, $3, $4, $5, $6, true)
       ON CONFLICT (slug) DO UPDATE SET title = EXCLUDED.title, grade = EXCLUDED.grade,
         pisa_content_category = EXCLUDED.pisa_content_category, description = EXCLUDED.description,
         content_version = EXCLUDED.content_version, is_published = true
       RETURNING id, slug, content_version`,
      [mod.slug, mod.title, mod.grade, mod.pisa_content_category, mod.description ?? null, mod.content_version],
    );

    for (const g of glossary) {
      await t.q(
        `INSERT INTO glossary_terms (module_id, key, term, definition, example) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (module_id, key) DO UPDATE SET term = EXCLUDED.term, definition = EXCLUDED.definition,
           example = EXCLUDED.example`,
        [m.id, g.key, g.term, g.definition, g.example ?? null],
      );
    }
    await t.q('DELETE FROM glossary_terms WHERE module_id = $1 AND NOT (key = ANY($2::text[]))', [m.id, [...keys]]);

    for (const u of units) {
      const unit = await t.one(
        `INSERT INTO units (module_id, slug, order_index, title, goal, is_optional) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (module_id, slug) DO UPDATE SET order_index = EXCLUDED.order_index, title = EXCLUDED.title,
           goal = EXCLUDED.goal, is_optional = EXCLUDED.is_optional
         RETURNING id`,
        [m.id, u.slug, u.order_index, u.title, u.goal, Boolean(u.is_optional)],
      );
      for (const [idx, a] of u.activities.entries()) {
        await t.q(
          `INSERT INTO activities (unit_id, slug, order_index, phase, title, literacy_processes, indicators,
                                   context_category, content, is_required)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
           ON CONFLICT (unit_id, slug) DO UPDATE SET order_index = EXCLUDED.order_index, phase = EXCLUDED.phase,
             title = EXCLUDED.title, literacy_processes = EXCLUDED.literacy_processes,
             indicators = EXCLUDED.indicators, context_category = EXCLUDED.context_category,
             content = EXCLUDED.content, is_required = EXCLUDED.is_required`,
          [unit.id, a.slug, idx, a.phase, a.title, json(a.literacy_processes), json(a.indicators),
            a.context_category ?? null, json(normalizeContent(a.content)), a.is_required ?? true],
        );
      }
    }

    for (const data of assessments) {
      for (const k of ['slug', 'kind', 'title', 'instructions', 'items']) {
        if (data[k] === undefined) throw new ContentError(`asesmen tanpa field '${k}'`);
      }
      const asm = await t.one(
        `INSERT INTO assessments (module_id, slug, kind, title, instructions) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (slug) DO UPDATE SET module_id = EXCLUDED.module_id, kind = EXCLUDED.kind,
           title = EXCLUDED.title, instructions = EXCLUDED.instructions
         RETURNING id`,
        [m.id, data.slug, data.kind, data.title, data.instructions],
      );
      for (const [idx, item] of data.items.entries()) {
        await t.q(
          `INSERT INTO assessment_items (assessment_id, order_index, item_key, prompt, answer_key, indicators)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (assessment_id, item_key) DO UPDATE SET order_index = EXCLUDED.order_index,
             prompt = EXCLUDED.prompt, answer_key = EXCLUDED.answer_key, indicators = EXCLUDED.indicators`,
          [asm.id, idx, item.item_key, json(item.prompt), json(item.answer_key ?? null), json(item.indicators)],
        );
      }
    }
    return { slug: m.slug, content_version: m.content_version, units: units.length };
  });
}
