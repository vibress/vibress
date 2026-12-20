#!/usr/bin/env node
import * as esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectServerBundleInventory, writeServerBundleInventory } from './server-bundle-inventory.mjs';

const BANNER = {
  js: `import { createRequire as __createRequire } from "node:module";
import { fileURLToPath as __fileURLToPath } from "node:url";
import { dirname as __dirnameFunc } from "node:path";
const require = __createRequire(import.meta.url);
const __filename = __fileURLToPath(import.meta.url);
const __dirname = __dirnameFunc(__filename);`,
};

const COMMON_CONFIG = {
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  external: ['argon2'],
  banner: BANNER,
  sourcemap: false,
};

async function buildAll() {
  // Support invocation from any workspace package (pnpm --filter ... build).
  let root = fs.realpathSync(path.dirname(fileURLToPath(import.meta.url)));
  while (!fs.existsSync(path.join(root, 'pnpm-workspace.yaml'))) {
    const parent = path.dirname(root);
    if (parent === root) throw new Error('Unable to locate repository root');
    root = parent;
  }
  process.chdir(root);
  // Opt-in until real-image and lock-graph verification is complete (#243).
  const args = process.argv.slice(2);
  let inventoryPath;
  let only;
  const onlyIndex = args.indexOf('--only');
  if (onlyIndex !== -1) {
    only = args[onlyIndex + 1];
    args.splice(onlyIndex, 2);
  }
  if (args.length) {
    if (args.length !== 2 || args[0] !== '--inventory' || !args[1]) {
      throw new Error('Usage: node scripts/build-production-bundles.mjs [--only api|worker] [--inventory <new-file>]');
    }
    inventoryPath = args[1];
  }
  if (only && only !== 'api' && only !== 'worker') {
    throw new Error('Usage: node scripts/build-production-bundles.mjs [--only api|worker] [--inventory <new-file>]');
  }
  const buildBundle = async (options) => {
    const result = await esbuild.build({
      absWorkingDir: root,
      ...(inventoryPath ? { ...options, metafile: true } : options),
    });
    return { outfile: options.outfile, metafile: result.metafile };
  };
  console.log('Building production bundles with esbuild...');
  const start = Date.now();

  // Ensure output directories exist
  fs.mkdirSync('apps/api/dist', { recursive: true });
  fs.mkdirSync('apps/worker/dist', { recursive: true });
  fs.mkdirSync('packages/database/dist', { recursive: true });
  fs.mkdirSync('packages/domains/plugins/dist/runtime', { recursive: true });

  const buildDefinitions = [
    // 1. API entrypoint
    {
      component: 'api',
      options: {
        ...COMMON_CONFIG,
        entryPoints: ['apps/api/src/main.ts'],
        outfile: 'apps/api/dist/main.js',
      },
    },
    // Operator preflight runs inside the exact production API image without
    // requiring pnpm, tsx, a writable repository, or a running database.
    {
      component: 'api',
      options: {
        ...COMMON_CONFIG,
        entryPoints: ['scripts/plugins/preflight.ts'],
        outfile: 'apps/api/dist/plugins-preflight.js',
      },
    },
    // Offline signed operator release admission on API and Worker replicas.
    // No pnpm, tsx, DB connection or plugin import required at deployment time.
    {
      component: 'api',
      options: {
        ...COMMON_CONFIG,
        entryPoints: ['scripts/plugins/admit.ts'],
        outfile: 'apps/api/dist/plugins-admit.js',
      },
    },
    {
      component: 'worker',
      options: {
        ...COMMON_CONFIG,
        entryPoints: ['scripts/plugins/admit.ts'],
        outfile: 'apps/worker/dist/plugins-admit.js',
      },
    },
    // 2. Worker entrypoint
    {
      component: 'worker',
      options: {
        ...COMMON_CONFIG,
        entryPoints: ['apps/worker/src/main.ts'],
        outfile: 'apps/worker/dist/main.js',
      },
    },
    // 3. Standalone migration entrypoint (built into both api dist and database dist)
    {
      component: 'api',
      options: {
        ...COMMON_CONFIG,
        entryPoints: ['packages/database/src/migrate.ts'],
        outfile: 'apps/api/dist/migrate.js',
      },
    },
    {
      component: 'shared',
      options: {
        ...COMMON_CONFIG,
        entryPoints: ['packages/database/src/migrate.ts'],
        outfile: 'packages/database/dist/migrate.js',
      },
    },
    // 4. Tier 2 Isolated Plugin Sandbox Worker (compiled production artifact)
    {
      component: 'api',
      options: {
        ...COMMON_CONFIG,
        entryPoints: ['packages/domains/plugins/src/runtime/tier2-sandbox-worker.ts'],
        outfile: 'apps/api/dist/tier2-sandbox-worker.js',
      },
    },
    {
      component: 'worker',
      options: {
        ...COMMON_CONFIG,
        entryPoints: ['packages/domains/plugins/src/runtime/tier2-sandbox-worker.ts'],
        outfile: 'apps/worker/dist/tier2-sandbox-worker.js',
      },
    },
    {
      component: 'shared',
      options: {
        ...COMMON_CONFIG,
        entryPoints: ['packages/domains/plugins/src/runtime/tier2-sandbox-worker.ts'],
        outfile: 'packages/domains/plugins/dist/runtime/tier2-sandbox-worker.js',
      },
    },
  ];

  const builds = await Promise.all(
    buildDefinitions
      .filter((build) => !only || build.component === only)
      .map(({ options }) => buildBundle(options)),
  );

  // Mark dist directories as native ES modules
  const esmPackageJson = JSON.stringify({ type: 'module' }, null, 2) + '\n';
  const wroteOutput = (prefix) => builds.some((build) => build.outfile.startsWith(prefix));
  if (wroteOutput('apps/api/dist/')) fs.writeFileSync('apps/api/dist/package.json', esmPackageJson);
  if (wroteOutput('apps/worker/dist/')) fs.writeFileSync('apps/worker/dist/package.json', esmPackageJson);
  if (wroteOutput('packages/database/dist/')) fs.writeFileSync('packages/database/dist/package.json', esmPackageJson);

  if (inventoryPath) {
    writeServerBundleInventory(inventoryPath, collectServerBundleInventory(process.cwd(), builds));
  }

  const duration = ((Date.now() - start) / 1000).toFixed(2);
  console.log(`Production bundles successfully built in ${duration}s.`);
}

buildAll().catch((err) => {
  console.error('Production bundle build failed:', err);
  process.exit(1);
});
