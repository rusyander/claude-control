// Atomic file replace on Windows. rename() over a target that ANY process holds open fails with EPERM — a
// share-delete handle too: libuv opens with FILE_SHARE_DELETE, yet MoveFileEx(REPLACE_EXISTING) still refuses
// while a plain node readFileSync of the target is in flight (probe 17.11.2026). Readers (a concurrent tool
// scanning journals, AV, the indexer) hold such handles for milliseconds, so the writer retries briefly.
import { randomBytes } from 'node:crypto';
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const sleepSync = (ms) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, ms));

/** Backoff between rename attempts: 6 attempts, ~1 s in total. */
export const RENAME_DELAYS = [50, 100, 200, 300, 400];
const TRANSIENT = new Set(['EPERM', 'EBUSY', 'EACCES']);

/** renameSync, retried on EPERM/EBUSY/EACCES with sync backoff; the last error is rethrown as is. */
export function renameRetry(from, to, delays = RENAME_DELAYS) {
  for (let i = 0; ; i++) {
    try {
      renameSync(from, to);
      return;
    } catch (e) {
      if (i < delays.length && TRANSIENT.has(e.code)) {
        sleepSync(delays[i]);
        continue;
      }
      throw e;
    }
  }
}

/** tmp in the same dir + renameRetry; the tmp is removed when the rename finally fails. */
export function writeAtomic(file, data) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  writeFileSync(tmp, data);
  try {
    renameRetry(tmp, file);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      /* best effort */
    }
    throw e;
  }
}
