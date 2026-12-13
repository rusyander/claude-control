import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Настоящий `tools/qa/junit-run.mjs` над настоящим vitest: предел потоков доходит до командной
 * строки vitest. 07.12 пачка сервера поверх чужого llama-server (~9 ядер) легла таймаутами в 14
 * файлах — vitest брал свои «ядра − 1» поверх занятого процессора. Конфиг пакета читается в главном
 * процессе vitest и пишет его аргументы в файл: это и есть то, что получил vitest.
 */
// `JUNIT_RUN_UNDER_TEST` — копия запускателя рядом с ним (мутант): дерево чужих прогонов не мутируют.
const JUNIT_RUN =
  process.env.JUNIT_RUN_UNDER_TEST ??
  resolve(__dirname, '../../../../../../tools/qa/junit-run.mjs');
/** node_modules пакета целиком: `npx vitest` запускателя ищет свой .bin. */
const MODULES = resolve(__dirname, '../../../../node_modules');

const CONFIG = `import { writeFileSync } from 'node:fs';
writeFileSync(process.env.JUNIT_ARGV_FILE, JSON.stringify(process.argv));
export default {};
`;

let root: string;

function junitRun(name: string, workers: string) {
  const argvFile = join(root, `${name}.argv.json`);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_OPTIONS: '',
    JUNIT_ARGV_FILE: argvFile,
    JUNIT_RUN_VITEST_WORKERS: workers,
  };
  for (const key of ['AGENTDECK_TEST_CASES', 'AGENTDECK_TEST_FILES', 'JUNIT_RUN_HEALTH'])
    delete env[key];
  const run = spawnSync(
    process.execPath,
    [JUNIT_RUN, '--project', root, '--out', join(root, 'out', `${name}.xml`), 'pkg/a.test.ts'],
    { cwd: root, encoding: 'utf8', timeout: 120_000, env },
  );
  return {
    stdout: `${run.stdout ?? ''}${run.stderr ?? ''}`,
    argv: existsSync(argvFile) ? (JSON.parse(readFileSync(argvFile, 'utf8')) as string[]) : null,
  };
}

let forced: ReturnType<typeof junitRun>;
let off: ReturnType<typeof junitRun>;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'junit-run-workers-'));
  symlinkSync(MODULES, join(root, 'node_modules'), 'junction');
  writeFileSync(join(root, 'package.json'), '{"private":true,"type":"module"}\n');
  mkdirSync(join(root, 'pkg'));
  writeFileSync(join(root, 'pkg', 'vitest.config.mjs'), CONFIG);
  writeFileSync(
    join(root, 'pkg', 'a.test.ts'),
    "import { it } from 'vitest';\nit('проходит', () => {});\n",
  );
  mkdirSync(join(root, '.agent', 'tests'), { recursive: true });
  writeFileSync(
    join(root, '.agent', 'tests', 'g.tests.json'),
    JSON.stringify({
      id: 'g',
      cases: [
        {
          id: 'g-a',
          type: 'case',
          title: 'g-a',
          automation: { status: 'automated', file: 'pkg/a.test.ts' },
        },
      ],
    }),
  );
  forced = junitRun('forced', '3');
  off = junitRun('off', 'off');
}, 240_000);

afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

describe('junit-run: потоки vitest под нагрузкой', () => {
  it('предел из JUNIT_RUN_VITEST_WORKERS доходит до командной строки vitest и назван в выводе', () => {
    expect(forced.argv, forced.stdout).not.toBeNull();
    expect(forced.argv).toContain('--maxWorkers=3');
    expect(forced.stdout).toContain('потоки vitest: задано JUNIT_RUN_VITEST_WORKERS=3');
  });

  it('off — vitest идёт без предела, пакет решает сам', () => {
    expect(off.argv, off.stdout).not.toBeNull();
    expect(off.argv?.some((arg) => arg.startsWith('--maxWorkers'))).toBe(false);
    expect(off.stdout).toContain('потоки vitest: выключено');
  });
});
