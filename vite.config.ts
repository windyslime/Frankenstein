/// <reference types="vitest/config" />
import { defineConfig } from 'vite';
import { configDefaults } from 'vitest/config';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/api': {
        target: `http://127.0.0.1:${Number(process.env.FRANKENSTEIN_PORT || 8787)}`,
        changeOrigin: true,
      },
    },
  },
  test: {
    // Generated evaluation snapshots may contain historical copies of the
    // entire repository. They are inputs, never extra copies of this suite.
    exclude: [...configDefaults.exclude, '**/.release-work/**', '**/release/**', '**/.frank-eval/**', '**/.swe-verified/snapshot-*/**', '**/.swe-pro/snapshot-*/**'],
    globals: true,
    environment: 'jsdom',
    setupFiles: ['./src/test-setup.ts'],
    css: false,
  },
});
