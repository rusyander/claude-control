import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setStoredKey } from '@agentdeck/keys/provider-keys';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tempDir } from '../journal/__fixtures__/journal-harness.ts';
import type { ContourPolicy } from '../policy/resolve/resolve.types.ts';
import { bootCore, type BootedCore } from './boot.ts';

/**
 * F-44 (этап 18, ревью), сторона загрузки: запускатель доски судит голову очереди с обязательным
 * контуром панели, только если загрузка отдала доске порт `contour`. Сам суд пинит
 * `board-wiring.contour.integration.test.ts` на стенде с готовым портом; здесь — что НАСТОЯЩАЯ
 * загрузка этот порт передаёт и он читает активный контур панели на каждый вызов. Проводка доски
 * обёрнута, чтобы поймать её зависимости; сама доска остаётся настоящей.
 */

const seen: { contour?: (() => ContourPolicy | undefined) | undefined; calls: number } = {
  calls: 0,
};
vi.mock('./board-wiring.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('./board-wiring.ts')>();
  return {
    ...real,
    createBoardWiring: (...args: Parameters<typeof real.createBoardWiring>) => {
      seen.calls += 1;
      seen.contour = args[0].contour;
      return real.createBoardWiring(...args);
    },
  };
});

const booted: BootedCore[] = [];
afterEach(async () => {
  for (const core of booted.splice(0)) await core.stop();
});

function panelData(mode: 'required' | 'best-effort'): string {
  const dir = tempDir('board-contour-panel-');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'state.json'),
    JSON.stringify({
      settings: {
        dlp: { enabled: false },
        activePlatformId: 'c1',
        platforms: [
          {
            id: 'c1',
            title: 'Контур',
            driver: 'litellm',
            baseUrl: 'http://127.0.0.1:9',
            mode,
            defaultModel: '',
          },
        ],
      },
    }),
  );
  setStoredKey(dir, 'platform:c1', ['sk-', 'board-contour-0123456789'].join(''));
  return dir;
}

describe('boot hands the board the live contour port (F-44)', () => {
  it('the port is given and reads the panel contour on every call: a mode switch reaches the board launcher', async () => {
    const dir = panelData('required');
    const core = await bootCore({
      home: join(tempDir('board-contour-core-'), 'core'),
      build: 'board-contour-test',
      panelAppData: dir,
      loop: false,
    });
    booted.push(core);
    expect(seen.calls).toBe(1);
    expect(seen.contour).toBeTypeOf('function');
    expect(seen.contour!()).toMatchObject({ contourId: 'c1', mode: 'required' });

    const state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) as {
      settings: { platforms: Array<{ mode: string }> };
    };
    state.settings.platforms[0]!.mode = 'best-effort';
    writeFileSync(join(dir, 'state.json'), JSON.stringify(state));
    expect(seen.contour!()).toMatchObject({ contourId: 'c1', mode: 'best-effort' });
  });
});
