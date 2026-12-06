import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'vitest';
import { EXIT_LOCK, EXIT_OK, EXIT_PREFLIGHT, EXIT_USAGE, runCli } from '../cli.js';
import { acquireOperationLock } from '../lock.js';

test('version command succeeds', () => {
  assert.equal(runCli(['version', '--json']), EXIT_OK);
});

test('doctor command reports system checks', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibress-cli-doc-'));
  try {
    const code = runCli(['doctor', '--dir', dir, '--json']);
    assert.ok(code === EXIT_OK || code === EXIT_PREFLIGHT);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('setup creates 0600 .env and config masks secrets', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibress-cli-setup-'));
  try {
    assert.equal(runCli(['setup', '--dir', dir, '--site-url', 'https://example.org', '--json']), EXIT_OK);
    const envPath = path.join(dir, '.env');
    assert.equal(fs.statSync(envPath).mode & 0o777, 0o600);
    assert.equal(runCli(['config', 'validate', '--dir', dir, '--json']), EXIT_OK);
    assert.equal(runCli(['config', 'get', 'POSTGRES_PASSWORD', '--dir', dir, '--json']), EXIT_OK);
    assert.equal(runCli(['config', 'set', 'SITE_NAME', 'MyPress', '--dir', dir]), EXIT_OK);
    assert.equal(runCli(['config', 'set', 'SITE_NAME', 'bad\nINJECTED=1', '--dir', dir]), EXIT_USAGE);
    assert.ok(fs.readFileSync(envPath, 'utf8').includes('SITE_NAME=MyPress'));
    assert.ok(!fs.readFileSync(envPath, 'utf8').includes('INJECTED=1'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('destructive commands require --yes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibress-cli-confirm-'));
  try {
    assert.equal(runCli(['uninstall', '--dir', dir]), EXIT_USAGE);
    assert.equal(runCli(['restore', 'backup.tar.gz', '--dir', dir]), EXIT_USAGE);
    assert.equal(runCli(['rollback', '--dir', dir]), EXIT_USAGE);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('concurrent operation lock prevents overlapping mutations', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibress-cli-lock-'));
  const lock = acquireOperationLock(dir, 'test-hold');
  try {
    assert.equal(runCli(['setup', '--dir', dir]), EXIT_LOCK);
  } finally {
    lock.release();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('compiled CLI entrypoint emits version JSON on ordinary, spaced, #, %, and Arabic paths', () => {
  const cliPkgDir = path.resolve(import.meta.dirname, '../..');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vibress-cli-paths-'));
  try {
    let distDir = path.join(cliPkgDir, 'dist');
    if (!fs.existsSync(path.join(distDir, 'cli.js'))) {
      distDir = path.join(root, 'compiled-dist');
      const tscBin = path.resolve(cliPkgDir, '../../node_modules/typescript/bin/tsc');
      execFileSync(process.execPath, [tscBin, '-p', path.join(cliPkgDir, 'tsconfig.json'), '--outDir', distDir], {
        encoding: 'utf8',
      });
    }
    for (const label of ['ordinary', 'with spaces', 'hash#and%pct', 'مسار عربي']) {
      const stage = path.join(root, label);
      const stageDist = path.join(stage, 'dist');
      fs.mkdirSync(stageDist, { recursive: true });
      fs.writeFileSync(path.join(stage, 'package.json'), JSON.stringify({ type: 'module' }));
      for (const file of ['cli.js', 'doctor.js', 'i18n.js', 'lock.js']) {
        fs.copyFileSync(path.join(distDir, file), path.join(stageDist, file));
      }
      const stdout = execFileSync(process.execPath, [path.join(stageDist, 'cli.js'), 'version', '--json', '--dir', stage], {
        encoding: 'utf8',
      });
      const parsed = JSON.parse(stdout);
      assert.equal(parsed.version, '1.2.0');
      assert.ok(typeof parsed.node === 'string' && parsed.node.startsWith('v'));
      assert.equal(parsed.platform, process.platform);
      assert.equal(parsed.arch, process.arch);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
