import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const BRIDGE = `http://127.0.0.1:${process.env.BRIDGE_PORT ?? 5180}`;

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': { target: BRIDGE, changeOrigin: true },
      '/proxy': { target: BRIDGE, changeOrigin: true, ws: true },
    },
  },
  build: { outDir: 'dist', chunkSizeWarningLimit: 1500 },
});
