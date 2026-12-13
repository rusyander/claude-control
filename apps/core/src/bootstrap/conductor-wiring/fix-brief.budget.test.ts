import type { JournalKind, JournalLine } from '@agentdeck/contracts/core/journal';
import type { StepDef } from '@agentdeck/contracts/core/scenario';
import { SECRET_MASK } from '@agentdeck/dlp/secret-mask';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import type { AdapterEvent } from '../../adapters/index.ts';
import { externalEditsSection } from '../../conductor/human/external-edits.ts';
import { seedSession, toolDeps } from '../../conductor/model-tools/__fixtures__/seed.ts';
import { bindingOf } from '../../conductor/model-tools/binding.ts';
import type { BriefSection, RunEconomy, StepCtx } from '../../conductor/run/run.types.ts';
import { presetStep } from '../../conductor/scenario/presets.ts';
import {
  BIN_BUDGET,
  binOf,
  buildBrief,
  KIND_TOTAL,
  platformRulesPart,
  PREVIOUS_ATTEMPT_BYTES,
  previousAttemptPart,
  type BriefPart,
} from '../../context/brief/index.ts';
import { deltaOf, sentAfter } from '../../context/sent/index.ts';
import { CREATED, openFresh } from '../../journal/__fixtures__/journal-harness.ts';
import { initialState, reduce } from '../../journal/reduce/reduce.ts';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { WindowBook } from '../../economy/window/index.ts';
import { pinValues, shortPinValues } from '../economy-wiring/boot-economy.ts';
import { createContextWiring } from '../economy-wiring/context.ts';
import { createRunEconomy } from '../economy-wiring/continuation.ts';
import { dlpSecretMask } from '../secret-mask.ts';
import { createUserLayerTap } from '../user-layer-wiring/tap.ts';
import type { ConductorWiringDeps } from './conductor-wiring.types.ts';
import { FINDING_LINE_BYTES, FIX_BRIEF_BYTES, fixBriefText, type Finding } from './fix-brief.ts';
import { leadHooks } from './lead.ts';
import { requirementsHooks } from './requirements.ts';
import { scenarioSections } from './scenario.ts';
import { userLayerHooks } from './user-layer.ts';

/**
 * Бриф шага правки на пределах настоящих производителей: корзину `unit-state` (3000 байт) делят
 * замечания ревью (`fixBriefText`, свой предел 2300), прошлая попытка (600), отказы хуков человека
 * (`hookBriefOf`, до 10 строк по 300 знаков — своего предела в байтах нет) и ручные правки копии
 * (`externalEditsSection`, до 50 путей — тоже нет). Сверх корзины или итога вида `fix` (6000)
 * сборка отказывала шагу (`brief-over-budget`), хотя срезать с меткой можно (03:136): уступают
 * части без своего предела, а замечания и прошлая попытка — то, по чему правка работает, — целы.
 */

const FIX: StepDef = presetStep('fix', 'fix', 'Правки по ревью', ['review']);
const FIX_UNIT = newId();

const wiring = (task: LiveTask): ConductorWiringDeps =>
  ({
    registry: { live: (id: string) => (id === task.taskId ? task : undefined) },
    verifier: { verify: { records: toolDeps().records, evidence: toolDeps().evidence } },
    note: () => undefined,
  }) as unknown as ConductorWiringDeps;

const ctx = (
  task: LiveTask,
  s: { unitId: string; stepId: string; sessionId: string },
  round = 0,
): StepCtx => ({
  taskId: task.taskId,
  unitId: s.unitId,
  repoKey: 'r1',
  copyDir: null,
  stepId: s.stepId,
  def: FIX,
  round,
  sessionId: s.sessionId,
});

/** Длинная, но обычная причина отказа хука (у живых хуков — несколько предложений). */
const HOOK_REASON =
  'Blocked by the repository guard: pushing or rewriting history from an agent session is not allowed here. ' +
  'Commit locally and leave the push to the owner; the guard also refuses force pushes, tag deletion and any ' +
  'write to a protected branch. See the team rules in docs/CONTRIBUTING.md, section "Agents", before retrying.';

/** Настоящий кран слоя человека пишет `hook.refused` в журнал: n разных хуков, по отказу на каждый. */
function refuseHooks(task: LiveTask, sessionId: string, n: number, reason = HOOK_REASON): void {
  const got = bindingOf(task, sessionId);
  if (!('binding' in got)) throw new Error(got.reason);
  const tap = createUserLayerTap();
  for (let i = 0; i < n; i += 1) {
    const id = `${sessionId}-${i}`;
    const events: AdapterEvent[] = [
      {
        type: 'tool.requested',
        toolUseId: id,
        name: 'Bash',
        input: { command: `git push origin HEAD:refs/heads/feature-${i}` },
        cliInitiated: false,
      },
      {
        type: 'hook.refused',
        toolUseId: id,
        event: 'PreToolUse',
        hook: `PreToolUse:Bash:repository-guard-${i}.sh`,
        reason: `${reason} (rule ${i})`,
        cliInitiated: false,
      },
    ];
    for (const e of events) tap.onEvent(task, got.binding, e);
  }
}

type Add = (kind: JournalKind, data: unknown, x?: object) => void;

/** Свёртка журнала единицы правки — тем же `reduce`, что у живой задачи. */
function fold(build: (add: Add) => void): TaskFoldState {
  const taskId = newId();
  let state: TaskFoldState = initialState(taskId);
  let seq = 0;
  const add: Add = (kind, data, x = {}) => {
    seq += 1;
    const line = {
      v: 1,
      seq,
      at: seq,
      mono: seq * 1000,
      bootId: taskId,
      taskId,
      kind,
      actor: 'core',
      data,
      ...x,
    };
    state = reduce(state, line as JournalLine);
  };
  build(add);
  return state;
}

function started(add: Add, kind: string): string {
  const stepId = newId();
  add(
    'step.started',
    {
      stepId,
      unitId: FIX_UNIT,
      stepKind: kind,
      stepDefId: kind,
      round: 0,
      scenario: { id: 'lead', version: 1 },
      budgetMs: 0,
    },
    { unitId: FIX_UNIT, stepId },
  );
  add('step.transition', { stepId, event: 'start', from: 'queued', to: 'running' }, { stepId });
  return stepId;
}

/**
 * Замечания у предела секции (`FIX_BRIEF_BYTES`): большой круг ревью и красная финальная проверка
 * перед правкой — настоящий `fixBriefText` над свёрткой.
 */
function findingsAtMax(repeat = 10): { text: string; fixStep: string } {
  let fixStep = '';
  const long =
    'the formatter drops the fraction for currencies with minorUnits 0 and the test never calls it '.repeat(
      repeat,
    );
  const state = fold((add) => {
    const review = started(add, 'review');
    const findings = Array.from({ length: 30 }, (_, i) => ({
      file: `apps/web/src/features/Billing/model/format-${i}.ts`,
      line: i + 10,
      severity: 'major',
      text: `${i}: ${long}`,
    })) as Finding[];
    add(
      'step.claimed',
      {
        stepId: review,
        sessionId: newId(),
        claim: { stepId: review, outcome: 'done', requirements: [], summary: 'r', findings },
      },
      { stepId: review },
    );
    add(
      'step.transition',
      { stepId: review, event: 'checked-green', from: 'checking', to: 'done' },
      { stepId: review },
    );
    const gate = started(add, 'final-gate');
    add(
      'step.transition',
      { stepId: gate, event: 'fail', from: 'running', to: 'failed' },
      { stepId: gate },
    );
    add(
      'step.ended',
      {
        stepId: gate,
        outcome: 'failed',
        basis: 'core',
        reason:
          'gate-red: compose-refused: red-unchanged js:lint:apps/web (defect: red in the changed closure on the final tree); service-env js:test:. (env: no verdict: env); review-open 01a1-review',
      },
      { stepId: gate },
    );
    fixStep = started(add, 'fix');
  });
  return { text: fixBriefText(state, FIX_UNIT, fixStep)!, fixStep };
}

/** Пути ручных правок в копии: длинные пути монорепозитория, больше показанных 50. */
const EDITED = [
  'HEAD',
  ...Array.from(
    { length: 64 },
    (_, i) => `apps/web/src/features/ChatComposer/ui/Attachments/AttachmentRow-${i}.tsx`,
  ),
];

/** Все четыре части корзины `unit-state` на пределах их производителей. */
async function unitStateParts(
  task: LiveTask,
  caps: { repeat?: number; why?: string } = {},
): Promise<{ parts: BriefPart[]; findings: string; attempt: BriefPart }> {
  const earlier = seedSession(task, { stepKind: 'work', unitId: FIX_UNIT });
  refuseHooks(task, earlier.sessionId, 12);
  const fix = seedSession(task, { stepKind: 'fix', unitId: FIX_UNIT });
  const hooks = (await userLayerHooks(wiring(task)).preStep!(ctx(task, fix))).sections;
  const { text: findings, fixStep } = findingsAtMax(caps.repeat);
  // Прошлая попытка — в той форме, что строит ведущий (`lead.ts`): запись провала и новый уровень.
  const attempt = previousAttemptPart({
    stepId: fixStep,
    recordId: newId(),
    why: caps.why ?? 'a lowered tier failed this step',
    tier: 'claude-opus-5-5 high',
  })!;
  const parts: BriefPart[] = [
    ...(hooks as BriefPart[]),
    { id: 'findings', text: findings, from: 'conductor-wiring/fix-brief' },
    attempt,
    externalEditsSection(EDITED) as BriefPart,
  ];
  return { parts, findings, attempt };
}

/** Красный круг правки при полных требованиях: части шага в том виде, что собирает ведущий. */
async function redRoundParts(
  task: LiveTask,
  unitState: readonly BriefPart[],
  ids: readonly string[] = REQ_IDS,
): Promise<{
  parts: BriefPart[];
  requirements: BriefPart;
  scenario: BriefPart[];
  sessionId: string;
}> {
  const req = seedSession(task, { stepKind: 'fix', unitId: FIX_UNIT });
  ids.forEach((requirementId, i) =>
    task.append({
      kind: 'requirement.extracted',
      actor: 'core',
      data: {
        requirementId,
        ordinal: i + 1,
        text: `point ${i + 1}: ${'the amount formatter honours minorUnits of the currency '.repeat(6)}`,
        source: 'request',
        stepId: null,
      },
    }),
  );
  const requirements = (await requirementsHooks(wiring(task)).preStep!(ctx(task, req)))
    .sections as BriefSection[] as BriefPart[];
  const state = {
    ...task.state,
    created: {
      ...CREATED,
      title: 'Платёжная форма: суммы в валютах без дробной части печатаются с нулями',
    },
  };
  // Красный прежний круг правки — причина длиннее корзины шага, её режет `redLine`.
  const red = `final check red: ${'js:test:apps/web failed in format-amount.test.ts — expected "¥1,000" got "¥1,000.00"; '.repeat(40)}`;
  const scenario = scenarioSections(state, ctx(task, req, 1), undefined, red) as BriefPart[];
  const parts: BriefPart[] = [
    ...scenario,
    ...requirements,
    ...unitState,
    platformRulesPart('fix', '.agentdeck/notebook.md')!,
  ];
  return { parts, requirements: requirements[0]!, scenario, sessionId: req.sessionId };
}

const reqIds = (n: number): string[] =>
  Array.from(
    { length: n },
    (_, i) => `01920000-0000-7000-8000-00000000c${String(i).padStart(3, '0')}`,
  );
const REQ_IDS = reqIds(9);

/**
 * Больше требований шаг правки на пределах производителей не принимает (замер 15.11, ревью
 * re-check 2: «около 21–24»): следующее — громкий отказ с числом пунктов.
 */
const FIX_REQUIREMENTS_MAX = 20;

/** Заметки раздела требований («как заявлять» и прочие) — всё, что не строка и не метка среза. */
const notesOf = (text: string): string[] =>
  text
    .split('\n')
    .filter((l) => l !== 'Requirements:' && !l.startsWith('- R') && !l.startsWith('(requirement'));

/** Каждый id с вердиктом на месте, заметки производителя — целиком и в конце. */
function expectEveryRequirement(block: string, producer: string, ids = REQ_IDS): void {
  for (const [i, id] of ids.entries()) expect(block).toContain(`- R${i + 1} id ${id} [`);
  const notes = notesOf(producer);
  expect(notes.some((l) => l.startsWith('Report each requirement by its id'))).toBe(true);
  expect(block.endsWith(`\n${notes.join('\n')}`)).toBe(true);
}

const bytes = (s: string): number => Buffer.byteLength(s, 'utf8');

const sumBytes = (sections: readonly { bytes: number }[]): number =>
  sections.reduce((n, s) => n + s.bytes, 0);

const binBytes = (sections: readonly { id: string; bytes: number }[], bin: string): number =>
  sections.filter((p) => binOf(p.id as BriefPart['id']) === bin).reduce((n, p) => n + p.bytes, 0);

const blockOf = (brief: { text: string }, id: string): string => {
  const at = brief.text.indexOf(`## ${id}\n`);
  const next = brief.text.indexOf('\n\n## ', at + 1);
  return brief.text.slice(at, next < 0 ? undefined : next);
};

/** Прошлая попытка на пределе своего производителя (600 байт). */
const attemptAtCap = (): BriefPart =>
  previousAttemptPart({
    stepId: newId(),
    recordId: newId(),
    why: 'x'.repeat(1000),
    tier: 'claude-opus-5-5 high',
  })!;

/** Секция `findings` от хука ведущего (маска реестра — DLP) по сданному ревью с этими замечаниями. */
async function leadFindings(
  task: LiveTask,
  findings: Finding[],
  economy?: RunEconomy,
): Promise<BriefPart> {
  const review = seedSession(task, { stepKind: 'review', unitId: FIX_UNIT });
  task.append({
    kind: 'step.claimed',
    actor: 'core',
    stepId: review.stepId,
    data: {
      stepId: review.stepId,
      sessionId: review.sessionId,
      claim: { stepId: review.stepId, outcome: 'done', requirements: [], summary: 'r', findings },
    },
  } as never);
  task.append({
    kind: 'step.transition',
    actor: 'core',
    stepId: review.stepId,
    data: { stepId: review.stepId, event: 'checked-green', from: 'checking', to: 'done' },
  } as never);
  const fix = seedSession(task, { stepKind: 'fix', unitId: FIX_UNIT });
  const deps = {
    ...wiring(task),
    registry: {
      live: (id: string) => (id === task.taskId ? task : undefined),
      mask: dlpSecretMask,
    },
    ...(economy ? { economy } : {}),
  } as unknown as ConductorWiringDeps;
  const sections = (await leadHooks(deps).preStep!(ctx(task, fix))).sections as BriefPart[];
  return sections.find((p) => p.id === 'findings')!;
}

/** Секрет окружения сессии (пин): маска удлиняет его до `••••••`, +10 байт на вхождение. */
const PIN_SECRET = 'PGPASS12';

/** Замечания у предела, каждое со значением секрета пина. */
const pinSecretFindings = (value = PIN_SECRET): Finding[] =>
  Array.from({ length: 30 }, (_, i) => ({
    file: `apps/web/src/features/Billing/model/format-${i}.ts`,
    line: i + 10,
    severity: 'major',
    text: `${i}: run with ${value} set; the formatter drops the fraction for minorUnits 0 and more words here`,
  })) as Finding[];

/** Ключ маршрута под несекретным именем: секретом его делает только книга ключей сеанса. */
const ROUTE_KEY = 'llamakey1';

/** Пин с ключом маршрута, секретом пина, коротким и длинными значениями. */
const ROUTE_PIN = {
  LLAMA_ACCESS: ROUTE_KEY,
  DB_PASSWORD: PIN_SECRET,
  USER_TAG: 'bob',
  HOME_DIR: 'C:/Users/someone/projects/agentdeck',
  CYR_TAG: 'ключ1234',
  CYR_LONG: 'ключключключ',
};

/**
 * Экономика исполнителя над проводкой контекста; `known` отдаёт секрет пина при любом id сеанса —
 * как `sessionKnown` (секреты пина от сеанса не зависят); `reserve` — запас мерки до запуска.
 */
const economyWith = (
  known: readonly string[],
  reserve?: readonly string[],
  guard?: readonly string[],
): RunEconomy =>
  createRunEconomy({
    windows: new WindowBook(),
    now: () => Date.now(),
    context: createContextWiring({ homeRoot: tmpdir() }),
    known: () => known,
    ...(reserve ? { reserved: () => reserve } : {}),
    ...(guard ? { guarded: () => guard } : {}),
  });

const CUT_MARK = /\n… \[\d+ more lines?, \d+ bytes, cut to fit the brief budget\]$/;

/** Сдвиги `from..to` включительно — по случаю на каждый, а не цикл журналов в одном тесте. */
const offsets = (from: number, to: number): number[] =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

describe('fix brief on producer maxima (unit-state bin and the fix total)', () => {
  it('hook refusals and manual edits beside the largest findings fit the unit-state bin by a marked cut; findings and the previous attempt stay whole', async () => {
    const { task } = await openFresh();
    const { parts, findings, attempt } = await unitStateParts(task);
    // Каждый производитель сам по себе в своём пределе, а вместе — сверх корзины.
    const raw = parts.reduce((n, p) => n + Buffer.byteLength(`## ${p.id}\n${p.text}`, 'utf8'), 0);
    expect(raw).toBeGreaterThan(BIN_BUDGET['unit-state']);
    const brief = buildBrief(parts, 'fix');
    expect(binBytes(brief.placed, 'unit-state')).toBeLessThanOrEqual(BIN_BUDGET['unit-state']);
    expect(blockOf(brief, 'findings')).toBe(`## findings\n${findings}`);
    expect(blockOf(brief, 'previous-attempt')).toBe(`## previous-attempt\n${attempt.text}`);
    const handoff = blockOf(brief, 'handoff');
    expect(handoff).toMatch(/^## handoff\nThe user's own hooks refused these actions/);
    expect(handoff).toMatch(CUT_MARK);
    // Заголовок, 10 строк хуков и «… 2 more» — срезано 11 строк, метка называет их все.
    expect(handoff).toMatch(/… \[11 more lines, /);
    const edits = blockOf(brief, 'external-edits');
    expect(edits).toMatch(/^## external-edits\nThe human \(or another tool\) changed these paths/);
    expect(edits).toMatch(CUT_MARK);
    // Дельта той же сессии режет так же: отданные секции второй раз не уходят.
    expect(deltaOf(sentAfter({}, brief.placed), parts, 'fix')).toBeNull();
    task.close();
  });

  it('a red fix round with full requirements opens through the context wiring: requirements shrink their texts only — every id and note stays; findings, step and task stay whole', async () => {
    const { task } = await openFresh();
    const { parts: unitState, findings } = await unitStateParts(task);
    const { parts, requirements, scenario, sessionId } = await redRoundParts(task, unitState);
    const context = createContextWiring({ homeRoot: tmpdir() });
    // Замер на этих пределах: task 137, step 1935, requirements 1997, findings 2035, прошлая попытка
    // 214, reminder 292 — 6610 байт даже без отказов хуков (3831) и правок (3765): итог 6000 пробит.
    expect(context.refusal(parts, 'fix')).toBeNull();
    const opening = context.opening(task, sessionId, parts, 'fix')!;
    expect(opening.form).toBe('brief');
    expect(sumBytes(opening.sections)).toBeLessThanOrEqual(KIND_TOTAL.fix!);
    expect(binBytes(opening.sections, 'unit-state')).toBeLessThanOrEqual(BIN_BUDGET['unit-state']);
    // Отказы хуков и правки уступают итогу раньше требований — до одной метки, без головы.
    expect(blockOf(opening, 'handoff')).toBe('## handoff\n… [12 lines cut]');
    expect(blockOf(opening, 'external-edits')).toBe('## external-edits\n… [52 lines cut]');
    expect(blockOf(opening, 'findings')).toBe(`## findings\n${findings}`);
    for (const id of ['task', 'step'] as const)
      expect(blockOf(opening, id)).toBe(`## ${id}\n${scenario.find((p) => p.id === id)!.text}`);
    const shown = blockOf(opening, 'requirements');
    expect(bytes(shown)).toBeLessThan(bytes(`## requirements\n${requirements.text}`));
    expectEveryRequirement(shown, requirements.text);
    expect(shown).toMatch(/\(requirement texts cut to fit the brief budget: 9 of 9 shortened\)\n/);
    // Повтор в той же сессии с теми же частями — ничего нового: срез тот же, отпечатки совпали.
    context.delivered(task, sessionId, opening);
    expect(context.opening(task, sessionId, parts, 'fix')).toBeNull();
    task.close();
  });

  it('a later turn of the same session that brings the largest findings re-sends requirements shorter, never withdrawn: every id and note stays in the delta', async () => {
    const { task } = await openFresh();
    const { parts: unitState } = await unitStateParts(task);
    const { parts, requirements, sessionId } = await redRoundParts(task, unitState);
    const context = createContextWiring({ homeRoot: tmpdir() });
    const fewFindings = parts.map((p) =>
      p.id === 'findings' ? { ...p, text: p.text.split('\n').slice(0, 3).join('\n') } : p,
    );
    const first = context.opening(task, sessionId, fewFindings, 'fix')!;
    expect(first.form).toBe('brief');
    expect(blockOf(first, 'requirements')).toBe(`## requirements\n${requirements.text}`);
    context.delivered(task, sessionId, first);
    const later = context.opening(task, sessionId, parts, 'fix')!;
    expect(later.form).toBe('delta');
    expect(later.sections.map((s) => s.id)).toEqual(
      expect.arrayContaining(['findings', 'requirements']),
    );
    const resent = blockOf(later, 'requirements');
    expect(bytes(resent)).toBeLessThan(bytes(`## requirements\n${requirements.text}`));
    expectEveryRequirement(resent, requirements.text);
    task.close();
  });

  it('a later turn whose whole set cannot fit refuses naming the requirement count, never blaming the hooks', async () => {
    // Ревью 15.11 (re-check 3): у дельты укладка всего набора не легла, неурезанный handoff шёл
    // «изменённым», и отказ называл его — «handoff … unit-state bin to 9631 > 3000» без числа пунктов.
    const n = FIX_REQUIREMENTS_MAX + 1;
    const { task } = await openFresh();
    const { parts: unitState } = await unitStateParts(task);
    const ids = reqIds(n);
    const { parts, sessionId } = await redRoundParts(task, unitState, ids);
    const context = createContextWiring({ homeRoot: tmpdir() });
    const fewFindings = parts.map((p) =>
      p.id === 'findings' ? { ...p, text: p.text.split('\n').slice(0, 3).join('\n') } : p,
    );
    const first = context.opening(task, sessionId, fewFindings, 'fix')!;
    expect(first.form).toBe('brief');
    const shown = blockOf(first, 'requirements');
    expect(ids.filter((id) => shown.includes(`id ${id} [`))).toHaveLength(n);
    context.delivered(task, sessionId, first);
    let message = '';
    try {
      context.opening(task, sessionId, parts, 'fix');
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain(`(${n} requirement ids alone take `);
    expect(message).not.toMatch(/handoff|external-edits|unit-state/);
    task.close();
  });

  it('at the true producer caps (findings near 2300, previous attempt 600) hook refusals and manual edits collapse to their marks and the brief opens', async () => {
    const { task } = await openFresh();
    const why = `gate-red: ${'js:test:apps/web red in format-amount.test.ts after the lowered tier edit; '.repeat(30)}`;
    const { parts, findings, attempt } = await unitStateParts(task, { repeat: 1, why });
    // Ревью 15.11 (проба): замечания 2290 + попытка 560 рядом с одним отказом хука — отказ сборки.
    expect(bytes(findings)).toBeGreaterThan(2250);
    expect(bytes(attempt.text)).toBeGreaterThan(590);
    const fix = seedSession(task, { stepKind: 'fix', unitId: FIX_UNIT });
    const context = createContextWiring({ homeRoot: tmpdir() });
    expect(context.refusal(parts, 'fix')).toBeNull();
    const opening = context.opening(task, fix.sessionId, parts, 'fix')!;
    expect(binBytes(opening.sections, 'unit-state')).toBeLessThanOrEqual(BIN_BUDGET['unit-state']);
    expect(blockOf(opening, 'findings')).toBe(`## findings\n${findings}`);
    expect(blockOf(opening, 'previous-attempt')).toBe(`## previous-attempt\n${attempt.text}`);
    expect(blockOf(opening, 'handoff')).toBe('## handoff\n… [12 lines cut]');
    expect(blockOf(opening, 'external-edits')).toBe('## external-edits\n… [52 lines cut]');
    task.close();
  });

  it('FIX_BRIEF_BYTES leaves room for both one-line marks at any line count: findings at the cap, previous attempt at 600, many-line hook reasons and paths', async () => {
    const { task } = await openFresh();
    const earlier = seedSession(task, { stepKind: 'work', unitId: FIX_UNIT });
    // Причину отказа хук пишет как хочет: `clip` режет её по длине, переводы строк остаются —
    // 11 хуков по ~280 строк дают метке четыре цифры.
    refuseHooks(task, earlier.sessionId, 11, `refused${'\n'.repeat(280)}see the guard log`);
    const fix = seedSession(task, { stepKind: 'fix', unitId: FIX_UNIT });
    const hooks = (await userLayerHooks(wiring(task)).preStep!(ctx(task, fix)))
      .sections as BriefPart[];
    // `status -z` отдаёт путь с переводами строк как есть: 64 таких пути — пять цифр в метке.
    const edits = externalEditsSection(
      Array.from({ length: 64 }, (_, i) => `dir/a${i}${'\n'.repeat(250)}b.ts`),
    ) as BriefPart;
    const attempt = previousAttemptPart({
      stepId: newId(),
      recordId: newId(),
      why: 'x'.repeat(1000),
      tier: 'claude-opus-5-5 high',
    })!;
    expect(bytes(attempt.text)).toBe(PREVIOUS_ATTEMPT_BYTES);
    // Замечания на пределе их производителя (что `fixBriefText` его держит — fix-brief.test.ts).
    const findings: BriefPart = {
      id: 'findings',
      text: 'f'.repeat(FIX_BRIEF_BYTES),
      from: 'conductor-wiring/fix-brief',
    };
    const brief = buildBrief([...hooks, findings, attempt, edits], 'fix');
    expect(binBytes(brief.placed, 'unit-state')).toBeLessThanOrEqual(BIN_BUDGET['unit-state']);
    const handoff = blockOf(brief, 'handoff');
    const edited = blockOf(brief, 'external-edits');
    expect(handoff).toMatch(/^## handoff\n… \[\d{4} lines cut\]$/);
    expect(edited).toMatch(/^## external-edits\n… \[\d{5} lines cut\]$/);
    // Предел для любого числа строк: строка JS короче 2^29 знаков, число строк — не длиннее 9 цифр.
    const widest = (block: string): number =>
      bytes(block.replace(/\d+ lines cut/, `${'9'.repeat(9)} lines cut`));
    expect(
      bytes(`## findings\n${findings.text}`) +
        bytes(`## previous-attempt\n${attempt.text}`) +
        widest(handoff) +
        widest(edited),
    ).toBeLessThanOrEqual(BIN_BUDGET['unit-state']);
    task.close();
  });

  it('twenty requirements at the fix caps: every id stays visible — the tail drops its text, never its id', async () => {
    const { task } = await openFresh();
    const { parts: unitState } = await unitStateParts(task);
    const ids = reqIds(20);
    const { parts, requirements, sessionId } = await redRoundParts(task, unitState, ids);
    const context = createContextWiring({ homeRoot: tmpdir() });
    expect(context.refusal(parts, 'fix')).toBeNull();
    const opening = context.opening(task, sessionId, parts, 'fix')!;
    expect(sumBytes(opening.sections)).toBeLessThanOrEqual(KIND_TOTAL.fix!);
    const shown = blockOf(opening, 'requirements');
    // Ревью 15.11: 19 из 20 id и «(1 more requirements not shown)» — правка не заявила бы R20.
    expect(shown).not.toContain('not shown');
    expectEveryRequirement(shown, requirements.text, ids);
    expect(shown).toMatch(
      /\(requirement texts cut to fit the brief budget: 20 of 20 shortened, \d+ shown by id only\)\n/,
    );
    expect(shown).toContain(`\n- R20 id ${ids[19]} [open]\n`);
    task.close();
  });

  // Каждое число требований — свой случай со своим журналом: цикл из журналов на fsync упирался
  // в общий таймаут на медленном томе (Dev Drive), а таймауты не поднимаются.
  describe('the fix threshold at the producer caps is pinned: up to FIX_REQUIREMENTS_MAX requirements open with every id, one more refuses naming the count', () => {
    const counts = Array.from({ length: FIX_REQUIREMENTS_MAX - 13 }, (_, i) => i + 15);
    it.each(counts)('n=%i', async (n) => {
      // Порог — следствие бюджетов, а не обещание: бюджеты не ослабляются (решение 15.11), а сдвиг
      // порога (формат строки, заметки, пределы частей) краснит этот тест, а не прогон задачи.
      const { task } = await openFresh();
      const { parts: unitState } = await unitStateParts(task);
      const ids = reqIds(n);
      const { parts, sessionId } = await redRoundParts(task, unitState, ids);
      const context = createContextWiring({ homeRoot: tmpdir() });
      const refusal = context.refusal(parts, 'fix');
      let outcome: string;
      if (refusal === null) {
        const shown = blockOf(context.opening(task, sessionId, parts, 'fix')!, 'requirements');
        const visible = ids.filter((id) => shown.includes(`id ${id} [`)).length;
        outcome = `${n}:open ${visible}/${n}`;
      } else
        outcome = refusal.includes(`(${n} requirement ids alone take `)
          ? `${n}:refuse named`
          : `${n}:refuse unnamed: ${refusal}`;
      task.close();
      expect(outcome).toBe(n <= FIX_REQUIREMENTS_MAX ? `${n}:open ${n}/${n}` : `${n}:refuse named`);
    });
  });

  it('when even the bare ids cannot fit the fix total the build refuses and names the requirement count', async () => {
    const { task } = await openFresh();
    const { parts: unitState } = await unitStateParts(task);
    const { parts } = await redRoundParts(task, unitState, reqIds(40));
    const refusal = createContextWiring({ homeRoot: tmpdir() }).refusal(parts, 'fix');
    // Отказ называет остаток лучшей укладки — голые id против итога, а не неурезанный набор
    // (ревью 15.11: первым шёл «handoff fills the unit-state bin to 9845 > 3000», хотя корзину
    // укладка разрешала, а упёрлось в число пунктов).
    const text = refusal ?? '';
    expect(text).toMatch(/^brief over budget for step kind fix: /);
    // Каждое названное нарушение — о голых id: корзина требований и итог, ни слова о прочих частях.
    const named = text.match(/ bytes > \d+/g) ?? [];
    const hidden =
      text.match(/\(40 requirement ids alone take \d+ bytes; no id is hidden\)/g) ?? [];
    expect(named.length).toBeGreaterThan(0);
    expect(hidden).toHaveLength(named.length);
    expect(text).not.toMatch(/handoff|external-edits|unit-state/);
    const got = /total (\d+) bytes > 6000 \(40 requirement ids alone take (\d+) bytes/.exec(text);
    expect(got, text).not.toBeNull();
    const [total, need] = [Number(got![1]), Number(got![2])];
    const uncut = parts.reduce((n, p) => n + bytes(`## ${p.id}\n${p.text}`), 0);
    expect(need).toBeLessThan(total);
    expect(total).toBeLessThan(uncut);
    // Итог укладки — голые id и остальное, уступающие части сжаты до меток: сверх id — меньше 6000.
    expect(total - need).toBeLessThan(6000);
    task.close();
  });

  it('findings with short secrets at the cap are measured masked by the lead hook: the fix brief still opens', async () => {
    const { task } = await openFresh();
    const { parts: unitState } = await unitStateParts(task);
    // Короткое значение секрета маска удлиняет до 18 байт: замечания, меренные до маски у предела,
    // пробивали корзину (ревью 15.11: findings 2289 + один `password=a` — отказ сборки).
    const findings = Array.from({ length: 30 }, (_, i) => ({
      file: `apps/web/src/features/Billing/model/format-${i}.ts`,
      line: i + 10,
      severity: 'major',
      text: `${i}: the fixture logs in with password=a and the formatter drops the fraction for minorUnits 0`,
    })) as Finding[];
    const masked = await leadFindings(task, findings);
    expect(masked.text).not.toContain('password=a');
    expect(masked.text).toContain(`password=${SECRET_MASK}`);
    const parts = [
      ...unitState.filter((p) => p.id !== 'findings' && p.id !== 'previous-attempt'),
      masked,
      attemptAtCap(),
    ];
    expect(createContextWiring({ homeRoot: tmpdir() }).refusal(parts, 'fix')).toBeNull();
    expect(bytes(masked.text)).toBeLessThanOrEqual(FIX_BRIEF_BYTES);
    expect(bytes(masked.text)).toBeGreaterThan(FIX_BRIEF_BYTES - 200);
    const brief = buildBrief(parts, 'fix');
    expect(blockOf(brief, 'findings')).toBe(`## findings\n${masked.text}`);
    task.close();
  });

  describe('a line clipped inside a mask is measured after the final mask: no line grows past 700 and the brief opens at every filler width', () => {
    // Ревью 15.11 (re-check 2): срез строки внутри `••••••` оставлял `password=•• […]`, финальная
    // маска выращивала его обратно до шести точек — строки 715 > 700, замечания 2330 > 2289.
    const pre = (i: number): string =>
      `${i + 1}. \`apps/web/src/features/Billing/model/format-${i}.ts:${i + 10}\` [major] — `;
    const long = (i: number): string =>
      `${'x'.repeat(694 - 13 - bytes(pre(i)))} password=a ${'y'.repeat(150)}`;
    // Каждая ширина — свой случай со своим журналом (fw = 0..64 шагом 2): 33 журнала в одном тесте
    // упирались в общий таймаут на медленном томе (Dev Drive), а таймауты не поднимаются.
    const fillerWidths = Array.from({ length: 33 }, (_, i) => i * 2);
    it.each(fillerWidths)('fw=%i', async (fw) => {
      const failures: string[] = [];
      const { task } = await openFresh();
      const { parts: unitState } = await unitStateParts(task);
      const findings = [
        ...[0, 1, 2].map((i) => ({
          file: `apps/web/src/features/Billing/model/format-${i}.ts`,
          line: i + 10,
          severity: 'major',
          text: long(i),
        })),
        ...Array.from({ length: 30 }, (_, j) => ({
          file: `apps/web/src/features/Billing/model/format-${j + 3}.ts`,
          line: j + 13,
          severity: 'major',
          text: `ok ${'z'.repeat(fw)}`,
        })),
      ] as Finding[];
      const masked = await leadFindings(task, findings);
      const parts = [
        ...unitState.filter((p) => p.id !== 'findings' && p.id !== 'previous-attempt'),
        masked,
        attemptAtCap(),
      ];
      const over = masked.text.split('\n').filter((l) => bytes(l) > FINDING_LINE_BYTES);
      if (over.length > 0)
        failures.push(`fw=${fw}: ${over.length} line(s) > ${FINDING_LINE_BYTES}`);
      if (bytes(masked.text) > FIX_BRIEF_BYTES)
        failures.push(`fw=${fw}: findings ${bytes(masked.text)} > ${FIX_BRIEF_BYTES}`);
      try {
        const brief = buildBrief(parts, 'fix');
        // Сборка снова маскирует часть (`renderPart`): уложенный текст едет байт в байт.
        if (blockOf(brief, 'findings') !== `## findings\n${masked.text}`)
          failures.push(`fw=${fw}: findings changed by the final mask`);
      } catch (err) {
        failures.push(`fw=${fw}: ${(err as Error).message}`);
      }
      // Срез у маски уносит её точки целиком: значения секрета нет ни целиком, ни частью.
      if (!masked.text.includes('password= […]\n')) failures.push(`fw=${fw}: mask tail kept`);
      if (/password=[^•\s]/.test(masked.text)) failures.push(`fw=${fw}: secret value shown`);
      task.close();
      expect(failures).toEqual([]);
    });
  });

  describe('a line clipped inside a ${VAR} reference is masked again before it is measured: the cut never grows a mask past 700', () => {
    // Ревью 15.11 (re-check 3): ссылка `${PGPASSWORD_FOR_THE_STAND}` целиком маской не трогается, а
    // срезанная до `password=$ […]` — уже значение секрета, финальная маска растит её на 17 байт.
    // Тест с точками маски у среза этого не видел: мутант без повторной маски среза выживал.
    const pre = `1. \`apps/web/src/features/Billing/model/format-0.ts:10\` [major] — `;
    // Каждый сдвиг — свой случай со своим журналом (см. ширины выше).
    it.each(offsets(684, 699))('at=%i', async (at) => {
      const failures: string[] = [];
      const { task } = await openFresh();
      const { parts: unitState } = await unitStateParts(task);
      // `$` ссылки встаёт на байт `at` строки: срез (694 байта до метки) проходит сквозь ссылку.
      const text = `${'x'.repeat(at - bytes(pre) - 10)} password=\${PGPASSWORD_FOR_THE_STAND} ${'y'.repeat(150)}`;
      const findings = [
        {
          file: 'apps/web/src/features/Billing/model/format-0.ts',
          line: 10,
          severity: 'major',
          text,
        },
      ] as Finding[];
      const masked = await leadFindings(task, findings);
      const parts = [
        ...unitState.filter((p) => p.id !== 'findings' && p.id !== 'previous-attempt'),
        masked,
        attemptAtCap(),
      ];
      const over = masked.text.split('\n').filter((l) => bytes(l) > FINDING_LINE_BYTES);
      if (over.length > 0)
        failures.push(`at=${at}: line ${bytes(over[0]!)} > ${FINDING_LINE_BYTES}`);
      try {
        const brief = buildBrief(parts, 'fix');
        if (blockOf(brief, 'findings') !== `## findings\n${masked.text}`)
          failures.push(`at=${at}: findings changed by the final mask`);
      } catch (err) {
        failures.push(`at=${at}: ${(err as Error).message}`);
      }
      task.close();
      expect(failures).toEqual([]);
    });
  });

  it('pin secrets are measured by the lead hook through the economy: findings full of one open at the cap and ride byte for byte', async () => {
    // Ревью 15.11 (re-check 2): крючок мерил без секретов окружения сессии, бриф с ними
    // (`opening(..., known)`) отказывал — 13 вхождений `PGPASS12`: 10620 > 3000.
    const { task } = await openFresh();
    const { parts: unitState } = await unitStateParts(task);
    const economy = economyWith([PIN_SECRET]);
    const masked = await leadFindings(task, pinSecretFindings(), economy);
    expect(masked.text).not.toContain(PIN_SECRET);
    expect(masked.text).toContain(`with ${SECRET_MASK} set`);
    expect(bytes(masked.text)).toBeLessThanOrEqual(FIX_BRIEF_BYTES);
    const parts = [
      ...unitState.filter((p) => p.id !== 'findings' && p.id !== 'previous-attempt'),
      masked,
      attemptAtCap(),
    ];
    const fix = seedSession(task, { stepKind: 'fix', unitId: FIX_UNIT });
    expect(economy.briefRefusal!(task, ctx(task, fix), parts)).toBeNull();
    const context = createContextWiring({ homeRoot: tmpdir() });
    const opening = context.opening(task, fix.sessionId, parts, 'fix', [PIN_SECRET])!;
    expect(blockOf(opening, 'findings')).toBe(`## findings\n${masked.text}`);
    expect(binBytes(opening.sections, 'unit-state')).toBeLessThanOrEqual(BIN_BUDGET['unit-state']);
    task.close();
  });

  it('the pre-spawn refusal measures with the pin secrets: a brief that overflows only once they are masked refuses before any session opens', async () => {
    const { task } = await openFresh();
    const { parts: unitState } = await unitStateParts(task);
    // Замечания, меренные без секрета (крючок без экономики), — у предела и с секретом как есть.
    const raw = await leadFindings(task, pinSecretFindings());
    expect((raw.text.match(new RegExp(PIN_SECRET, 'g')) ?? []).length).toBeGreaterThanOrEqual(13);
    const parts = [
      ...unitState.filter((p) => p.id !== 'findings' && p.id !== 'previous-attempt'),
      raw,
      attemptAtCap(),
    ];
    const fix = seedSession(task, { stepKind: 'fix', unitId: FIX_UNIT });
    expect(economyWith([]).briefRefusal!(task, ctx(task, fix), parts)).toBeNull();
    // Тот же бриф с секретом пина: проверка до запуска отказывает — так же, как отказал бы бриф.
    const refusal = economyWith([PIN_SECRET]).briefRefusal!(task, ctx(task, fix), parts);
    expect(refusal).toMatch(/unit-state bin to \d+ bytes > 3000/);
    expect(() =>
      createContextWiring({ homeRoot: tmpdir() }).opening(task, fix.sessionId, parts, 'fix', [
        PIN_SECRET,
      ]),
    ).toThrow(refusal!);
    task.close();
  });

  it('short pin values of any name are the pre-spawn reserve: values the mask can only grow, by bytes, never long ones', () => {
    // Порог — байты маски (18), не символы: `ключ1234` — 8 символов, 12 байт, маска его удлиняет.
    expect(shortPinValues(ROUTE_PIN)).toEqual([ROUTE_KEY, PIN_SECRET, 'ключ1234']);
    expect(shortPinValues({})).toEqual([]);
  });

  it('a short route key under a non-secret name is reserved before the spawn: 13 occurrences refuse before any session opens', async () => {
    // Ревью 15.11 (re-check 3): ключ маршрута (`LLAMA_ACCESS=llamakey1`) до запуска не известен —
    // мерка до запуска пропускала бриф, а уже запущенная сессия отказывала (unit-state 3089 > 3000).
    const { task } = await openFresh();
    const { parts: unitState } = await unitStateParts(task);
    const raw = await leadFindings(task, pinSecretFindings(ROUTE_KEY));
    expect((raw.text.match(new RegExp(ROUTE_KEY, 'g')) ?? []).length).toBeGreaterThanOrEqual(13);
    const parts = [
      ...unitState.filter((p) => p.id !== 'findings' && p.id !== 'previous-attempt'),
      raw,
      attemptAtCap(),
    ];
    const fix = seedSession(task, { stepKind: 'fix', unitId: FIX_UNIT });
    expect(economyWith([]).briefRefusal!(task, ctx(task, fix), parts)).toBeNull();
    const refusal = economyWith([], shortPinValues(ROUTE_PIN)).briefRefusal!(
      task,
      ctx(task, fix),
      parts,
    );
    expect(refusal).toMatch(/unit-state bin to \d+ bytes > 3000/);
    // Бриф сессии, чья книга ключей назвала `LLAMA_ACCESS`, отказал бы тем же — уже после запуска.
    expect(() =>
      createContextWiring({ homeRoot: tmpdir() }).opening(task, fix.sessionId, parts, 'fix', [
        ROUTE_KEY,
      ]),
    ).toThrow(refusal!);
    task.close();
  });

  it('the lead hook measures with the reserve but masks without it: route-key findings stay readable and open at the cap once the session masks them', async () => {
    const { task } = await openFresh();
    const { parts: unitState } = await unitStateParts(task);
    const economy = economyWith([], shortPinValues(ROUTE_PIN));
    const masked = await leadFindings(task, pinSecretFindings(ROUTE_KEY), economy);
    // Запас текст не маскирует: под несекретным именем бывают и обычные слова.
    expect(masked.text).toContain(`with ${ROUTE_KEY} set`);
    const parts = [
      ...unitState.filter((p) => p.id !== 'findings' && p.id !== 'previous-attempt'),
      masked,
      attemptAtCap(),
    ];
    const fix = seedSession(task, { stepKind: 'fix', unitId: FIX_UNIT });
    expect(economy.briefRefusal!(task, ctx(task, fix), parts)).toBeNull();
    const context = createContextWiring({ homeRoot: tmpdir() });
    const opening = context.opening(task, fix.sessionId, parts, 'fix', [ROUTE_KEY])!;
    expect(opening.text).not.toContain(ROUTE_KEY);
    expect(blockOf(opening, 'findings')).toBe(
      `## findings\n${masked.text.split(ROUTE_KEY).join(SECRET_MASK)}`,
    );
    expect(binBytes(opening.sections, 'unit-state')).toBeLessThanOrEqual(BIN_BUDGET['unit-state']);
    task.close();
  });

  describe('a line clipped inside a reserved value drops its started part: no prefix of a route key is left open and no line grows past 700', () => {
    const pre = `1. \`apps/web/src/features/Billing/model/format-0.ts:10\` [major] — `;
    it.each(offsets(682, 699))('at=%i', async (at) => {
      const economy = economyWith([], shortPinValues(ROUTE_PIN));
      const failures: string[] = [];
      const { task } = await openFresh();
      const { parts: unitState } = await unitStateParts(task);
      // Ключ начинается с байта `at` строки: срез (694 байта до метки) проходит сквозь него или рядом.
      const text = `${'x'.repeat(at - bytes(pre) - 5)} key ${ROUTE_KEY} ${'y'.repeat(150)}`;
      const findings = [
        {
          file: 'apps/web/src/features/Billing/model/format-0.ts',
          line: 10,
          severity: 'major',
          text,
        },
      ] as Finding[];
      const masked = await leadFindings(task, findings, economy);
      for (let k = 1; k < ROUTE_KEY.length; k += 1)
        if (masked.text.includes(` ${ROUTE_KEY.slice(0, k)} […]`))
          failures.push(`at=${at}: '${ROUTE_KEY.slice(0, k)}' left open`);
      const parts = [
        ...unitState.filter((p) => p.id !== 'findings' && p.id !== 'previous-attempt'),
        masked,
        attemptAtCap(),
      ];
      try {
        const opening = createContextWiring({ homeRoot: tmpdir() }).opening(
          task,
          seedSession(task, { stepKind: 'fix', unitId: FIX_UNIT }).sessionId,
          parts,
          'fix',
          [ROUTE_KEY],
        )!;
        const over = blockOf(opening, 'findings')
          .split('\n')
          .filter((l) => bytes(l) > FINDING_LINE_BYTES);
        if (over.length > 0) failures.push(`at=${at}: line ${bytes(over[0]!)} > 700`);
      } catch (err) {
        failures.push(`at=${at}: ${(err as Error).message}`);
      }
      task.close();
      expect(failures).toEqual([]);
    });
  });

  describe('overlapping guard values are dropped until none is left started: removing one value never leaves the start of another open', () => {
    // `alphakey12beta34`: второй ключ начинается внутри первого. Срез после целого первого убирает
    // начало второго — и открывает начало первого (`alpha […]`); один проход его бы оставил.
    const [first, second] = ['alphakey12', 'key12beta34'];
    const pre = `1. \`apps/web/src/features/Billing/model/format-0.ts:10\` [major] — `;
    it.each(offsets(682, 699))('at=%i', async (at) => {
      const economy = economyWith([], [], [first, second]);
      const failures: string[] = [];
      const { task } = await openFresh();
      const text = `${'x'.repeat(at - bytes(pre) - 5)} val ${first}beta34 ${'y'.repeat(150)}`;
      const findings = [
        {
          file: 'apps/web/src/features/Billing/model/format-0.ts',
          line: 10,
          severity: 'major',
          text,
        },
      ] as Finding[];
      const masked = await leadFindings(task, findings, economy);
      const line = masked.text.split('\n').find((l) => l.startsWith('1. '))!;
      for (const value of [first, second])
        for (let k = 1; k < value.length; k += 1)
          if (line.endsWith(` ${value.slice(0, k)} […]`))
            failures.push(`at=${at}: '${value.slice(0, k)}' left open`);
      task.close();
      expect(failures).toEqual([]);
    });
  });

  describe('a line clipped inside a long route key drops its started part too: every pin value guards the cut, the measure still reserves only short ones', () => {
    // Ревью 15.11 (re-check 4): страж среза знал только запас (<18 байт) — ключ маршрута длиннее
    // маски под несекретным именем оставлял начало (`localrouteke […]`) на 9 сдвигах из 18.
    const longKey = 'localroutekeyvalue0123456789';
    const pin = { ...ROUTE_PIN, PROXY_ACCESS: longKey };

    it('the long key guards the cut and is not reserved', () => {
      expect(shortPinValues(pin)).not.toContain(longKey);
      // Страж — все значения не короче 8 символов, любой длины; `bob` короче — не в нём.
      expect(pinValues(pin)).toEqual([
        ROUTE_KEY,
        PIN_SECRET,
        ROUTE_PIN.HOME_DIR,
        'ключ1234',
        'ключключключ',
        longKey,
      ]);
    });

    const pre = `1. \`apps/web/src/features/Billing/model/format-0.ts:10\` [major] — `;
    it.each(offsets(682, 699))('at=%i', async (at) => {
      const economy = economyWith([], shortPinValues(pin), pinValues(pin));
      const failures: string[] = [];
      const { task } = await openFresh();
      const { parts: unitState } = await unitStateParts(task);
      const text = `${'x'.repeat(at - bytes(pre) - 5)} key ${longKey} ${'y'.repeat(150)}`;
      const findings = [
        {
          file: 'apps/web/src/features/Billing/model/format-0.ts',
          line: 10,
          severity: 'major',
          text,
        },
      ] as Finding[];
      const masked = await leadFindings(task, findings, economy);
      const parts = [
        ...unitState.filter((p) => p.id !== 'findings' && p.id !== 'previous-attempt'),
        masked,
        attemptAtCap(),
      ];
      try {
        // Сеанс, чья книга ключей назвала `PROXY_ACCESS`: бриф маскирует ключ только целиком.
        const opening = createContextWiring({ homeRoot: tmpdir() }).opening(
          task,
          seedSession(task, { stepKind: 'fix', unitId: FIX_UNIT }).sessionId,
          parts,
          'fix',
          [longKey],
        )!;
        for (let k = 1; k < longKey.length; k += 1)
          if (opening.text.includes(` ${longKey.slice(0, k)} […]`))
            failures.push(`at=${at}: '${longKey.slice(0, k)}' left open`);
        const over = blockOf(opening, 'findings')
          .split('\n')
          .filter((l) => bytes(l) > FINDING_LINE_BYTES);
        if (over.length > 0) failures.push(`at=${at}: line ${bytes(over[0]!)} > 700`);
      } catch (err) {
        failures.push(`at=${at}: ${(err as Error).message}`);
      }
      task.close();
      expect(failures).toEqual([]);
    });
  });
});
