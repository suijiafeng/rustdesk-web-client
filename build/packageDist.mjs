import { copyFileSync, writeFileSync } from 'node:fs';
import { build } from 'esbuild';
import pkg from '../package.json' with { type: 'json' };

await build({
  entryPoints: ['server.ts'],
  outfile: 'dist/server.js',
  bundle: true,
  minify: true,
  platform: 'node',
  format: 'esm',
  packages: 'external',
  // The deployed package has no Vite. Default both Express and the gateway to production.
  banner: { js: "process.env.NODE_ENV ||= 'production';" },
});

// Install runtime dependencies on the target so Yarn selects its native WebRTC binary.
const manifest = {
  name: pkg.name,
  version: pkg.version,
  private: true,
  license: pkg.license,
  type: pkg.type,
  engines: pkg.engines,
  packageManager: pkg.packageManager,
  scripts: { start: 'node server.js' },
  dependencies: pkg.dependencies,
};

writeFileSync('dist/package.json', JSON.stringify(manifest, null, 2) + '\n');
copyFileSync('yarn.lock', 'dist/yarn.lock');
copyFileSync('.env.example', 'dist/.env.example');
