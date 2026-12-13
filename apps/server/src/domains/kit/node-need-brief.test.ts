import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { builtinKitDir } from './service.ts';

/**
 * Node проекта в PATH сессии вне панели (`node-need-brief`): на старте сессии
 * подходящая установка уходит в CLAUDE_ENV_FILE, и агент не ищет её сам. Запуск —
 * через диспетчер событий, как его зовёт hooks.json.
 */

const DISPATCH = join(builtinKitDir(), 'hooks', 'lib', 'run.mjs');
const dir = mkdtempSync(join(tmpdir(), 'kit-node-need-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function session(nvmrc: string): { out: string; envFile: string } {
  const project = mkdtempSync(join(dir, 'p-'));
  mkdirSync(join(project, '.git'));
  writeFileSync(join(project, '.nvmrc'), `${nvmrc}\n`);
  const envFile = join(project, 'env.sh');
  writeFileSync(envFile, '');
  const run = spawnSync(process.execPath, [DISPATCH, 'session'], {
    input: JSON.stringify({ hook_event_name: 'SessionStart', cwd: project, source: 'startup' }),
    env: { ...process.env, CLAUDE_ENV_FILE: envFile },
    encoding: 'utf8',
    timeout: 30_000,
  });
  return { out: run.stdout, envFile };
}

describe('kit node-need-brief', () => {
  const major = Number(process.versions.node.split('.')[0]);

  it('версия PATH подходит проекту — молчит и ничего не пишет', () => {
    const { out, envFile } = session(String(major));
    expect(out).not.toContain('Node: project wants');
    expect(readFileSync(envFile, 'utf8')).toBe('');
  });

  it('проект просит другую линию — одна строка о Node на старте сессии', () => {
    const other = major === 18 ? '20' : '18';
    const { out } = session(other);
    // Есть ли такая установка на машине — не дело теста; молчание — провал.
    expect(out).toContain(`Node: project wants ${other} (.nvmrc)`);
  });
});

/**
 * Точная версия в `.nvmrc` (22.22.2) при установленных 22.23.2 и 22.1.0: нужной сборки нет — берётся
 * новейшая той же линии не ниже пина; ниже пина и другая линия — никогда. Каталог CLI, который через
 * ссылку nvm-windows (NVM_SYMLINK) указывает на выбранную сборку, — та же папка, не затенение.
 * Модуль набора напрямую, установки и ФС — подставные (граница — файловая система).
 */
type Installed = { version: number[]; dir: string };
type BriefDeps = {
  env: Record<string, string>;
  current: string;
  platform: string;
  exists: (f: string) => boolean;
  delimiter: string;
  installed: () => Installed[];
  realpath?: (d: string) => string;
};
const kitBrief = async () =>
  (
    (await import(pathToFileURL(join(builtinKitDir(), 'tools', 'node-need-brief.mjs')).href)) as {
      brief: (cwd: string, deps: BriefDeps) => string | null;
    }
  ).brief;

describe('kit node-need-brief: точный пин и ссылка nvm-windows', () => {
  const N22 = join(dir, 'nvm', 'v22.23.2');
  const N2222 = join(dir, 'nvm', 'v22.22.2');
  const NPM = join(dir, 'npm');
  const installed = () => [
    { version: [20, 17, 0], dir: join(dir, 'nvm', 'v20.17.0') },
    { version: [22, 23, 2], dir: N22 },
    { version: [22, 1, 0], dir: join(dir, 'nvm', 'v22.1.0') },
  ];
  const deps = (over: Partial<BriefDeps> = {}): BriefDeps => ({
    env: { PATH: '' },
    current: 'v24.13.0',
    platform: 'linux',
    exists: () => false,
    delimiter: delimiter,
    installed,
    ...over,
  });
  const project = (nvmrc: string) => {
    const p = mkdtempSync(join(dir, 'pin-'));
    mkdirSync(join(p, '.git'));
    writeFileSync(join(p, '.nvmrc'), `${nvmrc}\n`);
    return p;
  };
  const exported = (d: string) => `export PATH="${d}:$PATH"`;

  it('пина нет среди установок — новейшая той же линии не ниже пина', async () => {
    const brief = await kitBrief();
    expect(brief(project('22.22.2'), deps())).toContain(exported(N22));
  });

  it('пин установлен — именно он, не более новая сборка', async () => {
    const brief = await kitBrief();
    const withExact = () => [...installed(), { version: [22, 22, 2], dir: N2222 }];
    expect(brief(project('22.22.2'), deps({ installed: withExact }))).toContain(exported(N2222));
  });

  it('сессия уже на линии пина не ниже него — молчит; ниже — поднимается', async () => {
    const brief = await kitBrief();
    const pin = project('22.22.2');
    expect(brief(pin, deps({ current: 'v22.23.2' }))).toBeNull();
    expect(brief(pin, deps({ current: 'v22.1.0' }))).toContain(exported(N22));
  });

  it('пин выше всех установок линии и диапазон — подсказка установить, не расширение', async () => {
    const brief = await kitBrief();
    expect(brief(project('22.30.0'), deps())).toMatch(/no matching install.*nvm install 22/);
    expect(brief(project('~22.30'), deps())).toMatch(/no matching install/);
  });

  it('CLI в ссылке на выбранную сборку — эта сборка первой; без ссылки — отказ', async () => {
    const brief = await kitBrief();
    const LINK = join(dir, 'nvm4w-nodejs');
    const linked = new Set([
      join(N22, 'claude.cmd'),
      join(LINK, 'claude.cmd'),
      join(LINK, 'node.exe'),
    ]);
    const viaLink = deps({
      env: { PATH: [LINK, NPM].join(delimiter) },
      exists: (f) => linked.has(f),
      realpath: (d) => (d === LINK ? N22 : d),
    });
    expect(brief(project('22'), viaLink)).toContain(exported(N22));
    expect(brief(project('22'), { ...viaLink, realpath: (d) => d })).toMatch(
      /would shadow the claude CLI/,
    );
  });
});
