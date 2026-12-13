import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { redSignal, type PerformCtx } from '../../conductor/run/moves.ts';
import { FIRST_ROUND } from '../../journal/__fixtures__/journal-harness.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { GitFailure } from '../../platform/git/run.ts';
import { REAL_PUBLISH_TIMEOUT_MS } from '../guard-wiring/__fixtures__/guard-stand.ts';
import {
  closePublishStands,
  publishStand as stand,
  type PublishStand,
} from './__fixtures__/publish-stand.ts';

/**
 * ts-s-04: исключение программы при сборке — сбой ядра. Красный круг правки (`stop: 'step'`) заново
 * вызывал бы ту же сборку над тем же деревом: два одинаковых перезахода и предел кругов. Единица
 * кончается сразу (`stop: 'unit'`), причина — текст исключения.
 *
 * Сбой вызова git — не сбой ядра: отказ хука проекта на коммит (husky, commitlint) лечится правкой
 * агента по выводу хука, замок индекса и таймаут проходят повтором. Красный круг (`stop: 'step'`),
 * а тот же сбой над тем же деревом второй раз кончает единицу. Подменён только `composeUnit` там, где
 * нужно бросить по сигналу; хук проекта — настоящий, его вызывает настоящий `git commit`.
 *
 * @covers bootstrap/publish-wiring/compose.ts
 * @covers platform/git/run.ts
 */

const fault = vi.hoisted(() => ({ error: null as Error | null }));

vi.mock('../../publisher/compose/compose.ts', async (original) => {
  const real = await original<typeof import('../../publisher/compose/compose.ts')>();
  return {
    ...real,
    composeUnit: vi.fn(async (...args: Parameters<typeof real.composeUnit>) => {
      if (fault.error !== null) throw fault.error;
      return real.composeUnit(...args);
    }),
  };
});

afterEach(async () => {
  fault.error = null;
  await closePublishStands();
});

const OK = { verdict: { ok: true as const }, compositionId: null as string | null };

/** Круг, чей красный вердикт ядро записало сигналом (`settle` → `redSignal`): журнал помнит причину. */
function journalRedRound(one: PublishStand, verdict: { code: string; reason: string }): void {
  const stepId = newId();
  one.task.append({
    kind: 'step.started',
    actor: 'core',
    unitId: one.u.unitId,
    stepId,
    data: {
      stepId,
      unitId: one.u.unitId,
      stepKind: 'verify',
      budgetMs: 600_000,
      ...FIRST_ROUND,
    },
  });
  redSignal({ task: one.task } as PerformCtx, stepId, verdict);
}

async function gate(one: PublishStand) {
  return (await one.wiring.hooks.onFinalGate!(one.u, { ...OK, compositionId: newId() })).verdict;
}

describe('a thrown composition ends the unit at once', { timeout: REAL_PUBLISH_TIMEOUT_MS }, () => {
  it('composeUnit throws → stop "unit" with code compose-failed and the error text; no publish.composed row', async () => {
    const one = await stand();
    writeFileSync(join(one.st.copy, 'feature.txt'), 'feature\n');
    fault.error = new Error('core fault: probe');
    const got = await one.wiring.hooks.onFinalGate!(one.u, { ...OK, compositionId: newId() });
    expect(got.verdict).toEqual({
      ok: false,
      stop: 'unit',
      code: 'compose-failed',
      reason: 'core fault: probe',
    });
    expect(one.lines('publish.composed')).toEqual([]);
  });

  it('a TypeError from the sieve (a program fault, not a git failure) ends the unit at once', async () => {
    const one = await stand();
    writeFileSync(join(one.st.copy, 'feature.txt'), 'feature\n');
    fault.error = new TypeError("Cannot read properties of undefined (reading 'includes')");
    expect(await gate(one)).toMatchObject({ ok: false, stop: 'unit', code: 'compose-failed' });
  });

  it('the same stand without the fault composes: the stop above is the throw, not the stand', async () => {
    const one = await stand();
    writeFileSync(join(one.st.copy, 'feature.txt'), 'feature\n');
    const compositionId = newId();
    const got = await one.wiring.hooks.onFinalGate!(one.u, { ...OK, compositionId });
    expect(got).toEqual({ verdict: { ok: true }, compositionId });
  });
});

describe(
  'a failed git call is a red round, not the end of the unit',
  { timeout: REAL_PUBLISH_TIMEOUT_MS },
  () => {
    it("the project's pre-commit hook rejects → stop 'step' with the hook output in the reason (fix round)", async () => {
      const one = await stand();
      writeFileSync(
        join(one.st.main, '.git', 'hooks', 'pre-commit'),
        '#!/bin/sh\necho "lint: 1 error in a.ts" >&2\nexit 1\n',
        {
          mode: 0o755,
        },
      );
      writeFileSync(join(one.st.copy, 'feature.txt'), 'feature\n');
      const verdict = await gate(one);
      expect(verdict).toMatchObject({ ok: false, stop: 'step', code: 'compose-failed' });
      expect(verdict.ok ? '' : verdict.reason).toContain('lint: 1 error in a.ts');
      expect(one.lines('publish.composed')).toEqual([]);
    });

    it('a transient git failure (index lock) keeps the retry path: stop "step"', async () => {
      const one = await stand();
      writeFileSync(join(one.st.copy, 'feature.txt'), 'feature\n');
      fault.error = new GitFailure("git add: exit 128: fatal: Unable to create '.git/index.lock'");
      expect(await gate(one)).toMatchObject({ ok: false, stop: 'step', code: 'compose-failed' });
    });

    it('the same git failure over the same unchanged tree twice ends the unit; a changed tree starts over', async () => {
      const one = await stand();
      writeFileSync(join(one.st.copy, 'feature.txt'), 'feature\n');
      fault.error = new GitFailure('git commit: 1: lint: 1 error');
      const first = await gate(one);
      expect(first).toMatchObject({ ok: false, stop: 'step' });
      journalRedRound(one, first as { code: string; reason: string });
      // Второй круг, дерево то же, причина та же: третьего одинакового круга нет.
      const second = await gate(one);
      expect(second).toMatchObject({ ok: false, stop: 'unit', code: 'compose-failed' });
      expect(second.ok ? '' : second.reason).toContain('lint: 1 error');
      // Агент поправил файл — дерево другое, прежняя причина не в счёт.
      writeFileSync(join(one.st.copy, 'feature.txt'), 'feature, fixed\n');
      expect(await gate(one)).toMatchObject({ ok: false, stop: 'step' });
    });

    it('a different git failure on the same tree is a new reason: stop "step"', async () => {
      const one = await stand();
      writeFileSync(join(one.st.copy, 'feature.txt'), 'feature\n');
      fault.error = new GitFailure('git commit: 1: lint: 1 error');
      const first = await gate(one);
      journalRedRound(one, first as { code: string; reason: string });
      fault.error = new GitFailure('git commit: timeout after 120000 ms');
      expect(await gate(one)).toMatchObject({ ok: false, stop: 'step' });
    });
  },
);
