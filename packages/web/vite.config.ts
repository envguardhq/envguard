import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

// The CLI serves the built app (envguard ui), so it builds straight into the CLI package.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    outDir: fileURLToPath(new URL('../cli/dist/web', import.meta.url)),
    emptyOutDir: true,
    assetsInlineLimit: 0, // CSP: no data: fonts or scripts
  },
});
