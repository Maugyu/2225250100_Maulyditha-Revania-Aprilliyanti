/**
 * Skor otomatis awal asesmen (ASSESSMENT_RUBRIC §5.1). Peneliti tetap dapat mengoreksi.
 * Memakai parser pecahan yang sama dengan pemeriksa latihan di frontend (satu sumber kebenaran).
 */
import { parseNumber } from '../../frontend/src/lib/math/fraction.js';

export { parseNumber };

const same = (a, b) => Boolean(a && b && a.equals(b));

export function scoreIdentify(selected, relevant) {
  const sel = new Set(selected || []);
  const rel = new Set(relevant || []);
  if (!rel.size) return 0;
  const hit = [...rel].filter((r) => sel.has(r)).length / rel.size;
  const extra = [...sel].filter((s) => !rel.has(s)).length;
  if (hit === 1 && extra === 0) return 3;
  if (hit === 1 && extra === 1) return 2;
  if (hit >= 0.5) return 1;
  return 0;
}

export function scoreModel(resp, key, variablesOk = null) {
  const good = Number(same(parseNumber(resp?.m), parseNumber(key.m))) + Number(same(parseNumber(resp?.c), parseNumber(key.c)));
  if (good === 2) return variablesOk === true || variablesOk === null ? 3 : 2;
  return good === 1 ? 1 : 0;
}

export function scoreNumeric(raw, key) {
  const v = parseNumber(raw);
  const k = parseNumber(key);
  if (!v || !k) return 0;
  if (v.equals(k)) return 3;
  if (!k.isZero() && v.equals(k.negate())) return 2; // R-09: hanya tanda yang keliru
  return 0;
}

/** answerKey: {step_key: {type, indicator, ...}} → {indicator: skor}. */
export function autoScoreItem(response, answerKey) {
  const scores = {};
  const resp = response || {};
  let variablesOk = null;
  for (const [stepKey, spec] of Object.entries(answerKey)) {
    if (spec.type === 'define_variables') {
      const r = resp[stepKey] || {};
      variablesOk = r.x === spec.x && r.y === spec.y;
    }
  }
  for (const [stepKey, spec] of Object.entries(answerKey)) {
    const r = resp[stepKey];
    let s;
    if (spec.type === 'identify_info') s = scoreIdentify(r?.selected || [], spec.relevant);
    else if (spec.type === 'linear_model') s = scoreModel(r || {}, spec, variablesOk);
    else if (spec.type === 'numeric') s = scoreNumeric(r?.value, spec.value);
    else continue;
    const ind = spec.indicator;
    if (ind) scores[ind] = ind in scores ? Math.min(scores[ind], s) : s;
  }
  return scores;
}
