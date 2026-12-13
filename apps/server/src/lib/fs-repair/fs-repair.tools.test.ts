import { spawnSync } from 'node:child_process';
import { mkdtempSync, promises, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * Команды `tools/`, которые человек и агенты запускают сами (`pnpm keepalive:off`, `pnpm tests`,
 * `pnpm mobile:clean` …), — отдельные процессы: починка сервера и ядра до них не доходит.
 * Каждая из них, удаляющая через `rmSync`, ставит починку ПЕРВЫМ импортом — иначе на Node
 * 23.0–24.13 под Windows ярлык автозапуска сторожа, его pid-файл и флаг окна в %APPDATA% с
 * кириллицей молча остаются. Сюда же — помощник конфигурации vitest `vitest-gate-junit.mjs`: его
 * грузит процесс vitest, а снимает он отпечаток отчёта в репозитории. `tools/qa`,
 * `tools/help-shots`, `tools/docs` — стенды разработчика, а `tools/*.test.mjs` — тесты; они
 * оставляют только temp и сюда не входят.
 */
const TOOLS = fileURLToPath(new URL('../../../../../tools/', import.meta.url));
const REPAIR = "import '../packages/fs-repair/src/install.mjs';";
/** Удаляет через `rmSync`, но починку не ставит — и почему. */
const EXEMPT = new Map<string, string>([
  [
    'doctor.mjs',
    'probes the raw rmSync to report the fault; installing the repair first would hide it',
  ],
]);

function rmSyncTools(): string[] {
  return readdirSync(TOOLS)
    .filter((name) => name.endsWith('.mjs') && !name.endsWith('.test.mjs'))
    .filter((name) => /\brmSync\b/.test(readFileSync(join(TOOLS, name), 'utf8')))
    .filter((name) => !EXEMPT.has(name))
    .sort();
}

function firstImport(name: string): string | undefined {
  return readFileSync(join(TOOLS, name), 'utf8')
    .split('\n')
    .find((line) => line.startsWith('import '));
}

const home = mkdtempSync(join(tmpdir(), 'Пользователь-'));
// Уборка — fs.promises.rm: исправен на всех версиях и не зависит от проверяемой починки.
afterAll(() => promises.rm(home, { recursive: true, force: true }));

describe('tools that delete with rmSync install the repair first', () => {
  it('discovers the user-run tools: keepalive (both), tests-cli (both), mobile build/clean, core-linux, dev-restart, fixture-store, the vitest gate report', () => {
    expect(rmSyncTools()).toEqual([
      'build-mobile-apk.mjs',
      'clean-mobile-build.mjs',
      'core-linux.mjs',
      'dev-restart.mjs',
      'fixture-store.mjs',
      'keepalive-app.mjs',
      'keepalive.mjs',
      'tests-cli-base.mjs',
      'tests-cli.mjs',
      'vitest-gate-junit.mjs',
    ]);
  });

  it.each(rmSyncTools())('tools/%s: the first import is the repair', (name) => {
    expect(firstImport(name)).toBe(REPAIR);
  });

  it('keepalive app-off in a real process under a Cyrillic profile dir: the open-app flag is gone', () => {
    // Своя дочерняя node без setupFiles vitest — ровно как `pnpm keepalive:app:off`: починку
    // ставит только сам модуль. Настоящий экспорт, настоящий каталог с «Пользователь».
    const module = pathToFileURL(join(TOOLS, 'keepalive-app.mjs')).href;
    const script = [
      `const app = await import(${JSON.stringify(module)});`,
      'const dir = process.argv[1];',
      'app.setOpenApp(dir, true);',
      'const on = app.openAppEnabled(dir);',
      'app.setOpenApp(dir, false);',
      'process.stdout.write(JSON.stringify({ on, off: app.openAppEnabled(dir) }));',
    ].join('\n');
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', script, home], {
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(run.stderr).toBe('');
    expect(JSON.parse(run.stdout)).toEqual({ on: true, off: false });
  });
});
