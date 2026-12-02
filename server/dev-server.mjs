/**
 * Server lokal untuk mencoba versi Netlify di laptop: API (server/app.mjs) + tampilan (frontend/dist).
 * Basis data: DATABASE_URL bila diisi, selain itu PostgreSQL lokal (.data/pglite) + akun demo PIN 123456.
 * Jalankan: npm run dev   → http://localhost:8888
 */
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.mjs';
import { loadSettings } from './lib/config.mjs';
import { applySchema } from './lib/db.mjs';
import { CONTENT_DIR, openDb, runCli } from './cli.mjs';
import { seedModule } from './services/seed.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'frontend', 'dist');
const PORT = Number(process.env.PORT || 8888);
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.woff2': 'font/woff2', '.json': 'application/json' };

const { db, local } = await openDb();
await applySchema(db);
await seedModule(db, CONTENT_DIR);
if (local) {
  await db.close();
  console.log((await runCli(['demo'])).out);
}
const { db: liveDb } = await openDb();
const app = createApp({ db: liveDb, settings: loadSettings({ ...process.env, ENV: process.env.ENV || 'development' }) });

async function staticFile(urlPath) {
  const file = path.resolve(DIST, `.${decodeURIComponent(urlPath)}`);
  if (!file.startsWith(DIST)) return null; // cegah path traversal
  try {
    if ((await stat(file)).isFile()) return file;
  } catch {
    /* tidak ada */
  }
  return null;
}

createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (url.pathname.startsWith('/api/')) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks);
    const response = await app.handle(new Request(url, { method: req.method, headers: req.headers, body }));
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
    return;
  }
  const file = (await staticFile(url.pathname)) || path.join(DIST, 'index.html');
  try {
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
    res.end(await readFile(file));
  } catch {
    res.writeHead(404).end('Build frontend dulu: cd frontend && npm run build');
  }
}).listen(PORT, '127.0.0.1', () => console.log(`JelajahGaris (versi Netlify) di http://localhost:${PORT}`));
