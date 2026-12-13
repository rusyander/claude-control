import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CREATED, tempDir } from '../journal/__fixtures__/journal-harness.ts';
import { npmCmdShim } from '../platform/__fixtures__/shims.ts';
import { bootCore } from './boot.ts';
import { createCliVersionReader } from './economy-wiring/base-start.ts';

/**
 * Загрузочный тест не запускает настоящий CLI. Загрузка читает версии всех переходников в фоне
 * (F-131), и тест с реестром по умолчанию запускал бы `claude --version` машины: медленно, результат
 * зависит от машины, на CI CLI нет. Здесь на PATH процесса стоит подставной `claude`, что пишет
 * каждый свой запуск в журнал; загрузка с настройками по умолчанию не должна его вызвать, а
 * загрузка с явным читателем — вызывает (иначе пустой журнал ничего не доказывал бы).
 */

/** Тело подставного CLI: каждый запуск дописывает строку в `runs.log` рядом с собой и отвечает версией. */
const RECORDER = [
  "import { appendFileSync } from 'node:fs';",
  "import { fileURLToPath } from 'node:url';",
  "appendFileSync(fileURLToPath(new URL('./runs.log', import.meta.url)), 'run\\n');",
  "console.log('9.9.9');",
  '',
].join('\n');

/** Подставной `claude` в `dir` (обёртка npm на Windows, скрипт с shebang на POSIX); журнал — `logOf(dir)`. */
function recordingClaude(dir: string): void {
  if (process.platform === 'win32') {
    const pkg = join(dir, 'node_modules', 'recorder');
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, 'cli.mjs'), RECORDER);
    writeFileSync(join(dir, 'claude.cmd'), npmCmdShim('node_modules\\recorder\\cli.mjs'));
    return;
  }
  const script = join(dir, 'claude');
  writeFileSync(script, `#!/usr/bin/env node\n${RECORDER}`);
  chmodSync(script, 0o755);
}

/** Журнал запусков подставного `claude`: рядом со скриптом (Windows — в пакете обёртки). */
const logOf = (dir: string): string =>
  join(dir, ...(process.platform === 'win32' ? ['node_modules', 'recorder'] : []), 'runs.log');

const runsOf = (log: string): number =>
  existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).length : 0;

/** Загрузка при подставном `claude` на PATH; ждёт чтений версий до первого суда задачи. */
async function bootWithShim(extra: { cliVersion?: ReturnType<typeof createCliVersionReader> }) {
  const dir = tempDir('no-real-cli-');
  recordingClaude(dir);
  const saved = process.env.PATH;
  process.env.PATH = `${dir}${delimiter}${saved ?? ''}`;
  try {
    const core = await bootCore({
      home: join(dir, 'core'),
      build: 'no-real-cli-test',
      loop: false,
      ...extra,
    });
    try {
      const task = await core.registry.create(CREATED);
      await core.economy.ready!(task);
    } finally {
      await core.stop();
    }
  } finally {
    process.env.PATH = saved;
  }
  return runsOf(logOf(dir));
}

describe('boot: a test boot never starts a real CLI', () => {
  it('default options: the `claude` on PATH is not run, not even for the version', async () => {
    expect(await bootWithShim({})).toBe(0);
  }, 60_000);

  it('control: an explicit version reader does run the `claude` on PATH (the shim sees calls)', async () => {
    expect(await bootWithShim({ cliVersion: createCliVersionReader() })).toBeGreaterThan(0);
  }, 60_000);
});
