/**
 * Netlify Function: seluruh API /api/v1/* (ADR-023). Logika ada di server/app.mjs.
 * Variabel lingkungan (Netlify → Site configuration → Environment variables):
 *   DATABASE_URL (Neon), JWT_SECRET (acak ≥ 32), ENV=production, GEMINI_API_KEY (opsional).
 */
import { createApp } from '../../server/app.mjs';
import { loadSettings } from '../../server/lib/config.mjs';
import { pgDb } from '../../server/lib/db.mjs';

let appPromise = null;

// Dibuat sekali per instans fungsi agar koneksi basis data dipakai ulang antar permintaan.
async function getApp() {
  const settings = loadSettings(process.env);
  const db = settings.databaseUrl ? await pgDb(settings.databaseUrl) : null;
  return createApp({ db, settings });
}

export default async (req) => {
  appPromise ??= getApp().catch((e) => {
    appPromise = null;
    throw e;
  });
  return (await appPromise).handle(req);
};

export const config = { path: '/api/*' };
