import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { LimitFact, WindowDecision } from '@agentdeck/contracts/core/economy';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import type { StepDef } from '@agentdeck/contracts/core/scenario';
import { fusionWithTools } from '@agentdeck/stub-model/scenarios/fusion';
import { afterEach, describe, expect, it } from 'vitest';
import {
  C1_UNITS,
  C2_UNITS,
  GEMINI_PLANNER,
  JUDGE_MODEL,
  QWEN_PLANNER,
  WRITE_TOOL,
  defaultPlan,
  fusionAttempts,
  planBody,
  runFusion,
  type FusionRun,
} from '../../conductor/run/__fixtures__/fusion-stand.ts';
import { WindowBook } from '../../economy/window/index.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import type { AppendInput } from '../../journal/journal.types.ts';
import type { LiveTask } from '../../journal/resume.ts';
import type { ConductorWiringDeps } from './conductor-wiring.types.ts';
import { FUSION_EDIT_CODE, fusionReadOnlyHooks } from './fusion-read-only.ts';

/**
 * Суд «план-кандидат только читает» на настоящем цикле дирижёра (стенд слияния, настоящий git):
 * шаг кандидата, кончившийся не заявлением (окно маршрута закрылось посреди сеанса), отдаёт свою
 * правку откату на старте следующего кандидата или судьи (F-14); новый игнорируемый файл входит в
 * сверку и откат (F-15); перезапуск ядра читает снимок из журнала (F-52); конец задачи после
 * последнего кандидата откатывает так же (F-14, путь остановки).
 */

const SENTINEL = 'zz-fusion-ro-stand-edit';

/**
 * Копия стенда слияния, созданная после `since` (этим прогоном, не прошлым тестом файла), уже
 * держит правку кандидата.
 */
function edited(since: number): boolean {
  for (const d of readdirSync(tmpdir())) {
    if (!d.startsWith('core-fusion-')) continue;
    const root = join(tmpdir(), d);
    try {
      if (statSync(root).birthtimeMs < since) continue;
      for (const e of readdirSync(root)) {
        const f = join(root, e, 'src', 'a.ts');
        if (existsSync(f) && readFileSync(f, 'utf8') === SENTINEL) return true;
      }
    } catch {
      /* чужой каталог */
    }
  }
  return false;
}

/** Книга окон, закрывающая маршрут слота в тот миг, когда правка кандидата легла в копию. */
class ClosingBook extends WindowBook {
  closed = false;
  private readonly since = Date.now();
  private readonly routeId: string;
  constructor(routeId: string) {
    super();
    this.routeId = routeId;
  }
  override decide(routeId: string, now: number): WindowDecision[] {
    if (!this.closed && routeId === this.routeId && edited(this.since)) {
      this.closed = true;
      const fact: LimitFact = {
        routeId,
        limitKind: 'window',
        usedPct: 100,
        resetAt: 1_000 + 2 * 3_600_000,
        refusal: true,
        source: 'cli-event',
        at: 1_000,
        window: 'five_hour',
      };
      this.observe(fact);
    }
    return super.decide(routeId, now);
  }
}

let run: FusionRun | null = null;
afterEach(async () => {
  await run?.stub.close();
  run = null;
  appended.length = 0;
});

const stepOf = (r: FusionRun, defId: string) =>
  Object.entries(r.stand.task.state.steps).find(([, s]) => s.stepDefId === defId);
const reverted = (r: FusionRun) =>
  readJournalLines(r.stand.dir, r.stand.taskId).lines.filter(
    (l) => l.kind === 'fusion.reverted',
  ) as JournalLine<'fusion.reverted'>[];
const judgePick = {
  [JUDGE_MODEL]: {
    'plan:0': planBody(C2_UNITS, { fusion: { verdict: 'pick', picked: 'C2', reasons: ['x'] } }),
  },
};
const read = (r: FusionRun, path: string) => readFileSync(join(r.repo, path), 'utf8');
const write = (r: FusionRun, path: string, content: string) => {
  mkdirSync(dirname(join(r.repo, path)), { recursive: true });
  writeFileSync(join(r.repo, path), content);
};

/** Строки, что свежая проводка пишет после конца прогона (журнал стенда уже закрыт). */
const appended: AppendInput[] = [];

/** Свежая проводка (новый процесс ядра): новый экземпляр крючков и новый объект задачи. */
function freshWiring(r: FusionRun, view?: (t: LiveTask) => LiveTask) {
  const task = Object.create(r.stand.task, {
    append: { value: (row: AppendInput) => appended.push(row) },
  }) as LiveTask;
  const live = view ? view(task) : task;
  const deps = {
    registry: { live: () => live },
    note: () => undefined,
  } as unknown as ConductorWiringDeps;
  return fusionReadOnlyHooks(deps);
}

function candidateCtx(r: FusionRun, defId: string) {
  const [stepId, rec] = stepOf(r, defId)!;
  return {
    taskId: r.stand.taskId,
    unitId: rec.unitId,
    repoKey: 'r1',
    copyDir: r.repo,
    stepId,
    def: { id: defId, kind: 'plan' } as unknown as StepDef,
    round: 0,
    sessionId: null,
  };
}

// Стенд слияния — три сеанса кандидатов и судья по настоящему HTTP: под нагрузкой машины дольше 20 с.
describe('fusion read-only judge on the fusion stand', { timeout: 90_000 }, () => {
  it('F-14: a candidate that edits and then dies by its slot window has its edit reverted at the next candidate start', async () => {
    const book = new ClosingBook(QWEN_PLANNER.route.id);
    run = await runFusion({
      windows: book,
      plan: {
        ...defaultPlan(),
        ...judgePick,
        'qwen-coder': {
          'plan-fusion-1:0': fusionWithTools(
            [{ name: WRITE_TOOL, args: { path: 'src/a.ts', content: SENTINEL } }],
            { summary: 'no units at all' },
          ),
        },
      },
    });
    expect(book.closed).toBe(true);
    expect(fusionAttempts(run)).toEqual([
      'plan-fusion-1:failed',
      'plan-fusion-2:done',
      'plan-fusion-3:done',
      'plan:done',
    ]);
    expect(read(run, 'src/a.ts')).toBe('1');
    // Откат лёг на старте C2, а не позже: строка отката названа шагом C2.
    const [c2] = stepOf(run, 'plan-fusion-2')!;
    expect(reverted(run).map((l) => ({ at: l.data.at, stepId: l.data.stepId }))).toEqual([
      { at: 'next-step', stepId: c2 },
    ]);
    expect(reverted(run)[0]!.data.paths).toEqual(['src/a.ts']);
  });

  it('F-14: the last candidate dying the same way is reverted at the judge start', async () => {
    const book = new ClosingBook(GEMINI_PLANNER.route.id);
    run = await runFusion({
      windows: book,
      plan: {
        ...defaultPlan(),
        ...judgePick,
        'gemini-pro': {
          'plan-fusion-3:0': fusionWithTools(
            [{ name: WRITE_TOOL, args: { path: 'src/a.ts', content: SENTINEL } }],
            { summary: 'no units at all' },
          ),
        },
      },
    });
    expect(book.closed).toBe(true);
    expect(fusionAttempts(run)).toContain('plan-fusion-3:failed');
    expect(read(run, 'src/a.ts')).toBe('1');
    const [judge] = stepOf(run, 'plan')!;
    expect(reverted(run).map((l) => ({ at: l.data.at, stepId: l.data.stepId }))).toEqual([
      { at: 'next-step', stepId: judge },
    ]);
  });

  it('F-15: a candidate writing .gitignore plus an ignored file loses both at its claim', async () => {
    run = await runFusion({
      plan: {
        ...defaultPlan(),
        ...judgePick,
        'qwen-coder': {
          'plan-fusion-1:0': fusionWithTools(
            [
              { name: WRITE_TOOL, args: { path: '.gitignore', content: 'notes/\n' } },
              { name: WRITE_TOOL, args: { path: 'notes/plan.md', content: SENTINEL } },
            ],
            planBody(C1_UNITS),
          ),
        },
      },
    });
    expect(existsSync(join(run.repo, 'notes/plan.md'))).toBe(false);
    expect(existsSync(join(run.repo, '.gitignore'))).toBe(false);
    const [, c1] = stepOf(run, 'plan-fusion-1')!;
    expect(c1.state).toBe('failed');
    expect(c1.reason).toContain(FUSION_EDIT_CODE);
    expect(c1.reason).toContain('notes/');
  });

  it('F-15: an ignored file already there at the snapshot is not the candidate edit and stays', async () => {
    run = await runFusion();
    // Игнорируемое до кандидатов (настройка копии) — снимок его знает; новое после — откат.
    write(run, '.git/info/exclude', 'cache/\nfresh/\n');
    write(run, 'cache/setup.bin', 'setup');
    const hooks = freshWiring(run, (t) => withoutJournal(t));
    const s = candidateCtx(run, 'plan-fusion-1');
    await hooks.preStep!(s);
    write(run, 'fresh/out.txt', SENTINEL);
    const post = await hooks.postStep!(s, { kind: 'step_done' } as never);
    expect(post.verdict).toMatchObject({ ok: false, code: FUSION_EDIT_CODE });
    expect(existsSync(join(run.repo, 'fresh/out.txt'))).toBe(false);
    expect(read(run, 'cache/setup.bin')).toBe('setup');
  });

  it('F-52: a core restart while a clean candidate is checking judges it clean from the journal', async () => {
    run = await runFusion();
    const s = candidateCtx(run, 'plan-fusion-2');
    const post = await freshWiring(run).postStep!(s, { kind: 'step_done' } as never);
    expect(post).toEqual({ verdict: { ok: true }, facts: { fusionReadOnly: 'clean' } });
  });

  it('F-52: after a restart an edit is still refused and reverted from the journaled snapshot', async () => {
    run = await runFusion();
    write(run, 'src/a.ts', SENTINEL);
    write(run, 'src/new.ts', SENTINEL);
    const s = candidateCtx(run, 'plan-fusion-2');
    const post = await freshWiring(run).postStep!(s, { kind: 'step_done' } as never);
    expect(post.verdict).toMatchObject({ ok: false, stop: 'step', code: FUSION_EDIT_CODE });
    expect(read(run, 'src/a.ts')).toBe('1');
    expect(existsSync(join(run.repo, 'src/new.ts'))).toBe(false);
    const rows = appended.filter((a) => a.kind === 'fusion.reverted');
    expect(rows.map((a) => a.data)).toEqual([
      expect.objectContaining({ at: 'claim', count: 2, left: [] }),
    ]);
  });

  it('F-14 stop path: the task ending after the last candidate reverts a leftover edit; after the judge it does not', async () => {
    run = await runFusion();
    const [judge] = stepOf(run, 'plan')!;
    // Задача кончилась до судьи: шага плана в свёртке ещё нет.
    const beforeJudge = (t: LiveTask): LiveTask => {
      const steps = { ...t.state.steps };
      delete steps[judge];
      return Object.create(t, { state: { value: { ...t.state, steps } } }) as LiveTask;
    };
    write(run, 'src/a.ts', SENTINEL);
    write(run, 'lib/new.ts', SENTINEL);
    // Судья прошёл: правка после него — не кандидата, конец задачи её не трогает.
    await freshWiring(run).onTaskEnd!(run.stand.taskId, 'ended');
    expect(read(run, 'src/a.ts')).toBe(SENTINEL);
    await freshWiring(run, beforeJudge).onTaskEnd!(run.stand.taskId, 'ended');
    expect(read(run, 'src/a.ts')).toBe('1');
    expect(existsSync(join(run.repo, 'lib/new.ts'))).toBe(false);
    const rows = appended.filter((a) => a.kind === 'fusion.reverted');
    expect(rows.map((a) => a.data)).toEqual([
      expect.objectContaining({ at: 'task-end', stepId: null, paths: ['src/a.ts', 'lib/new.ts'] }),
    ]);
  });

  it('a link entry the candidate made is named as removed, not as left untouched, and its target stays', async () => {
    run = await runFusion();
    const outside = join(tmpdir(), `core-fusion-outside-${process.pid}-${Date.now()}`);
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'keep.txt'), 'keep');
    symlinkSync(outside, join(run.repo, 'lnk'), 'junction');
    const s = candidateCtx(run, 'plan-fusion-2');
    const post = await freshWiring(run).postStep!(s, { kind: 'step_done' } as never);
    expect(post.verdict).toMatchObject({ ok: false, code: FUSION_EDIT_CODE });
    const reason = post.verdict.ok === false ? post.verdict.reason : '';
    expect(reason).toContain('link removed itself: lnk');
    expect(reason).not.toContain('left untouched');
    expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('keep');
    expect(existsSync(join(run.repo, 'lnk'))).toBe(false);
    const rows = appended.filter((a) => a.kind === 'fusion.reverted');
    expect(rows.map((a) => a.data)).toEqual([
      expect.objectContaining({ at: 'claim', left: [], removedLinks: ['lnk'] }),
    ]);
  });

  it('F-52: no snapshot record at all judges from the unit base: clean passes, an edit is refused unjudged', async () => {
    run = await runFusion();
    const s = candidateCtx(run, 'plan-fusion-2');
    const hooks = freshWiring(run, (t) => withoutJournal(t));
    expect(await hooks.postStep!(s, { kind: 'step_done' } as never)).toEqual({
      verdict: { ok: true },
      facts: { fusionReadOnly: 'clean' },
    });
    write(run, 'src/a.ts', SENTINEL);
    const post = await freshWiring(run, (t) => withoutJournal(t)).postStep!(s, {
      kind: 'step_done',
    } as never);
    expect(post.verdict).toMatchObject({ ok: false, code: 'fusion-candidate-unjudged' });
    expect(post.verdict.ok === false && post.verdict.reason).toContain('core restarted mid-step');
  });
});

/** Задача без журнала (каталог без файла журнала): снимка в журнале нет, остальное то же. */
function withoutJournal(t: LiveTask): LiveTask {
  const empty = join(tmpdir(), `core-fusion-nojournal-${process.pid}-${Date.now()}`);
  mkdirSync(empty, { recursive: true });
  return Object.create(t, { dir: { value: empty } }) as LiveTask;
}
