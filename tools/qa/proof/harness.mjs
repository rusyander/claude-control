/**
 * Мост к половине харнесса в ядре (`stub-tasks/__fixtures__/proof/harness-cli.ts`): ребёнок
 * node под strip-types, одна строка JSON на выходе. Ошибка ребёнка — исключение с его текстом.
 */
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
export const PROOF_DIR = join(REPO, 'apps/core/src/stub-tasks/__fixtures__/proof');
const CLI = join(PROOF_DIR, 'harness-cli.ts');
/** Модуль модели-заглушки сухого прогона: его грузит и ядро (маршрут `stub`), и харнесс (CLI). */
export const DRY_SCRIPT = join(PROOF_DIR, 'dry-script.ts');

export function harness(cmd, ...args) {
  const r = spawnSync(
    process.execPath,
    ['--experimental-strip-types', '--no-warnings', CLI, cmd, ...args],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true },
  );
  const last = String(r.stdout ?? '')
    .trim()
    .split('\n')
    .at(-1);
  let parsed;
  try {
    parsed = last ? JSON.parse(last) : undefined;
  } catch {
    parsed = undefined;
  }
  if (!parsed || parsed.error || r.status !== 0)
    throw new Error(`harness ${cmd}: ${parsed?.error ?? `exit ${r.status}`}\n${r.stderr ?? ''}`);
  return parsed;
}
