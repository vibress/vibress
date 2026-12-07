import { constants, closeSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export interface OperationLock {
  release: () => void;
}

export function acquireOperationLock(installDir: string, operation: string): OperationLock {
  const lockPath = path.join(installDir, '.vibress.lock');
  let fd: number;
  try {
    fd = openSync(lockPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') {
      let owner = 'unknown';
      try {
        owner = readFileSync(lockPath, 'utf8').trim();
      } catch {
        // ignore read error on concurrent lock
      }
      throw new Error(`LOCK_CONTENTION:${owner}`, { cause: err });
    }
    throw err;
  }

  try {
    writeFileSync(fd, JSON.stringify({ pid: process.pid, operation, startedAt: new Date().toISOString() }) + '\n');
  } finally {
    closeSync(fd);
  }

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    try {
      unlinkSync(lockPath);
    } catch {
      // already removed
    }
  };

  return { release };
}
