#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { parseEnvFile, runDoctor } from './doctor.js';
import { resolveLocale, t } from './i18n.js';
import { acquireOperationLock } from './lock.js';

export const EXIT_OK = 0;
export const EXIT_ERROR = 1;
export const EXIT_USAGE = 2;
export const EXIT_LOCK = 3;
export const EXIT_PREFLIGHT = 4;

const SECRET_KEY_RE = /(PASSWORD|SECRET|KEY|TOKEN|PASS|ACCESS_KEY_ID|PRIVATE_KEY|CREDENTIAL)/i;
const URL_CRED_KEY_RE = /(DATABASE_URL|REDIS_URL|URL|URI|DSN)$/i;
const CLI_VERSION = '1.2.0';

function maskSecret(key: string, value: string): string {
  if (URL_CRED_KEY_RE.test(key)) {
    return value.replace(/:\/\/([^:@/\s]*):([^@/\s]+)@/g, '://$1:********@');
  }
  if (!SECRET_KEY_RE.test(key)) return value;
  return '********';
}

function resolveComposeFile(installDir: string): string {
  const distFile = path.join(installDir, 'compose.dist.yml');
  const prodFile = path.join(installDir, 'compose.prod.yml');
  const envPath = path.join(installDir, '.env');
  if (fs.existsSync(distFile) && (!fs.existsSync(prodFile) || (fs.existsSync(envPath) && fs.readFileSync(envPath, 'utf8').includes('VIBRESS_API_DIGEST=')))) {
    return distFile;
  }
  if (fs.existsSync(prodFile)) return prodFile;
  if (fs.existsSync(distFile)) return distFile;
  throw new Error(`Missing compose.dist.yml or compose.prod.yml in ${installDir}`);
}

function loadInstallEnv(installDir: string): NodeJS.ProcessEnv {
  const envPath = path.join(installDir, '.env');
  const fileEnv = fs.existsSync(envPath) ? parseEnvFile(fs.readFileSync(envPath, 'utf8')) : {};
  return { ...fileEnv, ...process.env };
}

function runCompose(installDir: string, args: string[], inherit = true): number {
  const composeFile = resolveComposeFile(installDir);
  const res = spawnSync('docker', ['compose', '-f', composeFile, ...args], {
    cwd: installDir,
    stdio: inherit ? 'inherit' : 'pipe',
    encoding: 'utf8',
  });
  return res.status ?? 1;
}

function withLock<T>(installDir: string, operation: string, fn: () => T): T {
  const lock = acquireOperationLock(installDir, operation);
  const onSignal = () => {
    lock.release();
    process.exit(130);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  try {
    return fn();
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    lock.release();
  }
}

export function runCli(argv: string[]): number {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: false,
    options: {
      dir: { type: 'string' },
      json: { type: 'boolean', default: false },
      yes: { type: 'boolean', default: false },
      'non-interactive': { type: 'boolean', default: false },
      'purge-data': { type: 'boolean', default: false },
      locale: { type: 'string' },
      service: { type: 'string' },
      tail: { type: 'string', default: '100' },
      follow: { type: 'boolean', default: false },
      'site-url': { type: 'string' },
      version: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  const locale = resolveLocale(typeof values.locale === 'string' ? values.locale : undefined);
  const json = Boolean(values.json);
  const yes = Boolean(values.yes);
  const installDir = path.resolve(typeof values.dir === 'string' ? values.dir : process.cwd());
  const command = positionals[0] ?? 'help';

  const emit = (payload: Record<string, unknown>, humanText: string) => {
    if (json) {
      console.log(JSON.stringify(payload, null, 2));
    } else {
      console.log(humanText);
    }
  };

  if (values.help || command === 'help') {
    console.log(
      [
        'vibress <command> [options]',
        '',
        'Commands:',
        '  install     Run verified one-command installation in --dir',
        '  setup       Generate secure .env secrets and validate configuration',
        '  start       Start production services',
        '  stop        Stop production services',
        '  restart     Restart production services',
        '  status      Show service health and version status',
        '  logs        View service logs (--service, --tail, --follow)',
        '  doctor      Verify host prerequisites, Docker, disk, memory, and config',
        '  update      Backup, pull verified images, migrate, and restart',
        '  backup      Create an encrypted/checksummed database & content backup',
        '  restore     Restore from a backup archive (requires --yes)',
        '  rollback    Roll back to previous release backup (requires --yes)',
        '  config      Inspect or update configuration (get, set, validate)',
        '  version     Show CLI and platform version',
        '  uninstall   Stop stack (preserves volumes unless --purge-data --yes)',
      ].join('\n'),
    );
    return EXIT_OK;
  }

  try {
    switch (command) {
      case 'version': {
        emit(
          { version: CLI_VERSION, node: process.version, platform: process.platform, arch: process.arch },
          `vibress v${CLI_VERSION} (node ${process.version}, ${process.platform}/${process.arch})`,
        );
        return EXIT_OK;
      }

      case 'doctor': {
        const report = runDoctor(installDir);
        emit(
          { ...report, message: t(locale, report.ok ? 'doctorPassed' : 'doctorFailed') },
          [
            t(locale, report.ok ? 'doctorPassed' : 'doctorFailed'),
            ...report.checks.map((c) => `  [${c.status.toUpperCase()}] ${c.name}: ${c.detail}`),
          ].join('\n'),
        );
        return report.ok ? EXIT_OK : EXIT_PREFLIGHT;
      }

      case 'setup': {
        return withLock(installDir, 'setup', () => {
          const envPath = path.join(installDir, '.env');
          const examplePath = path.join(installDir, 'infrastructure', 'env.prod.example');
          const existing = fs.existsSync(envPath) ? parseEnvFile(fs.readFileSync(envPath, 'utf8')) : {};
          const template = fs.existsSync(examplePath) ? parseEnvFile(fs.readFileSync(examplePath, 'utf8')) : {};
          const siteUrl = typeof values['site-url'] === 'string' ? values['site-url'] : existing.SITE_URL ?? 'http://localhost:8080';
          if (/[\r\n\0]/.test(siteUrl)) {
            console.error('Invalid --site-url: control characters not allowed');
            return EXIT_USAGE;
          }

          const merged: Record<string, string> = {
            ...template,
            ...existing,
            SITE_URL: siteUrl,
            ADMIN_ORIGIN: existing.ADMIN_ORIGIN ?? siteUrl,
            PORTAL_ORIGIN: existing.PORTAL_ORIGIN ?? siteUrl,
            POSTGRES_PASSWORD: existing.POSTGRES_PASSWORD || randomBytes(24).toString('hex'),
            POSTGRES_APP_PASSWORD: existing.POSTGRES_APP_PASSWORD || randomBytes(24).toString('hex'),
            POSTGRES_WORKER_PASSWORD: existing.POSTGRES_WORKER_PASSWORD || randomBytes(24).toString('hex'),
            VIBRESS_ENCRYPTION_KEY: existing.VIBRESS_ENCRYPTION_KEY || randomBytes(32).toString('hex'),
            NEWSLETTER_UNSUBSCRIBE_SECRET: existing.NEWSLETTER_UNSUBSCRIBE_SECRET || randomBytes(32).toString('hex'),
            VIBRESS_SETUP_TOKEN: existing.VIBRESS_SETUP_TOKEN || randomBytes(32).toString('hex'),
            BACKUP_SIGNING_KEY: existing.BACKUP_SIGNING_KEY || randomBytes(32).toString('hex'),
          };
          const lines = Object.entries(merged).map(([k, v]) => `${k}=${v}`);
          fs.writeFileSync(envPath, `${lines.join('\n')}\n`, { mode: 0o600 });
          fs.chmodSync(envPath, 0o600);
          emit({ ok: true, envPath, siteUrl }, `${t(locale, 'setupComplete')}: ${envPath}`);
          return EXIT_OK;
        });
      }

      case 'config': {
        const sub = positionals[1] ?? 'validate';
        const envPath = path.join(installDir, '.env');
        if (!fs.existsSync(envPath)) {
          throw new Error(`.env not found at ${envPath}`);
        }
        const env = parseEnvFile(fs.readFileSync(envPath, 'utf8'));
        if (sub === 'validate') {
          const required = ['SITE_URL', 'POSTGRES_PASSWORD', 'VIBRESS_ENCRYPTION_KEY'];
          const missing = required.filter((k) => !env[k]);
          emit({ valid: missing.length === 0, missing }, missing.length === 0 ? 'Configuration valid' : `Missing: ${missing.join(', ')}`);
          return missing.length === 0 ? EXIT_OK : EXIT_PREFLIGHT;
        }
        if (sub === 'get') {
          const key = positionals[2];
          if (!key || !Object.hasOwn(env, key)) return EXIT_USAGE;
          const masked = maskSecret(key, env[key] ?? '');
          emit({ key, value: masked }, `${key}=${masked}`);
          return EXIT_OK;
        }
        if (sub === 'set') {
          const key = positionals[2];
          const val = positionals[3];
          if (!key || val === undefined || !/^[A-Z0-9_]+$/.test(key) || /[\r\n\0]/.test(val)) return EXIT_USAGE;
          return withLock(installDir, 'config-set', () => {
            env[key] = val;
            const lines = Object.entries(env).map(([k, v]) => `${k}=${v}`);
            fs.writeFileSync(envPath, `${lines.join('\n')}\n`, { mode: 0o600 });
            fs.chmodSync(envPath, 0o600);
            emit({ ok: true, key }, `Updated ${key}`);
            return EXIT_OK;
          });
        }
        return EXIT_USAGE;
      }

      case 'start':
        return withLock(installDir, 'start', () => (runCompose(installDir, ['up', '-d']) === 0 ? EXIT_OK : EXIT_ERROR));
      case 'stop':
        return withLock(installDir, 'stop', () => (runCompose(installDir, ['stop']) === 0 ? EXIT_OK : EXIT_ERROR));
      case 'restart':
        return withLock(installDir, 'restart', () => (runCompose(installDir, ['restart']) === 0 ? EXIT_OK : EXIT_ERROR));
      case 'status': {
        const args = json ? ['ps', '--format', 'json'] : ['ps'];
        return runCompose(installDir, args) === 0 ? EXIT_OK : EXIT_ERROR;
      }
      case 'logs': {
        const args = ['logs', '--tail', String(values.tail ?? '100')];
        if (values.follow) args.push('-f');
        if (typeof values.service === 'string') args.push(values.service);
        return runCompose(installDir, args) === 0 ? EXIT_OK : EXIT_ERROR;
      }
      case 'backup': {
        return withLock(installDir, 'backup', () => {
          const script = path.join(installDir, 'scripts', 'backup.sh');
          if (!fs.existsSync(script)) throw new Error(`Missing ${script}`);
          execFileSync('bash', [script], { cwd: installDir, env: loadInstallEnv(installDir), stdio: 'inherit' });
          return EXIT_OK;
        });
      }
      case 'restore': {
        if (!yes) {
          console.error(t(locale, 'confirmRequired'));
          return EXIT_USAGE;
        }
        const archive = positionals[1];
        if (!archive) return EXIT_USAGE;
        return withLock(installDir, 'restore', () => {
          const script = path.join(installDir, 'scripts', 'restore.sh');
          if (!fs.existsSync(script)) throw new Error(`Missing ${script}`);
          execFileSync('bash', [script, archive, '--confirm'], { cwd: installDir, env: loadInstallEnv(installDir), stdio: 'inherit' });
          return EXIT_OK;
        });
      }
      case 'rollback': {
        if (!yes) {
          console.error(t(locale, 'confirmRequired'));
          return EXIT_USAGE;
        }
        return withLock(installDir, 'rollback', () => {
          const backupDir = path.join(installDir, 'backups');
          if (!fs.existsSync(backupDir)) throw new Error('No backups directory found for rollback');
          const archives = fs
            .readdirSync(backupDir)
            .filter((f) => f.endsWith('.sql.gz') || f.endsWith('.tar.gz'))
            .sort()
            .reverse();
          const latestArchive = archives[0];
          if (!latestArchive) throw new Error('No backup archive available for rollback');
          const script = path.join(installDir, 'scripts', 'restore.sh');
          execFileSync('bash', [script, path.join(backupDir, latestArchive), '--confirm'], {
            cwd: installDir,
            env: loadInstallEnv(installDir),
            stdio: 'inherit',
          });
          return EXIT_OK;
        });
      }
      case 'update': {
        return withLock(installDir, 'update', () => {
          const backupScript = path.join(installDir, 'scripts', 'backup.sh');
          if (fs.existsSync(backupScript)) {
            execFileSync('bash', [backupScript], { cwd: installDir, stdio: 'inherit' });
          }
          if (runCompose(installDir, ['pull']) !== 0) return EXIT_ERROR;
          if (runCompose(installDir, ['up', '-d']) !== 0) return EXIT_ERROR;
          return EXIT_OK;
        });
      }
      case 'install': {
        return withLock(installDir, 'install', () => {
          const installer = path.join(installDir, 'scripts', 'install.sh');
          if (!fs.existsSync(installer)) throw new Error(`Missing ${installer}`);
          const args = [installer, '--dir', installDir];
          if (yes || values['non-interactive']) args.push('--non-interactive');
          if (typeof values['site-url'] === 'string') args.push('--site-url', values['site-url']);
          execFileSync('bash', args, { cwd: installDir, stdio: 'inherit' });
          return EXIT_OK;
        });
      }
      case 'uninstall': {
        if (!yes) {
          console.error(t(locale, 'confirmRequired'));
          return EXIT_USAGE;
        }
        return withLock(installDir, 'uninstall', () => {
          const purge = Boolean(values['purge-data']);
          const args = purge ? ['down', '--volumes', '--remove-orphans'] : ['down', '--remove-orphans'];
          const code = runCompose(installDir, args);
          if (code !== 0) return EXIT_ERROR;
          emit(
            { ok: true, purgedData: purge },
            t(locale, purge ? 'uninstallPurged' : 'uninstallPreserved'),
          );
          return EXIT_OK;
        });
      }
      default:
        console.error(`${t(locale, 'unknownCommand')}: ${command}`);
        return EXIT_USAGE;
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.startsWith('LOCK_CONTENTION:')) {
      console.error(`${t(locale, 'lockHeld')} (${message.slice('LOCK_CONTENTION:'.length)})`);
      return EXIT_LOCK;
    }
    console.error(message);
    return EXIT_ERROR;
  }
}

function isMainModule(metaUrl: string, entryArg: string | undefined): boolean {
  if (!entryArg) return false;
  try {
    return metaUrl === pathToFileURL(fs.realpathSync(entryArg)).href;
  } catch {
    return metaUrl === pathToFileURL(path.resolve(entryArg)).href;
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  process.exitCode = runCli(process.argv.slice(2));
}
