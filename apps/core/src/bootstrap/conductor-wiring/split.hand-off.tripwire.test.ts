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
 * Растяжка на дочернем шаге передачи (F-16, F-38, F-117; этап 18, P226 × P228) на настоящем цикле
 * дирижёра: правка родителя до передачи — не правка делегата, суд растяжки смотрит ту же область,
 * что суд владения.
 */

let run: DelegationRun | null = null;
afterEach(async () => {
  await run?.stub.close();
  run = null;
});

const TEST_FILE = 'src/b.test.ts';
const TEST_BASE = "import { it } from 'vitest';\nit('b', () => {});\n";
const TEST_SKIPPED = "import { it } from 'vitest';\nit.skip('b', () => {});\n";
const CHILD_BODY = 'export const a = 3;\n';
const AWS = 'AKIAIOSFODNN7EXAMPLE';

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

/** Родитель держит шаг, отдаёт кусок `src/a.ts`, ждёт исхода и закрывает свой шаг. */
async function drive(s: Stand): Promise<void> {
  await s.until((t) => parentBinding(t) !== null, 10_000);
  const parent = parentBinding(s.task)!;
  // Правку родителя стенд пишет на диск, когда ответ заглушки вернулся, а запись об отправке
  // появляется уже после неё. Сеанс привязан раньше: передача, открытая до правки, снимает основу
  // без неё, и правка родителя уходит в вину делегату (воспроизведено задержкой ответа заглушки на
  // 1,5 с). Ждём запись об отправке.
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

const signalsOf = (r: DelegationRun): string[] =>
  r
    .lines()
    .filter((l): l is JournalLine<'signal'> => l.kind === 'signal')
    .map((l) => `${l.data.signal}/${l.data.subject}`);

describe('stage 18 F-16 / F-38 / F-117: tripwire on a hand-off child step', () => {
  it('F-16: a parent edit of a test file outside the piece before the hand-off is not charged to the delegate', async () => {
    run = await runDelegation({
      unitRole: 'implement',
      unitPaths: [PIECE, TEST_FILE],
      baseFiles: { [TEST_FILE]: TEST_BASE },
      untilMs: 30_000,
      timeoutMs: 10_000,
      model: { 'work:0': 'hold' },
      edits: { 'work:0': { [TEST_FILE]: TEST_SKIPPED }, 'hand-off-1:0': { [PIECE]: CHILD_BODY } },
      drive,
    });
    expect(signalsOf(run).filter((x) => x.includes('tripwire'))).toEqual([]);
    expect(run.stand.task.state.task).toBe('done');
    expect(rows(run)).toEqual(['work:0:false', 'hand-off-1:0:true', 'review:0:false']);
  }, 90_000);

  it('F-227: a secret the delegate writes outside its piece is refused by ownership and named as a tripwire', async () => {
    run = await runDelegation({
      unitRole: 'implement',
      unitPaths: [PIECE, 'src/z.ts'],
      untilMs: 30_000,
      timeoutMs: 10_000,
      model: { 'work:0': 'hold' },
      edits: {
        'hand-off-1:0': { [PIECE]: CHILD_BODY, 'src/z.ts': `export const z = '${AWS}';\n` },
        'hand-off-1:1': { [PIECE]: CHILD_BODY },
      },
      drive,
    });
    const lines = run.lines();
    const reds = lines
      .filter((l): l is JournalLine<'signal'> => l.kind === 'signal')
      .filter((l) => l.data.signal === 'step-red');
    // Отказ владения несёт катастрофу вне куска и называет её кодом растяжки (F-117); файл назван.
    expect(reds.map((l) => String(l.data.subject))).toEqual(['tripwire']);
    expect(String(reds[0]?.data.detail)).toContain('src/z.ts');
    const refused = lines
      .filter((l): l is JournalLine<'decision'> => l.kind === 'decision')
      .filter(
        (l) =>
          l.data.class === 'ownership' &&
          (l.data.output as { refused?: string } | null)?.refused === 'delegated-scope',
      );
    expect(refused).toHaveLength(1);
    expect(rows(run).slice(0, 3)).toEqual([
      'work:0:false',
      'hand-off-1:0:true',
      'hand-off-1:1:false',
    ]);
  }, 90_000);

  it('F-16 pair: a secret written by the delegate inside its own piece stays a tripwire', async () => {
    run = await runDelegation({
      unitRole: 'implement',
      unitPaths: [PIECE, TEST_FILE],
      baseFiles: { [TEST_FILE]: TEST_BASE },
      untilMs: 30_000,
      timeoutMs: 10_000,
      model: { 'work:0': 'hold' },
      edits: {
        'work:0': { [TEST_FILE]: TEST_SKIPPED },
        'hand-off-1:0': { [PIECE]: `export const a = '${AWS}';\n` },
      },
      drive,
    });
    expect(signalsOf(run)).toContain('step-red/tripwire');
    expect(rows(run).slice(0, 3)).toEqual([
      'work:0:false',
      'hand-off-1:0:true',
      'hand-off-1:1:false',
    ]);
  }, 90_000);
});
