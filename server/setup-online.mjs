/**
 * Pemandu penyiapan online (dipanggil siapkan-online.bat): Neon + akun + variabel Netlify dalam satu alur.
 * Rahasia tidak ditulis ke berkas maupun layar: variabel Netlify hanya disalin ke papan klip.
 */
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { openDb, runCli } from './cli.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Bersihkan hasil salin dari Neon (kadang berbentuk `psql '...'`) dan tolak yang jelas keliru. */
export function cleanNeonUrl(raw) {
  const url = /postgres(?:ql)?:\/\/[^\s'"]+/.exec(String(raw || ''))?.[0];
  if (!url) return { error: 'Itu bukan alamat Neon. Harus diawali postgresql://' };
  if (url.includes('***')) return { error: 'Kata sandinya masih bintang-bintang. Di Neon klik "Show password" dulu, lalu Copy lagi.' };
  try {
    if (!new URL(url).password) return { error: 'Alamatnya belum memuat kata sandi. Salin lagi dari tombol Connect di Neon.' };
  } catch {
    return { error: 'Alamatnya tidak lengkap. Salin lagi dengan tombol Copy di Neon.' };
  }
  return { url };
}

export function readGeminiKey(envText) {
  const m = /^[ \t]*GEMINI_API_KEY[ \t]*=[ \t]*(.*)$/m.exec(envText || '');
  return m ? m[1].trim().replace(/^(["'])(.*)\1$/, '$2') : '';
}

export function netlifyVariables({ url, geminiKey, secret = randomBytes(36).toString('base64url') }) {
  const lines = [`DATABASE_URL=${url}`, `JWT_SECRET=${secret}`, 'ENV=production'];
  if (geminiKey) lines.push(`GEMINI_API_KEY=${geminiKey}`);
  return `${lines.join('\n')}\n`;
}

/** Aman diulang: akun yang sudah ada tidak dibuat dua kali. */
export async function prepareDatabase({ open, classCode, count, log, out }) {
  const run = async (args) => {
    const r = await runCli(args, { open });
    if (r.code) throw new Error(r.out);
    return r.out;
  };
  log(await run(['setup']));

  const { db } = await open();
  let hasResearcher;
  let hasStudents;
  try {
    hasResearcher = await db.one("SELECT 1 AS x FROM users WHERE role = 'researcher' LIMIT 1");
    hasStudents = await db.one('SELECT 1 AS x FROM users u JOIN classes c ON c.id = u.class_id WHERE c.code = $1 LIMIT 1', [classCode]);
  } finally {
    await db.close();
  }
  log(hasResearcher ? 'Akun peneliti sudah ada, tidak dibuat ulang.' : `${await run(['create-researcher', '--username', 'PENELITI-01'])}\n>>> CATAT PIN di atas sekarang. Hanya tampil sekali. <<<`);
  if (hasStudents) log(`Akun siswa kelas ${classCode} sudah ada, tidak dibuat ulang.`);
  else log(await run(['create-students', '--class', classCode, '--count', String(count), ...(out ? ['--out', out] : [])]));
}

async function main() {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log('\n=== Penyiapan JelajahGaris online ===\n');
    console.log('Di Neon: klik Connect > Show password > Copy. Lalu klik kanan di jendela ini untuk menempel.\n');
    let url = null;
    while (!url) {
      const r = cleanNeonUrl(await rl.question('Alamat Neon: '));
      if (r.error) console.log(`[!] ${r.error}\n`);
      url = r.url;
    }
    let classCode = '';
    while (!/^[A-Z0-9]{2,15}$/.test(classCode)) {
      classCode = ((await rl.question('Kode kelas, huruf/angka tanpa spasi [KLS8A]: ')).trim() || 'KLS8A').toUpperCase();
    }
    let count = 0;
    while (!(Number.isInteger(count) && count >= 1 && count <= 60)) {
      count = Number((await rl.question('Jumlah siswa, 1-60 [30]: ')).trim() || 30);
    }

    console.log('\nMenyiapkan basis data di Neon, tunggu sebentar...\n');
    await prepareDatabase({ open: () => openDb(url), classCode, count, log: console.log });

    const geminiKey = readGeminiKey(await readFile(path.join(ROOT, 'backend', '.env'), 'utf8').catch(() => ''));
    if (!geminiKey) console.log('\n[!] Kunci Gemini tidak ditemukan di backend/.env: Tanya Gari akan nonaktif.');
    await rl.question('\nSudah mencatat PIN? Tekan Enter untuk menyalin variabel Netlify...');
    const copied = spawnSync('clip', { input: netlifyVariables({ url, geminiKey }), shell: true });
    if (copied.status !== 0) throw new Error('Gagal menyalin ke papan klip. Jalankan file ini sekali lagi.');
    console.log('\nVariabel SUDAH TERSALIN. Sekarang di Netlify:');
    console.log('  Project configuration > Environment variables > Add a variable > Import from a .env file');
    console.log('  Tekan Ctrl+V di kotaknya, lalu simpan.\n');
    console.log('Jangan tempel di tempat lain: isinya kata sandi.\n');
  } finally {
    rl.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    // Pesan driver tidak memuat kata sandi; alamat lengkap sengaja tidak dicetak.
    console.error(`\n[GAGAL] ${e.message || e.code || 'Tidak dapat terhubung ke Neon.'}\n`);
    process.exitCode = 1;
  });
}
