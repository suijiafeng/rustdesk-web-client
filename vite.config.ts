import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { hash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import { browserProtobuf } from './build/protobufPlugin.ts';
import { precompressAssets } from './build/precompress.ts';
import { devFsDeny } from './build/devFsDeny.ts';

const root = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

function versionServiceWorker(): Plugin {
  return {
    name: 'version-service-worker',
    apply: 'build',
    enforce: 'post',
    generateBundle(_, bundle) {
      const page = bundle['index.html'];
      if (page?.type !== 'asset') return;
      const revision = hash('sha256', page.source);
      const worker = fs.readFileSync(path.join(root, 'public/sw.js'), 'utf8');
      this.emitFile({ type: 'asset', fileName: 'sw.js', source: `// shell ${revision}\n${worker}` });
    },
  };
}

export default defineConfig({
  plugins: [browserProtobuf(), react(), tailwindcss(), versionServiceWorker(), precompressAssets()],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
    __APP_BUILD_TIME__: JSON.stringify(new Date().toISOString()),
  },
  resolve: {
    alias: { '@': root },
  },
  server: {
    fs: {
      deny: devFsDeny(),
    },
  },
  build: {
    outDir: 'dist/client',
    emptyOutDir: true,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: 'react-vendor',
              test: /[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/,
              priority: 20,
            },
            {
              name: 'icons-vendor',
              test: /[\\/]node_modules[\\/]lucide-react[\\/]/,
              priority: 15,
            },
          ],
        },
      },
    },
  },
});
