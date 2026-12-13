import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { isThrowawayStand, osTempRoots } from '../routes/chat/human-only/throwaway-stand.ts';

/**
 * База одноразового стенда (`tools/qa/os-temp-root.mjs`) против шва ворот «решает только человек»
 * (`throwaway-stand.ts`). Стенд, заведённый от `os.tmpdir()`, при TEMP на рабочем томе
 * (`V:\tmp\cc\…`) лежал вне temp учётной записи — шов его не узнавал, и решения браузера проверки
 * получали 403 `decision_device_unverified` (кейс work-volume-008). База берётся из учётной записи,
 * как у шва; стенд на ней шов узнаёт настоящим `isThrowawayStand`, какой бы TEMP ни был у процесса.
 * `ROOT_SRC` — модуль под проверкой (для «красного до»).
 */

const REPO = resolve(import.meta.dirname, '..', '..', '..', '..');
const ROOT_SRC = process.env.ROOT_SRC
  ? pathToFileURL(resolve(process.env.ROOT_SRC)).href
  : pathToFileURL(join(REPO, 'tools', 'qa', 'os-temp-root.mjs')).href;

interface OsTempRoot {
  osTempRootsOf(platform?: string): string[];
  osTempBase(options?: { platform?: string; temp?: string }): string;
}

const load = async () => (await import(ROOT_SRC)) as OsTempRoot;

const made: string[] = [];
afterAll(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Каталоги стенда так, как их заводит `startStand`: конфигурация и данные панели под базой. */
function standUnder(base: string) {
  const root = realpathSync.native(mkdtempSync(join(base, 'cc-os-temp-')));
  made.push(root);
  const config = join(root, 'home', '.claude');
  const data = join(config, 'agentdeck');
  mkdirSync(data, { recursive: true });
  return { config, data };
}

const roots = osTempRoots();
const inRoots = (path: string) =>
  roots.some((root) => {
    const [p, r] = [path, root].map((v) =>
      process.platform === 'win32' ? v.toLowerCase().replace(/[\\/]+$/, '') : v,
    );
    return p === r || p!.startsWith(`${r}${process.platform === 'win32' ? '\\' : '/'}`);
  });

describe('throwaway stand base = the OS account temp the human gate trusts', () => {
  it('the tools list of temp roots is the server one', async () => {
    const { osTempRootsOf } = await load();
    expect(osTempRootsOf(process.platform)).toEqual(osTempRoots(process.platform));
  });

  it.runIf(!inRoots(REPO))(
    'TEMP outside the account temp (a work volume): the base is the account root and the stand is recognised',
    async () => {
      const { osTempBase } = await load();
      const base = osTempBase({ temp: REPO });
      expect(base).toBe(roots[0]);
      expect(isThrowawayStand(standUnder(base))).toBe(true);
      // Та же раскладка от TEMP вне корня шов не узнаёт — поэтому база не берётся из TEMP.
      const outside = join(REPO, 'node_modules', '.cache', 'os-temp-test');
      mkdirSync(outside, { recursive: true });
      expect(isThrowawayStand(standUnder(outside))).toBe(false);
    },
  );

  it('TEMP inside the account temp stays the base, and the stand under it is recognised', async () => {
    const { osTempBase } = await load();
    const inside = realpathSync.native(mkdtempSync(join(roots[0]!, 'cc-os-temp-base-')));
    made.push(inside);
    expect(osTempBase({ temp: inside })).toBe(inside);
    expect(isThrowawayStand(standUnder(osTempBase({ temp: inside })))).toBe(true);
  });
});
