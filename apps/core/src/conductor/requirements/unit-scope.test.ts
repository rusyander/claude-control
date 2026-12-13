import { describe, expect, it } from 'vitest';
import type { JournalKind, JournalLine } from '@agentdeck/contracts/core/journal';
import { initialState, reduce } from '../../journal/reduce/reduce.ts';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { openFresh } from '../../journal/__fixtures__/journal-harness.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import {
  DOCS_GATE_REASON,
  seedRequirementsDecision,
  seedStep,
  seedTsL03Split,
  type TsL03Opts,
  type UnitKey,
} from '../gates/__fixtures__/ts-l-03-split.ts';
import { INTEGRATION_ROLE } from '../gates/integrated.ts';
import { refutedVerdictData } from './__fixtures__/refuted-verdict.ts';
import {
  holdersOf,
  integrationOnly,
  openInScope,
  openInScopeRows,
  passedOnTo,
  passesOn,
  unitRequirementScope,
  withinScope,
} from './unit-scope.ts';

/**
 * Требования единицы деления (настоящие прогоны этапа 13, go-s-01 / be-m-01 / ts-s-01) на свёртке
 * настоящих строк журнала: единица держит свои куски плана и всё ничьё, но не требования соседнего
 * куска и не извлечённые шагом соседней единицы; `added:<n>` разрешается сверкой шага плана;
 * единица интеграции держит только ничьё (ts-l-03); единица без деления и без куска — без сужения.
 */

const TASK = newId();
const Z = newId(); // единица до деления: в ней шаг плана
const A = newId(); // кусок «readme»
const B = newId(); // кусок «core»
const I = newId(); // интеграция
const STRAY = newId(); // единица деления, чьего куска нет в плане
const SPLIT = newId();
const PLAN = newId();
const B_WORK = newId();
const A_WORK = newId();

const R_CORE_1 = newId();
const R_CORE_2 = newId();
const R_README = newId();
const R_SHARED = newId(); // в обоих кусках: остаётся у обеих
const R_LOOSE = newId(); // ни в одном куске: обязательно для всех
const R_ADDED = newId(); // добавлено сверкой плана, кусок ссылается `added:0`
const R_BY_B = newId(); // извлёк шаг соседней единицы B
const R_BY_A = newId(); // извлёк шаг самой A

type Add = (kind: JournalKind, data: unknown, at?: { stepId?: string; unitId?: string }) => void;

/** Журнал на свёртке: строки + помощники для единиц, шагов, извлечений и заявления плана. */
function journal() {
  let state = initialState(TASK);
  const lines: JournalLine[] = [];
  const add: Add = (kind, data, at = {}) => {
    const line = {
      v: 1,
      seq: lines.length + 1,
      at: lines.length + 1,
      mono: lines.length + 1,
      bootId: TASK,
      taskId: TASK,
      kind,
      actor: 'core',
      ...at,
      data,
    } as JournalLine;
    lines.push(line);
    state = reduce(state, line);
  };
  const unit = (
    unitId: string,
    name: string,
    splitId: string | null,
    role?: string,
    after: string[] = [],
    ownedPaths: string[] = [],
  ) =>
    add('unit.created', {
      unitId,
      name,
      repoKey: 'r1',
      branch: `agentdeck/${unitId.slice(-8)}`,
      ownedPaths,
      after,
      contract: false,
      splitId,
      ...(role ? { role } : {}),
    });
  const step = (stepId: string, unitId: string, stepKind: string) => {
    add('step.started', {
      stepId,
      unitId,
      stepKind,
      stepDefId: stepKind,
      round: 0,
      budgetMs: 1000,
    });
    add('step.transition', { stepId, event: 'start', from: 'queued', to: 'running' });
  };
  const extracted = (
    requirementId: string,
    ordinal: number,
    stepId: string | null,
    text = `r${ordinal}`,
  ) =>
    add('requirement.extracted', {
      requirementId,
      ordinal,
      text,
      source: 'request',
      stepId,
    });
  const plan = (stepId: string, units: { name: string; acRefs: string[] }[]) =>
    add('step.claimed', {
      stepId,
      sessionId: newId(),
      claim: { stepId, outcome: 'done', summary: 'plan', units },
    });
  return { add, unit, step, extracted, plan, done: () => ({ state, lines }) };
}

function build(): { state: TaskFoldState; lines: JournalLine[] } {
  const { add, unit, step, extracted, plan, done } = journal();
  add('task.created', { title: 't', repos: [], scenario: { id: 'lead', version: 2 } });
  unit(Z, 'main', null);
  extracted(R_CORE_1, 1, null);
  extracted(R_CORE_2, 2, null);
  extracted(R_README, 3, null);
  extracted(R_SHARED, 4, null);
  extracted(R_LOOSE, 5, null);
  step(PLAN, Z, 'plan');
  extracted(R_ADDED, 6, PLAN);
  add('requirement.reviewed', { stepId: PLAN, complete: true, added: [R_ADDED] });
  plan(PLAN, [
    { name: 'readme', acRefs: [R_README, R_SHARED, 'added:0'] },
    { name: 'core', acRefs: [R_CORE_1, R_CORE_2, R_SHARED] },
    // Кусок с именем единицы интеграции: её всё равно не сужают (роль, а не имя).
    { name: 'integration', acRefs: [] },
  ]);
  add('split.proposed', { splitId: SPLIT, by: 'plan' });
  unit(A, 'readme', SPLIT);
  unit(B, 'core', SPLIT);
  unit(STRAY, 'docs', SPLIT);
  unit(I, 'integration', SPLIT, INTEGRATION_ROLE);
  step(B_WORK, B, 'work');
  extracted(R_BY_B, 7, B_WORK);
  step(A_WORK, A, 'work');
  extracted(R_BY_A, 8, A_WORK);
  return done();
}

/**
 * Деление с порядком (настоящий прогон этапа 13 ts-s-01: R6 «тесты покрывают новые валюты, включая
 * форматирование» отдано и таблице валют U1, и форматированию U2 после неё — ревью U1 требовало
 * тестов, которым нужен money.ts из U2, три круга, круги кончились, ребёнок упал).
 * table → format → gate по `after`; side без порядка; интеграция после всех.
 */
const T = newId();
const F = newId();
const G = newId();
const S = newId();
const OI = newId();
const R_TABLE = newId();
const R_FORMAT = newId();
const R_TESTS = newId(); // table + format: format идёт после table
const R_CHAIN = newId(); // table + gate: gate после format после table — транзитивно
const R_PAR = newId(); // table + side: порядка нет, у обоих
const R_WS = newId(); // table + format + кусок интеграции: интеграция идёт после всех
const R_FREE = newId(); // ни в одном куске

function buildOrdered(
  stray = false,
  /** Доработка журнала до свёртки (P216: решения шагов с отпуском требований). */
  extra?: (h: ReturnType<typeof journal>) => void,
  withIntegration = true,
): { state: TaskFoldState; lines: JournalLine[] } {
  const h = journal();
  const { add, unit, step, extracted, plan, done } = h;
  const ORDER_SPLIT = newId();
  const ORDER_PLAN = newId();
  add('task.created', { title: 't', repos: [], scenario: { id: 'lead', version: 2 } });
  unit(Z, 'main', null);
  [R_TABLE, R_FORMAT, R_TESTS, R_CHAIN, R_PAR, R_WS, R_FREE].forEach((id, i) =>
    extracted(id, i + 1, null),
  );
  step(ORDER_PLAN, Z, 'plan');
  plan(ORDER_PLAN, [
    { name: 'table', acRefs: [R_TABLE, R_TESTS, R_CHAIN, R_PAR, R_WS] },
    { name: 'format', acRefs: [R_FORMAT, R_TESTS, R_WS] },
    { name: 'gate', acRefs: [R_CHAIN] },
    { name: 'side', acRefs: [R_PAR] },
    { name: 'workspace', acRefs: [R_WS] },
  ]);
  add('split.proposed', { splitId: ORDER_SPLIT, by: 'plan' });
  unit(T, 'table', ORDER_SPLIT);
  unit(F, 'format', ORDER_SPLIT, undefined, [T]);
  unit(G, 'gate', ORDER_SPLIT, undefined, [F]);
  unit(S, 'side', ORDER_SPLIT);
  if (withIntegration) unit(OI, 'workspace', ORDER_SPLIT, INTEGRATION_ROLE, [T, F, G, S]);
  // Единица деления без куска в плане: держит все требования задачи.
  if (stray) unit(STRAY, 'docs', ORDER_SPLIT);
  extra?.(h);
  return done();
}

/**
 * Настоящий прогон be-m-01e (12.11): план задачи отдал R_API куску «contract», а каждая единица
 * деления сама прошла свой шаг плана, назвав в нём только свой кусок (contract — ещё и под другим
 * именем). Зона бралась по последнему плану с куском — плану самой единицы, где соседей нет:
 * R_API возвращался к go и миграции, публикация отказывала «нет доказанного изменения».
 * Позже план задачи предложил второе деление с тем же именем куска — зона первого не меняется.
 */
const GO = newId();
const CONTRACT = newId();
const R_GO = newId();
const R_API = newId();
const R_LATER = newId();

function buildOwnPlans(fromPlan = true): { state: TaskFoldState; lines: JournalLine[] } {
  const { add, unit, step, extracted, plan, done } = journal();
  const OWN_SPLIT = newId();
  const TASK_PLAN = newId();
  const GO_PLAN = newId();
  const CONTRACT_PLAN = newId();
  const REPLAN = newId();
  add('task.created', { title: 't', repos: [], scenario: { id: 'lead', version: 2 } });
  unit(Z, 'main', null);
  [R_GO, R_API, R_LATER].forEach((id, i) => extracted(id, i + 1, null));
  step(TASK_PLAN, Z, 'plan');
  plan(TASK_PLAN, [
    { name: 'go', acRefs: [R_GO] },
    { name: 'contract', acRefs: [R_API] },
  ]);
  // Деление, записанное не планом (человек): шага-автора нет, план ищется среди планов вне деления.
  const by = fromPlan ? { stepId: TASK_PLAN, by: 'plan' } : { stepId: null, by: 'human' };
  add('split.proposed', { splitId: OWN_SPLIT, ...by });
  unit(GO, 'go', OWN_SPLIT);
  unit(CONTRACT, 'contract', OWN_SPLIT);
  step(GO_PLAN, GO, 'plan');
  plan(GO_PLAN, [{ name: 'go', acRefs: [R_GO] }]);
  step(CONTRACT_PLAN, CONTRACT, 'plan');
  plan(CONTRACT_PLAN, [{ name: 'contract-v2', acRefs: [R_API] }]);
  if (!fromPlan) return done();
  step(REPLAN, Z, 'plan');
  plan(REPLAN, [{ name: 'go', acRefs: [R_GO, R_API, R_LATER] }]);
  add('split.proposed', { splitId: newId(), stepId: REPLAN, by: 'plan' });
  return done();
}

const sorted = (s: ReadonlySet<string> | null) => (s ? [...s].sort() : s);

describe('unitRequirementScope: a split unit holds its own pieces and everything unowned', () => {
  const { state, lines } = build();

  it("unit A keeps its piece (added:0 resolved by the plan's review), the shared and the loose one, and what its own step extracted", () => {
    expect(sorted(unitRequirementScope(state, lines, A))).toEqual(
      [R_README, R_SHARED, R_ADDED, R_LOOSE, R_BY_A].sort(),
    );
  });

  it("unit B keeps the core piece and the requirement its own step extracted, never A's piece or A's extraction", () => {
    expect(sorted(unitRequirementScope(state, lines, B))).toEqual(
      [R_CORE_1, R_CORE_2, R_SHARED, R_LOOSE, R_BY_B].sort(),
    );
  });

  it('ts-l-03: the integration unit judges only what no work unit holds — not a piece requirement, not one a work unit extracted for itself; the loose one stays', () => {
    expect(sorted(unitRequirementScope(state, lines, I))).toEqual([R_LOOSE]);
  });

  it('the pre-split unit and a split unit with no piece in any plan are not narrowed', () => {
    expect(unitRequirementScope(state, lines, Z)).toBeNull();
    expect(unitRequirementScope(state, lines, STRAY)).toBeNull();
    expect(unitRequirementScope(state, lines, newId())).toBeNull();
  });
});

describe('unitRequirementScope: a requirement shared by ordered pieces stays with the last sharer', () => {
  const { state, lines } = buildOrdered();

  it('an earlier sharer gives a shared requirement to a sharer that runs after it (directly, transitively or the integration piece); a parallel sharer keeps it', () => {
    expect(sorted(unitRequirementScope(state, lines, T))).toEqual([R_TABLE, R_PAR, R_FREE].sort());
    expect(sorted(unitRequirementScope(state, lines, F))).toEqual(
      [R_FORMAT, R_TESTS, R_FREE].sort(),
    );
    expect(sorted(unitRequirementScope(state, lines, G))).toEqual([R_CHAIN, R_FREE].sort());
    expect(sorted(unitRequirementScope(state, lines, S))).toEqual([R_PAR, R_FREE].sort());
    // Интеграция держит только отданное ей последней (R_WS) и ничьё (R_FREE).
    expect(sorted(unitRequirementScope(state, lines, OI))).toEqual([R_WS, R_FREE].sort());
  });
});

describe("unitRequirementScope: the split's own plan decides, never a plan step inside a unit", () => {
  const { state, lines } = buildOwnPlans();

  it("a unit whose own plan step names only its piece still gives the sibling's requirement away", () => {
    expect(sorted(unitRequirementScope(state, lines, GO))).toEqual([R_GO, R_LATER].sort());
  });

  it('a unit that renamed its piece in its own plan is scoped by the name the split gave it', () => {
    expect(sorted(unitRequirementScope(state, lines, CONTRACT))).toEqual([R_API, R_LATER].sort());
  });

  it('a later task plan proposing another split with the same piece name leaves the first split alone', () => {
    const scope = unitRequirementScope(state, lines, GO);
    expect(scope?.has(R_API)).toBe(false);
  });

  it('a split not written by a plan step is scoped by the last plan outside its units', () => {
    const human = buildOwnPlans(false);
    expect(sorted(unitRequirementScope(human.state, human.lines, GO))).toEqual(
      [R_GO, R_LATER].sort(),
    );
  });
});

/**
 * Настоящий прогон этапа 13 ts-l-02 (D5), пути и текст R9 — из журнала прогона. План core-lib
 * извлёк R9 «каталог cli», текст называет только `packages/cli/src/messages.ts` — путь cli и
 * i18n-gate. Свой шаг отдаёт такое требование соседям, соседи не держали извлечённое чужим шагом:
 * R9 держала только интеграция, её ревью его не закрыло, задача кончилась `done`.
 */
const CLI_PATHS = [
  'packages/cli/src/messages.ts',
  'packages/cli/src/commands/balance.ts',
  'packages/cli/src/commands/report.ts',
  'packages/cli/src/commands/transfer.ts',
  'packages/cli/test/commands.test.ts',
  'packages/cli/test/messages.test.ts',
];
const WEB_PATHS = [
  'packages/web/src/i18n/en.ts',
  'packages/web/src/i18n/ru.ts',
  'packages/web/src/i18n/index.ts',
  'packages/web/src/components/accountList.ts',
  'packages/web/test/components.test.ts',
];
const CORE_PATHS = ['packages/core-lib/src/account.ts', 'packages/core-lib/test/currency.test.ts'];
const R9_TEXT =
  'Move hardcoded user-visible text in the cli package into the cli translation catalog (packages/cli/src/messages.ts, EN and RU together).';
const L_WEB = newId();
const L_CORE = newId();
const L_CLI = newId();
const L_GATE = newId();
const L_INT = newId();
const R_L_WEB = newId();
const R_L_CORE = newId();
const R_L_CLI = newId();
const R9 = newId();
/** Требование куска интеграции (ни одна рабочая единица его не держит) и ничьё (держат все). */
const R_L_WHOLE = newId();
const R_L_FREE = newId();

function buildTsL02(): { state: TaskFoldState; lines: JournalLine[] } {
  const { add, unit, step, extracted, plan, done } = journal();
  const SPLIT_L = newId();
  const EST_PLAN = newId();
  const CORE_PLAN = newId();
  add('task.created', { title: 't', repos: [], scenario: { id: 'lead', version: 2 } });
  unit(Z, 'estimate', null);
  [R_L_WEB, R_L_CORE, R_L_CLI].forEach((id, i) => extracted(id, i + 1, null));
  extracted(R_L_WHOLE, 4, null);
  extracted(R_L_FREE, 5, null);
  step(EST_PLAN, Z, 'plan');
  plan(EST_PLAN, [
    { name: 'web-empty-state-i18n', acRefs: [R_L_WEB] },
    { name: 'core-account-label-kinds', acRefs: [R_L_CORE] },
    { name: 'cli-catalog-sweep', acRefs: [R_L_CLI] },
    { name: 'i18n-gate', acRefs: [] },
    { name: 'integration', acRefs: [R_L_WHOLE] },
  ]);
  add('split.proposed', { splitId: SPLIT_L, stepId: EST_PLAN, by: 'plan' });
  unit(L_WEB, 'web-empty-state-i18n', SPLIT_L, 'implement', [], WEB_PATHS);
  unit(L_CORE, 'core-account-label-kinds', SPLIT_L, 'implement', [], CORE_PATHS);
  unit(L_CLI, 'cli-catalog-sweep', SPLIT_L, 'implement', [L_CORE], CLI_PATHS);
  unit(
    L_GATE,
    'i18n-gate',
    SPLIT_L,
    'implement',
    [L_WEB, L_CORE, L_CLI],
    [...WEB_PATHS, ...CORE_PATHS, ...CLI_PATHS],
  );
  unit(L_INT, 'integration', SPLIT_L, INTEGRATION_ROLE, [L_WEB, L_CORE, L_CLI, L_GATE]);
  step(CORE_PLAN, L_CORE, 'plan');
  extracted(R9, 9, CORE_PLAN, R9_TEXT);
  return done();
}

describe('D5 ts-l-02: a requirement a unit extracted about a sibling is held by the sibling it names', () => {
  const { state, lines } = buildTsL02();

  it('R9 (extracted by core-lib, names only packages/cli/src/messages.ts) is held by cli and i18n-gate, which own that path', () => {
    expect(unitRequirementScope(state, lines, L_CLI)?.has(R9)).toBe(true);
    expect(unitRequirementScope(state, lines, L_GATE)?.has(R9)).toBe(true);
    expect(openInScope(state, unitRequirementScope(state, lines, L_CLI))).toContain('R9');
  });

  it('the extracting unit and a sibling whose paths the text never names do not hold it', () => {
    expect(unitRequirementScope(state, lines, L_CORE)?.has(R9)).toBe(false);
    expect(unitRequirementScope(state, lines, L_WEB)?.has(R9)).toBe(false);
  });

  it('the integration no longer judges R9: a work unit holds it', () => {
    expect(unitRequirementScope(state, lines, L_INT)?.has(R9)).toBe(false);
    // Пусто было бы и при раннем `[]`: требование куска интеграции остаётся её одной, ничьё и R9 — нет.
    expect(integrationOnly(state, lines, L_INT)).toEqual([R_L_WHOLE]);
  });
});

describe('integrationOnly: what no work unit holds, judged by the integration alone', () => {
  it('the integration piece requirement is integration-only; the one every unit holds (R_FREE) is not; a work unit has none', () => {
    const { state, lines } = buildOrdered();
    expect(integrationOnly(state, lines, OI)).toEqual([R_WS]);
    expect(integrationOnly(state, lines, T)).toEqual([]);
  });

  it('a work unit with no plan piece holds everything: nothing is integration-only', () => {
    const { state, lines } = buildOrdered(true);
    expect(integrationOnly(state, lines, OI)).toEqual([]);
  });
});

describe('openInScopeRows: the open requirement with the reason of its verdict', () => {
  /** Настоящее опровержение: строку вердикта пишет `decideRequirements`, свёртка её читает как есть. */
  const refuted = (): { state: TaskFoldState; reason: string } => {
    const { add, extracted, done } = journal();
    add('task.created', { title: 't', repos: [], scenario: { id: 'lead', version: 2 } });
    extracted(R_README, 6, null);
    extracted(R_CORE_1, 7, null);
    const data = refutedVerdictData(R_README, 6, PLAN, 'catalog.ts:170 keys on titles');
    add('requirement.verdict', data);
    return { state: done().state, reason: data.reason };
  };

  it('the fold keeps the reason of the verdict line: refuted by review, with the review text', () => {
    const { state, reason } = refuted();
    expect(reason).toBe(`refuted by review ${PLAN}: catalog.ts:170 keys on titles`);
    expect(state.requirements[R_README]).toMatchObject({ verdict: 'open', evidence: [], reason });
  });

  it('a row carries ref, verdict, the reason of a real refutation (evidence is empty there); openInScope returns the same refs', () => {
    const { state, reason } = refuted();
    const rows = openInScopeRows(state, null);
    expect(rows).toEqual([
      { ref: 'R6', verdict: 'open', evidence: [], reason },
      // Требование без вердикта: ни причины, ни доказательства — голая строка, как была.
      { ref: 'R7', verdict: 'open', evidence: [] },
    ]);
    expect(openInScope(state, null)).toEqual(['R6', 'R7']);
  });
});

describe('the scope at the judge and at publish readiness', () => {
  const { state, lines } = build();

  it("publish readiness of A lists only A's open requirements; a covered one of its own drops out; no scope lists all", () => {
    const covered: TaskFoldState = {
      ...state,
      requirements: {
        ...state.requirements,
        [R_README]: { ...state.requirements[R_README]!, verdict: 'covered' },
      },
    };
    const scope = unitRequirementScope(covered, lines, A);
    expect(openInScope(covered, scope).sort()).toEqual(['R4', 'R5', 'R6', 'R8']);
    expect(openInScope(covered, null)).toHaveLength(7);
  });

  it('the judge input is narrowed to the scope; no scope passes it through unchanged', () => {
    const input = { requirements: [{ id: R_CORE_1 }, { id: R_README }, { id: R_LOOSE }] };
    const scope = unitRequirementScope(state, lines, A);
    expect(withinScope(input, scope).requirements.map((r) => r.id)).toEqual([R_README, R_LOOSE]);
    expect(withinScope(input, null)).toBe(input);
  });
});

/**
 * P216 (настоящий прогон этапа 13 ts-l-03, 24.11): R2/R4 отданы куску core-archive и куску
 * docs-gate, идущему после неё; ревью docs-gate записало им n/a «владеет core-archive, дерево
 * требования НЕ выполняет», и n/a закрыло требования для всех. Требование не закрывает n/a
 * единицы, у которой есть держатель после неё: отпуск передаёт требование дальше.
 */
async function ts03(opts?: TsL03Opts) {
  const { task } = await openFresh();
  const split = seedTsL03Split(task, opts);
  const read = () => ({ state: task.state, lines: readJournalLines(task.dir, task.taskId).lines });
  /** Ревью единицы `unit` отпускает требования `ordinals` (его n/a подтверждено самим ревью). */
  const release = (unit: UnitKey, ordinals: number[]) => {
    const stepId = seedStep(task, split.units[unit], 'review');
    const seq = seedRequirementsDecision(
      task,
      stepId,
      ordinals.map((n) => ({
        id: split.req[n]!,
        ordinal: n,
        verdict: 'n/a',
        reason: (DOCS_GATE_REASON as Record<number, string>)[n],
      })),
    );
    return { stepId, seq };
  };
  const ordinalsOf = (unit: UnitKey): number[] | null => {
    const { state, lines } = read();
    const scope = unitRequirementScope(state, lines, split.units[unit]);
    return scope
      ? [...scope].map((id) => state.requirements[id]!.ordinal).sort((a, b) => a - b)
      : null;
  };
  return { task, split, read, release, ordinalsOf };
}

describe('P216 hold chain (ts-l-03): a later sharer that does not own the work hands the requirement back', () => {
  it('(a) before any release: core-archive does not hold R2/R4, docs-gate holds R2/R4/R8, cli-archive does not hold R8', async () => {
    const c = await ts03();
    const core = c.ordinalsOf('core')!;
    expect(core).toEqual(expect.arrayContaining([1, 3]));
    expect(core).not.toContain(2);
    expect(core).not.toContain(4);
    expect(c.ordinalsOf('docs')).toEqual(expect.arrayContaining([2, 4, 8]));
    expect(c.ordinalsOf('cli')).not.toContain(8);
    c.task.close();
  });

  it('(b) docs-gate releases R2/R4/R8 → core-archive holds R2/R4, cli-archive holds R8, docs-gate holds none of them; the integration holds nothing alone', async () => {
    const c = await ts03();
    c.release('docs', [2, 4, 8]);
    expect(c.ordinalsOf('core')).toEqual(expect.arrayContaining([2, 4]));
    expect(c.ordinalsOf('cli')).toContain(8);
    const docs = c.ordinalsOf('docs')!;
    for (const n of [2, 4, 8]) expect(docs).not.toContain(n);
    const { state, lines } = c.read();
    expect(integrationOnly(state, lines, c.split.units.integration)).toEqual([]);
    const passed = passedOnTo(state, lines, c.split.units.core);
    expect([...passed.keys()].sort()).toEqual([c.split.req[2]!, c.split.req[4]!].sort());
    expect(passed.get(c.split.req[2]!)).toMatchObject({ by: 'docs-gate' });
    expect(passed.get(c.split.req[2]!)!.reason).toBe(DOCS_GATE_REASON[2]);
    expect(holdersOf(state, lines, c.split.units.core)?.get(c.split.req[2]!)).toEqual([
      c.split.units.core,
    ]);
    c.task.close();
  });

  it('(c) then core-archive releases R2 → the integration holds R2 alone (integration-only); R4 stays with core-archive', async () => {
    const c = await ts03();
    c.release('docs', [2, 4, 8]);
    c.release('core', [2]);
    const { state, lines } = c.read();
    expect(integrationOnly(state, lines, c.split.units.integration)).toEqual([c.split.req[2]!]);
    const holders = holdersOf(state, lines, c.split.units.core)!;
    expect(holders.get(c.split.req[2]!)).toEqual([c.split.units.integration]);
    expect(holders.get(c.split.req[4]!)).toEqual([c.split.units.core]);
    expect(passesOn(holders, c.split.units.core, c.split.req[2]!)).toBe(true);
    c.task.close();
  });

  it('(d) then the integration releases R2 → nobody holds R2 and the release settles it (no hand-off)', async () => {
    const c = await ts03();
    c.release('docs', [2, 4, 8]);
    c.release('core', [2]);
    c.release('integration', [2]);
    const { state, lines } = c.read();
    const holders = holdersOf(state, lines, c.split.units.integration)!;
    expect(holders.get(c.split.req[2]!) ?? []).toEqual([]);
    expect(passesOn(holders, c.split.units.integration, c.split.req[2]!)).toBe(false);
    expect(integrationOnly(state, lines, c.split.units.integration)).toEqual([]);
    c.task.close();
  });

  it('(h) an n/a decision by a pre-split (estimate) unit is not a release: the scopes stay as before', async () => {
    const c = await ts03();
    const estimate = Object.entries(c.task.state.units).find(([, u]) => u.name === 'estimate')![0];
    const stepId = seedStep(c.task, estimate, 'review');
    seedRequirementsDecision(c.task, stepId, [{ id: c.split.req[2]!, ordinal: 2, verdict: 'n/a' }]);
    expect(c.ordinalsOf('core')).not.toContain(2);
    expect(c.ordinalsOf('docs')).toContain(2);
    c.task.close();
  });

  it('parallel sharers both hold: api-archive and cli-archive carry R12, neither one releasing hands it to the integration while the other holds', async () => {
    const c = await ts03({ sharedR12: true });
    expect(c.ordinalsOf('api')).toContain(12);
    expect(c.ordinalsOf('cli')).toContain(12);
    c.release('api', [12]);
    const { state, lines } = c.read();
    expect(c.ordinalsOf('cli')).toContain(12);
    expect(c.ordinalsOf('api')).not.toContain(12);
    expect(holdersOf(state, lines, c.split.units.api)?.get(c.split.req[12]!)).toEqual([
      c.split.units.cli,
    ]);
    c.task.close();
  });

  it('an integration piece sharing R12 with cli-archive: the integration holds it alone, its release gives it back to cli-archive', async () => {
    const c = await ts03({ integrationPiece: [12] });
    expect(c.ordinalsOf('cli')).not.toContain(12);
    expect(integrationOnly(c.read().state, c.read().lines, c.split.units.integration)).toEqual([
      c.split.req[12]!,
    ]);
    c.release('integration', [12]);
    expect(c.ordinalsOf('cli')).toContain(12);
    const { state, lines } = c.read();
    expect(integrationOnly(state, lines, c.split.units.integration)).toEqual([]);
    c.task.close();
  });
});

describe('P216: ordered sharers (ts-s-01) keep working and a release goes back to the earlier sharer', () => {
  /** Ревью единицы отпускает требования: решение класса `requirements` с n/a в выводе судьи. */
  const releases =
    (unitId: string, ids: string[]) =>
    ({ add, step }: ReturnType<typeof journal>) => {
      const stepId = newId();
      step(stepId, unitId, 'review');
      add(
        'decision',
        {
          decisionId: newId(),
          class: 'requirements',
          inputs: [],
          facts: [],
          numbers: {},
          reasons: [],
          output: {
            requirements: ids.map((id) => ({
              id,
              ordinal: 1,
              verdict: 'n/a',
              evidence: [],
              reason: `n/a (not mine) confirmed by review ${stepId}`,
            })),
          },
        },
        { stepId },
      );
    };

  it('(e) format releases R_TESTS → table holds it again (the earlier sharer); without a release the scopes are as before', () => {
    const none = buildOrdered();
    expect(unitRequirementScope(none.state, none.lines, T)?.has(R_TESTS)).toBe(false);
    const { state, lines } = buildOrdered(false, releases(F, [R_TESTS]));
    expect(unitRequirementScope(state, lines, T)?.has(R_TESTS)).toBe(true);
    expect(unitRequirementScope(state, lines, F)?.has(R_TESTS)).toBe(false);
    // Остальные разделённые требования table отданы по-прежнему.
    expect(unitRequirementScope(state, lines, T)?.has(R_CHAIN)).toBe(false);
    expect(holdersOf(state, lines, T)?.get(R_TESTS)).toEqual([T]);
  });

  it('(f) a unit with no plan piece, or outside a split, has no holders: its n/a settles as before', () => {
    const { state, lines } = buildOrdered(true);
    expect(holdersOf(state, lines, STRAY)).toBeNull();
    expect(holdersOf(state, lines, Z)).toBeNull();
    expect(passesOn(null, STRAY, R_TESTS)).toBe(false);
  });

  it('(g) a chain with no integration: the last link releases → the first holds; it releases → nobody holds', () => {
    const last = buildOrdered(false, releases(G, [R_CHAIN]), false);
    expect(unitRequirementScope(last.state, last.lines, T)?.has(R_CHAIN)).toBe(true);
    expect(holdersOf(last.state, last.lines, T)?.get(R_CHAIN)).toEqual([T]);
    const both = buildOrdered(
      false,
      (h) => {
        releases(G, [R_CHAIN])(h);
        releases(T, [R_CHAIN])(h);
      },
      false,
    );
    expect(unitRequirementScope(both.state, both.lines, T)?.has(R_CHAIN)).toBe(false);
    expect(holdersOf(both.state, both.lines, T)?.get(R_CHAIN) ?? []).toEqual([]);
  });

  it('(i) the integration piece sharing R_WS releases it → format holds it again, the integration holds it no more', () => {
    const { state, lines } = buildOrdered(false, releases(OI, [R_WS]));
    expect(unitRequirementScope(state, lines, F)?.has(R_WS)).toBe(true);
    expect(unitRequirementScope(state, lines, T)?.has(R_WS)).toBe(false);
    expect(unitRequirementScope(state, lines, OI)?.has(R_WS)).toBe(false);
    expect(integrationOnly(state, lines, OI)).toEqual([]);
  });
});
