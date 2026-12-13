import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { HOP_USER_GATEWAY_PORT_ENV, userGatewayPortOf } from '@agentdeck/contracts/core/hops';
import { describe, expect, it } from 'vitest';

/**
 * Окружение ядра одноразового стенда (`standCoreEnv`, tools/qa/throwaway-stand.mjs; этап 10, зона C,
 * проход 5). Ядро стенда живёт на отдельном доме (`AGENTDECK_CORE_HOME`) и потому само не находит
 * данных панели и не открывает шлюз контуров — пока стенд не назовёт их явно. Мастер контура включал
 * шлюз на ходу, а стенд давал порт лишь при шлюзе, включённом в засеве, и данных панели не давал
 * вовсе: карточка «Шлюз ядра не поднят», шлюз не знал контура.
 *
 * Порт читается тем же разборщиком, что и в ядре (`userGatewayPortOf` из contracts). Что ядро на
 * отдельном доме этим переменным подчиняется, закреплено в тестах ядра (`user-gateway-wiring.test.ts`,
 * `boot.panel-routes.test.ts`): код ядра сюда не тянется (граница depcruise), а весь путь целиком —
 * `tools/qa/check-core-gateway-stand.mjs`. Модуль стенда грузится по адресу, как в
 * `throwaway-stand-reap.process.test.ts`; `STAND_SRC` — модуль под проверкой (для «красного до»).
 */

const REPO = resolve(import.meta.dirname, '..', '..', '..', '..');
const STAND = process.env.STAND_SRC
  ? pathToFileURL(resolve(process.env.STAND_SRC)).href
  : pathToFileURL(join(REPO, 'tools', 'qa', 'throwaway-stand.mjs')).href;

type StandCoreEnv = (
  core: unknown,
  settings: { platformGateway?: { enabled: boolean; port: number } },
  panelData: string,
) => Record<string, string>;

const load = async (): Promise<StandCoreEnv> =>
  ((await import(STAND)) as { standCoreEnv: StandCoreEnv }).standCoreEnv;

const PANEL = '/stand/cfg/agentdeck';

describe('throwaway stand gives its core what the human core finds by itself', () => {
  it('gateway OFF in the seed (the wizard turns it on later): the core still gets the port and the panel data', async () => {
    const standCoreEnv = await load();
    for (const core of [true, { supervised: true }]) {
      const env = standCoreEnv(core, { platformGateway: { enabled: false, port: 61_234 } }, PANEL);
      expect(userGatewayPortOf(env)).toBe(61_234);
      expect(env.AGENTDECK_PANEL_DATA).toBe(PANEL);
    }
  });

  it('gateway ON in the seed: same port, no other source', async () => {
    const standCoreEnv = await load();
    const env = standCoreEnv(true, { platformGateway: { enabled: true, port: 61_235 } }, PANEL);
    expect(env[HOP_USER_GATEWAY_PORT_ENV]).toBe('61235');
  });

  it('no core on the stand: nothing is added', async () => {
    const standCoreEnv = await load();
    expect(
      standCoreEnv(false, { platformGateway: { enabled: true, port: 61_234 } }, PANEL),
    ).toEqual({});
  });
});

type WithCoreEnv = (
  env: Record<string, string>,
  coreEnv: Record<string, string | undefined> | null,
) => Record<string, string>;
type RealCoreEnv = (
  env: Record<string, string | undefined>,
  home: string,
) => Record<string, string | undefined>;

/**
 * Прогон доказательства на настоящей модели (этап 13, `--real`): вход CLI живёт только в настоящем
 * доме, а сеансы наследуют дом ядра — ядру стенда нужен настоящий дом при одноразовой панели.
 * `CLAUDE_CONFIG_DIR` стенда снимается, если у человека его нет: заданный явно, CLI искал бы
 * `.claude.json` в каталоге конфигурации и не видел бы своего входа.
 */
describe('real proof run: the stand core gets the human home, the panel keeps the stand home', () => {
  const STAND_ENV = {
    HOME: '/stand/home',
    USERPROFILE: '/stand/home',
    CLAUDE_CONFIG_DIR: '/stand/home/.claude',
    APPDATA: '/stand/home/AppData/Roaming',
    AGENTDECK_CORE_HOME: '/stand/core-home',
    AGENTDECK_PANEL_DATA: PANEL,
    PATH: '/stand/path',
  };
  const loadReal = async () => {
    const withCoreEnv = ((await import(STAND)) as { withCoreEnv: WithCoreEnv }).withCoreEnv;
    const realCoreEnv = (
      (await import(pathToFileURL(join(REPO, 'tools', 'qa', 'proof', 'stand.mjs')).href)) as {
        realCoreEnv: RealCoreEnv;
      }
    ).realCoreEnv;
    return { withCoreEnv, realCoreEnv };
  };

  it('no CLAUDE_CONFIG_DIR at the human: the core runs in the human home with the variable removed', async () => {
    const { withCoreEnv, realCoreEnv } = await loadReal();
    const human = {
      APPDATA: 'C:/Users/h/AppData/Roaming',
      LOCALAPPDATA: 'C:/Users/h/AppData/Local',
    };
    const env = withCoreEnv(STAND_ENV, realCoreEnv(human, 'C:/Users/h'));
    expect(env.HOME).toBe('C:/Users/h');
    expect(env.USERPROFILE).toBe('C:/Users/h');
    expect(env.APPDATA).toBe('C:/Users/h/AppData/Roaming');
    expect(env.LOCALAPPDATA).toBe('C:/Users/h/AppData/Local');
    expect('CLAUDE_CONFIG_DIR' in env).toBe(false);
    // Дом ядра, данные панели (токен заглушки форжа) и PATH стенда — прежние.
    expect(env.AGENTDECK_CORE_HOME).toBe('/stand/core-home');
    expect(env.AGENTDECK_PANEL_DATA).toBe(PANEL);
    expect(env.PATH).toBe('/stand/path');
  });

  it('the human sets CLAUDE_CONFIG_DIR: the core gets the same; no coreEnv leaves the panel env as is', async () => {
    const { withCoreEnv, realCoreEnv } = await loadReal();
    const env = withCoreEnv(STAND_ENV, realCoreEnv({ CLAUDE_CONFIG_DIR: '/h/.cc' }, '/h'));
    expect(env.CLAUDE_CONFIG_DIR).toBe('/h/.cc');
    expect('APPDATA' in env).toBe(false);
    expect(withCoreEnv(STAND_ENV, null)).toBe(STAND_ENV);
  });
});
