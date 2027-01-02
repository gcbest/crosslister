import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { defineConfig } from 'vite';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  plugins: [svelte()],
  publicDir: false,
  build: {
    outDir: path.resolve(rootDir, 'src/web/public'),
    emptyOutDir: false,
    assetsDir: '',
    cssCodeSplit: false,
    target: 'es2022',
    rolldownOptions: {
      input: path.resolve(rootDir, 'src/web/ui/main.ts'),
      output: {
        format: 'es',
        codeSplitting: false,
        entryFileNames: 'app.js',
        assetFileNames: (assetInfo) => {
          const names = assetInfo.names ?? [];
          if (names.some((name) => name.endsWith('.css'))) {
            return 'styles.css';
          }
          return '[name][extname]';
        },
      },
    },
  },
});
