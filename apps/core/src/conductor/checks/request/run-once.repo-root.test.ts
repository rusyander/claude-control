import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import type { CheckRecord } from '@agentdeck/contracts/core/records';
import { describe, expect, it } from 'vitest';
import type { RunResult } from '../../../verifier/run/run.types.ts';
import { fromRepoRoot } from './run-once.ts';

/**
 * F11 rr-l-01: повтор в пакете (`pnpm --filter=@agentdeck/server exec vitest run …`) печатает файл от
 * каталога пакета (`src/…`), финал — от корня репо (`apps/server/src/…`). Запись повтора теперь
 * пишет файл от корня репо: та же строка, что у финала. Образец — настоящая запись повтора
 * `58de5886.2` и её финал `58de5886.0` из сухого прогона.
 *
 * @covers conductor/checks/request/run-once.ts
 */

const RECORDS = JSON.parse(
  gunzipSync(
    readFileSync(
      new URL('../../../verifier/red/__fixtures__/rr-l-01/records.json.gz', import.meta.url),
    ),
  ).toString('utf8'),
) as CheckRecord[];
const rec = (head: string, n: number): CheckRecord => {
  const found = RECORDS.find((r) => r.id.startsWith(head) && r.id.endsWith(`.${n}`));
  if (!found) throw new Error(`no record ${head}.${n}`);
  return found;
};

const result = (over: Partial<RunResult>): RunResult =>
  ({ end: 'exit', exit: 0, failing: [], ...over }) as RunResult;

describe('F11 retry record files from the repo root', () => {
  it('the real server retry names its four passing tests exactly as the final names them', () => {
    const retry = rec('58de5886', 2);
    const final = rec('58de5886', 0);
    expect(retry.passing?.every((t) => t.file?.startsWith('src/'))).toBe(true);
    const fixed = fromRepoRoot(result({ passing: retry.passing ?? [] }), 'apps/server');
    expect(fixed.passing).toHaveLength(4);
    for (const t of fixed.passing ?? [])
      expect(final.failing).toContainEqual({ file: t.file, name: t.name });
  });

  it('failing too; `.\\` and backslashes normalised, a trailing slash on the dir dropped', () => {
    const fixed = fromRepoRoot(
      result({ failing: [{ file: '.\\src\\lib\\a.test.ts', name: 'a > b' }] }),
      'apps/server/',
    );
    expect(fixed.failing).toEqual([{ file: 'apps/server/src/lib/a.test.ts', name: 'a > b' }]);
  });

  it('kept as is: no file, an absolute path, a path already under the package dir; no passing stays absent', () => {
    const failing = [
      { name: 'no file' },
      { file: 'C:/x/apps/server/src/a.test.ts', name: 'abs' },
      { file: '/x/src/a.test.ts', name: 'posix abs' },
      { file: 'apps/server/src/a.test.ts', name: 'rooted' },
    ];
    const fixed = fromRepoRoot(result({ failing }), 'apps/server');
    expect(fixed.failing).toEqual(failing);
    expect('passing' in fixed).toBe(false);
  });
});
