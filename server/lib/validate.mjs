/**
 * Validasi body permintaan — padanan skema Pydantic (`extra="forbid"`) di backend/app/schemas/api.py.
 * Setiap aturan mengembalikan nilai bersih atau melempar {issue}. Galat dikumpulkan menjadi 422 VALIDATION_ERROR.
 */
import { validationError } from './errors.mjs';

class Issue extends Error {}
const fail = (issue) => {
  throw new Issue(issue);
};

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Pembungkus aturan agar bisa ditandai opsional/nullable dengan nilai bawaan. */
function rule(check, opts = {}) {
  return { check, optional: Boolean(opts.optional), nullable: Boolean(opts.nullable), default: opts.default };
}

export const v = {
  str({ min = 0, max = Infinity, pattern, ...o } = {}) {
    return rule((x) => {
      if (typeof x !== 'string') fail('harus berupa teks');
      if (x.length < min) fail(`minimal ${min} karakter`);
      if (x.length > max) fail(`maksimal ${max} karakter`);
      if (pattern && !pattern.test(x)) fail('format tidak sesuai');
      return x;
    }, o);
  },
  int({ min = -Infinity, max = Infinity, ...o } = {}) {
    return rule((x) => {
      if (typeof x !== 'number' || !Number.isInteger(x)) fail('harus bilangan bulat');
      if (x < min) fail(`minimal ${min}`);
      if (x > max) fail(`maksimal ${max}`);
      return x;
    }, o);
  },
  bool(o = {}) {
    return rule((x) => {
      if (typeof x !== 'boolean') fail('harus true/false');
      return x;
    }, o);
  },
  oneOf(values, o = {}) {
    return rule((x) => {
      if (!values.includes(x)) fail(`harus salah satu dari: ${values.join(', ')}`);
      return x;
    }, o);
  },
  /** Objek bebas (mis. jawaban siswa). */
  object(o = {}) {
    return rule((x) => {
      if (!isPlainObject(x)) fail('harus berupa objek');
      return x;
    }, o);
  },
  datetime(o = {}) {
    return rule((x) => {
      if (typeof x !== 'string' || Number.isNaN(Date.parse(x))) fail('waktu tidak valid');
      return new Date(x);
    }, o);
  },
  arrayOf(item, { min = 0, max = Infinity, ...o } = {}) {
    return rule((x, path, details) => {
      if (!Array.isArray(x)) fail('harus berupa daftar');
      if (x.length < min) fail(`minimal ${min} butir`);
      if (x.length > max) fail(`maksimal ${max} butir`);
      return x.map((el, i) => (item.shape ? parseShape(el, item.shape, `${path}.${i}`, details) : apply(item, el, `${path}.${i}`, details)));
    }, o);
  },
  shape(shape, o = {}) {
    return { ...rule(null, o), shape };
  },
};

function apply(r, value, path, details) {
  try {
    return r.check(value, path, details);
  } catch (e) {
    if (e instanceof Issue) {
      details.push({ field: path, issue: e.message });
      return undefined;
    }
    throw e;
  }
}

function parseShape(obj, shape, prefix, details) {
  if (!isPlainObject(obj)) {
    details.push({ field: prefix || 'body', issue: 'harus berupa objek JSON' });
    return {};
  }
  const out = {};
  for (const key of Object.keys(obj)) {
    if (!(key in shape)) details.push({ field: prefix ? `${prefix}.${key}` : key, issue: 'field tidak dikenal' });
  }
  for (const [key, r] of Object.entries(shape)) {
    const path = prefix ? `${prefix}.${key}` : key;
    const value = obj[key];
    if (value === undefined) {
      if (r.optional || r.default !== undefined) out[key] = r.default ?? null;
      else details.push({ field: path, issue: 'wajib diisi' });
      continue;
    }
    if (value === null) {
      if (r.nullable) out[key] = null;
      else details.push({ field: path, issue: 'tidak boleh kosong' });
      continue;
    }
    out[key] = r.shape ? parseShape(value, r.shape, path, details) : apply(r, value, path, details);
  }
  return out;
}

/** Validasi body terhadap bentuk; melempar 422 dengan daftar detail bila tidak valid. */
export function parse(body, shape) {
  const details = [];
  const out = parseShape(body, shape, '', details);
  if (details.length) throw validationError(details);
  return out;
}

/** Parameter path/query bilangan bulat (padanan konversi tipe FastAPI → 422 bila gagal). */
export function intParam(value, field) {
  if (!/^-?\d+$/.test(String(value))) throw validationError([{ field, issue: 'harus bilangan bulat' }]);
  return Number(value);
}
