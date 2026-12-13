import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CheckRequest } from '@agentdeck/contracts/core/records';
import { afterAll, describe, expect, it } from 'vitest';
import { modelCheck, type ModelCheckContext } from './model-tool.ts';
import type { CheckService } from './request.ts';

/**
 * `scope` инструмента `check` (rr-l-01 dd7b5294): путь файла или каталога модель клала в `scope`,
 * ядро отдавало его раннеру как `-t <путь>` — vitest выбирал 0 тестов, выходил красным, а модель
 * получала «fail» без единого упавшего теста. Раннер подменён счётчиком: проверяется, что до него
 * вызов не доходит, а модель получает единицу, которую просить вместо пути.
 *
 * Единицы реестра — имена ПАКЕТОВ (`@scope/pkg`, корень — `.`), каталог лежит в их `paths`: так их
 * отдаёт настоящий реестр, и подсказка «какую единицу просить» ищется по путям, не по имени.
 */

function counting(): { service: Pick<CheckService, 'requestCheck' | 'log'>; seen: CheckRequest[] } {
  const seen: CheckRequest[] = [];
  const service = {
    requestCheck: (req: CheckRequest) => {
      seen.push(req);
      return Promise.resolve({
        kind: 'ran' as const,
        verdict: { kind: 'pass' as const },
        recordId: null,
        failing: [],
        checkRunId: 'r1',
      });
    },
    log: () => Promise.resolve(null),
  } as unknown as Pick<CheckService, 'requestCheck' | 'log'>;
  return { service, seen };
}

const copy = mkdtempSync(join(tmpdir(), 'adk-scope-'));
mkdirSync(join(copy, 'tools', 'qa'), { recursive: true });
afterAll(() => rmSync(copy, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

const ctx: ModelCheckContext = {
  taskId: 't',
  stepId: 's',
  project: 'p',
  copyDir: copy,
  class: 'work',
  phase: 'final',
  registryUnits: ['@scope/core', '@scope/core-x', '@scope/web', '@scope/contracts', '.'],
  registryUnitPaths: {
    '@scope/core': ['apps/core'],
    '@scope/core-x': ['apps/core/x'],
    '@scope/web': ['apps/web'],
    '@scope/contracts': ['packages/contracts'],
    '.': [''],
  },
  changedUnits: ['@scope/core'],
  packageChecks: ['tests'],
  registryChecks: ['tests'],
};

const units = '@scope/core, @scope/core-x, @scope/web, @scope/contracts, .';

describe('check tool scope (rr-l-01 dd7b5294)', () => {
  it('a path inside a unit is refused with the unit named by its package name, nothing is requested', async () => {
    const { service, seen } = counting();
    const reply = await modelCheck(
      service,
      { checkId: 'tests', scope: ['apps/core/src/conductor'] },
      ctx,
      1_000,
    );
    expect(seen).toHaveLength(0);
    expect(reply.verdict).toBe('refused');
    expect(reply.reason).toContain('looks like a file or directory path');
    expect(reply.reason).toContain(
      'the path is inside unit "@scope/core": pass scope ["@scope/core"]',
    );
    expect(reply.units).toHaveLength(1);
    expect(reply.excerpt).toContain('@scope/core');
  });

  it('the deepest unit path wins, and a Windows-style path maps the same way', async () => {
    const { service, seen } = counting();
    const nested = await modelCheck(
      service,
      { checkId: 'tests', scope: ['apps/core/x/src/a.test.ts'] },
      ctx,
      1_000,
    );
    expect(nested.reason).toContain('pass scope ["@scope/core-x"]');
    const win = await modelCheck(
      service,
      { checkId: 'tests', scope: ['apps\\web\\src\\a.test.ts', '@scope/core'] },
      ctx,
      1_000,
    );
    expect(seen).toHaveLength(0);
    expect(win.verdict).toBe('refused');
    expect(win.reason).toContain('pass scope ["@scope/web"]');
  });

  it('a path outside every unit is refused and lists the units to pass instead', async () => {
    const { service, seen } = counting();
    const reply = await modelCheck(
      service,
      { checkId: 'tests', scope: ['tools/qa/x.mjs'] },
      ctx,
      1_000,
    );
    expect(seen).toHaveLength(0);
    expect(reply.verdict).toBe('refused');
    expect(reply.reason).toContain(`units: ${units}`);
    expect(reply.reason).not.toContain('is inside unit');
  });

  it('a unit without recorded paths still maps by its own name when the name is a directory', async () => {
    const { service } = counting();
    const reply = await modelCheck(
      service,
      { checkId: 'tests', scope: ['apps/app/src/x.ts'] },
      { ...ctx, registryUnits: ['apps/app'], registryUnitPaths: undefined },
      1_000,
    );
    expect(reply.reason).toContain('pass scope ["apps/app"]');
  });

  it('the «ran 0 tests» note of a red answer reaches the unit reason the model reads', async () => {
    const note = 'narrow run ran 0 tests: the red is 2 files failing outside any selected test';
    const service = {
      requestCheck: () =>
        Promise.resolve({
          kind: 'ran' as const,
          verdict: { kind: 'fail' as const, reason: 'red' as const },
          recordId: null,
          failing: [],
          note,
        }),
      log: () => Promise.resolve(null),
    } as unknown as Pick<CheckService, 'requestCheck' | 'log'>;
    const reply = await modelCheck(
      service,
      { checkId: 'tests', scope: ['@scope/web'] },
      ctx,
      1_000,
    );
    expect(reply.verdict).toBe('fail');
    expect(reply.units[0]?.reason).toBe(`red: ${note}`);
  });

  it('a package-named unit runs as the unit; a test name with spaces or a slash still runs: only a path is refused', async () => {
    const { service, seen } = counting();
    await modelCheck(service, { checkId: 'tests', scope: ['@scope/web'] }, ctx, 1_000);
    expect(seen.map((r) => r.unit)).toEqual(['@scope/web']);
    await modelCheck(
      service,
      { checkId: 'tests', scope: ['narrow verdict > a real/odd name'] },
      ctx,
      1_000,
    );
    expect(seen.at(-1)?.selection).toEqual(['narrow verdict > a real/odd name']);
    // `encode/decode` — имя теста с косой чертой, не путь: нет ни расширения, ни каталога в копии.
    const reply = await modelCheck(
      service,
      { checkId: 'tests', scope: ['encode/decode'] },
      ctx,
      1_000,
    );
    expect(reply.verdict).not.toBe('refused');
    expect(seen.at(-1)?.selection).toEqual(['encode/decode']);
  });

  it('what is really a path is refused: a directory of the copy, a file name, a ./ or absolute form', async () => {
    const { service, seen } = counting();
    for (const path of ['tools/qa', 'lib/helpers.ts', './lib', '../up', '/abs/dir', 'C:\\w\\dir']) {
      const reply = await modelCheck(service, { checkId: 'tests', scope: [path] }, ctx, 1_000);
      expect(reply.verdict, path).toBe('refused');
    }
    expect(seen).toHaveLength(0);
  });

  it('a scoped package name that is not in the registry is refused as an unknown unit, not run as a test name', async () => {
    const { service, seen } = counting();
    const reply = await modelCheck(
      service,
      { checkId: 'tests', scope: ['@scope/ghost'] },
      ctx,
      1_000,
    );
    expect(seen).toHaveLength(0);
    expect(reply.verdict).toBe('refused');
    expect(reply.reason).toContain('"@scope/ghost" is not a registry unit');
    expect(reply.reason).toContain(`units: ${units}`);
  });
});
