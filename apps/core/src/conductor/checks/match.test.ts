import type { CheckRegistry, CheckRequest } from '@agentdeck/contracts/core/records';
import { describe, expect, it } from 'vitest';
import { checkEntry, checkRegistry } from './__fixtures__/harness.ts';
import { matchRequest } from './match.ts';

/**
 * argv модели против шаблонов реестра (настоящий прогон этапа 13, 001g): реестр держит
 * `pnpm run test`, модель просила `pnpm test` — один и тот же запуск скрипта, а вход отказывал
 * «not-registered», и шаг не получал ни одной записи для требований.
 */

function registry(): CheckRegistry {
  const base = checkRegistry();
  return {
    ...base,
    checks: [
      checkEntry({ id: 'js:test', unit: 'project', argv: ['pnpm', 'run', 'test'] }),
      checkEntry({
        id: 'js:lint',
        class: 'static',
        unit: 'project',
        argv: ['pnpm', 'run', 'lint'],
      }),
      checkEntry({ id: 'npm:test', unit: 'project', argv: ['npm', 'run', 'test'] }),
      checkEntry({ id: 'yarn:types', unit: 'project', argv: ['yarn', 'run', 'typecheck'] }),
      checkEntry({ id: 'pnpm:install', unit: 'project', argv: ['pnpm', 'run', 'install'] }),
      checkEntry({ id: 'yarn:install', unit: 'project', argv: ['yarn', 'run', 'install'] }),
      // Реестр в короткой форме: длинная форма модели — тот же запуск.
      checkEntry({ id: 'js:build', unit: 'project', argv: ['pnpm', 'build'] }),
    ],
  };
}

const req = (argv: string[]): CheckRequest =>
  ({ road: 'model-tool', argv, unit: '' }) as unknown as CheckRequest;

const idOf = (argv: string[]): string => {
  const m = matchRequest(req(argv), registry());
  return m.kind === 'absent' ? 'absent' : m.entry.id;
};

describe('conductor/checks matchRequest: script short forms', () => {
  it('pnpm <script> and pnpm run <script> name the same registry check', () => {
    expect(idOf(['pnpm', 'test'])).toBe('js:test');
    expect(idOf(['pnpm', 'lint'])).toBe('js:lint');
    expect(idOf(['pnpm.cmd', 'test'])).toBe('js:test');
    expect(idOf(['pnpm', 'run', 'test'])).toBe('js:test');
    expect(idOf(['pnpm', 'run', 'build'])).toBe('js:build');
  });

  it('npm runs a script without run only for its own aliases (test, t, tst)', () => {
    expect(idOf(['npm', 'test'])).toBe('npm:test');
    expect(idOf(['npm', 't'])).toBe('npm:test');
    // `npm lint` — не скрипт, а ошибка npm: совпадения нет.
    expect(idOf(['npm', 'lint'])).toMatch(/^captured:/);
  });

  it('yarn <script> is yarn run <script>', () => {
    expect(idOf(['yarn', 'typecheck'])).toBe('yarn:types');
  });

  it('a package-manager builtin is never read as a script; flags and other tools stay as they are', () => {
    // `pnpm install` ставит зависимости, а не гонит скрипт `install`.
    expect(idOf(['pnpm', 'install'])).toMatch(/^captured:/);
    expect(idOf(['yarn', 'install'])).toMatch(/^captured:/);
    expect(idOf(['pnpm', '--filter', 'x', 'test'])).toMatch(/^captured:/);
    // `bun test` — встроенный раннер bun, не скрипт `test`.
    expect(idOf(['bun', 'test'])).toMatch(/^captured:/);
  });
});
