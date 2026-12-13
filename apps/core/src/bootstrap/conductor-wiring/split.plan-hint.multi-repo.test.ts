import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StepDef } from '@agentdeck/contracts/core/scenario';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { gitRepo } from '../../conductor/split/__fixtures__/split-stand.ts';
import { BIN_BUDGET, buildBrief } from '../../context/brief/index.ts';
import type { ConductorWiringDeps } from './conductor-wiring.types.ts';
import { splitHooksWith } from './split.ts';

/**
 * Бриф шага плана у задачи ведущего на нескольких репозиториях (FP-6): подсказка истории и реестр
 * проверок делят свои корзины (`ownership` 2000 и `check-scope` 1000 байт) между репозиториями; сверх
 * места урезается с названным числом, иначе сборка брифа отказывала `brief-over-budget` на каждом
 * круге плана и задача не выходила из оценки. Бриф собирает настоящий `buildBrief` из настоящего preStep.
 */

let root: string;
let repo: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'core-plan-hint-multi-'));
  const files: Record<string, string> = {};
  for (let i = 0; i < 12; i += 1)
    files[`feature-area-${String(i).padStart(2, '0')}/a.ts`] = `${i}\n`;
  repo = gitRepo(root, 'wide', files);
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

async function planParts(
  repoCount: number,
  opts: { keyPad?: number; idLen?: number; checks?: number } = {},
) {
  const repos = Array.from({ length: repoCount }, (_, i) => ({
    repoKey: `r${i}${'k'.repeat(opts.keyPad ?? 0)}`,
    path: repo,
    baseRef: 'HEAD',
  }));
  const checks = Array.from({ length: opts.checks ?? 3 }, (_, i) => ({
    id: `c${String(i).padStart((opts.idLen ?? 3) - 1, '0')}`,
    argv: ['node', 'x'.repeat(400)],
    cwd: '',
  }));
  const task = { taskId: 'T', state: { task: 'estimating', created: { repos }, units: {} } };
  const deps = {
    registry: { live: () => task },
    layout: { tasks: join(root, 'tasks'), scenarios: join(root, 'scenarios') },
    verifier: { profile: { profileOf: async () => ({ value: { registry: { checks } } }) } },
    note: () => undefined,
  } as unknown as ConductorWiringDeps;
  const got = await splitHooksWith(deps, {} as never).preStep!({
    taskId: 'T',
    unitId: 'u',
    repoKey: 'r0',
    copyDir: null,
    stepId: 's',
    def: { id: 'plan', kind: 'plan' } as unknown as StepDef,
    round: 0,
    sessionId: null,
  });
  return got.sections;
}

const blockBytes = (id: string, text: string): number =>
  Buffer.byteLength(`## ${id}\n${text}`, 'utf8');

describe('FP-6: the plan brief of a multi-repo task stays within its bins', () => {
  for (const n of [1, 3, 5, 9, 25]) {
    it(`${n} repos: buildBrief does not throw and both parts fit their bins`, async () => {
      const sections = await planParts(n, { checks: 40 });
      const own = sections.find((s) => s.id === 'ownership')!;
      const checks = sections.find((s) => s.id === 'checks')!;
      expect(blockBytes('ownership', own.text)).toBeLessThanOrEqual(BIN_BUDGET.ownership);
      expect(blockBytes('checks', checks.text)).toBeLessThanOrEqual(BIN_BUDGET['check-scope']);
      expect(() => buildBrief(sections, 'plan')).not.toThrow();
    });
  }

  it('what does not fit is named with a count, never dropped silently', async () => {
    const sections = await planParts(25, { checks: 40 });
    const own = sections.find((s) => s.id === 'ownership')!.text;
    const checks = sections.find((s) => s.id === 'checks')!.text;
    expect(own).toMatch(/\+\d+ repos?/);
    expect(checks).toMatch(/\+\d+ repos?/);
    // Ключи репозиториев задачи называются целиком, пока влезают: модель называет репозиторий ключом.
    expect(own).toContain('r0');
  });

  it('one repo keeps the full hint: every area line and the registry rows', async () => {
    const sections = await planParts(1, { checks: 3 });
    const own = sections.find((s) => s.id === 'ownership')!.text;
    expect(own).toContain('r0 busiest areas: ');
    expect(own).toContain('feature-area-00 (1 commits)');
    expect(sections.find((s) => s.id === 'checks')!.text).toContain('c00 = node ');
  });

  it('the "also:" id line is counted by the bytes it writes (3 repos, 4-byte ids, 23-byte keys)', async () => {
    const sections = await planParts(3, { checks: 40, idLen: 4, keyPad: 23 });
    const checks = sections.find((s) => s.id === 'checks')!;
    expect(blockBytes('checks', checks.text)).toBeLessThanOrEqual(BIN_BUDGET['check-scope']);
    expect(() => buildBrief(sections, 'plan')).not.toThrow();
  });
});
