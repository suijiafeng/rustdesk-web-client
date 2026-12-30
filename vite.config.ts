import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { createHash, hash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import { browserProtobuf } from './build/protobufPlugin.ts';
import { precompressAssets } from './build/precompress.ts';
import { devFsDeny } from './build/devFsDeny.ts';

const root = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const builtAt = Date.now();

function versionServiceWorker(): Plugin {
  return {
    name: 'version-service-worker',
    apply: 'build',
    enforce: 'post',
    transformIndexHtml: () => [{ tag: 'meta', attrs: { name: 'rd-build-time', content: String(builtAt) }, injectTo: 'head' }],
    // The module preload plugin rewrites the entry during generateBundle.
    generateBundle: {
      order: 'post',
      handler(_, bundle) {
        const page = bundle['index.html'];
        if (page?.type !== 'asset') return;
        const worker = fs.readFileSync(path.join(root, 'public/sw.js'), 'utf8');
        const assets = Object.keys(bundle).filter(name => name.startsWith('assets/')).sort().map(name => '/' + name);
        const html = Buffer.from(page.source).toString('utf8');
        const precache = [...new Set(Array.from(html.matchAll(/\b(?:src|href)="(\/assets\/[^"]+)"/g), match => match[1]))];
        const build = html.match(/<script\b[^>]*\bsrc="\/assets\/index-([\w-]{8,64})\.js"/)?.[1];
        if (!build || precache.some(name => !assets.includes(name))) {
          this.error('Cannot resolve startup assets for the offline shell');
        }
        const release = JSON.stringify({ version: pkg.version, build, builtAt });
        this.emitFile({ type: 'asset', fileName: 'version.json', source: release });
        // Check downloaded scripts against the bytes in this build, even when
        // a proxy returns a truncated script with a successful JavaScript MIME type.
        const integrity: Record<string, string> = {};
        for (const asset of assets) {
          const item = bundle[asset.slice(1)];
          if (item.type === 'chunk') integrity[asset] = 'sha256-' + hash('sha256', item.code, 'base64');
        }
        // The previous worker can serve this page before it knows the new entry's digest.
        const entry = `/assets/index-${build}.js`;
        if (!integrity[entry]) this.error('Cannot verify the startup script');
        page.source = html.replace(`src="${entry}"`, `integrity="${integrity[entry]}" src="${entry}"`);
        const revision = hash('sha256', page.source);
        const publicDir = path.join(root, 'public');
        const cacheKey = createHash('sha256').update(revision).update(JSON.stringify(assets));
        for (const name of fs.readdirSync(publicDir).sort()) {
          const file = path.join(publicDir, name);
          if (fs.statSync(file).isFile()) cacheKey.update(name).update(fs.readFileSync(file));
        }
        const source = worker
          .replace('/* CLIENT_RELEASE */ null', release)
          .replace('__SHELL_REVISION__', cacheKey.digest('hex'))
          .replace('{ /* BUILD_INTEGRITY */ }', JSON.stringify(integrity))
          .replace('[/* BUILD_ASSETS */]', JSON.stringify(assets))
          .replace('[/* PRECACHE_ASSETS */]', JSON.stringify(precache));
        this.emitFile({ type: 'asset', fileName: 'sw.js', source: `// shell ${revision}\n${source}` });
      },
    },
  };
}

export default defineConfig({
  plugins: [browserProtobuf(), react(), tailwindcss(), versionServiceWorker(), precompressAssets()],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
    __APP_BUILD_TIME__: JSON.stringify(new Date(builtAt).toISOString()),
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
            {
              // Localized messages change independently from session and layout code.
              name: 'i18n',
              test: /[\\/]src[\\/]lib[\\/]i18n(?:[\\/]|\.ts$)/,
              includeDependenciesRecursively: false,
              priority: 10,
            },
            {
              // Keep the input and gesture implementation cacheable as one domain.
              name: 'remote-input',
              test: /[\\/]src[\\/]lib[\\/](?:gestures|keys|hardwareKeycodes|pointerSend|inputIsolation|inputScope|cursorDetect|cursorImages|mapping|safeArea)\.ts$/,
              includeDependenciesRecursively: false,
              priority: 10,
            },
            {
              // Keep media pacing, audio, and diagnostics cacheable independently from the entry.
              name: 'remote-media',
              test: /[\\/]src[\\/]lib[\\/](?:videoPacing|videoRenderer|audioBuffer|stats|diagnostics|diagnosticTrends|sessionStats)\.ts$/,
              includeDependenciesRecursively: false,
              priority: 10,
            },
            {
              // These helpers already run at startup. Keep transport chunks independent of the timestamped entry.
              name: 'protocol',
              test: /(?:[\\/]src[\\/]lib[\\/]webrtc[\\/]transport|[\\/]shared[\\/](?:audio|clipboardLimits|connectMessage|fileApproval|inputText|logFailure|peer|remoteInput|videoBuffer))\.ts$/,
            },
          ],
        },
      },
    },
  },
});
