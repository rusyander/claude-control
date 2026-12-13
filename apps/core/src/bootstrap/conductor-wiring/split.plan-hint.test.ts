import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StepDef } from '@agentdeck/contracts/core/scenario';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { gitRepo } from '../../conductor/split/__fixtures__/split-stand.ts';
import { BIN_BUDGET, binOf, buildBrief } from '../../context/brief/index.ts';
import { materialiseProofRepo } from '../../stub-tasks/__fixtures__/proof/repos/repos.ts';
import { profileOf } from '../../verifier/profile/index.ts';
import { copyProfileDeps } from '../verifier-wiring/queue.ts';
import type { ConductorWiringDeps } from './conductor-wiring.types.ts';
import { registryChecksOf, splitHooksWith } from './split.ts';

/**
 * Бриф шага плана называет проверки реестра профиля каждого репозитория — те самые id, по которым
 * договор плана (`plan-contract.ts`, `unknown-check`) принимает проверку куска. Без этого списка
 * модель пишет команды вместо id, и каждый круг плана кончается отказом деления (настоящий прогон
 * этапа 13, ts-s-01: три круга `unknown-check`, задача `failed`). Репозиторий и профиль настоящие.
 */

let root: string;
let repo: string;
let deps: ConductorWiringDeps;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'core-plan-hint-'));
  repo = gitRepo(root, 'shop', {
    'package.json': JSON.stringify({
      name: 'shop',
      private: true,
      type: 'module',
      scripts: { test: 'vitest run', lint: 'eslint .' },
      devDependencies: { vitest: '^3.0.0', eslint: '^9.0.0' },
    }),
    'src/cart.ts': 'export const total = () => 0;\n',
  });
  const profiles = copyProfileDeps(join(root, 'profiles'));
  deps = {
    layout: { tasks: join(root, 'tasks') },
    verifier: { profile: { profileOf: (r: never) => profileOf(r, profiles) } },
  } as unknown as ConductorWiringDeps;
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

function planStep(taskState: string, at = repo, base = deps) {
  const task = {
    taskId: 't1',
    state: {
      task: taskState,
      units: {},
      created: { repos: [{ repoKey: 'r1', path: at, baseRef: 'main' }] },
    },
  };
  const live = { ...base, registry: { live: () => task } } as unknown as ConductorWiringDeps;
  const hooks = splitHooksWith(live, {} as never);
  return hooks.preStep!({
    taskId: 't1',
    unitId: 'u1',
    repoKey: 'r1',
    copyDir: at,
    stepId: 'st1',
    def: { id: 'plan', kind: 'plan' } as unknown as StepDef,
    round: 0,
    sessionId: null,
  });
}

describe('plan brief names the check registry the plan contract judges by', () => {
  it('every registry id of the repo is in the plan brief with its command; the same ids are what the contract resolves', async () => {
    const got = await planStep('estimating');
    const text = got.sections.map((s) => s.text).join('\n');
    const profile = await deps.verifier.profile.profileOf({ repoKey: 'r1', path: repo } as never);
    expect(profile).toMatchObject({ value: expect.any(Object) });
    if (!('value' in profile)) return;
    const checks = profile.value.registry.checks;
    expect(checks.length).toBeGreaterThan(0);
    expect(text).toContain('Checks of r1');
    for (const c of checks) expect(text).toContain(`${c.id} = ${c.argv.join(' ')}`);
    // Договор плана судит по тому же чтению: id брифа = id, которые проверка деления принимает.
    expect(await registryChecksOf(deps, { repoKey: 'r1', path: repo })).toEqual({ value: checks });
  });

  it('an unreadable registry is named in the brief, never an empty list that reads as "no checks"', async () => {
    const broken = {
      ...deps,
      verifier: { profile: { profileOf: async () => ({ unknown: 'profile.read: EACCES' }) } },
    } as unknown as ConductorWiringDeps;
    const task = {
      taskId: 't1',
      state: {
        task: 'estimating',
        units: {},
        created: { repos: [{ repoKey: 'r1', path: repo, baseRef: 'main' }] },
      },
    };
    const live = { ...broken, registry: { live: () => task } } as unknown as ConductorWiringDeps;
    const got = await splitHooksWith(live, {} as never).preStep!({
      taskId: 't1',
      unitId: 'u1',
      repoKey: 'r1',
      copyDir: repo,
      stepId: 'st1',
      def: { id: 'plan', kind: 'plan' } as unknown as StepDef,
      round: 0,
      sessionId: null,
    });
    const text = got.sections.map((s) => s.text).join('\n');
    expect(text).toContain('r1: check registry unreadable (profile.read: EACCES)');
  });

  /**
   * Настоящий прогон 001b (ts-s-01): реестр в секции `ownership` переполнил корзину `platform`
   * (1090 > 1000), бриф плана не собрался, задача `failed` на первом же ходе плана. Здесь — тот же
   * синтетический репозиторий доказательства, его настоящий профиль и настоящая сборка брифа.
   */
  it('the plan brief of the real synthetic proof repo builds within budget: the registry is its own check-scope part', async () => {
    const synthetic = materialiseProofRepo('synthetic', join(root, 'synthetic')).dir;
    const got = await planStep('estimating', synthetic);
    const brief = buildBrief(got.sections, 'plan');
    const checksPart = got.sections.find((s) => s.text.includes('Checks of r1'));
    expect(checksPart?.id).toBe('checks');
    expect(binOf('checks')).toBe('check-scope');
    expect(got.sections.find((s) => s.id === 'ownership')?.text).not.toContain('Checks of');
    const profile = await deps.verifier.profile.profileOf({
      repoKey: 'r1',
      path: synthetic,
    } as never);
    if (!('value' in profile)) throw new Error('synthetic profile unreadable');
    for (const c of profile.value.registry.checks) expect(brief.text).toContain(`- ${c.id} = `);
  });

  it('a registry larger than its bin is cut with the hidden count named, and the brief still builds', async () => {
    const checks = Array.from({ length: 60 }, (_, i) => ({
      id: `pkg-${i}:test`,
      argv: ['pnpm', '--filter', `@shop/package-number-${i}`, 'exec', 'vitest', 'run'],
      cwd: '',
    }));
    const big = {
      ...deps,
      verifier: { profile: { profileOf: async () => ({ value: { registry: { checks } } }) } },
    } as unknown as ConductorWiringDeps;
    const got = await planStep('estimating', repo, big);
    const brief = buildBrief(got.sections, 'plan');
    const part = brief.placed.find((p) => p.id === 'checks');
    expect(part?.bytes).toBeLessThanOrEqual(BIN_BUDGET['check-scope']);
    const text = got.sections.find((s) => s.id === 'checks')?.text ?? '';
    const shown = checks.filter((c) => new RegExp(`(^|[ ,])${c.id}([ ,]|$)`, 'm').test(text));
    const hidden = Number(/\((\d+) more registry ids not shown/.exec(text)?.[1]);
    expect(shown.length).toBeGreaterThan(0);
    expect(shown.length + hidden).toBe(60);
  });
});
