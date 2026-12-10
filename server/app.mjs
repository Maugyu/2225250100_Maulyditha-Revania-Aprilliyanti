/**
 * API JelajahGaris untuk Netlify Functions (ADR-023) — port dari backend FastAPI dengan kontrak yang sama
 * (project-planning/technical/API_SPECIFICATION.md): prefiks /api/v1, JSON snake_case, galat seragam.
 * Menerima & mengembalikan objek Request/Response standar web, sehingga sama di Netlify, server lokal, dan tes.
 */
import { AppError, errorBody, validationError } from './lib/errors.mjs';
import { configProblems } from './lib/config.mjs';
import { decodeAccessToken } from './lib/security.mjs';
import authRoutes from './routes/auth.mjs';
import learningRoutes from './routes/learning.mjs';
import assessmentRoutes from './routes/assessments.mjs';
import researcherRoutes from './routes/researcher.mjs';
import tutorRoutes from './routes/tutor.mjs';

export const VERSION = '0.2.0';
const MAX_BODY = 64 * 1024;
const BASE_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store', // data pribadi siswa tidak boleh disimpan cache CDN
};

const ROUTES = [
  { method: 'GET', path: '/health', handler: () => ({ status: 'ok', version: VERSION }) },
  ...authRoutes,
  ...learningRoutes,
  ...assessmentRoutes,
  ...researcherRoutes,
  ...tutorRoutes,
].map((r) => ({
  ...r,
  re:
    r.path instanceof RegExp
      ? r.path
      : new RegExp(`^${r.path.replace(/:([a-z_]+)/g, (_, n) => `(?<${n}>[^/]+)`)}$`),
}));

export function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...BASE_HEADERS, ...headers },
  });
}

/** Ubah path Netlify (/.netlify/functions/api/...) atau asli (/api/v1/...) menjadi path relatif API. */
export function apiPath(pathname) {
  const p = pathname.replace(/^\/\.netlify\/functions\/api/, '/api');
  const m = /^\/api\/v1(\/.*)?$/.exec(p);
  return m ? m[1] || '/' : null;
}

async function readJson(req) {
  const text = await req.text();
  if (text.length > MAX_BODY) throw validationError([{ field: 'body', issue: 'terlalu besar' }]);
  if (!text.trim()) throw validationError([{ field: 'body', issue: 'wajib diisi' }]);
  try {
    return JSON.parse(text);
  } catch {
    throw validationError([{ field: 'body', issue: 'JSON tidak valid' }]);
  }
}

async function currentUser(db, req, settings) {
  const auth = req.headers.get('authorization') || '';
  if (!auth.toLowerCase().startsWith('bearer ')) throw new AppError('UNAUTHORIZED', 'Silakan masuk terlebih dahulu.', 401);
  const payload = decodeAccessToken(auth.slice(7).trim(), settings.jwtSecret);
  if (!payload) throw new AppError('UNAUTHORIZED', 'Sesi berakhir. Silakan masuk lagi.', 401);
  const user = await db.one(
    `SELECT u.*, c.code AS class_code, c.ai_student_enabled
       FROM users u LEFT JOIN classes c ON c.id = u.class_id WHERE u.id = $1`,
    [Number(payload.sub)],
  );
  if (!user || !user.is_active) throw new AppError('UNAUTHORIZED', 'Sesi tidak valid.', 401);
  return user;
}

const ROLE_MESSAGE = { student: 'Fitur ini khusus siswa.', researcher: 'Fitur ini khusus peneliti.' };

export function createApp({ db, settings, fetchImpl = (...a) => fetch(...a) }) {
  async function handle(req) {
    const url = new URL(req.url);
    const path = apiPath(url.pathname);
    try {
      const problems = configProblems(settings);
      if (!db && !problems.length) problems.push({ field: 'DATABASE_URL', issue: 'belum diisi' });
      if (problems.length) {
        console.error('Konfigurasi server belum lengkap:', problems.map((p) => `${p.field} ${p.issue}`).join('; '));
        throw new AppError('SERVER_NOT_CONFIGURED', 'Server belum dikonfigurasi dengan benar. Hubungi peneliti.', 503, problems);
      }
      if (path === null) throw new AppError('NOT_FOUND', 'Endpoint tidak ditemukan.', 404);
      const matches = ROUTES.filter((r) => r.re.test(path));
      if (!matches.length) throw new AppError('NOT_FOUND', 'Endpoint tidak ditemukan.', 404);
      const route = matches.find((r) => r.method === req.method);
      if (!route) throw new AppError('METHOD_NOT_ALLOWED', 'Metode tidak diizinkan.', 405);

      const ctx = {
        db,
        settings,
        fetchImpl,
        req,
        params: Object.fromEntries(Object.entries(route.re.exec(path).groups || {}).map(([k, v]) => [k, decodeURIComponent(v)])),
        query: url.searchParams,
        user: null,
        body: null,
      };
      if (route.auth) {
        ctx.user = await currentUser(db, req, settings);
        if (route.auth !== 'any' && ctx.user.role !== route.auth) throw new AppError('FORBIDDEN', ROLE_MESSAGE[route.auth], 403);
      }
      if (route.body) ctx.body = await readJson(req);

      const result = await route.handler(ctx);
      if (result instanceof Response) {
        for (const [k, v] of Object.entries(BASE_HEADERS)) result.headers.set(k, v);
        return result;
      }
      return jsonResponse(result, route.status || 200);
    } catch (e) {
      if (e instanceof AppError) return jsonResponse(errorBody(e.code, e.message, e.details), e.status);
      console.error('Galat tak terduga:', e?.name, e?.message);
      return jsonResponse(errorBody('INTERNAL_ERROR', 'Terjadi kendala di server.'), 500);
    }
  }
  return { handle };
}
