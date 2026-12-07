import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface DoctorCheck {
  name: string;
  status: 'pass' | 'warn' | 'fail';
  detail: string;
}

export interface DoctorReport {
  ok: boolean;
  platform: string;
  arch: string;
  nodeVersion: string;
  checks: DoctorCheck[];
}

function tryExec(cmd: string, args: string[]): string | null {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch {
    return null;
  }
}

export function parseEnvFile(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    result[key] = val;
  }
  return result;
}

export function runDoctor(installDir: string): DoctorReport {
  const checks: DoctorCheck[] = [];
  const platform = process.platform;
  const arch = process.arch;

  checks.push({
    name: 'platform',
    status: platform === 'linux' || platform === 'darwin' ? 'pass' : 'fail',
    detail: `${platform}/${arch}`,
  });

  const major = Number(process.versions.node.split('.')[0]);
  checks.push({
    name: 'node',
    status: major >= 24 ? 'pass' : 'fail',
    detail: process.version,
  });

  const dockerVer = tryExec('docker', ['--version']);
  checks.push({
    name: 'docker',
    status: dockerVer ? 'pass' : 'fail',
    detail: dockerVer ?? 'docker not found',
  });

  const composeVer = tryExec('docker', ['compose', 'version']);
  checks.push({
    name: 'docker-compose',
    status: composeVer ? 'pass' : 'fail',
    detail: composeVer ?? 'docker compose v2 not found',
  });

  const totalMemGb = os.totalmem() / (1024 ** 3);
  checks.push({
    name: 'memory',
    status: totalMemGb >= 3.5 ? 'pass' : totalMemGb >= 1.8 ? 'warn' : 'fail',
    detail: `${totalMemGb.toFixed(1)} GiB total`,
  });

  try {
    const stat = fs.statfsSync(installDir);
    const freeGb = (Number(stat.bavail) * Number(stat.bsize)) / (1024 ** 3);
    checks.push({
      name: 'disk',
      status: freeGb >= 20 ? 'pass' : freeGb >= 5 ? 'warn' : 'fail',
      detail: `${freeGb.toFixed(1)} GiB available`,
    });
  } catch {
    checks.push({ name: 'disk', status: 'warn', detail: 'unable to statfs install directory' });
  }

  const distPath = path.join(installDir, 'compose.dist.yml');
  const prodPath = path.join(installDir, 'compose.prod.yml');
  const hasDist = fs.existsSync(distPath);
  const hasProd = fs.existsSync(prodPath);
  checks.push({
    name: 'compose-file',
    status: hasDist || hasProd ? 'pass' : 'warn',
    detail: hasDist && hasProd
      ? 'compose.dist.yml and compose.prod.yml present'
      : hasDist
        ? 'compose.dist.yml present'
        : hasProd
          ? 'compose.prod.yml present'
          : 'compose.dist.yml or compose.prod.yml not found in installDir',
  });

  const envPath = path.join(installDir, '.env');
  if (fs.existsSync(envPath)) {
    const mode = fs.statSync(envPath).mode & 0o777;
    const env = parseEnvFile(fs.readFileSync(envPath, 'utf8'));
    const required = ['POSTGRES_PASSWORD', 'VIBRESS_ENCRYPTION_KEY', 'SITE_URL'];
    const missing = required.filter((k) => !env[k]);
    checks.push({
      name: 'env-config',
      status: missing.length === 0 ? ((mode & 0o077) === 0 ? 'pass' : 'warn') : 'fail',
      detail:
        missing.length > 0
          ? `missing required keys: ${missing.join(', ')}`
          : `configured (mode ${mode.toString(8)})`,
    });
  } else {
    checks.push({ name: 'env-config', status: 'warn', detail: '.env not yet created (run vibress setup)' });
  }

  const ok = checks.every((c) => c.status !== 'fail');
  return { ok, platform, arch, nodeVersion: process.version, checks };
}
