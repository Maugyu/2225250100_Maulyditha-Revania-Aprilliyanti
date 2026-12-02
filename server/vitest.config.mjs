import { defineConfig } from 'vitest/config';

// Tiap tes memakai PostgreSQL WASM baru + konten lengkap: beri waktu cukup & jalankan berkas berurutan.
export default defineConfig({
  test: {
    include: ['tests/**/*.test.mjs'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    fileParallelism: false,
  },
});
