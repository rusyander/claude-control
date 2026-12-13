import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createAdapterRegistry } from '../../adapters/index.ts';
import { makeRepo } from '../../conductor/copy/__fixtures__/copy-harness.ts';
import { presetStep } from '../../conductor/scenario/presets.ts';
import { createTaskRegistry } from '../../conductor/tasks.ts';
import { WindowBook } from '../../economy/window/index.ts';
import {
  CREATED,
  deps as journalDeps,
  tempDir,
} from '../../journal/__fixtures__/journal-harness.ts';
import { initialState } from '../../journal/reduce/reduce.ts';
import type { StepRecord, TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import { layoutOf } from '../../platform/core-home.ts';
import { createSessionTokens } from '../../policy/session-tokens/session-tokens.ts';
import { VITEST_REPO } from '../conductor-wiring/__fixtures__/split-stand.ts';
import { bootEconomy } from './boot-economy.ts';
import { createContextWiring } from './context.ts';

/**
 * Реестр проверок в сборке экономики ядра (этап 18, P221): `bootEconomy` отдаёт суду `delegate`
 * порт реестра поверх настоящего чтения профиля репозитория. Без порта каждый кусок остаётся на
 * ведущем с причиной «check registry not wired». Настоящие: git-репозиторий с проверкой проекта,
 * чтение профиля, настройка ядра с включённым делегированием, суд `delegate` через `routingEnv`.
 */

const UNIT = '0190a000-0000-7000-8000-000000000001';
const PLAN = '0190a000-0000-7000-8000-000000000002';
const WORK = '0190a000-0000-7000-8000-000000000003';
const SPLIT = '0190a000-0000-7000-8000-000000000004';

const stepRec = (more: Partial<StepRecord>): StepRecord =>
  ({
    state: 'running',
    unitId: UNIT,
    stepKind: 'implement',
    stepDefId: 'work',
    round: 0,
    startedSeq: 1,
    budgetMs: 1,
    workAtStart: 0,
    extensions: 0,
    reminders: 0,
    remindedTurns: [],
    stops: [],
    ...more,
  }) as StepRecord;

/** Свёртка задачи с одной механической единицей и куском плана под проверкой `tests`. */
function foldOf(repoPath: string, ownedPaths: string[]): TaskFoldState {
  const piece = {
    name: 'piece',
    ownedPaths,
    check: 'tests',
    spec: { files: ownedPaths, interface: 'export const add: Function', check: 'tests' },
  };
  return {
    ...initialState('0190a000-0000-7000-8000-0000000000ff'),
    created: {
      title: 'переименовать константу',
      defaultAdapter: 'claude',
      repos: [{ repoKey: 'r1', path: repoPath, baseRef: 'main' }],
      lead: { profile: 'balanced', class: 'L' },
    } as unknown as TaskFoldState['created'],
    units: {
      [UNIT]: {
        state: 'running',
        branch: 'b',
        name: 'piece',
        repoKey: 'r1',
        ownedPaths,
        after: [],
        contract: false,
        splitId: SPLIT,
        createdSeq: 3,
        role: 'mechanical',
      } as TaskFoldState['units'][string],
    },
    steps: {
      [PLAN]: stepRec({
        unitId: null as unknown as string,
        stepKind: 'plan',
        stepDefId: 'plan',
        state: 'done',
        claim: { seq: 2, call: { units: [piece] } as never },
      }),
      [WORK]: stepRec({}),
    },
    splits: { [SPLIT]: { state: 'accepted', by: 'plan', units: [UNIT] } },
  };
}

describe('stage 18 boot economy wires the check registry into the delegate court (P221)', () => {
  it('stage 18 bootEconomy: the delegate facts read the repository check registry in the background and name the piece coverage from it, never "check registry not wired"', async () => {
    const layout = layoutOf(join(tempDir('boot-check-registry-'), 'home'));
    mkdirSync(join(layout.root, 'cache'), { recursive: true });
    mkdirSync(layout.profiles, { recursive: true });
    // Делегирование включено в настройке ядра (уровень 2, умолчания ведущего).
    writeFileSync(
      layout.config,
      JSON.stringify({
        lead: {
          defaults: {
            delegation: {
              enabled: true,
              implement: false,
              allow: [],
              capabilities: [],
              keepDraft: false,
            },
          },
        },
      }),
    );
    const { repo } = makeRepo(VITEST_REPO);
    const economy = bootEconomy({
      tasksDir: layout.tasks,
      windows: new WindowBook(),
      context: createContextWiring({ homeRoot: layout.root }),
      adapters: createAdapterRegistry(),
      sessionTokens: createSessionTokens('k'.repeat(64)),
      pin: () => ({}),
      now: () => Date.now(),
    });
    await economy.history();
    const task = await createTaskRegistry(layout.tasks, journalDeps()).create(CREATED);
    try {
      const state = foldOf(repo, ['src/add.mjs']);
      const def = presetStep('work', 'work', 'Работа', []);
      const env = () => economy.run.routingEnv!(task);
      // Шаг без единицы (разбор, план) заранее запускает чтение реестра репозиториев задачи.
      expect(env().delegate!(state, { stepId: PLAN, unitId: null, def })).toBeNull();
      const facts = () => env().delegate!(state, { stepId: WORK, unitId: UNIT, def });
      // Ожидание — опрос самого факта, не пауза: чтение профиля идёт в фоне.
      let got = facts();
      const pending = () => got?.checkCovered === null && !got.coverageWhy.includes('not wired');
      for (let i = 0; i < 500 && pending(); i += 1) {
        await new Promise((r) => setTimeout(r, 20));
        got = facts();
      }
      expect(got?.coverageWhy ?? '').not.toContain('not wired');
      expect(got).toMatchObject({ checkCovered: true });
      // Тот же порт отдан наружу (`hand_off` сверяет с ним `check`): уже прочитанный реестр, без нового чтения.
      const exposed = economy.checkRegistry({ repoKey: 'r1', path: repo });
      expect('value' in exposed && exposed.value.checks.map((c) => c.id)).toContain('tests');
    } finally {
      task.close();
    }
  });
});
