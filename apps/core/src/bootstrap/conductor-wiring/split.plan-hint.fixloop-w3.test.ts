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
 * Реестр проверок в брифе плана у задачи на многих репозиториях (F-53, F-54): доля репозитория
 * вмещает шапку, хвост и хотя бы один id, а ранние возвраты (реестр не прочитан, пуст) режутся по доле
 * так же, как основной. Бриф собирает настоящий `buildBrief` из настоящего preStep.
 */

let root: string;
let repo: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'core-plan-hint-w3-'));
  repo = gitRepo(root, 'wide', { 'a/a.ts': '1\n' });
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

type Profile = () => Promise<unknown>;

async function planParts(repoCount: number, keyLen: number, profileOf: Profile) {
  const repos = Array.from({ length: repoCount }, (_, i) => ({
    repoKey: `${'agentdeck'.repeat(30)}${i}-1a2b3c40`.slice(-keyLen),
    path: repo,
    baseRef: 'HEAD',
  }));
  const task = { taskId: 'T', state: { task: 'estimating', created: { repos }, units: {} } };
  const deps = {
    registry: { live: () => task },
    layout: { tasks: join(root, 'tasks'), scenarios: join(root, 'scenarios') },
    verifier: { profile: { profileOf } },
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
  return { sections: got.sections, repos };
}

const registryOf = (n: number) => async () => ({
  value: {
    registry: {
      checks: Array.from({ length: n }, (_, i) => ({
        id: `check-${i}`,
        argv: ['pnpm', `script-${String(i).padStart(8, '0')}`],
        cwd: '',
      })),
    },
  },
});

const blockBytes = (id: string, text: string): number =>
  Buffer.byteLength(`## ${id}\n${text}`, 'utf8');

describe('F-53: every shown repo block of the check registry keeps its ids and its hidden count', () => {
  for (const [n, keyLen, checks] of [
    [7, 18, 12],
    [6, 18, 12],
    [8, 32, 20],
    [9, 25, 12],
    // Ключ в 110 байт: доля в 125 байт не вмещает шапку, хвост и id — лишний репозиторий уходит в число.
    [5, 110, 12],
  ] as const) {
    it(`${n} repos, key ${keyLen} bytes, ${checks} checks: each block names an id, the trailer is whole`, async () => {
      const { sections } = await planParts(n, keyLen, registryOf(checks));
      const text = sections.find((s) => s.id === 'checks')!.text;
      const blocks = text.split('\n\n').filter((b) => !b.startsWith('(+'));
      expect(blocks.length).toBeGreaterThan(0);
      for (const block of blocks) {
        expect(block).toMatch(/check-\d/);
        // Скрыто что-то — число названо целиком; не скрыто — хвоста нет.
        if (/more registry ids/.test(block))
          expect(block).toMatch(/\(\d+ more registry ids not shown: brief budget\)$/);
      }
      expect(blockBytes('checks', text)).toBeLessThanOrEqual(BIN_BUDGET['check-scope']);
    });
  }
});

describe('F-54: an unreadable or empty registry stays within the share', () => {
  const GIT_ERROR = 'git: fatal: not a git repository (or any of the parent directories): .git';

  it('7 repos, unreadable registry with a 73-byte git error, key 19 bytes: the brief builds', async () => {
    const { sections } = await planParts(7, 19, async () => ({ unknown: GIT_ERROR }));
    const checks = sections.find((s) => s.id === 'checks')!;
    expect(blockBytes('checks', checks.text)).toBeLessThanOrEqual(BIN_BUDGET['check-scope']);
    expect(() => buildBrief(sections, 'plan')).not.toThrow();
    expect(checks.text).toContain('check registry unreadable');
  });

  it('7 repos, empty registry, key 80 bytes: the brief builds', async () => {
    const { sections } = await planParts(7, 80, async () => ({
      value: { registry: { checks: [] } },
    }));
    const checks = sections.find((s) => s.id === 'checks')!;
    expect(blockBytes('checks', checks.text)).toBeLessThanOrEqual(BIN_BUDGET['check-scope']);
    expect(() => buildBrief(sections, 'plan')).not.toThrow();
  });

  it('F-229: a very long key cannot cut the hidden count off the trailer', async () => {
    const { sections } = await planParts(2, 200, registryOf(30));
    const text = sections.find((s) => s.id === 'checks')!.text;
    for (const block of text.split('\n\n').filter((b) => !b.startsWith('(+')))
      expect(block).toMatch(/\(\d+ more registry ids not shown: brief budget\)$/);
    expect(() => buildBrief(sections, 'plan')).not.toThrow();
  });
});
