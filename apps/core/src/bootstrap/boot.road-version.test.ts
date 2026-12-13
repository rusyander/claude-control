import { join } from 'node:path';
import { claudeRunFacts } from '@agentdeck/providers/claude';
import { describe, expect, it } from 'vitest';
import { installReplay } from '../adapters/conformance/__fixtures__/replay.ts';
import { createAdapterRegistry, type AdapterRegistry } from '../adapters/index.ts';
import type { CliAdapter } from '../adapters/adapter.types.ts';
import { CLI_VERSION_UNREAD, roadKeyOf } from '../economy/tier-lowering.ts';
import { CREATED, MINI_SCENARIO, tempDir } from '../journal/__fixtures__/journal-harness.ts';
import { loginRoute } from './__fixtures__/road-start.ts';
import { bootCore } from './boot.ts';
import { createCliVersionReader } from './economy-wiring/base-start.ts';

/**
 * F-131, F-132: после перезапуска ядра первый суд `tier` шага не идёт без версии CLI. Ключ понижения,
 * заработанный на прежней версии, сверяется с версией дороги; раньше её читал только первый сеанс
 * (то есть после суда шага), и первый шаг каждого переходника судился без сверки. Теперь версии
 * читаются при загрузке, а пока чтение идёт, дорога называет версию «непрочитанной» (испытание).
 * Ядро настоящее; подставлена только команда версии переходника: подставной CLI, что отвечает `0.0.0`.
 */

const CLAUDE = claudeRunFacts.id;

/** Ответ на `--version` подставного CLI проигрыша (`replay-cli.mjs`, по умолчанию). */
const VERSION = '0.0.0';

/** Подставной CLI под своим именем в `dir`; путь к нему — команда версии переходника. */
function versionCli(dir: string): string {
  installReplay(dir, 'claude-version-f131');
  return join(
    dir,
    process.platform === 'win32' ? 'claude-version-f131.cmd' : 'claude-version-f131',
  );
}

/** Реестр, где у переходника claude команда версии — подставной CLI выше, остальных переходников нет. */
function registryWithVersion(command: string): AdapterRegistry {
  const real = createAdapterRegistry();
  const claude = Object.create(real.get(CLAUDE)!, {
    versionCommand: { value: command },
  }) as CliAdapter;
  return { ...real, get: (id) => (id === CLAUDE ? claude : real.get(id)), all: () => [claude] };
}

describe('boot: the CLI version reaches the first tier judgement after a restart', () => {
  it('two boots on one home: before and after the read the step facts of the first judgement name a CLI version, and the read one is the real one', async () => {
    const dir = tempDir('road-version-');
    const home = join(dir, 'core');
    const command = versionCli(dir);
    const key = roadKeyOf(CLAUDE, loginRoute(CLAUDE));
    for (const round of [1, 2]) {
      const core = await bootCore({
        home,
        build: 'road-version-test',
        loop: false,
        adapters: registryWithVersion(command),
        // Тест проверяет само чтение: настоящий читатель, но команда — подставной CLI выше.
        cliVersion: createCliVersionReader(),
      });
      try {
        const task = await core.registry.create({
          ...CREATED,
          allowedRoutes: [
            {
              adapter: CLAUDE,
              route: { kind: 'cli-login', id: loginRoute(CLAUDE) },
              modelPattern: '*',
            },
          ],
        });
        const factsOf = () =>
          core.economy.routingEnv!(task).step?.(task.state, {
            stepId: null,
            unitId: null,
            def: MINI_SCENARIO.steps[0]!,
          })?.roadFacts?.[key]?.cliVersion;
        // Сразу после загрузки версия либо уже прочитана, либо названа непрочитанной: не «нет сверки».
        expect([VERSION, CLI_VERSION_UNREAD], `boot ${round}`).toContain(factsOf());
        // Исполнитель ждёт чтений до первого суда задачи (`ready`): после него версия настоящая.
        await core.economy.ready!(task);
        expect(factsOf(), `boot ${round} after ready`).toBe(VERSION);
      } finally {
        await core.stop();
      }
    }
  }, 60_000);
});
