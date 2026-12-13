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
  runDelegation,
  STAND_REGISTRY,
  tierRows,
  type DelegationRun,
} from '../../conductor/run/__fixtures__/delegation-stand.ts';

/**
 * Класс вида работы на дочернем шаге передачи (F-232; этап 18, P227 × P228) на настоящем цикле
 * дирижёра: ссылка, которую родитель сломал до передачи, — не находка делегата; ссылка, которую
 * сломал сам делегат, остаётся находкой.
 */

let run: DelegationRun | null = null;
afterEach(async () => {
  await run?.stub.close();
  run = null;
});

// Путь внутри пакета `pkg` стенда: проверка договора куска покрывает его, и кусок отдаётся делегату.
const GUIDE = 'packages/pkg/guide.md';
const BASE = '# Guide\n\nSee [old](gone.md).\n';
const PARENT = `${BASE}\nParent: [n](nope.md).\n`;
const CHILD_CLEAN = `${PARENT}\nA clean sentence.\n`;
const CHILD_BROKEN = `${PARENT}\nOwn: [m](missing.md).\n`;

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

/** Родитель правит документ, отдаёт его делегату, ждёт исхода и закрывает свой шаг. */
async function drive(s: Stand): Promise<void> {
  await s.until((t) => parentBinding(t) !== null, 10_000);
  const parent = parentBinding(s.task)!;
  // Правка родителя ложится на диск после ответа заглушки; передача открывается после записи об
  // отправке (см. split.hand-off.tripwire.test.ts).
  await s.until(() => (s.port.sessions.get(parent.sessionId)?.sends.length ?? 0) > 0, 20_000);
  const opened = (await handleModelTool(
    s.task,
    parent,
    'hand_off',
    { what: 'finish the guide', paths: [GUIDE], check: 'unit-tests' },
    DEPS,
  )) as ModelToolReply;
  expect(opened.ok).toBe(true);
  await s.until(settled, 25_000);
  s.port.act(parent.stepId, 'claim');
}

const signalsOf = (r: DelegationRun): string[] =>
  r
    .lines()
    .filter((l): l is JournalLine<'signal'> => l.kind === 'signal')
    .map((l) => `${l.data.signal}/${l.data.subject}`);

const rows = (r: DelegationRun): string[] =>
  tierRows(r).map((t) => `${t.stepDefId}:${t.round}:${t.out.delegated ?? false}`);

async function handOff(child: string): Promise<DelegationRun> {
  return runDelegation({
    unitRole: 'implement',
    unitPaths: [GUIDE],
    baseFiles: { [GUIDE]: BASE },
    untilMs: 30_000,
    timeoutMs: 10_000,
    model: { 'work:0': 'hold' },
    edits: {
      'work:0': { [GUIDE]: PARENT },
      'hand-off-1:0': { [GUIDE]: child },
      // Переделка красного шага правит документ начисто: исход передачи наступает.
      'hand-off-1:1': { [GUIDE]: CHILD_CLEAN },
    },
    drive,
  });
}

describe('stage 18 F-232: kind check on a hand-off child step', () => {
  it('a link the parent broke before the hand-off is not charged to the delegate', async () => {
    run = await handOff(CHILD_CLEAN);
    expect(signalsOf(run).filter((x) => x.includes('kind-check'))).toEqual([]);
    expect(rows(run).slice(0, 2)).toEqual(['work:0:false', 'hand-off-1:0:true']);
    expect(run.stand.task.state.task).toBe('done');
  }, 90_000);

  it('pair: a link the delegate itself broke is still a red kind-check step', async () => {
    run = await handOff(CHILD_BROKEN);
    expect(signalsOf(run)).toContain('step-red/kind-check');
    const red = run
      .lines()
      .filter((l): l is JournalLine<'signal'> => l.kind === 'signal')
      .find((l) => l.data.signal === 'step-red');
    expect(String(red?.data.detail)).toContain('missing.md');
    expect(String(red?.data.detail)).not.toContain('nope.md');
    expect(rows(run).slice(0, 3)).toEqual([
      'work:0:false',
      'hand-off-1:0:true',
      'hand-off-1:1:false',
    ]);
  }, 90_000);
});
