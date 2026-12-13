import { afterEach, describe, expect, it } from 'vitest';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import type { ModelToolReply } from '@agentdeck/contracts/core/model-tools';
import type { LiveTask } from '../../journal/resume.ts';
import { bindingOf } from '../../conductor/model-tools/binding.ts';
import { handleModelTool } from '../../conductor/model-tools/model-tools.ts';
import type {
  ModelToolDeps,
  SessionBinding,
} from '../../conductor/model-tools/model-tools.types.ts';
import type { Stand } from '../../conductor/run/__fixtures__/run-harness.ts';
import {
  PIECE,
  runDelegation,
  STAND_REGISTRY,
  tierRows,
  type DelegationRun,
} from '../../conductor/run/__fixtures__/delegation-stand.ts';

/**
 * F-55: повтор куска передачи на D у единицы с путями `**` (путь соло-задачи по умолчанию) судится
 * растяжкой только по файлам куска; секрет, который родитель записал до передачи, повтору не вменяется.
 */

let run: DelegationRun | null = null;
afterEach(async () => {
  await run?.stub.close();
  run = null;
});

const PARENT_FILE = 'src/c.ts';
const AWS = 'AKIAIOSFODNN7EXAMPLE';
const CLEAN = 'export const a = 3;\n';

const DEPS = {
  records: () => ({ unknown: 'no records on the stand' }),
  checkRegistry: () => ({ value: STAND_REGISTRY }),
  humanPolicy: () => ({}) as never,
} as unknown as ModelToolDeps;

function parentBinding(task: LiveTask): SessionBinding | null {
  for (const [sessionId, sess] of Object.entries(task.state.sessions)) {
    const rec = task.state.steps[sess.stepId];
    if (!rec || rec.stepDefId !== 'work' || rec.round !== 0 || rec.state !== 'running') continue;
    if (sess.state === 'ended' || sess.state === 'lost') continue;
    const got = bindingOf(task, sessionId);
    if ('binding' in got) return got.binding;
  }
  return null;
}

const settled = (t: LiveTask): boolean =>
  Object.values(t.state.handOffs ?? {}).some((h) => h.settled !== null);

async function drive(s: Stand): Promise<void> {
  await s.until((t) => parentBinding(t) !== null, 10_000);
  const parent = parentBinding(s.task)!;
  await s.until(() => (s.port.sessions.get(parent.sessionId)?.sends.length ?? 0) > 0, 20_000);
  const opened = (await handleModelTool(
    s.task,
    parent,
    'hand_off',
    { what: 'set a to 3', paths: [PIECE], check: 'unit-tests' },
    DEPS,
  )) as ModelToolReply;
  expect(opened.ok).toBe(true);
  await s.until(settled, 25_000);
  s.port.act(parent.stepId, 'claim');
}

const rows = (r: DelegationRun): string[] =>
  tierRows(r).map((t) => `${t.stepDefId}:${t.round}:${t.out.delegated ?? false}`);

const caughtOn = (r: DelegationRun): string[] =>
  r
    .lines()
    .filter((l): l is JournalLine<'signal'> => l.kind === 'signal')
    .filter((l) => l.data.signal === 'step-red' && String(l.data.subject).includes('tripwire'))
    .map(
      (l) => `${l.stepId ? r.stand.task.state.steps[l.stepId]?.stepDefId : '?'}:${l.data.detail}`,
    );

describe('F-55: a hand-off piece retry on D under paths `**` is judged by the piece files only', () => {
  it('a secret the parent wrote before the hand-off does not fail the clean retry of the piece', async () => {
    run = await runDelegation({
      unitRole: 'implement',
      unitPaths: ['**'],
      untilMs: 30_000,
      timeoutMs: 10_000,
      model: { 'work:0': 'hold' },
      edits: {
        'work:0': { [PARENT_FILE]: `export const k = '${AWS}';\n` },
        'hand-off-1:0': { [PIECE]: `export const a = '${AWS}';\n` },
        'hand-off-1:1': { [PIECE]: CLEAN },
        'hand-off-1:2': { [PIECE]: CLEAN },
      },
      drive,
    });
    // Пойман только сам кусок на первой попытке; повтор с чистым куском проходит.
    const caught = caughtOn(run);
    expect(caught.map((c) => c.split(':')[0])).toEqual(['hand-off-1']);
    expect(caught[0]).toContain('src/a.ts');
    expect(caught[0]).not.toContain(PARENT_FILE);
    expect(rows(run).slice(0, 3)).toEqual([
      'work:0:false',
      'hand-off-1:0:true',
      'hand-off-1:1:false',
    ]);
    expect(run.stand.task.state.task).toBe('done');
  }, 90_000);
});
