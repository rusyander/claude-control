import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CommandEnvelope } from '@agentdeck/contracts/core/commands';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { lastClassDecision } from '../../conductor/classify/index.ts';
import { processCommand } from '../../conductor/commands.ts';
import { commandEnv } from '../../conductor/commands/__fixtures__/command-env.ts';
import { INTAKE_ANSWERS } from '../../conductor/intake/index.ts';
import { openAsk, stand, type Stand } from '../../conductor/run/__fixtures__/run-harness.ts';
import { testEnv } from '../../conductor/split/__fixtures__/split-stand.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { layoutOf } from '../../platform/core-home.ts';
import type { CommandProof } from '../../policy/authority/authority.ts';
import type { ConductorHooks } from '../../conductor/run/run.types.ts';
import type { SplitEnv } from '../../conductor/estimate/index.ts';
import type { CoreHomeLayout } from '../../platform/core-home.ts';
import type { ConductorWiringDeps } from './conductor-wiring.types.ts';
import { leadHooksWith } from './lead.ts';

/**
 * D6 (прогон ts-s-01 08-48-41): ответ «Подтвердить карточку» пишет карточку и ждёт сценарий
 * (`proposeSoloIfDue` → `resolveScenario`, чтение файлов). Строка карточки будит цикл задачи;
 * простаивающий цикл успевает в это ожидание пропустить план класса S (seq 143–146) — и проверка
 * соло потом видела план «уже пройденным»: деления нет, оценка ждёт его вечно, журнал молчит.
 * Настоящие цикл `runTask`, судья `next`, крючки ведущего, команды ответа и утверждения, деление;
 * подменены только сессия модели (`FakePort`) и пробы дорог предпроверки.
 */

/** Задержка чтения сценария: первый вызов после взвода ждёт `hold`, остальные идут сразу. */
const gate = vi.hoisted(() => ({ hold: null as (() => Promise<unknown>) | null }));
vi.mock('../../conductor/scenario/index.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../conductor/scenario/index.ts')>();
  return {
    ...real,
    resolveScenario: async (...args: Parameters<typeof real.resolveScenario>) => {
      const hold = gate.hold;
      gate.hold = null;
      if (hold) await hold();
      return real.resolveScenario(...args);
    },
  };
});

let root: string;
let s: Stand | undefined;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'core-lead-race-'));
});
afterAll(async () => {
  await s?.stop();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const proof = async (): Promise<CommandProof> => ({
  token: 'core',
  nonce: 'valid',
  peer: 'clear',
  signature: 'absent',
});

const lines = (t: LiveTask): JournalLine[] => readJournalLines(t.dir, t.taskId).lines;
const seqOf = (t: LiveTask, pred: (l: JournalLine) => boolean): number | undefined =>
  lines(t).find(pred)?.seq;

function command(t: LiveTask, kind: string, fields: unknown): CommandEnvelope {
  return {
    cmdId: newId(),
    kind,
    target: { taskId: t.taskId },
    fields: fields as CommandEnvelope['fields'],
    proof: {},
  } as CommandEnvelope;
}

/**
 * Задача ведущего класса S до вопроса карточки: разведка заявила карту одного файла, разбор —
 * карточку. `wrap` подменяет крючки ведущего (тест перезапуска взводит пересчёт только после
 * подъёма ядра).
 */
async function standUp(
  tag: string,
  wrap: (lead: ConductorHooks) => ConductorHooks = (lead) => lead,
): Promise<{ split: SplitEnv; layout: CoreHomeLayout; t: () => LiveTask }> {
  await s?.stop();
  s = undefined;
  const layout = layoutOf(join(root, `home-${tag}`));
  const split = testEnv(join(root, `library-${tag}`));
  const deps = {
    registry: {
      live: (id: string) => (s && id === s.taskId ? s.task : undefined),
      mask: (text: string) => ({ text }),
    },
    layout,
    // Реестр профиля: прогон тестов над всем репозиторием — файл карты покрыт, класс остаётся S.
    verifier: {
      profile: {
        profileOf: async () => ({
          value: {
            registry: { units: {}, checks: [{ id: 'test', class: 'test-runner', cwd: '' }] },
          },
        }),
      },
    },
  } as unknown as ConductorWiringDeps;
  s = await stand(
    { id: 'lead', version: 2 },
    {
      estimate: true,
      model: { 'recon:0': 'hold' },
      claims: {
        'recon:0': {
          map: {
            lines: ['the price formatter lives in src'],
            files: [{ path: 'src/format.ts', why: 'touched' }],
            tests: [],
            owners: [],
          },
        },
      },
    },
    [wrap(leadHooksWith(deps, () => split))],
  );
  const t = (): LiveTask => s!.task;
  await s.until(() => s!.port.sessions.size === 1);
  const recon = Object.entries(t().state.steps).find(([, r]) => r.stepDefId === 'recon')![0];
  s.port.act(recon, 'claim');
  await s.until(() => openAsk(t(), 'intake:') !== undefined);
  await s.until(() =>
    Object.values(t().state.steps).some((r) => r.stepDefId === 'intake' && r.state === 'done'),
  );
  expect(lastClassDecision(t())?.class).toBe('S');
  expect(t().state.splits).toEqual({});
  return { split, layout, t };
}

const planSkipped = (t: LiveTask): boolean =>
  Object.values(t.state.steps).some((r) => r.stepDefId === 'plan' && r.state === 'skipped');

describe('lead S task: a core restart between the plan skip and the split (D6 residual)', () => {
  it('the resumed loop re-checks the split due on the estimate wait and proposes the solo split', async () => {
    let armed = false;
    const { split, layout, t } = await standUp('restart', (lead) => ({
      ...lead,
      // Пересчёт взведён только в поднятом заново ядре: первое ядро — то, что «упало» до деления.
      onEstimateWait: async (id) => {
        if (armed) await lead.onEstimateWait?.(id);
      },
    }));
    // Ответ без среды деления: карточка записана, план пропущен, деления нет — так оставляет
    // журнал ядро, снятое между пропуском плана и делением.
    const yes = await processCommand(
      t(),
      command(t(), 'answer', {
        askId: openAsk(t(), 'intake:')!,
        answer: INTAKE_ANSWERS.ru.confirm,
      }),
      proof,
      commandEnv({ layout }),
    );
    expect(yes).toMatchObject({ status: 'applied', outcome: { lead: 'confirm' } });
    await s!.until(() => planSkipped(t()));
    expect(t().state.splits).toEqual({});
    expect(t().state.task).toBe('estimating');

    await s!.restart(() => {
      armed = true;
    });
    await s!.until(() => Object.keys(t().state.splits).length > 0, 3_000).catch(() => undefined);
    const proposed = lines(t()).filter(
      (l): l is JournalLine<'split.proposed'> => l.kind === 'split.proposed',
    );
    expect(proposed.map((l) => [l.data.by, l.data.units.length])).toEqual([['core', 1]]);
    expect(t().state.task).toBe('awaiting-launch');
    expect(openAsk(t(), 'split:')).toBeDefined();

    const go = await processCommand(
      t(),
      command(t(), 'approve-split', { splitId: proposed[0]!.data.splitId }),
      proof,
      commandEnv({ layout, split }),
    );
    expect(go).toMatchObject({ status: 'applied' });
    await s!.until(() => s!.port.opened.some((x) => x.def.id === 'work'), 3_000);
    expect(t().state.task).toBe('running');
    await s!.stop();
    s = undefined;
  });
});

describe('lead S task: the intake confirm races the idle conductor loop (D6)', () => {
  it('the plan skipped inside the confirm still gets the solo split; launch runs the work step', async () => {
    // Разбор заявил карточку; запрос — проза, поэтому ОДИН вопрос карточки, и цикл ждёт ответа.
    const { split, layout, t } = await standUp('race');
    const cmdEnv = commandEnv({ layout, split });

    const askId = openAsk(t(), 'intake:')!;
    // Окно гонки задано тестом: чтение сценария внутри применения ответа стоит, пока цикл не
    // пропустит план, — порядок не зависит от планировщика и скорости диска.
    gate.hold = () => s!.until(() => planSkipped(t()), 10_000);
    const yes = await processCommand(
      t(),
      command(t(), 'answer', { askId, answer: INTAKE_ANSWERS.ru.confirm }),
      proof,
      cmdEnv,
    );
    expect(yes).toMatchObject({ status: 'applied', outcome: { lead: 'confirm' } });
    // Путь D6: план пропущен циклом ВНУТРИ применения ответа (до `command.applied`).
    const skipped = seqOf(
      t(),
      (l) =>
        l.kind === 'step.ended' &&
        (l as JournalLine<'step.ended'>).data.outcome === 'skipped' &&
        t().state.steps[(l as JournalLine<'step.ended'>).data.stepId]?.stepDefId === 'plan',
    );
    const applied = seqOf(t(), (l) => l.kind === 'command.applied');
    expect(skipped).toBeDefined();
    expect(skipped!).toBeLessThan(applied!);

    // Деление «одна единица» от ядра — и вопрос запуска; без него оценка молчала бы до таймаута.
    await s!.until(() => Object.keys(t().state.splits).length > 0, 3_000).catch(() => undefined);
    const proposed = lines(t()).filter(
      (l): l is JournalLine<'split.proposed'> => l.kind === 'split.proposed',
    );
    expect(proposed.map((l) => [l.data.by, l.data.units.length])).toEqual([['core', 1]]);
    expect(t().state.task).toBe('awaiting-launch');
    const launch = openAsk(t(), 'split:');
    expect(launch).toBeDefined();

    const splitId = proposed[0]!.data.splitId;
    const go = await processCommand(t(), command(t(), 'approve-split', { splitId }), proof, cmdEnv);
    expect(go).toMatchObject({ status: 'applied' });
    // Дирижёр снова решает: план уже пропущен, следующий шаг — работа.
    await s!.until(() => s!.port.opened.some((x) => x.def.id === 'work'), 3_000);
    expect(t().state.task).toBe('running');
  });
});
