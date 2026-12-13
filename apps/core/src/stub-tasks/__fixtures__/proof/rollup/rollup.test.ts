import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { afterAll, describe, expect, it } from 'vitest';
import { CREATED, fakeClock } from '../../../../journal/__fixtures__/journal-harness.ts';
import { NO_MASK } from '../../../../journal/journal.types.ts';
import { genesisHash } from '../../../../journal/line.ts';
import { openWriter } from '../../../../journal/writer.ts';
import { newId } from '../../../../lib/ids/uuidv7.ts';
import { stepFactsOf } from '../step-facts.ts';
import { econSamplesOf } from './econ-samples.ts';
import { loadLeg, loadRuns, localLegOf, why } from './load.ts';
import { renderMarkdown } from './render.ts';
import { econOf, rollupOf } from './rollup.ts';
import type { Metric, ReadLines, Rollup, RunJson } from './rollup.types.ts';
import { maxParallelOf } from './run-facts.ts';

/**
 * Сводка P14 на маленьких синтетических каталогах прогонов (кейс core-proof-* в группе
 * `core-proof`). Каталоги — как у `collect.mjs`: `run.json`, `task/journal.jsonl`,
 * `children/<id>/journal.jsonl`. Журнал читается построчным JSON: строки собраны без полей схемы
 * (её держит писатель журнала, читателя ядра — его тесты и прогон по настоящим каталогам P6);
 * здесь судится сама сводка — выбор прогонов, счёт, пороги, вывод.
 */

const ROOT = mkdtempSync(join(tmpdir(), 'rollup-'));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

// Как читатель ядра: файла нет — пустой список, не ошибка.
const jsonl: ReadLines = (dir) =>
  existsSync(join(dir, 'journal.jsonl'))
    ? readFileSync(join(dir, 'journal.jsonl'), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((raw) => JSON.parse(raw) as JournalLine)
    : [];

type Raw = {
  kind: string;
  data: Record<string, unknown>;
  at: number;
  stepId?: string;
  unitId?: string;
};
const L = (
  kind: string,
  at: number,
  data: Record<string, unknown> = {},
  env: { stepId?: string; unitId?: string } = {},
): Raw => ({ kind, data, at, ...env });
const writeJournal = (dir: string, taskId: string, lines: Raw[]) => {
  mkdirSync(dir, { recursive: true });
  const text = lines
    .map((l, i) =>
      JSON.stringify({
        v: 1,
        seq: i + 1,
        at: l.at,
        mono: l.at,
        bootId: 'b',
        taskId,
        ...(l.unitId ? { unitId: l.unitId } : {}),
        ...(l.stepId ? { stepId: l.stepId } : {}),
        kind: l.kind,
        actor: 'core',
        data: l.data,
      }),
    )
    .join('\n');
  writeFileSync(join(dir, 'journal.jsonl'), `${text}\n`);
};
const usage = (sessionId: string, messageId: string, at: number, u: Record<string, number> = {}) =>
  L('turn.usage', at, {
    sessionId,
    messageId,
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cacheWrite1h: 0,
    output: 0,
    routeId: 'stub',
    model: 'opus',
    subagent: false,
    parentSessionId: null,
    remainder: false,
    ...u,
  });
/** Суд ступени в форме `tierDecisionBody` (economy/records.ts): `cause`/`atCeiling` — в выходе. */
const tier = (
  at: number,
  stepKind: string,
  out: Record<string, unknown> = {},
  env: { stepId?: string } = {},
) =>
  L(
    'decision',
    at,
    {
      class: 'tier',
      output: {
        role: stepKind === 'work' ? 'implement' : stepKind,
        model: null,
        effort: 'high',
        cause: null,
        atCeiling: false,
        promotion: null,
        learnedKey: { stepKind },
        ...out,
      },
    },
    env,
  );
const schedule = (at: number, stepId: string, grant: string[], holder: string | null = null) =>
  L(
    'decision',
    at,
    {
      class: 'schedule',
      output: grant.length
        ? { grant, ticketId: `tk-${stepId}`, routeId: 'r', order: [] }
        : { grant, ticketId: null, routeId: 'r', reason: 'contended: held', holder, order: [] },
    },
    { stepId },
  );

interface RunSpec {
  task: string;
  author: string;
  classified: string | null;
  startedAt?: number;
  budgetAnswer?: string;
  spent?: number;
  child?: boolean;
  passed?: boolean;
  /** Поля `run.json` сверх умолчаний: пресет, флаги, блок solo ноги P7, дерево кода. */
  runExtra?: Partial<RunJson>;
  /** Шаги вместо умолчательных (работа, ядро, пропуск): сеанс — только у шага с `model`. */
  steps?: SpecStep[];
  /** Лишние единицы сверх одной (`unit.created`). */
  extraUnits?: number;
  /** Конец задачи, мс журнала: от него зависит `wallMs`. */
  endedAt?: number;
}

interface SpecStep {
  kind: string;
  model?: string | null;
  /** Модель, поданная CLI; нет — как просили. */
  served?: string | null;
  startedAt: number;
  endedAt: number;
}

/** Шаги спецификации: начало, сеанс (если назван `model`) с расходом, конец. */
function specStepLines(s: RunSpec, steps: readonly SpecStep[]): Raw[] {
  return steps.flatMap((st, i) => [
    L('step.started', st.startedAt, { stepId: `x${i}`, unitId: 'u1', stepKind: st.kind, round: 0 }),
    ...(st.model
      ? [
          L('session.started', st.startedAt + 1, {
            sessionId: `xs${i}`,
            stepId: `x${i}`,
            adapter: 'claude',
            modelAsked: st.model,
            modelServed: st.served === undefined ? st.model : st.served,
            effort: 'high',
            resumeOf: null,
          }),
          usage(`xs${i}`, `xm${i}`, st.startedAt + 2, { output: i === 0 ? (s.spent ?? 0) : 0 }),
          L('session.transition', st.endedAt - 1, {
            sessionId: `xs${i}`,
            event: 'exited',
            from: 'starting',
            to: 'ended',
          }),
        ]
      : []),
    L('step.ended', st.endedAt, { stepId: `x${i}`, outcome: 'done' }),
  ]);
}

/** Задача: вопрос постановки и запуска, шаг модели (с правкой), шаг ядра, пропущенный шаг. */
function parentLines(s: RunSpec): Raw[] {
  const lines: Raw[] = [
    L('task.created', 1_000),
    L('human.asked', 2_000, { askId: 'a-intake', source: 'intake' }),
    L('human.answered', 3_000, { askId: 'a-intake', answer: 'ok', channel: 'panel' }),
    L('human.asked', 4_000, { askId: 'a-launch', source: 'launch' }),
    L('human.answered', 6_000, { askId: 'a-launch', answer: 'approve-split', channel: 'panel' }),
  ];
  if (s.classified)
    lines.push(L('decision', 6_500, { class: 'classify', output: { class: s.classified } }));
  lines.push(L('unit.created', 7_000, { unitId: 'u1' }));
  for (let i = 0; i < (s.extraUnits ?? 0); i += 1)
    lines.push(L('unit.created', 7_001 + i, { unitId: `ux${i}` }));
  if (s.steps) lines.push(...specStepLines(s, s.steps));
  else
    lines.push(
      L('step.started', 8_000, { stepId: 'w1', unitId: 'u1', stepKind: 'work', round: 0 }),
      // Шаг ядра начат до суда ступени шага модели: суд без stepId всё равно достаётся шагу
      // своего вида. Эскалация у потолка и подъём — в форме records.ts.
      L('step.started', 8_100, { stepId: 'g1', unitId: 'u1', stepKind: 'final-gate', round: 0 }),
      tier(8_200, 'work', {
        cause: { stepId: 'w0', seq: 3, recordId: null, why: 'red-check' },
        atCeiling: true,
        promotion: { rungs: 1, evidence: [] },
      }),
      // Одно ожидание места: смена держателя — ещё строка, место — закрывает его.
      schedule(8_300, 'w1', []),
      schedule(8_400, 'w1', [], 'other-task'),
      schedule(8_500, 'w1', ['u1']),
      L('session.started', 9_000, {
        sessionId: 's1',
        stepId: 'w1',
        adapter: 'claude',
        modelAsked: null,
        effort: 'high',
        resumeOf: null,
      }),
      usage('s1', 'm1', 10_000, { input: 100, cacheWrite: 1_000 }),
      usage('s1', 'm2', 20_000, { input: 10, cacheRead: 1_000, cacheWrite: 50 }),
      usage('s1', 'm3', 30_000, {
        input: 10,
        cacheRead: 1_050,
        cacheWrite: 60,
        output: s.spent ?? 0,
      }),
      L('tool.event', 31_000, { sessionId: 's1', parentToolUseId: null, effectClass: 'edit' }),
      L('step.ended', 40_000, { stepId: 'w1', outcome: 'done' }),
      L('step.ended', 41_000, { stepId: 'g1', outcome: 'failed' }),
      L('step.started', 42_000, { stepId: 'f1', unitId: 'u1', stepKind: 'fix', round: 0 }),
      L('step.ended', 42_500, { stepId: 'f1', outcome: 'skipped' }),
      L('step.started', 43_000, { stepId: 'g2', unitId: 'u1', stepKind: 'final-gate', round: 1 }),
      L('step.ended', 44_000, { stepId: 'g2', outcome: 'done' }),
    );
  if (s.budgetAnswer)
    lines.push(
      L('human.asked', 45_000, { askId: 'a-budget', source: 'budget' }),
      L('human.answered', 46_000, { askId: 'a-budget', answer: s.budgetAnswer, channel: 'panel' }),
    );
  lines.push(
    L('signal', 47_000, { signal: 'window' }),
    L('task.ended', s.endedAt ?? 60_000, { outcome: 'done' }),
  );
  return lines;
}

function writeRun(armDir: string, s: RunSpec, name = `${s.task}-${s.startedAt ?? 1}`): string {
  const dir = join(armDir, name);
  writeJournal(join(dir, 'task'), 't', parentLines(s));
  if (s.child)
    writeJournal(join(dir, 'children', 'c1'), 'c1', [
      L('task.created', 50_000),
      L('step.started', 50_100, { stepId: 'cw', unitId: 'cu', stepKind: 'work', round: 0 }),
      tier(50_150, 'work', { model: 'sonnet' }, { stepId: 'cw' }),
      L('session.started', 50_200, {
        sessionId: 'cs',
        stepId: 'cw',
        adapter: 'claude',
        modelAsked: 'sonnet',
        effort: 'medium',
        resumeOf: null,
      }),
      usage('cs', 'cm', 50_300, { input: 5_000 }),
      L('step.ended', 50_400, { stepId: 'cw', outcome: 'done' }),
    ]);
  const run = {
    version: 1,
    arm: 'base',
    road: 'launch',
    libraryTask: s.task,
    coreTaskId: 't',
    class: s.author,
    kind: 'code',
    stop: 'mr',
    startedAt: s.startedAt ?? 1,
    budget: { tokens: 3_000, minutes: 40 },
    setupCmdIds: [],
    provenance: { treeSha: 'a'.repeat(40) },
    evaluation: { passed: s.passed ?? true },
    verdict: { passed: s.passed ?? true },
    ...s.runExtra,
  };
  writeFileSync(join(dir, 'run.json'), JSON.stringify(run));
  return dir;
}

function arm(name: string, specs: RunSpec[]): string {
  const dir = join(ROOT, name);
  for (const s of specs) writeRun(dir, s);
  return dir;
}

/** Прогон ноги «один агент», выдерживающий её условия: пресет solo, пункты зелёные, один шаг Opus. */
const soloSpec = (over: Partial<RunSpec> = {}): Partial<RunSpec> => ({
  runExtra: {
    preset: 'solo',
    solo: { scenario: 'solo@1', checks: [{ what: 'prompt', ok: true }] },
  },
  steps: [
    { kind: 'work', model: 'opus', served: 'claude-opus-5-5', startedAt: 8_000, endedAt: 40_000 },
    { kind: 'final-gate', startedAt: 41_000, endedAt: 44_000 },
  ],
  ...over,
});
/** Прогон ноги «запасной ход»: наложение настройки назначено, шаги модели идут по одному. */
const fallbackSpec = (over: Partial<RunSpec> = {}): Partial<RunSpec> => ({
  runExtra: { flags: { configOverlay: 'queue-sessionSlots-1.json' } },
  steps: [
    { kind: 'work', model: 'opus', startedAt: 8_000, endedAt: 20_000 },
    { kind: 'work', model: 'opus', startedAt: 21_000, endedAt: 40_000 },
  ],
  ...over,
});

const roll = (dir: string, legs = {}): Rollup => {
  const { input, runs } = loadRuns(dir, jsonl);
  return rollupOf(input, runs, legs);
};
const metricOf = (r: Rollup, id: number, name: string): Metric => {
  const m = r.items.find((i) => i.id === id)?.metrics.find((x) => x.name.startsWith(name));
  if (!m) throw new Error(`no metric ${id} ${name}`);
  return m;
};
const tasks = (n: number, f: (i: number) => Partial<RunSpec> = () => ({})): RunSpec[] =>
  Array.from({ length: n }, (_, i) => ({
    task: `t-${String(i).padStart(2, '0')}`,
    author: 'S',
    classified: 'S',
    ...f(i),
  }));

describe('P14 rollup: runs → numbers.{json,md}', () => {
  it('one run per task in an arm (the latest), a frozen package by its manifest', () => {
    const dir = arm('pick', [
      { task: 'a', author: 'S', classified: 'S', startedAt: 5 },
      { task: 'a', author: 'S', classified: 'XL', startedAt: 9 },
      { task: 'b', author: 'M', classified: 'M', startedAt: 1 },
    ]);
    const r = roll(dir);
    expect(r.input).toMatchObject({ kind: 'arm', arm: 'pick', superseded: 1 });
    expect(r.tasks.map((t) => [t.libraryId, t.run, t.classifierClass])).toEqual([
      ['a', 'a-9', 'XL'],
      ['b', 'b-1', 'M'],
    ]);
    writeFileSync(
      join(dir, 'MANIFEST.json'),
      JSON.stringify({ arm: 'base', runs: [{ runDir: 'a-5' }] }),
    );
    const frozen = roll(dir);
    expect(frozen.input).toMatchObject({ kind: 'frozen', arm: 'base', superseded: 0 });
    expect(frozen.tasks.map((t) => t.run)).toEqual(['a-5']);
  });

  it('#1 below 20 tasks is «не доказано (n=19)» with no number; at 20 the agreement shows', () => {
    const few = roll(arm('c19', tasks(19)));
    const m19 = metricOf(few, 1, 'совпадение класса');
    expect(m19).toMatchObject({ n: 19, status: 'not-proven', value: null, observed: 1 });
    const md = renderMarkdown(few);
    expect(md).toContain('- совпадение класса: не доказано (n=19)');
    // Шагов 57, но из 19 задач: доля по шагам тоже ждёт 20 задач.
    expect(metricOf(few, 4, 'доля шагов-переделок')).toMatchObject({
      n: 57,
      tasks: 19,
      status: 'not-proven',
      value: null,
    });
    expect(md).toContain('- доля шагов-переделок (круг > 0): не доказано (n=57, задач 19)');
    const twenty = roll(
      arm(
        'c20',
        tasks(20, (i) => ({ classified: i < 5 ? 'XL' : i < 6 ? null : 'S' })),
      ),
    );
    // Шестая задача без суда класса — вне пар: 19 пар, ещё не доказано.
    expect(metricOf(twenty, 1, 'совпадение класса')).toMatchObject({ n: 19, status: 'not-proven' });
    const all = roll(
      arm(
        'c20c',
        tasks(20, (i) => ({
          classified: i < 5 ? 'XL' : i === 5 ? 'M' : 'S',
          author: i === 5 ? 'L' : 'S',
        })),
      ),
    );
    expect(metricOf(all, 1, 'совпадение класса')).toMatchObject({
      n: 20,
      status: 'measured',
      value: 0.7,
    });
    expect(metricOf(all, 1, 'класс ядра ниже метки')).toMatchObject({ value: 0.05 });
    expect(renderMarkdown(all)).toContain('- совпадение класса: 70.0 % (n=20)');
    expect(renderMarkdown(all)).toContain(
      '- доля шагов-переделок (круг > 0): 33.3 % (n=60, задач 20)',
    );
  });

  it('counts the XL children with the parent; first pass skips skipped steps; rung of a core step', () => {
    const r = roll(arm('kids', [{ task: 'x', author: 'S', classified: 'XL', child: true }]));
    expect(r.tasks[0]).toMatchObject({ journals: 2, sessions: 2, steps: 4, skipped: 1, rework: 1 });
    // Токены бюджета: родитель 100+1000 + 10+50 + 10+60, ребёнок 5000.
    expect(r.tasks[0]!.spentTokens).toBe(6_230);
    const names = r.items.find((i) => i.id === 3)!.metrics.map((m) => `${m.name}=${m.observed}`);
    expect(names).toContain('первый круг, роль implement=1');
    // Проверка ядра первого круга провалилась: 0 из 1; пропущенный fix не попытка.
    expect(names).toContain('первый круг, роль final-gate=0');
    expect(names.some((n) => n.startsWith('первый круг, роль fix'))).toBe(false);
    expect(names).toContain('первый круг implement × XL × модель CLI по умолчанию / high=1');
    expect(names).toContain('первый круг implement × XL × sonnet / medium=1');
    expect(names).toContain('первый круг final-gate × XL × шаг ядра, без модели=0');
    // Шагов модели 2 (w1 родителя, cw ребёнка), шаги ядра в знаменатель не идут.
    expect(metricOf(r, 3, 'доля шагов модели с эскалацией')).toMatchObject({
      n: 2,
      tasks: 1,
      observed: 0.5,
    });
    expect(metricOf(r, 3, 'доля шагов модели с подъёмом')).toMatchObject({ n: 2, observed: 0.5 });
    // Ожидание со сменой держателя и место после него — одно ожидание.
    expect(metricOf(r, 5, 'ожиданий места на задачу')).toMatchObject({ n: 1, observed: 1 });
  });

  it('tier lines pair by step id; the first decision wins; a refused wait line is no rung; session model first', () => {
    const facts = stepFactsOf(
      [
        L('step.started', 1, { stepId: 'w1', unitId: 'u', stepKind: 'work', round: 1 }),
        L('step.started', 2, { stepId: 'g1', unitId: 'u', stepKind: 'final-gate', round: 0 }),
        tier(
          3,
          'work',
          {
            model: 'sonnet',
            effort: 'high',
            cause: { why: 'lowered-failure' },
            atCeiling: false,
            promotion: { rungs: 2 },
          },
          { stepId: 'w1' },
        ),
        L('session.started', 4, {
          sessionId: 's',
          stepId: 'w1',
          modelAsked: 'opus',
          effort: 'xhigh',
        }),
        // Повтор после ожидания окна: второй суд того же шага ничего не переписывает и не
        // достаётся шагу ядра g1.
        tier(5, 'work', { role: 'review', model: 'haiku' }, { stepId: 'w1' }),
        // Отказ ожидания: шаг в выходе, без конверта — ступенью не считается.
        tier(6, 'work', { refused: true, stepId: 'g1', role: 'implement' }),
        L('step.started', 7, { stepId: 'w2', unitId: 'u2', stepKind: 'work', round: 0 }),
        L('step.started', 8, { stepId: 'w3', unitId: 'u3', stepKind: 'work', round: 0 }),
        // Шаг в выходе (без конверта) решает, хоть поздний w3 того же вида и ждёт суда.
        tier(9, 'work', { model: 'opus', stepId: 'w2' }),
      ].map((l, i) => ({ ...l, seq: i + 1 }) as unknown as JournalLine),
    );
    const by = Object.fromEntries(facts.map((f) => [f.stepId, f]));
    expect(by.w1).toMatchObject({
      role: 'implement',
      model: 'opus',
      effort: 'xhigh',
      escalation: { why: 'lowered-failure', atCeiling: false },
      promotion: 2,
    });
    expect(by.g1).toMatchObject({
      role: 'final-gate',
      model: null,
      escalation: null,
      promotion: 0,
    });
    expect(by.w2).toMatchObject({ role: 'implement', model: 'opus' });
    expect(by.w3).toMatchObject({ model: null });
  });

  it('parallel = CLI sessions alive at once across journals; a hand-over in the same ms, an unended session, a step waiting for a seat do not count', () => {
    const s = (id: string, from: number, to: number | null, end: 'ended' | 'lost' = 'ended') => {
      const lines = [L('session.started', from, { sessionId: id, stepId: `st-${id}` })];
      lines.push(
        L('session.transition', from + 0.5, {
          sessionId: id,
          event: 'spawned',
          from: 'starting',
          to: 'live',
        }),
      );
      if (to !== null)
        lines.push(
          L('session.transition', to, { sessionId: id, event: 'exited', from: 'live', to: end }),
        );
      return lines;
    };
    const run = (...sessions: Raw[][]) =>
      maxParallelOf([sessions.flat().sort((a, b) => a.at - b.at) as unknown as JournalLine[]]);
    expect(run(s('a', 0, 10), s('b', 10, 20))).toBe(1);
    expect(run(s('a', 0, 10), s('b', 5, 20, 'lost'))).toBe(2);
    expect(run(s('a', 0, 10), s('x', 6, null))).toBe(1);
    // Сеанс без конца, начатый после пика, пик не трогает: a и b шли вдвоём.
    expect(run(s('a', 0, 10), s('b', 1, 3), s('x', 5, null))).toBe(2);
    // Дети XL: сеансы в разных журналах тоже параллель.
    expect(maxParallelOf([s('a', 0, 10), s('b', 5, 20)] as unknown as JournalLine[][])).toBe(2);
    // Одно место: три шага начаты сразу и ждут места, сеансы идут по одному — параллель 1.
    const waiting = [
      L('step.started', 0, { stepId: 'st-a' }),
      L('step.started', 0, { stepId: 'st-b' }),
      L('step.started', 0, { stepId: 'st-c' }),
    ];
    expect(run(waiting, s('a', 1, 10), s('b', 10, 20), s('c', 20, 30))).toBe(1);
  });

  it('parallel steps of one kind: each tier decision goes to the latest step still without one', () => {
    const facts = stepFactsOf(
      [
        L('step.started', 1, { stepId: 'wa', unitId: 'ua', stepKind: 'work', round: 0 }),
        L('step.started', 2, { stepId: 'wb', unitId: 'ub', stepKind: 'work', round: 0 }),
        tier(3, 'work', { model: 'opus' }),
        tier(4, 'work', { model: 'sonnet' }),
      ].map((l, i) => ({ ...l, seq: i + 1 }) as unknown as JournalLine),
    );
    expect(facts.map((f) => [f.stepId, f.model])).toEqual([
      ['wa', 'sonnet'],
      ['wb', 'opus'],
    ]);
  });

  it('#6 spend over the estimate and the human answer; #7 launch → confirm is the launch answer', () => {
    const r = roll(
      arm(
        'spend',
        tasks(20, (i) => ({
          budgetAnswer: i % 2 ? 'Продлить срок' : 'Остановить шаг',
          spent: 2_000,
        })),
      ),
    );
    // Расход 1230 + 2000 вывода = 3230 токенов при оценке 1500 (бюджет 3000 / 2): сверх бюджета.
    expect(metricOf(r, 6, 'медиана расход / оценка')).toMatchObject({ n: 20, value: 2.1533 });
    expect(metricOf(r, 6, 'доля задач сверх бюджета')).toMatchObject({ value: 1 });
    expect(metricOf(r, 6, 'доля вопросов бюджета с ответом')).toMatchObject({ n: 20, value: 1 });
    expect(r.items.find((i) => i.id === 6)!.tables[0]!.rows).toEqual([
      ['Остановить шаг', 10],
      ['Продлить срок', 10],
    ]);
    expect(metricOf(r, 7, 'медиана запуск → подтверждение')).toMatchObject({ n: 20, value: 5_000 });
    expect(metricOf(r, 7, 'медиана запуск → первый вопрос')).toMatchObject({ value: 1_000 });
    expect(metricOf(r, 7, 'вопросов «launch» на задачу')).toMatchObject({ value: 1 });
  });

  it('legs: absent ⇒ «не проверено — нет прогона …»; solo pairs by library id', () => {
    const base = arm('legs', tasks(3));
    const r = roll(base);
    expect(metricOf(r, 2, 'пары с базой')).toMatchObject({
      status: 'not-checked',
      why: 'нет прогона P7 solo',
    });
    expect(metricOf(r, 8, 'задержка SSE')).toMatchObject({
      status: 'not-checked',
      why: 'нужен замер панели',
    });
    expect(metricOf(r, 11, 'медиана свежести ленты')).toMatchObject({
      status: 'not-checked',
      why: 'нет прогона P11',
    });
    expect(renderMarkdown(r)).toContain('- пары с базой: не проверено — нет прогона P7 solo');
    const solo = loadRuns(
      arm(
        'solo',
        tasks(2, () => ({ passed: false, ...soloSpec() })),
      ),
      jsonl,
    ).runs;
    const paired = roll(base, { solo });
    expect(metricOf(paired, 2, 'доля пар, где база не хуже')).toMatchObject({
      n: 2,
      status: 'not-proven',
      observed: 1,
    });
  });

  it('#11 from the P11 arm: run.local slots/feed of own-model runs; the fake runner is no measurement', () => {
    const p11 = (name: string, local: Record<string, unknown>, at: number) => {
      const dir = writeRun(join(ROOT, name), {
        task: 'p11',
        author: 'S',
        classified: 'S',
        startedAt: at,
      });
      const run = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'));
      writeFileSync(join(dir, 'run.json'), JSON.stringify({ ...run, local }));
    };
    const base = join(ROOT, 'legs');
    p11(
      'local',
      {
        mode: 'real',
        slots: { measured: true, ok: false, idle: 2, total: 30, requests: 4 },
        feed: { measured: true, medianMs: 180, maxMs: 900, busy: 12, detail: 'медиана 180 мс' },
        model: { file: 'C:\\models\\x.gguf' },
      },
      1,
    );
    const own = roll(base, { local: localLegOf(join(ROOT, 'local')) });
    expect(metricOf(own, 11, 'медиана свежести ленты')).toMatchObject({
      n: 1,
      status: 'measured',
      value: 180,
    });
    expect(metricOf(own, 11, 'лишних опросов /slots')).toMatchObject({ n: 1, value: 2 });
    expect(renderMarkdown(own)).not.toContain('models');
    p11(
      'local-dry',
      { mode: 'fake', slots: { idle: 0 }, feed: { measured: true, medianMs: 1 } },
      1,
    );
    expect(
      metricOf(roll(base, { local: localLegOf(join(ROOT, 'local-dry')) }), 11, 'лишних опросов'),
    ).toMatchObject({ status: 'not-checked', why: 'только подставная модель (local-dry)' });
    p11(
      'local-quiet',
      {
        mode: 'real',
        slots: { measured: false, idle: 0, reason: 'журнал сервера без запросов' },
        // Строка «не измерено» не замер, даже если число в ней есть.
        feed: { measured: false, medianMs: 7, detail: 'лента ни разу не застала запрос в полёте' },
      },
      1,
    );
    const quiet = roll(base, { local: localLegOf(join(ROOT, 'local-quiet')) });
    expect(metricOf(quiet, 11, 'лишних опросов')).toMatchObject({
      status: 'not-checked',
      why: 'журнал сервера без запросов',
    });
    expect(metricOf(quiet, 11, 'медиана свежести')).toMatchObject({
      why: 'лента ни разу не застала запрос в полёте',
    });
    // Два прогона: опросы — худший прогон, а не сумма (n считает прогоны); причина из run.json — без пути.
    const two = join(ROOT, 'local-two');
    for (const [task, idle] of [
      ['p-a', 1],
      ['p-b', 3],
    ] as const) {
      const d = writeRun(two, { task, author: 'S', classified: 'S' });
      const run = JSON.parse(readFileSync(join(d, 'run.json'), 'utf8'));
      const feed = { measured: false, detail: "нет снимков в C:\\Users\\O'Neil\\run x\\feed.log" };
      writeFileSync(
        join(d, 'run.json'),
        JSON.stringify({ ...run, local: { mode: 'real', slots: { measured: true, idle }, feed } }),
      );
    }
    const both = roll(base, { local: localLegOf(two) });
    expect(
      metricOf(both, 11, 'лишних опросов /slots в простое (наибольшее за прогон)'),
    ).toMatchObject({ n: 2, value: 3 });
    expect(metricOf(both, 11, 'медиана свежести')).toMatchObject({ why: 'нет снимков в <путь>' });
  });

  it('a run without a readable journal stays in the table, out of n; a broken run.json is named, not fatal', () => {
    const dir = arm(
      'holes',
      tasks(4, (i) => ({ budgetAnswer: 'Остановить шаг', child: i === 3 })),
    );
    // t-01: журнал удалён (читатель ядра отдаёт пустой список), t-02: журнал ребёнка битый,
    // t-03: у ребёнка c1 каталог есть, журнала нет — неполная задача, а не «ребёнок без данных».
    rmSync(join(dir, 't-01-1', 'task', 'journal.jsonl'));
    mkdirSync(join(dir, 't-02-1', 'children', 'c9'), { recursive: true });
    writeFileSync(join(dir, 't-02-1', 'children', 'c9', 'journal.jsonl'), '{bad\n');
    rmSync(join(dir, 't-03-1', 'children', 'c1', 'journal.jsonl'));
    mkdirSync(join(dir, 'zz-bad'));
    writeFileSync(join(dir, 'zz-bad', 'run.json'), '{oops');
    mkdirSync(join(dir, 'zz-anon'));
    writeFileSync(join(dir, 'zz-anon', 'run.json'), JSON.stringify({ coreTaskId: 't' }));
    const { input, runs, errors } = loadRuns(dir, jsonl);
    const r = rollupOf(input, runs, {}, errors);
    expect(r.input).toMatchObject({ uncounted: 3, superseded: 0, replaced: 0 });
    expect(r.tasks.map((t) => [t.libraryId, t.counted])).toEqual([
      ['t-00', true],
      ['t-01', false],
      ['t-02', false],
      ['t-03', false],
    ]);
    expect(metricOf(r, 4, 'доля задач с переделкой')).toMatchObject({ n: 1, observed: 1 });
    expect(metricOf(r, 6, 'вопросов бюджета на задачу')).toMatchObject({ n: 1 });
    // Оракул продолжения — тоже только на прогонах в счёте: журналы родителей t-02 и t-03
    // читаются, но их образцы в него не идут.
    expect(r.econ).toEqual(econOf(runs.filter((x) => x.name === 't-00-1')));
    expect(econOf(runs).samples.fresh).toBeGreaterThan(r.econ.samples.fresh);
    expect(r.errors).toEqual([
      expect.stringMatching(/^zz-anon: в run.json нет задачи библиотеки/),
      expect.stringMatching(/^zz-bad: run.json не читается — .*; прогон пропущен$/),
      't-01-1: нет журнала задачи — прогон вне чисел',
      expect.stringMatching(/^t-02-1: журнал ребёнка c9 не читается — .*; прогон вне чисел$/),
      't-03-1: нет журнала ребёнка c1 — прогон вне чисел',
    ]);
    const md = renderMarkdown(r);
    expect(md).toContain('Вне чисел: 3');
    expect(md).not.toContain(ROOT);
  });

  it('a crashed latest run gives way to the latest readable one, the same as a bad run.json; the rule is printed', () => {
    const dir = arm('crash', [
      { task: 'a', author: 'S', classified: 'S', startedAt: 3 },
      { task: 'a', author: 'S', classified: 'M', startedAt: 5 },
      { task: 'a', author: 'S', classified: 'XL', startedAt: 9 },
      { task: 'b', author: 'S', classified: 'S', startedAt: 1 },
      { task: 'b', author: 'S', classified: 'M', startedAt: 2 },
    ]);
    // a-9 упал без журнала, a-5 тоже (журнал ребёнка пуст) — берётся a-3; у b поздний run.json битый.
    rmSync(join(dir, 'a-9', 'task', 'journal.jsonl'));
    mkdirSync(join(dir, 'a-5', 'children', 'k'), { recursive: true });
    writeFileSync(join(dir, 'b-2', 'run.json'), '{oops');
    const { input, runs, errors } = loadRuns(dir, jsonl);
    const r = rollupOf(input, runs, {}, errors);
    expect(r.tasks.map((t) => [t.run, t.classifierClass, t.counted])).toEqual([
      ['a-3', 'S', true],
      ['b-1', 'S', true],
    ]);
    // 5 каталогов: 2 в счёте, a-9 и a-5 пропущены (оба позже взятого a-3 и нечитаемы), b-2 —
    // ошибка run.json. Каждый пропущенный назван своей причиной, не только самый поздний.
    expect(r.input).toMatchObject({ superseded: 0, replaced: 2, uncounted: 0 });
    expect(r.errors).toEqual([
      expect.stringMatching(/^b-2: run.json не читается/),
      'a-9: нет журнала задачи — прогон вне чисел',
      'a-9: вместо него взят прежний прогон a-3',
      'a-5: нет журнала ребёнка k — прогон вне чисел',
      'a-5: вместо него взят прежний прогон a-3',
    ]);
    const md = renderMarkdown(r);
    expect(md).toContain(
      'Правило выбора: на задачу — самый поздний читаемый прогон; каждый более поздний с непрочитанным журналом',
    );
    expect(md).toContain(
      'Пропущено поздних прогонов с непрочитанным журналом (вместо них взят прежний читаемый): 2.',
    );
    // Читаемого нет вовсе — поздний остаётся в таблице вне чисел.
    rmSync(join(dir, 'a-3', 'task', 'journal.jsonl'));
    const none = loadRuns(dir, jsonl);
    expect(none.runs.map((x) => [x.name, x.errors.length > 0])).toEqual([
      ['a-9', true],
      ['b-1', false],
    ]);
    expect(none.input).toMatchObject({ replaced: 0, superseded: 2 });
  });

  it('a leg run with no readable journal leaves the pairs and is named with its leg', () => {
    const base = join(ROOT, 'legs');
    const holes = (name: string, over: Partial<RunSpec>) => {
      const legDir = arm(
        name,
        tasks(3, () => ({ passed: false, ...over })),
      );
      rmSync(join(legDir, 't-02-1', 'task', 'journal.jsonl'));
      return loadRuns(legDir, jsonl).runs;
    };
    const r = roll(base, {
      solo: holes('solo-holes', soloSpec()),
      fallback: holes('fallback-holes', fallbackSpec()),
    });
    expect(metricOf(r, 2, 'доля пар, где база не хуже')).toMatchObject({ n: 2 });
    expect(metricOf(r, 10, 'доля пар')).toMatchObject({ n: 2 });
    expect(r.input.legUncounted).toEqual({ solo: 1, fallback: 1 });
    expect(r.errors).toEqual([
      'нога solo: t-02-1: нет журнала задачи — прогон вне чисел',
      'нога fallback: t-02-1: нет журнала задачи — прогон вне чисел',
    ]);
    expect(renderMarkdown(r)).toContain('Вне чисел в ноге solo: 1');
  });

  it('a leg that took an older run counts it on its own md line, not only in the errors', () => {
    const legDir = arm('solo-crash', [
      { task: 't-00', author: 'S', classified: 'S', startedAt: 1 },
      { task: 't-00', author: 'S', classified: 'S', startedAt: 2 },
      { task: 't-01', author: 'S', classified: 'S', startedAt: 1 },
    ]);
    rmSync(join(legDir, 't-00-2', 'task', 'journal.jsonl'));
    const leg = loadLeg('solo', legDir, jsonl);
    expect(leg.runs.map((x) => x.name)).toEqual(['t-00-1', 't-01-1']);
    expect(leg.replaced).toBe(1);
    expect(leg.errors).toEqual([
      'нога solo: t-00-2: нет журнала задачи — прогон вне чисел',
      'нога solo: t-00-2: вместо него взят прежний прогон t-00-1',
    ]);
    const base = loadRuns(join(ROOT, 'legs'), jsonl);
    const r = rollupOf(
      base.input,
      base.runs,
      { solo: leg.runs, legReplaced: { solo: leg.replaced } },
      leg.errors,
    );
    expect(r.input.legReplaced).toEqual({ solo: 1 });
    expect(renderMarkdown(r)).toContain(
      'В ноге solo пропущено поздних прогонов с непрочитанным журналом (вместо них взят прежний читаемый): 1.',
    );
    // Без замен строки нет.
    expect(renderMarkdown(roll(join(ROOT, 'legs')))).not.toContain('В ноге');
  });

  it('fallback leg: two overlapping model steps are out of the numbers with the parallel named; a serial run counts', () => {
    const base = arm('fb-base', tasks(2));
    const overlap = fallbackSpec({
      steps: [
        { kind: 'work', model: 'opus', startedAt: 8_000, endedAt: 30_000 },
        { kind: 'work', model: 'opus', startedAt: 20_000, endedAt: 40_000 },
      ],
    });
    const leg = arm('fb-leg', [
      { task: 't-00', author: 'S', classified: 'S', ...overlap },
      { task: 't-01', author: 'S', classified: 'S', ...fallbackSpec() },
    ]);
    const r = roll(base, { fallback: loadRuns(leg, jsonl).runs });
    expect(r.input.legUncounted).toEqual({ fallback: 1 });
    expect(r.errors).toEqual([
      'нога fallback: t-00-1: параллель 2, а запасной ход идёт одним агентом — прогон вне чисел',
    ]);
    expect(metricOf(r, 10, 'доля пар')).toMatchObject({ n: 1 });
  });

  it('fallback leg without an overlay is out of the numbers: the fallback was never switched on', () => {
    const base = arm('fb2-base', tasks(1));
    const leg = arm('fb2-leg', [
      { task: 't-00', author: 'S', classified: 'S', ...fallbackSpec({ runExtra: {} }) },
    ]);
    const r = roll(base, { fallback: loadRuns(leg, jsonl).runs });
    expect(r.input.legUncounted).toEqual({ fallback: 1 });
    expect(r.errors[0]).toContain('нет наложения настройки');
  });

  it('solo leg: a run that is not solo@1 is out of the pairs with its own reason; a valid one pairs', () => {
    const base = arm('solo-base', tasks(6));
    const withPlan = soloSpec({
      steps: [
        { kind: 'plan', startedAt: 7_500, endedAt: 7_900 },
        { kind: 'work', model: 'opus', startedAt: 8_000, endedAt: 40_000 },
      ],
    });
    const redCheck = soloSpec({
      runExtra: {
        preset: 'solo',
        solo: { scenario: 'solo@1', checks: [{ what: 'no-text', ok: false }] },
      },
    });
    const specs: Partial<RunSpec>[] = [
      soloSpec(),
      soloSpec({ runExtra: { ...soloSpec().runExtra, preset: 'lead' } }),
      withPlan,
      soloSpec({ extraUnits: 1 }),
      soloSpec({ steps: [{ kind: 'work', model: 'sonnet', startedAt: 8_000, endedAt: 40_000 }] }),
      redCheck,
    ];
    const leg = arm(
      'solo-variants',
      specs.map((s, i) => ({
        task: `t-${String(i).padStart(2, '0')}`,
        author: 'S',
        classified: 'S',
        ...s,
      })),
    );
    const r = roll(base, { solo: loadRuns(leg, jsonl).runs });
    expect(r.input.legUncounted).toEqual({ solo: 5 });
    expect(r.errors).toEqual([
      'нога solo: t-01-1: пресет lead, а нога solo — только прогон solo — прогон вне чисел',
      'нога solo: t-02-1: шаги не из сценария одного агента: plan — прогон вне чисел',
      'нога solo: t-03-1: единиц 2, а у одного агента одна — прогон вне чисел',
      'нога solo: t-04-1: модель не Opus: work sonnet/sonnet — прогон вне чисел',
      'нога solo: t-05-1: красные пункты solo: no-text — прогон вне чисел',
    ]);
    expect(metricOf(r, 2, 'доля пар, где база не хуже')).toMatchObject({ n: 1 });
  });

  it('solo leg without the run.json solo block is out of the numbers', () => {
    const base = arm('solo2-base', tasks(1));
    const leg = arm('solo2-leg', [
      { task: 't-00', author: 'S', classified: 'S', ...soloSpec({ runExtra: { preset: 'solo' } }) },
    ]);
    const r = roll(base, { solo: loadRuns(leg, jsonl).runs });
    expect(r.input.legUncounted).toEqual({ solo: 1 });
    expect(r.errors[0]).toContain('нет блока solo');
  });

  it('noise: repeat / base per task, the band is the min and max; an overlaid repeat is out', () => {
    const spent = [1_000, 2_000, 4_000, 1_000];
    const baseDir = arm(
      'noise-base',
      tasks(4, (i) => ({
        spent: spent[i],
        endedAt: 61_000,
        steps: [{ kind: 'work', model: 'opus', startedAt: 8_000, endedAt: 40_000 }],
      })),
    );
    const repeat = [1_500, 2_000, 3_000];
    const noiseDir = arm(
      'noise-leg',
      tasks(4, (i) => ({
        spent: i === 3 ? 9_999 : repeat[i],
        endedAt: i === 0 ? 91_000 : 61_000,
        runExtra: i === 3 ? { flags: { configOverlay: 'queue.json' } } : {},
        steps: [{ kind: 'work', model: 'opus', startedAt: 8_000, endedAt: 40_000 }],
      })),
    );
    const r = roll(baseDir, { noise: loadRuns(noiseDir, jsonl).runs });
    expect(r.noise).not.toBeNull();
    expect(r.noise?.n).toBe(3);
    expect(r.noise?.rows.map((x) => x.ratios.tokens)).toEqual([1.5, 1, 0.75]);
    expect(r.noise?.rows.map((x) => x.ratios.wall)).toEqual([1.5, 1, 1]);
    expect(r.noise?.band.tokens).toEqual([0.75, 1.5]);
    expect(r.noise?.band.wall).toEqual([1, 1.5]);
    expect(r.input.legUncounted).toEqual({ noise: 1 });
    expect(r.errors).toEqual([
      'нога noise: t-03-1: наложение настройки queue.json — повтор идёт на настройке базы — прогон вне чисел',
    ]);
    const md = renderMarkdown(r);
    expect(md).toContain('## Полоса шума (повторы P7)');
    expect(md).toContain('токены [0.75, 1.50], время [1.00, 1.50]');
  });

  it('noise: a repeat on another road or preset than the base is out; absent leg is «не проверено»', () => {
    const baseDir = arm('noise2-base', tasks(2));
    const leg = arm('noise2-leg', [
      { task: 't-00', author: 'S', classified: 'S', runExtra: { road: 'chat' } },
      { task: 't-01', author: 'S', classified: 'S', runExtra: { preset: 'solo' } },
    ]);
    const r = roll(baseDir, { noise: loadRuns(leg, jsonl).runs });
    expect(r.input.legUncounted).toEqual({ noise: 2 });
    expect(r.errors).toEqual([
      'нога noise: t-00-1: дорога chat, а у базы launch — прогон вне чисел',
      'нога noise: t-01-1: пресет solo, а у базы ? — прогон вне чисел',
    ]);
    expect(r.noise?.n).toBe(0);
    expect(roll(baseDir).noise).toBeNull();
    expect(renderMarkdown(roll(baseDir))).toContain('не проверено — нет прогона P7 noise');
  });

  it('the treeSha of each supplied leg is rendered and kept in the input', () => {
    const base = arm('tree-base', tasks(1));
    const leg = arm('tree-solo', [
      {
        task: 't-00',
        author: 'S',
        classified: 'S',
        ...soloSpec({
          runExtra: { ...soloSpec().runExtra, provenance: { treeSha: 'b'.repeat(40) } },
        }),
      },
    ]);
    const r = roll(base, { solo: loadRuns(leg, jsonl).runs });
    expect(r.input.legTreeShas).toEqual({ solo: ['b'.repeat(40)] });
    expect(renderMarkdown(r)).toContain(`Код ног (treeSha): solo ${'b'.repeat(12)}.`);
    expect(renderMarkdown(roll(base))).not.toContain('Код ног');
  });

  it('econ below the pair floor shows no agreement and no group bands; at the floor it does', () => {
    const r = roll(join(ROOT, 'kids'));
    const groups = [{ group: 'fresh', n: 6, p10: 0.9, p90: 1.1 }] as Rollup['econ']['groups'];
    const few = { ...r, econ: { ...r.econ, pairs: 19, agreement: 0.8, groups } };
    const md = renderMarkdown(few);
    expect(md).toContain(
      '- вердикт: не доказано (пар 19 < 20; согласие и полосы групп не показываются)',
    );
    expect(md).not.toContain('80.0 %');
    expect(md).toContain('- группа fresh: n=6\n');
    const enough = renderMarkdown({ ...few, econ: { ...few.econ, pairs: 20 } });
    expect(enough).toContain('согласие порядка 80.0 %');
    expect(enough).toContain('- группа fresh: n=6, измерено/предсказано [0.9, 1.1]');
  });

  it('error text loses drive paths with spaces, UNC and Unix roots', () => {
    const cases = [
      'C:\\Users\\John Doe\\proof\\journal.jsonl: seq gap',
      '\\\\nas\\share\\runs\\journal.jsonl: seq gap',
      '/root/runs/journal.jsonl: seq gap',
      '/work/runs/journal.jsonl: seq gap',
      '\\\\?\\C:\\work\\long\\journal.jsonl: seq gap',
      '/Volumes/ext/proof/journal.jsonl: seq gap',
      '/data/proof/journal.jsonl: seq gap',
      '/c/work/proof/journal.jsonl: seq gap',
      "C:\\Users\\O'Brien\\x\\journal.jsonl: seq gap",
      'file:///C:/work/x/journal.jsonl: seq gap',
      // Корни вне любого списка: путь узнаётся по форме, а не по имени корня.
      '/builds/group/proj/journal.jsonl: seq gap',
      '/workspace/run.json: seq gap',
      '/nix/store/abc-node/journal: seq gap',
      '/__w/repo/repo/journal.jsonl: seq gap',
      'file:///srv2/x: seq gap',
      // Два имени без расширения — путь, только если это известный корень или диск MSYS.
      '/home/u: seq gap',
      '/c/x: seq gap',
      // Пробел в последнем имени: слово с расширением в конце — часть пути.
      'C:\\work\\my file.json: seq gap',
      'C:\\Users\\John Doe\\a b.json: seq gap',
      '/Users/John Doe/proof/run.json: seq gap',
    ];
    for (const c of cases) expect(why(new Error(c))).toBe('<путь>: seq gap');
    // Закрывающая кавычка и слово через косую черту путём не становятся.
    expect(why("open 'C:\\Users\\O'Brien\\x\\run.json' grant/lease")).toBe(
      "open '<путь>' grant/lease",
    );
    // Обратное направление: обычный текст с косой чертой остаётся как есть.
    const kept = [
      'grant/lease and/or opus/xhigh',
      'GET /v1/messages 500',
      'POST /v1/chat/completions 429',
      'proxy /v1/messages refused',
      'https://example.com/a/b/c.json',
      'GET /slots',
      '(see /s/ section)',
      'n/a 1/2/3 12/05/2026 3 / 4',
      'ratio /2',
    ];
    for (const k of kept) expect(why(new Error(k))).toBe(k);
    // Предел: имя папки с пробелом в конце пути без расширения — хвост после пробела остаётся
    // (диск, пользователь и папки уходят всегда). Описано в «Ошибки чтения» сводки.
    expect(why('open C:\\work\\my folder')).toBe('open <путь> folder');
  });

  it('econ samples from journals: fresh to the first edit, a resume after ≥ 2 min in the same conversation', () => {
    const lines = [
      L('session.started', 0, { sessionId: 'a', stepId: 'x', resumeOf: null }),
      usage('a', 'm1', 1_000, { input: 10, cacheWrite: 100 }),
      usage('a', 'm1', 1_500, { input: 10, cacheWrite: 120 }),
      // Чтение файла — не правка: образец не обрывается на нём.
      L('tool.event', 1_600, { sessionId: 'a', parentToolUseId: null, effectClass: 'read' }),
      usage('a', 'm2', 2_000, { input: 5, cacheRead: 120, cacheWrite: 30 }),
      usage('a', 'm3', 3_000, { input: 5, cacheRead: 150, cacheWrite: 40, cacheWrite1h: 40 }),
      // Правка в ту же миллисекунду, что строка хода: ход с правкой — m3, до него два хода.
      L('tool.event', 3_000, { sessionId: 'a', parentToolUseId: null, effectClass: 'edit' }),
      usage('a', 'sub', 3_200, { input: 999 }),
      L('session.started', 400_000, { sessionId: 'b', stepId: 'y', resumeOf: 'a' }),
      usage('b', 'm4', 400_000, { input: 7, cacheRead: 190, cacheWrite: 10 }),
    ].map(
      (l, i) =>
        ({
          v: 1,
          seq: i + 1,
          mono: l.at,
          bootId: 'b',
          taskId: 't',
          actor: 'core',
          ...l,
        }) as unknown as JournalLine,
    );
    // Ход субагента не ход главного контекста.
    (lines[7]!.data as { subagent: boolean }).subagent = true;
    const { fixture, sessions } = econSamplesOf([lines]);
    expect(sessions).toBe(2);
    expect(fixture.fresh).toEqual([[2, 10, 0, 120, 0, 15, 120, 150, 0]]);
    // Возврат через 397 с: контекст прошлого 195, часовая запись прошлого хода — 1.
    expect(fixture.resumes).toEqual([[397, 195, 1, 207, 7, 190, 10, 0]]);
  });

  it('few journal samples ⇒ the oracle says not proven, with the gap named', () => {
    const r = roll(join(ROOT, 'legs'));
    expect(r.econ.verdict).toBe('not-proven');
    expect(r.econ.gaps.some((g) => g.includes('< 20'))).toBe(true);
  });

  it('same input ⇒ same files; no local path in the markdown; unreadable journal is named', () => {
    const dir = join(ROOT, 'kids');
    expect(JSON.stringify(roll(dir))).toBe(JSON.stringify(roll(dir)));
    expect(renderMarkdown(roll(dir))).toBe(renderMarkdown(roll(dir)));
    const broken = arm('broken', [{ task: 'z', author: 'S', classified: 'S' }]);
    writeFileSync(join(broken, 'z-1', 'task', 'journal.jsonl'), '{not json\n');
    const r = roll(broken);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toMatch(/^z-1: журнал задачи не читается/);
    const md = renderMarkdown(r);
    expect(md).toContain('## Ошибки чтения');
    // Предел очистки путей назван в самой сводке, рядом с ошибками.
    expect(md).toContain(
      'Пути машины заменены на «<путь>». Предел: у пути, что кончается папкой с пробелом в имени и без расширения, слово после последнего пробела остаётся.',
    );
    expect(md).not.toContain(ROOT);
    // Ошибка читателя ядра называет файл полным путём — в сводку он не попадает.
    const pathy: ReadLines = (d) => {
      throw new Error(`journal ${join(d, 'journal.jsonl')}: seq gap`);
    };
    const { input, runs } = loadRuns(broken, pathy);
    const scrubbed = rollupOf(input, runs);
    expect(scrubbed.errors[0]).toBe(
      'z-1: журнал задачи не читается — journal <путь>: seq gap; прогон вне чисел',
    );
    expect(renderMarkdown(scrubbed)).not.toContain(ROOT);
  });

  it('cli: --help exits 0; a dir without runs exits 1 with the reason; leg load errors carry the leg', () => {
    const cli = (...a: string[]) =>
      spawnSync(
        process.execPath,
        ['--experimental-strip-types', '--no-warnings', join(import.meta.dirname, 'cli.ts'), ...a],
        { encoding: 'utf8', windowsHide: true },
      );
    const help = cli('--help');
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('--dir <эталон|плечо|прогон>');
    const empty = join(ROOT, 'no-runs');
    mkdirSync(empty, { recursive: true });
    const none = cli('--dir', empty, '--out', join(ROOT, 'cli-none'));
    expect(none.status).toBe(1);
    expect(JSON.parse(none.stdout)).toEqual({
      error:
        'каталог прогонов «no-runs»: прогонов нет — ни run.json, ни MANIFEST.json, ни подкаталогов с run.json',
    });
    const soloDir = join(ROOT, 'cli-solo');
    mkdirSync(join(soloDir, 'zz-bad'), { recursive: true });
    writeFileSync(join(soloDir, 'zz-bad', 'run.json'), '{oops');
    const onlyBad = cli(
      '--dir',
      join(ROOT, 'legs'),
      '--out',
      join(ROOT, 'cli-x'),
      '--solo',
      soloDir,
    );
    expect(onlyBad.status).toBe(1);
    expect(JSON.parse(onlyBad.stdout).error).toBe(
      'нога solo «cli-solo»: ни одного читаемого прогона (1 с ошибкой run.json)',
    );
    writeRun(soloDir, { task: 't-00', author: 'S', classified: 'S' });
    // cli читает читателем ядра: прежнему прогону — настоящий журнал ядра (цепочка хешей), позднему
    // — никакого. Нога берёт прежний, md считает замену.
    const taskId = newId();
    rmSync(join(soloDir, 't-00-1', 'task', 'journal.jsonl'));
    const writer = openWriter(join(soloDir, 't-00-1', 'task'), {
      taskId,
      clock: fakeClock(),
      mask: NO_MASK,
      nextSeq: 1,
      lastHash: genesisHash(taskId),
      holdsLease: () => true,
    });
    writer.append({ kind: 'task.created', actor: 'core', data: CREATED });
    writer.close();
    const runFile = join(soloDir, 't-00-1', 'run.json');
    writeFileSync(
      runFile,
      JSON.stringify({ ...JSON.parse(readFileSync(runFile, 'utf8')), coreTaskId: taskId }),
    );
    writeRun(soloDir, { task: 't-00', author: 'S', classified: 'S', startedAt: 2 });
    rmSync(join(soloDir, 't-00-2', 'task', 'journal.jsonl'));
    const out = join(ROOT, 'cli-ok');
    const ok = cli('--dir', join(ROOT, 'legs'), '--out', out, '--solo', soloDir);
    expect(ok.status).toBe(0);
    const errors = JSON.parse(readFileSync(join(out, 'numbers.json'), 'utf8')).errors as string[];
    expect(errors).toContainEqual(
      expect.stringMatching(/^нога solo: zz-bad: run.json не читается/),
    );
    expect(errors).toContain('нога solo: t-00-2: вместо него взят прежний прогон t-00-1');
    expect(readFileSync(join(out, 'numbers.md'), 'utf8')).toContain(
      'В ноге solo пропущено поздних прогонов с непрочитанным журналом (вместо них взят прежний читаемый): 1.',
    );
  });
});
