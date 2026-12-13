import type { StepDef } from '@agentdeck/contracts/core/scenario';
import { describe, expect, it } from 'vitest';
import { seedBeM01Split } from '../../conductor/gates/__fixtures__/be-m-01-split.ts';
import { bindingOf } from '../../conductor/model-tools/binding.ts';
import { handleModelTool } from '../../conductor/model-tools/model-tools.ts';
import {
  R1,
  R2,
  seedRequirements,
  seedSession,
  toolDeps,
} from '../../conductor/model-tools/__fixtures__/seed.ts';
import type { StepCtx } from '../../conductor/run/run.types.ts';
import { BIN_BUDGET, enforceBudget, renderPart } from '../../context/brief/index.ts';
import { refitRequirements, requirementsFloor } from '../../context/brief/rows.ts';
import { CREATED, MINI_SCENARIO, openFresh } from '../../journal/__fixtures__/journal-harness.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import type { ConductorWiringDeps } from './conductor-wiring.types.ts';
import { requirementsHooks } from './requirements.ts';

/**
 * Крючки зоны C на живой задаче: бриф называет требования по id с вердиктом; после шага судья
 * пишет строку решения и изменившиеся вердикты, ворота шага судятся по тем же фактам; крах между
 * `step.claimed` и извлечением дописывается; несчитанный дифф — шаг стоит, а не «ничего не
 * изменено». Подменена только внешняя граница (хранилище записей и дерево — `toolDeps`).
 */

const WORK = MINI_SCENARIO.steps[0] as StepDef;

/**
 * Больше требований корзина плана (2000) не вмещает даже голыми id — замер 15.11 (ревью re-check 2:
 * «план отказывает примерно с 29, дочерние части деления — на несколько раньше»).
 */
const PLAN_REQUIREMENTS_MAX = 28;
const CHILD_PLAN_REQUIREMENTS_MAX = 25;

function wiring(task: LiveTask, deps = toolDeps({ 'rec-green': 'pass' })): ConductorWiringDeps {
  return {
    registry: { live: (id: string) => (id === task.taskId ? task : undefined) },
    verifier: { verify: { records: deps.records, evidence: deps.evidence } },
    note: () => undefined,
  } as unknown as ConductorWiringDeps;
}

/** Извлечённые требования со своим текстом (у `seedRequirements` текст фиксирован). */
function extract(task: LiveTask, rows: readonly (readonly [string, string])[]): void {
  rows.forEach(([requirementId, text], i) =>
    task.append({
      kind: 'requirement.extracted',
      actor: 'core',
      data: { requirementId, ordinal: i + 1, text, source: 'request', stepId: null },
    }),
  );
}

function ctx(
  task: LiveTask,
  seeded: { unitId: string; stepId: string; sessionId: string },
  def: StepDef,
): StepCtx {
  return {
    taskId: task.taskId,
    unitId: seeded.unitId,
    repoKey: 'r1',
    copyDir: null,
    stepId: seeded.stepId,
    def,
    round: 0,
    sessionId: seeded.sessionId,
  };
}

describe('requirements hooks', () => {
  it('preStep lists requirements by id with verdicts; an intake with none is told to extract', async () => {
    const { task } = await openFresh();
    const hooks = requirementsHooks(wiring(task));
    const intake = seedSession(task, { stepKind: 'intake' });
    const empty = await hooks.preStep!(ctx(task, intake, { ...WORK, kind: 'intake' }));
    expect(empty.sections).toEqual([
      {
        id: 'requirements',
        from: 'conductor/requirements',
        text: expect.stringMatching(/step_done\.extracted/),
      },
    ]);
    seedRequirements(task, [R1]);
    const work = await hooks.preStep!(ctx(task, intake, WORK));
    expect(work.sections[0]?.text).toContain(`R1 id ${R1} [open]: requirement 1`);
    task.close();
  });

  it('a step without the check tool (plan) is told to claim no requirement and map them to pieces; a step with it is told covered = record ids', async () => {
    // Настоящий прогон этапа 13 (ts-s-01): план, которому `check` не дан, услышал «covered with
    // record ids» и сослался на несуществующие записи — `step_done` отказан, круг потерян.
    const { task } = await openFresh();
    const hooks = requirementsHooks(wiring(task));
    const seeded = seedSession(task, { stepKind: 'plan' });
    seedRequirements(task, [R1]);
    const plan = (await hooks.preStep!(ctx(task, seeded, { ...WORK, kind: 'plan' }))).sections;
    const planText = plan.map((s) => s.text).join('\n');
    expect(planText).toContain('This step runs no checks');
    expect(planText).toContain('units[].acRefs');
    expect(planText).toContain('added:<index>');
    expect(planText).not.toContain('covered with record ids');
    const work = (await hooks.preStep!(ctx(task, seeded, WORK))).sections;
    expect(work.map((s) => s.text).join('\n')).toContain('covered with record ids');
    task.close();
  });

  it('the requirements section fits its brief bin: long texts are cut evenly and named, every id and verdict stays, the notes stay; a short list stays whole', async () => {
    // Настоящий прогон этапа 13 (ts-s-01, 001d): план дочерней задачи XL получил требования на
    // 2290 байт при корзине 2000 — `brief-over-budget`, шаг не начался, задача упала.
    const { task } = await openFresh();
    const hooks = requirementsHooks(wiring(task));
    const seeded = seedSession(task, { stepKind: 'plan' });
    const ids = Array.from(
      { length: 9 },
      (_, i) => `01920000-0000-7000-8000-00000000c${String(i).padStart(3, '0')}`,
    );
    // Кириллица (два байта на букву) вперемешку с латиницей: доля — в байтах, а не в символах.
    extract(
      task,
      ids.map((id, i) => [
        id,
        i % 2 === 0
          ? `пункт ${i + 1}: ${'длинное требование '.repeat(12)}`
          : `point ${i + 1}: ${'long requirement '.repeat(24)}`,
      ]),
    );
    const sections = (await hooks.preStep!(ctx(task, seeded, { ...WORK, kind: 'plan' }))).sections;
    expect(() =>
      enforceBudget(
        sections.map((s) => renderPart(s, 'brief')),
        'plan',
      ),
    ).not.toThrow();
    const text = sections[0]?.text ?? '';
    for (const [i, id] of ids.entries())
      expect(text).toContain(`R${i + 1} id ${id} [open]: ${i % 2 === 0 ? 'пункт' : 'point'}`);
    expect(text).toContain('(requirement texts cut to fit the brief budget: 9 of 9 shortened)');
    expect(text).toContain('This step runs no checks');
    expect(text).toContain('units[].acRefs');
    // Каждый текст обрезан, но не до пустоты: доля одна на всех В БАЙТАХ (кириллица и латиница
    // равны с точностью до одной буквы), а не «первые целиком, прочие пусты».
    const kept = [...text.matchAll(/\[open\]: (.*)…$/gm)].map((m) => m[1] ?? '');
    expect(kept).toHaveLength(9);
    for (const k of kept) expect(k).toMatch(/^(пункт|point) \d: (длинное|long)/);
    const shares = kept.map((k) => Buffer.byteLength(k));
    expect(Math.max(...shares) - Math.min(...shares)).toBeLessThanOrEqual(1);
    // Доля — наибольшая, что влезает: ещё по букве каждому тексту корзину бы переполнило.
    const block = renderPart(sections[0]!, 'brief').bytes;
    expect(BIN_BUDGET.requirements - block).toBeLessThan(2 * 9);
    task.close();

    const short = await openFresh();
    const s2 = seedSession(short.task, { stepKind: 'plan' });
    extract(short.task, [[R1, 'requirement 1']]);
    const whole = (
      await requirementsHooks(wiring(short.task)).preStep!(
        ctx(short.task, s2, { ...WORK, kind: 'plan' }),
      )
    ).sections[0]?.text;
    expect(whole).toContain(`R1 id ${R1} [open]: requirement 1\n`);
    expect(whole).not.toContain('cut to fit');
    short.task.close();
  });

  it('more requirements than even their bare ids fit: no id is hidden, the build refuses naming the count', async () => {
    const { task } = await openFresh();
    const seeded = seedSession(task, { stepKind: 'plan' });
    const ids = Array.from(
      { length: 60 },
      (_, i) => `01920000-0000-7000-8000-00000000d${String(i).padStart(3, '0')}`,
    );
    extract(
      task,
      ids.map((id, i) => [id, `point ${i + 1}`]),
    );
    const sections = (
      await requirementsHooks(wiring(task)).preStep!(ctx(task, seeded, { ...WORK, kind: 'plan' }))
    ).sections;
    // Спрятанный id шаг не заявит никогда: инструмента, что отдал бы требования, у модели нет —
    // лучше громкий отказ с числом пунктов, чем финал, красный по кругу (решение 15.11).
    expect(() =>
      enforceBudget(
        sections.map((s) => renderPart(s, 'brief')),
        'plan',
      ),
    ).toThrow(
      /requirements \(.+\) fills the requirements bin to \d+ bytes > 2000 \(60 requirement ids alone take \d+ bytes; no id is hidden\)/,
    );
    const text = sections[0]?.text ?? '';
    expect(ids.every((id) => text.includes(`\n- R${ids.indexOf(id) + 1} id ${id} [open]\n`))).toBe(
      true,
    );
    expect(text).not.toContain('not shown');
    expect(text).toContain('60 of 60 shortened, 60 shown by id only');
    expect(text).toContain('This step runs no checks');
    task.close();
  });

  it('a requirement text with line breaks stays one row: every row parses, the cut shortens every text and the floor counts every requirement', async () => {
    // Ревью 15.11 (re-check 2): у R2 подсписок на двух строках — R3..R6 читались заметками и
    // оставались целыми, `requirementsFloor` насчитывал 2 пункта из 6.
    const { task } = await openFresh();
    const seeded = seedSession(task, { stepKind: 'plan' });
    const ids = Array.from(
      { length: 6 },
      (_, i) => `01920000-0000-7000-8000-00000000c${String(i).padStart(3, '0')}`,
    );
    extract(
      task,
      ids.map((id, i) => [
        id,
        i === 1 ? 'point 2:\n  a) sub one\n\tb) sub two\r\n' : `point ${i + 1} ${'w'.repeat(80)}`,
      ]),
    );
    const text =
      (await requirementsHooks(wiring(task)).preStep!(ctx(task, seeded, { ...WORK, kind: 'plan' })))
        .sections[0]?.text ?? '';
    const rows = text.split('\n').filter((l) => l.startsWith('- R'));
    expect(rows).toHaveLength(6);
    expect(text).toContain(`- R2 id ${ids[1]} [open]: point 2: a) sub one b) sub two\n`);
    expect(requirementsFloor(text)?.count).toBe(6);
    const cut = refitRequirements(text, 400) ?? '';
    for (const [i, id] of ids.entries()) expect(cut).toContain(`- R${i + 1} id ${id} [open]`);
    expect(cut).not.toContain('w'.repeat(80));
    expect(cut).not.toMatch(/^\s+[ab]\) sub/m);
    task.close();
  });

  it('the plan thresholds of the requirements bin are pinned: an own task takes PLAN_REQUIREMENTS_MAX, a split child CHILD_PLAN_REQUIREMENTS_MAX; one more refuses naming the count', async () => {
    // Порог — следствие бюджета корзины (2000) и заметок плана, а не обещание: бюджеты не
    // ослабляются (решение 15.11), сдвиг порога краснит этот тест, а не прогон задачи.
    const outcome = async (n: number, parentTaskId?: string): Promise<string> => {
      const { task } = await openFresh();
      if (parentTaskId)
        task.append({ kind: 'task.created', actor: 'core', data: { ...CREATED, parentTaskId } });
      const seeded = seedSession(task, { stepKind: 'plan' });
      const ids = Array.from(
        { length: n },
        (_, i) => `01920000-0000-7000-8000-00000000e${String(i).padStart(3, '0')}`,
      );
      extract(
        task,
        ids.map((id, i) => [
          id,
          `point ${i + 1}: ${'the amount formatter honours minorUnits of the currency '.repeat(3)}`,
        ]),
      );
      const sections = (
        await requirementsHooks(wiring(task)).preStep!(ctx(task, seeded, { ...WORK, kind: 'plan' }))
      ).sections;
      const text = sections[0]?.text ?? '';
      const visible = ids.filter((id) => text.includes(` id ${id} [open]`)).length;
      task.close();
      try {
        enforceBudget(
          sections.map((s) => renderPart(s, 'brief')),
          'plan',
        );
        return `${n}:open ${visible}/${n}`;
      } catch (err) {
        const named = (err as Error).message.includes(`(${n} requirement ids alone take `);
        return `${n}:refuse ${visible}/${n}${named ? ' named' : ''}`;
      }
    };
    const sweep = async (max: number, parent?: string): Promise<string[]> => {
      const got: string[] = [];
      for (const n of [max - 1, max, max + 1]) got.push(await outcome(n, parent));
      return got;
    };
    expect(await sweep(PLAN_REQUIREMENTS_MAX)).toEqual([
      `${PLAN_REQUIREMENTS_MAX - 1}:open ${PLAN_REQUIREMENTS_MAX - 1}/${PLAN_REQUIREMENTS_MAX - 1}`,
      `${PLAN_REQUIREMENTS_MAX}:open ${PLAN_REQUIREMENTS_MAX}/${PLAN_REQUIREMENTS_MAX}`,
      `${PLAN_REQUIREMENTS_MAX + 1}:refuse ${PLAN_REQUIREMENTS_MAX + 1}/${PLAN_REQUIREMENTS_MAX + 1} named`,
    ]);
    const m = CHILD_PLAN_REQUIREMENTS_MAX;
    expect(await sweep(m, newId())).toEqual([
      `${m - 1}:open ${m - 1}/${m - 1}`,
      `${m}:open ${m}/${m}`,
      `${m + 1}:refuse ${m + 1}/${m + 1} named`,
    ]);
  });

  it('a review step sees each unconfirmed n/a claim with its reason and is told how to confirm it; other steps are not (real run 001g)', async () => {
    // Настоящий прогон этапа 13 (001g): работа заявила все пункты n/a, ревью не знало ни о заявлении,
    // ни о поле `confirmations` — n/a так и не подтвердили, публикация отказана.
    const { task } = await openFresh();
    seedRequirements(task, [R1, R2]);
    const deps = toolDeps({ 'rec-green': 'pass' });
    const hooks = requirementsHooks(wiring(task, deps));
    type Row =
      | { id: string; state: 'covered'; evidence: string[] }
      | { id: string; state: 'n/a'; evidence: string };
    const workStep = async (requirements: Row[]) => {
      const work = seedSession(task, { stepKind: 'work' });
      const bound = bindingOf(task, work.sessionId);
      if (!('binding' in bound)) throw new Error(bound.reason);
      const claim = {
        stepId: work.stepId,
        outcome: 'done' as const,
        requirements,
        summary: 'done',
      };
      const reply = await handleModelTool(task, bound.binding, 'step_done', claim, deps);
      expect(reply).toMatchObject({ ok: true });
      await hooks.postStep!(ctx(task, work, WORK), claim);
      return work;
    };
    const briefFor = async (kind: StepDef['kind']) => {
      const s = seedSession(task, { stepKind: kind });
      return (await hooks.preStep!(ctx(task, s, { ...WORK, kind }))).sections
        .map((x) => x.text)
        .join('\n');
    };
    // Оба пункта сначала покрыты (у обоих вердикт в журнале), затем R1 заявлен n/a: заметка ревью
    // держится только на неподтверждённом заявлении.
    await workStep([
      { id: R1, state: 'covered', evidence: ['rec-green'] },
      { id: R2, state: 'covered', evidence: ['rec-green'] },
    ]);
    await workStep([
      { id: R1, state: 'n/a', evidence: 'the export screen is not in this repository' },
    ]);
    const text = await briefFor('review');
    expect(text).toContain(
      `R1 id ${R1} [open]: requirement 1 (n/a claimed, unconfirmed: the export screen is not in this repository)`,
    );
    expect(text).toContain(`R2 id ${R2} [covered]: requirement 2`);
    expect(text).not.toContain(`requirement 2 (n/a`);
    expect(text).toMatch(/confirmations\[\].*kind: 'n\/a'.*kind: 'requirement'/s);
    const workBrief = await briefFor('work');
    expect(workBrief).not.toContain('confirmations');
    expect(workBrief).not.toContain('(n/a claimed');
    // Позднее покрытие снимает заявление: последний суд, не первый; всё типизировано — заметки нет.
    await workStep([{ id: R1, state: 'covered', evidence: ['rec-green'] }]);
    const after = await briefFor('review');
    expect(after).toContain(`R1 id ${R1} [covered]: requirement 1`);
    expect(after).not.toContain('(n/a claimed');
    expect(after).not.toContain('confirmations');
    task.close();
  });

  it('a split child is told at extraction and review that the other parts own their points; a task of its own is not (real run 001g)', async () => {
    const parent = newId();
    const briefOf = async (parentTaskId: string | undefined, kind: StepDef['kind']) => {
      const { task } = await openFresh();
      task.append({
        kind: 'task.created',
        actor: 'core',
        data: { ...CREATED, ...(parentTaskId ? { parentTaskId } : {}) },
      });
      seedRequirements(task, [R1]);
      const s = seedSession(task, { stepKind: kind });
      const hooks = requirementsHooks(wiring(task));
      const text = (await hooks.preStep!(ctx(task, s, { ...WORK, kind }))).sections
        .map((x) => x.text)
        .join('\n');
      task.close();
      return text;
    };
    const note = 'A point another part owns is not missing here';
    expect(await briefOf(parent, 'review')).toContain(note);
    expect(await briefOf(parent, 'plan')).toContain(note);
    expect(await briefOf(parent, 'work')).not.toContain(note);
    expect(await briefOf(undefined, 'review')).not.toContain(note);
  });

  it('postStep journals the requirements decision and changed verdicts, judges the step gates on the same facts and journals them as class gates', async () => {
    const { task } = await openFresh();
    seedRequirements(task, [R1, R2]);
    const s = seedSession(task, { stepKind: 'work' });
    const bound = bindingOf(task, s.sessionId);
    if (!('binding' in bound)) throw new Error(bound.reason);
    const deps = toolDeps({ 'rec-green': 'pass' });
    const claim = {
      stepId: s.stepId,
      outcome: 'done' as const,
      requirements: [{ id: R1, state: 'covered' as const, evidence: ['rec-green'] }],
      summary: 'done',
    };
    expect(await handleModelTool(task, bound.binding, 'step_done', claim, deps)).toMatchObject({
      ok: true,
    });
    const def: StepDef = {
      ...WORK,
      gate: [{ kind: 'requirements-covered' }, { kind: 'check-green', checkId: 'tests' }],
    };
    const out = await requirementsHooks(wiring(task, deps)).postStep!(ctx(task, s, def), claim);
    expect(out.verdict).toEqual({ ok: true });
    const lines = readJournalLines(task.dir, task.taskId).lines;
    const decision = lines.find(
      (l) => l.kind === 'decision' && (l.data as { class: string }).class === 'requirements',
    );
    expect(decision?.data).toMatchObject({
      class: 'requirements',
      output: {
        covered: false,
        requirements: [
          { id: R1, verdict: 'covered' },
          { id: R2, verdict: 'open' },
        ],
      },
    });
    const verdicts = lines.filter((l) => l.kind === 'requirement.verdict').map((l) => l.data);
    expect(verdicts).toEqual([
      expect.objectContaining({
        requirementId: R1,
        verdict: 'covered',
        evidence: ['rec-green'],
        decisionSeq: decision?.seq,
      }),
    ]);
    expect(out.facts.gates).toEqual({
      passed: false,
      unmet: [
        {
          index: 0,
          kind: 'requirements-covered',
          reason: expect.stringMatching(/not reviewed.*R2 .*open/s),
        },
        { index: 1, kind: 'check-green', reason: 'check tests: record absent' },
      ],
    });
    // Ворота — своё решение класса `gates` поверх строки решения требований, все причины названы.
    const gatesLine = lines.find(
      (l) => l.kind === 'decision' && (l.data as { class: string }).class === 'gates',
    );
    expect(gatesLine?.data).toMatchObject({
      class: 'gates',
      inputs: [decision?.seq],
      facts: [{ readClass: 'check.records', kind: 'value' }],
      numbers: { gates: 2, unmet: 2 },
      reasons: [
        expect.stringMatching(/^requirements-covered: .*not reviewed.*R2 .*open/s),
        'check-green: check tests: record absent',
      ],
      output: out.facts.gates,
    });
    expect(out.facts.gatesDecisionSeq).toBe(gatesLine?.seq);
    // Тот же шаг ещё раз: вердикты не изменились — новых строк вердикта нет.
    await requirementsHooks(wiring(task, deps)).postStep!(ctx(task, s, def), claim);
    expect(
      readJournalLines(task.dir, task.taskId).lines.filter((l) => l.kind === 'requirement.verdict'),
    ).toHaveLength(1);
    task.close();
  });

  it('crash repair: a claimed extraction without its lines is written once by postStep', async () => {
    const { task } = await openFresh();
    const s = seedSession(task, { stepKind: 'intake' });
    const claim = {
      stepId: s.stepId,
      outcome: 'done' as const,
      requirements: [],
      summary: 'read',
      extracted: [{ text: 'a point', source: 'request' as const }],
    };
    // Как после краха: `step.claimed` записан, строк извлечения нет.
    task.append({
      kind: 'step.claimed',
      actor: 'core',
      stepId: s.stepId,
      data: { stepId: s.stepId, sessionId: s.sessionId, claim },
    });
    const hooks = requirementsHooks(wiring(task));
    await hooks.postStep!(ctx(task, s, { ...WORK, kind: 'intake' }), claim);
    await hooks.postStep!(ctx(task, s, { ...WORK, kind: 'intake' }), claim);
    const extracted = readJournalLines(task.dir, task.taskId).lines.filter(
      (l) => l.kind === 'requirement.extracted',
    );
    expect(extracted.map((l) => (l.data as { text: string }).text)).toEqual(['a point']);
    task.close();
  });

  it('crash repair writes no second extraction: a later plan claim carrying extracted adds no request row', async () => {
    const { task } = await openFresh();
    const hooks = requirementsHooks(wiring(task));
    const claimOf = (stepId: string, text: string) => ({
      stepId,
      outcome: 'done' as const,
      requirements: [],
      summary: 'read',
      extracted: [{ text, source: 'request' as const }],
    });
    const append = (s: { stepId: string; sessionId: string }, claim: ReturnType<typeof claimOf>) =>
      task.append({
        kind: 'step.claimed',
        actor: 'core',
        stepId: s.stepId,
        data: { stepId: s.stepId, sessionId: s.sessionId, claim },
      });
    const intake = seedSession(task, { stepKind: 'intake' });
    const first = claimOf(intake.stepId, 'a point');
    append(intake, first);
    await hooks.postStep!(ctx(task, intake, { ...WORK, kind: 'intake' }), first);
    // Старый журнал или обход инструмента: заявление плана с `extracted` уже записано.
    const plan = seedSession(task, { stepKind: 'plan', unitId: intake.unitId });
    const second = claimOf(plan.stepId, 'every text of the web');
    append(plan, second);
    await hooks.postStep!(ctx(task, plan, { ...WORK, kind: 'plan' }), second);
    const extracted = readJournalLines(task.dir, task.taskId).lines.filter(
      (l) => l.kind === 'requirement.extracted',
    );
    expect(extracted.map((l) => (l.data as { stepId: string }).stepId)).toEqual([intake.stepId]);
    task.close();
  });

  it('a split unit that holds none of the task requirements is told so, never to list the request again', async () => {
    // Настоящий прогон ts-l-02: бриф плана единицы с пустым объёмом (её куски делит с соседями) велел
    // «перечисли каждый пункт запроса» — план извлёк заново шире, и ревью потребовало чужие файлы.
    const { task } = await openFresh();
    const split = seedBeM01Split(task);
    const hooks = requirementsHooks(wiring(task));
    const seeded = seedSession(task, { stepKind: 'plan', unitId: split.units.U4 });
    const brief = await hooks.preStep!(ctx(task, seeded, { ...WORK, kind: 'plan' }));
    const text = brief.sections.map((s) => s.text).join('\n');
    expect(text).toContain("This unit holds none of the task's requirements");
    expect(text).not.toContain('No requirements yet');
    task.close();
  });

  it('an intake or plan after an earlier step extracted is told to send no extracted; rows seeded by the core leave the intake free', async () => {
    // Единица деления гонит разбор по тому же сценарию, а текст шага ведущего велит извлекать: без
    // заметки шаг получил бы отказ `extracted` и не знал причины.
    const { task } = await openFresh();
    const hooks = requirementsHooks(wiring(task));
    const split = seedBeM01Split(task);
    task.append({
      kind: 'requirement.extracted',
      actor: 'core',
      stepId: split.planStepId,
      data: {
        requirementId: newId(),
        ordinal: 4,
        text: 'the estimate plan reads one more point',
        source: 'request',
        stepId: split.planStepId,
      },
    });
    const intake = seedSession(task, { stepKind: 'intake', unitId: split.units.U1 });
    const told = await hooks.preStep!(ctx(task, intake, { ...WORK, kind: 'intake' }));
    expect(told.sections[0]?.text).toContain('send no step_done.extracted');
    expect(told.sections[0]?.text).not.toContain('requirementsReview.added');
    const plan = seedSession(task, { stepKind: 'plan', unitId: split.units.U1 });
    const planBrief = await hooks.preStep!(ctx(task, plan, { ...WORK, kind: 'plan' }));
    expect(planBrief.sections[0]?.text).toContain('requirementsReview.added');

    // Задача без деления и строки ядра без шага заметки не получают: разбор там свободен.
    const seeded = await openFresh();
    extract(seeded.task, [[R1, 'r1']]);
    const free = seedSession(seeded.task, { stepKind: 'intake' });
    const open = await requirementsHooks(wiring(seeded.task)).preStep!(
      ctx(seeded.task, free, { ...WORK, kind: 'intake' }),
    );
    expect(open.sections[0]?.text).not.toContain('send no step_done.extracted');
    task.close();
    seeded.task.close();
  });

  it('the compare-with-the-source note shows until the first complete review of the extraction, then stops', async () => {
    const { task } = await openFresh();
    const hooks = requirementsHooks(wiring(task));
    const seeded = seedSession(task, { stepKind: 'review' });
    extract(task, [[R1, 'r1']]);
    const review = { ...WORK, kind: 'review' as const };
    const before = await hooks.preStep!(ctx(task, seeded, review));
    expect(before.sections[0]?.text).toContain('Compare this list');
    const reviewer = seedSession(task, { stepKind: 'plan' });
    task.append({
      kind: 'requirement.reviewed',
      actor: 'core',
      stepId: reviewer.stepId,
      data: { stepId: reviewer.stepId, complete: true, added: [] },
    });
    const after = await hooks.preStep!(ctx(task, seeded, review));
    expect(after.sections[0]?.text).toContain(R1);
    expect(after.sections[0]?.text).not.toContain('Compare this list');
    task.close();
  });

  it('git.diff-unit unknown: the step stands with a named reason, no decision line is written', async () => {
    const { task } = await openFresh();
    seedRequirements(task, [R1]);
    const s = seedSession(task, { stepKind: 'work' });
    const deps = toolDeps();
    deps.evidence = { ...deps.evidence!, changed: async () => ({ unknown: 'git timed out' }) };
    const out = await requirementsHooks(wiring(task, deps)).postStep!(ctx(task, s, WORK), null);
    expect(out.verdict).toEqual({
      ok: false,
      stop: 'step',
      code: 'facts-unknown',
      reason: 'unit diff: git timed out',
    });
    expect(readJournalLines(task.dir, task.taskId).lines.some((l) => l.kind === 'decision')).toBe(
      false,
    );
    task.close();
  });
});
