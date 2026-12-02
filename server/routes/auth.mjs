/** Masuk dengan kode + PIN, dan profil pengguna (F-01). */
import { AppError } from '../lib/errors.mjs';
import { createAccessToken, verifyPin } from '../lib/security.mjs';
import { parse, v } from '../lib/validate.mjs';

const MAX_FAILURES = 5;
const WINDOW_MINUTES = 15;

export const userOut = (u) => ({ username: u.username, role: u.role, class_code: u.class_code ?? null });

/** Pembatas percobaan login di basis data: tetap berlaku walau fungsi serverless berjalan di banyak instans. */
async function isBlocked(db, username) {
  const r = await db.one(
    `SELECT count(*)::int AS n FROM login_failures
      WHERE username = $1 AND failed_at > now() - make_interval(mins => $2)`,
    [username, WINDOW_MINUTES],
  );
  return r.n >= MAX_FAILURES;
}

async function recordFailure(db, username) {
  await db.q('INSERT INTO login_failures (username) VALUES ($1)', [username]);
  await db.q("DELETE FROM login_failures WHERE failed_at < now() - interval '1 day'");
}

export default [
  {
    method: 'POST',
    path: '/auth/login',
    body: true,
    async handler({ db, body, settings }) {
      const p = parse(body, {
        username: v.str({ min: 3, max: 30, pattern: /^[A-Za-z0-9-]+$/ }),
        pin: v.str({ min: 6, max: 64 }),
      });
      const username = p.username.toUpperCase();
      if (await isBlocked(db, username)) {
        throw new AppError('TOO_MANY_ATTEMPTS', 'Terlalu banyak percobaan. Coba lagi 15 menit lagi.', 429);
      }
      const user = await db.one(
        'SELECT u.*, c.code AS class_code FROM users u LEFT JOIN classes c ON c.id = u.class_id WHERE u.username = $1',
        [username],
      );
      if (!user || !user.is_active || !(await verifyPin(p.pin, user.pin_hash))) {
        await recordFailure(db, username);
        throw new AppError('INVALID_CREDENTIALS', 'Kode atau PIN belum tepat.', 401);
      }
      await db.q('DELETE FROM login_failures WHERE username = $1', [username]);
      await db.q('UPDATE users SET last_login_at = now() WHERE id = $1', [user.id]);
      const { token, expiresIn } = createAccessToken(user.id, user.role, settings.jwtSecret, settings.jwtExpireMinutes);
      return { access_token: token, token_type: 'bearer', expires_in: expiresIn, user: userOut(user) };
    },
  },
  { method: 'GET', path: '/auth/me', auth: 'any', handler: ({ user }) => userOut(user) },
];
