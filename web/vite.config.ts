import { cpSync, existsSync } from 'node:fs';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import basicSsl from '@vitejs/plugin-basic-ssl';

// Serve the Draco mesh decoder ourselves (works offline / air-gapped).
const dracoSrc = 'node_modules/three/examples/jsm/libs/draco/gltf';
if (existsSync(dracoSrc) && !existsSync('public/draco/draco_decoder.wasm')) {
  cpSync(dracoSrc, 'public/draco', { recursive: true });
}

// Dev: https://<pc-ip>:5173 (phones need HTTPS for WebXR); API proxied to the server.
const api = process.env.CLOVEAR_API ?? 'https://localhost:8443';

export default defineConfig({
  plugins: [react(), basicSsl()],
  optimizeDeps: { exclude: ['recast-navigation', '@recast-navigation/wasm'] },
  server: {
    proxy: {
      '/api': { target: api, changeOrigin: true, secure: false, ws: true },
    },
  },
  build: { target: 'es2022', chunkSizeWarningLimit: 2500 },
});
