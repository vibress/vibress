#!/usr/bin/env node
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { vibressBundleInventoryPlugin } from './vite-bundle-inventory.mjs';

const args = process.argv.slice(2);
const appIdx = args.indexOf('--app');
const invIdx = args.indexOf('--inventory');
const app = appIdx >= 0 ? args[appIdx + 1] : null;
const inventoryPath = invIdx >= 0 ? args[invIdx + 1] : null;

if (!['admin', 'portal'].includes(app) || !inventoryPath) {
  console.error('Usage: node scripts/build-spa-bundles.mjs --app <admin|portal> --inventory <new-file>');
  process.exit(1);
}

const rootPath = process.cwd();
const appRoot = path.resolve(rootPath, 'apps', app);
const requireFromApp = createRequire(path.join(appRoot, 'package.json'));
const viteEntry = requireFromApp.resolve('vite');
const { build } = await import(pathToFileURL(viteEntry).href);

process.env.VIBRESS_BUNDLE_INVENTORY_OUTPUT = path.resolve(inventoryPath);
await build({
  root: appRoot,
  configFile: path.join(appRoot, 'vite.config.ts'),
  plugins: [vibressBundleInventoryPlugin(app, rootPath)],
});
