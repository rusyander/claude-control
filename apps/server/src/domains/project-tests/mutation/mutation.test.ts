import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, normalize } from 'node:path';
import { createWorkVolumeView } from '../../work-volume/work-volume.ts';
import {
  MutationChecks,
  breakFile,
  mutationCandidates,
  panelScopeOf,
  sweepMutationCopies,
} from './mutation.ts';

/**
 * Проверка набора поломкой на настоящем git и настоящей команде прогона:
 * копия, поломка, прогон автокейсов, разбор отчёта — и рабочая копия человека
 * нетронута, копия убрана (решение владельца 30.09).
 */

const MATH = 'export const add = (a, b) => a + b;\nexport const big = (n) => n >= 10;\n';

/** «Раннер» проекта: проверяет модуль и пишет junit туда, куда велела панель. */
const CHECK = `import { writeFileSync } from 'node:fs';
let first = 'passed';
try {
  const math = await import('./src/math.mjs');
  if (math.add(2, 2) !== 4 || math.big(10) !== true) first = 'failed';
} catch {
  first = 'failed';
}
const row = (name, status) =>
  status === 'passed' ? '<testcase name="' + name + '"/>' : '<testcase name="' + name + '"><failure message="x"/></testcase>';
writeFileSync(
  process.env.AGENTDECK_JUNIT_REPORT,
  '<?xml version="1.0"?><testsuite>' + row('[math-001] add and big', first) + row('[math-002] smoke', 'passed') + '</testsuite>',
);
`;

function gitIn(dir: string, args: string[]): string {
  return execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
    cwd: dir,
    encoding: 'utf8',
  }).trim();
}

describe('проверка набора поломкой', () => {
  let root: string | undefined;
  afterEach(() => {
    // Windows держит каталог копии, только что отпущенный её процессом (EBUSY), — повторы вместо красного.
    if (root) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    root = undefined;
  });

  function project(): { dir: string; appData: string } {
    root = mkdtempSync(join(tmpdir(), 'mutation-'));
    const dir = join(root, 'repo');
    const appData = join(root, 'app-data');
    mkdirSync(join(dir, 'src'), { recursive: true });
    mkdirSync(join(dir, '.agent', 'tests'), { recursive: true });
    writeFileSync(join(dir, 'src', 'math.mjs'), MATH);
    writeFileSync(join(dir, 'check.mjs'), CHECK);
    writeFileSync(join(dir, '.gitignore'), '.agent\n');
    writeFileSync(
      join(dir, '.agent', 'tests', 'automation.json'),
      JSON.stringify({ command: 'node check.mjs' }),
    );
    const automated = { status: 'automated', file: 'check.mjs' };
    writeFileSync(
      join(dir, '.agent', 'tests', 'math.tests.json'),
      JSON.stringify({
        title: 'Math',
        cases: [
          {
            id: 'math-001',
            title: 'add and big',
            steps: [],
            automation: automated,
            codePaths: ['src/math.mjs'],
          },
          { id: 'math-002', title: 'smoke', steps: [], automation: automated, codePaths: ['src'] },
          { id: 'math-003', title: 'manual', steps: [], codePaths: ['src/math.mjs'] },
        ],
      }),
    );
    gitIn(dir, ['init', '-q', '-b', 'main']);
    gitIn(dir, ['add', '.']);
    gitIn(dir, ['commit', '-q', '-m', 'init']);
    return { dir, appData };
  }

  const finished = async (checks: MutationChecks, dir: string) => {
    await vi.waitFor(() => expect(checks.status(dir)?.status).not.toBe('running'), {
      timeout: 60_000,
      interval: 100,
    });
    return checks.status(dir);
  };

  it('грубая поломка: пойман кейс, который файл исполняет; дымовой её не заметил', async () => {
    const { dir, appData } = project();
    const checks = new MutationChecks();
    const started = checks.start({ root: dir, appData, file: 'src/math.mjs' });
    expect(started).toMatchObject({ status: 'running', mutation: 'module throws on load' });
    expect(started.cases.map((item) => item.caseId)).toEqual(['math-001', 'math-002']);

    const check = await finished(checks, dir);
    expect(check).toMatchObject({ status: 'done', caught: 1, missed: 1 });
    expect(check?.cases.map((item) => [item.caseId, item.status])).toEqual([
      ['math-001', 'failed'],
      ['math-002', 'passed'],
    ]);
    // Рабочая копия человека нетронута, копия убрана, история не тронута.
    expect(readFileSync(join(dir, 'src', 'math.mjs'), 'utf8')).toBe(MATH);
    expect(gitIn(dir, ['worktree', 'list']).split('\n')).toHaveLength(1);
    expect(gitIn(dir, ['status', '--porcelain'])).toBe('');
  }, 90_000);

  it('тонкая поломка переворачивает сравнение — ловит проверка поведения', async () => {
    const { dir, appData } = project();
    const checks = new MutationChecks();
    const started = checks.start({ root: dir, appData, file: 'src/math.mjs', mode: 'subtle' });
    expect(started.mutation).toContain('n < 10');
    const check = await finished(checks, dir);
    expect(check).toMatchObject({ status: 'done', caught: 1 });
  }, 90_000);

  it('отказы: файл вне проекта, без привязанных кейсов, вторая проверка', async () => {
    const { dir, appData } = project();
    const checks = new MutationChecks();
    expect(() => checks.start({ root: dir, appData, file: '../x' })).toThrow(
      expect.objectContaining({ messageCode: 'mutation-file-invalid' }),
    );
    expect(() => checks.start({ root: dir, appData, file: 'check.mjs' })).toThrow(
      expect.objectContaining({ messageCode: 'mutation-no-cases' }),
    );
    checks.start({ root: dir, appData, file: 'src/math.mjs' });
    expect(() => checks.start({ root: dir, appData, file: 'src/math.mjs' })).toThrow(
      expect.objectContaining({ messageCode: 'mutation-busy' }),
    );
    checks.stop(dir);
    // Остановленная, она ещё может заводить копию — и занята, пока её не уберёт:
    // вторая проверка поверх неё — отказ (ревью PR #1: стоп сразу после старта).
    expect(checks.status(dir)?.status).toBe('running');
    expect(() => checks.start({ root: dir, appData, file: 'src/math.mjs' })).toThrow(
      expect.objectContaining({ messageCode: 'mutation-busy' }),
    );
    expect(await finished(checks, dir)).toMatchObject({ status: 'stopped' });
    expect(gitIn(dir, ['worktree', 'list']).split('\n')).toHaveLength(1);
  }, 60_000);

  // Ревью PR #1: ошибка внутри прогона подменялась «отчёта нет» с пустым журналом.
  it('нет команды прогона — человек видит эту причину, а не «отчёта нет»', async () => {
    const { dir, appData } = project();
    rmSync(join(dir, '.agent', 'tests', 'automation.json'));
    const checks = new MutationChecks();
    checks.start({ root: dir, appData, file: 'src/math.mjs' });
    expect(await finished(checks, dir)).toMatchObject({
      status: 'error',
      errorCode: 'mutation-no-command',
    });
    expect(gitIn(dir, ['worktree', 'list']).split('\n')).toHaveLength(1);
  }, 60_000);

  // Ревью PR #1: отчёт по постоянному пути от прошлого прогона человека читался
  // как итог этой проверки — команда упала, а вердикт «не заметили».
  it('старый отчёт по пути automation.report не читается как итог проверки', async () => {
    const { dir, appData } = project();
    writeFileSync(
      join(dir, '.agent', 'tests', 'automation.json'),
      JSON.stringify({ command: 'node -e "process.exit(3)"', report: 'out/junit.xml' }),
    );
    mkdirSync(join(dir, 'out'));
    writeFileSync(
      join(dir, 'out', 'junit.xml'),
      '<?xml version="1.0"?><testsuite><testcase name="[math-001] add and big"/></testsuite>',
    );
    const checks = new MutationChecks();
    checks.start({ root: dir, appData, file: 'src/math.mjs' });
    expect(await finished(checks, dir)).toMatchObject({
      status: 'error',
      errorCode: 'mutation-no-report',
    });
  }, 60_000);

  // Ревью PR #1: помощник команды, унаследовавший её вывод, держал проверку
  // «идёт» до своего конца — уже после выхода самой команды.
  it('команда вышла — проверка кончается, даже если её помощник держит вывод', async () => {
    const { dir, appData } = project();
    const pidFile = join(root as string, 'helper.pid');
    // Помощник пишет свой pid наружу — тест гасит его сам: сироту проверка не убирает.
    const helper = [
      "const kid = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'inherit', detached: true });",
      "require('fs').writeFileSync(" + JSON.stringify(pidFile) + ', String(kid.pid));',
      'kid.unref(); process.exit(0);',
    ].join('\n');
    writeFileSync(join(dir, 'helper.cjs'), helper);
    writeFileSync(
      join(dir, '.agent', 'tests', 'automation.json'),
      JSON.stringify({ command: 'node helper.cjs' }),
    );
    const checks = new MutationChecks();
    const startedAt = Date.now();
    checks.start({ root: dir, appData, file: 'src/math.mjs' });
    expect(await finished(checks, dir)).toMatchObject({ status: 'error' });
    expect(Date.now() - startedAt).toBeLessThan(10_000);
    // Помощник ушёл раньше первого снимка дерева — его гасит тест.
    try {
      process.kill(Number(readFileSync(pidFile, 'utf8')));
    } catch {
      // Уже снят.
    }
    await new Promise((done) => setTimeout(done, 500));
  }, 60_000);

  // Ф9: помощник на stdio команды, переживший её, держал папку копии (Windows её
  // не удаляет) до следующего запуска панели и висел сам.
  it('помощник, переживший команду, снят в том же прогоне, копия убрана', async () => {
    const { dir, appData } = project();
    const pidFile = join(root as string, 'helper.pid');
    // Помощник сидит в каталоге копии (cwd) и держит вывод команды; команда
    // живёт 2 с, как настоящий прогон, и выходит, не дожидаясь его.
    const helper = [
      "const kid = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'inherit', detached: true });",
      "require('fs').writeFileSync(" + JSON.stringify(pidFile) + ', String(kid.pid));',
      'kid.unref(); setTimeout(() => process.exit(0), 2000);',
    ].join('\n');
    writeFileSync(join(dir, 'helper.cjs'), helper);
    writeFileSync(
      join(dir, '.agent', 'tests', 'automation.json'),
      JSON.stringify({ command: 'node helper.cjs' }),
    );
    const checks = new MutationChecks(undefined, { pollMs: 200 });
    checks.start({ root: dir, appData, file: 'src/math.mjs' });
    const check = await finished(checks, dir);
    const kid = Number(readFileSync(pidFile, 'utf8'));
    const alive = (): boolean => {
      try {
        process.kill(kid, 0);
        return true;
      } catch {
        return false;
      }
    };
    try {
      await vi.waitFor(() => expect(alive()).toBe(false), { timeout: 5_000, interval: 100 });
      expect(check?.cleanupError).toBeUndefined();
      const copies = join(appData, 'mutation-copies');
      const left = existsSync(copies)
        ? readdirSync(copies, { withFileTypes: true }).filter((entry) => entry.isDirectory())
        : [];
      expect(left).toEqual([]);
      expect(gitIn(dir, ['worktree', 'list']).split('\n')).toHaveLength(1);
    } finally {
      if (alive()) process.kill(kid);
    }
  }, 90_000);

  it('копию не убрать — удаление повторено, причина в отчёте', async () => {
    const { dir, appData } = project();
    let attempts = 0;
    const checks = new MutationChecks(undefined, {
      retryMs: 10,
      remove: () => {
        attempts += 1;
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      },
    });
    checks.start({ root: dir, appData, file: 'src/math.mjs' });
    const check = await finished(checks, dir);
    expect(check).toMatchObject({ status: 'done', caught: 1, cleanupError: 'EBUSY' });
    expect(attempts).toBe(3);
  }, 90_000);

  // Ф10: отчёт без строк о кейсах — «нет результата», а не «не защищён».
  it('отчёт не сказал ни про один кейс — счёт «нет результата», ни пойманных, ни пропущенных', async () => {
    const { dir, appData } = project();
    writeFileSync(
      join(dir, 'check.mjs'),
      "import { writeFileSync } from 'node:fs';\nwriteFileSync(process.env.AGENTDECK_JUNIT_REPORT, '<?xml version=\"1.0\"?><testsuite></testsuite>');\n",
    );
    const checks = new MutationChecks();
    checks.start({ root: dir, appData, file: 'src/math.mjs' });
    expect(await finished(checks, dir)).toMatchObject({
      status: 'done',
      caught: 0,
      missed: 0,
      noResult: 2,
    });
  }, 90_000);

  // Живая проверка 08.10: кейс, не засчитанный из-за стенда (`skipped`), выпадал из
  // всех трёх счётчиков — 7 + 0 + 0 при восьми кейсах.
  it('кейс, пропущенный раннером, считается «нет результата» — счёт сходится', async () => {
    const { dir, appData } = project();
    writeFileSync(
      join(dir, 'check.mjs'),
      CHECK.replace(
        "row('[math-002] smoke', 'passed')",
        '\'<testcase name="[math-002] smoke"><skipped/></testcase>\'',
      ),
    );
    gitIn(dir, ['commit', '-qam', 'smoke skipped']);
    const checks = new MutationChecks();
    checks.start({ root: dir, appData, file: 'src/math.mjs' });
    const check = await finished(checks, dir);
    expect(check?.cases.map((item) => item.status)).toEqual(['failed', 'skipped']);
    expect(check).toMatchObject({ caught: 1, missed: 0, noResult: 1 });
  }, 90_000);

  // Живая проверка 08.10 на самом репозитории панели: библиотека спрятана от git,
  // в копию-worktree не приезжала, и раннер, метящий тесты номерами кейсов по ней
  // (как `tools/qa/junit-run.mjs`), писал отчёт без номеров — все кейсы «нет результата».
  it('раннер метит тесты по библиотеке из своей папки — библиотека едет в копию', async () => {
    const { dir, appData } = project();
    writeFileSync(
      join(dir, 'check.mjs'),
      CHECK.replace(
        'const row = ',
        "import { readFileSync as read } from 'node:fs';\n" +
          'let ids = [];\n' +
          "try { ids = JSON.parse(read('.agent/tests/math.tests.json', 'utf8')).cases.map((c) => c.id); } catch {}\n" +
          'const row = ',
      )
        .replace(/\[(math-00\d)\] /g, "' + (ids.includes('$1') ? '[$1] ' : '') + '")
        // Имена тестов не совпадают с заголовками кейсов: связь — только номер.
        .replace('add and big', 'sums')
        .replace("'smoke'", "'boots'"),
    );
    gitIn(dir, ['commit', '-qam', 'runner reads the library']);
    const checks = new MutationChecks();
    checks.start({ root: dir, appData, file: 'src/math.mjs' });
    expect(await finished(checks, dir)).toMatchObject({ status: 'done', caught: 1, missed: 1 });
    // Библиотека человека не тронута: в копию — копией, а не ссылкой.
    expect(gitIn(dir, ['worktree', 'list']).split('\n')).toHaveLength(1);
  }, 90_000);

  it('кандидаты — файлы codePaths автокейсов, каталог не ломается целиком', () => {
    const { dir } = project();
    expect(mutationCandidates(dir)).toEqual([{ file: 'src/math.mjs', cases: 1 }]);
  });

  it('breakFile: код падает при загрузке, данные пустеют, нечего перевернуть — undefined', () => {
    expect(breakFile('x', 'a.py', 'break')?.text).toMatch(/^raise RuntimeError/);
    expect(breakFile('{"a":1}', 'a.json', 'break')).toEqual({
      text: '',
      description: 'file emptied',
      code: 'file-emptied',
    });
    expect(breakFile('const a = 1; // a === b', 'a.ts', 'subtle')).toBeUndefined();
    // Что сломано — ещё и кодом с параметрами: интерфейс пишет это на своём языке.
    expect(breakFile('if (a === b) go();', 'a.ts', 'subtle')).toMatchObject({
      text: 'if (a !== b) go();',
      code: 'line-flip',
      params: { line: 1, from: 'if (a === b) go();', to: 'if (a !== b) go();' },
    });
  });

  // Ревью 30.09: запись по ссылке ушла бы в настоящий файл вне копии. Ссылку на
  // файл под Windows без прав администратора не завести — там тест пропускается.
  it.skipIf(process.platform === 'win32')('файл-ссылка и файл зависимостей не ломаются', () => {
    const { dir, appData } = project();
    const outside = join(root as string, 'outside.mjs');
    writeFileSync(outside, MATH);
    symlinkSync(outside, join(dir, 'src', 'linked.mjs'));
    const checks = new MutationChecks();
    for (const file of ['src/linked.mjs', 'node_modules/x/index.js']) {
      expect(() => checks.start({ root: dir, appData, file })).toThrow(
        expect.objectContaining({ messageCode: 'mutation-file-invalid' }),
      );
    }
    expect(readFileSync(outside, 'utf8')).toBe(MATH);
  });

  it('новый, ещё не добавленный в git модуль едет в копию — проверка не падает на импорте', async () => {
    const { dir, appData } = project();
    writeFileSync(join(dir, 'src', 'extra.mjs'), 'export const extra = 1;\n');
    writeFileSync(
      join(dir, 'src', 'math.mjs'),
      `import { extra } from './extra.mjs';\n${MATH}export const one = extra;\n`,
    );
    const checks = new MutationChecks();
    checks.start({ root: dir, appData, file: 'src/math.mjs', mode: 'subtle' });
    const check = await finished(checks, dir);
    // Импорт нового модуля в копии цел: покраснел кейс поведения, дымовой — нет.
    expect(check).toMatchObject({ status: 'done', caught: 1, missed: 1 });
  }, 90_000);

  // Ф7: пакет рабочего пространства тесты видят через `node_modules/@demo/lib` —
  // ссылку на `packages/lib`. В копии она обязана вести в копию, иначе поломка
  // пакета до тестов не доходит и кейс выглядит «не защищён».
  it('монорепо: поломка пакета рабочего пространства ловится через его ссылку в node_modules', async () => {
    const { dir, appData } = project();
    mkdirSync(join(dir, 'packages', 'lib'), { recursive: true });
    writeFileSync(join(dir, 'packages', 'lib', 'index.mjs'), MATH);
    writeFileSync(
      join(dir, 'packages', 'lib', 'package.json'),
      JSON.stringify({ name: '@demo/lib', type: 'module', exports: './index.mjs' }),
    );
    mkdirSync(join(dir, 'node_modules', '@demo'), { recursive: true });
    symlinkSync(
      join(dir, 'packages', 'lib'),
      join(dir, 'node_modules', '@demo', 'lib'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    // Внешний пакет рядом — он по-прежнему берётся из оригинала.
    mkdirSync(join(dir, 'node_modules', 'ext'), { recursive: true });
    writeFileSync(join(dir, 'node_modules', 'ext', 'index.js'), 'module.exports = 1;\n');
    writeFileSync(join(dir, '.gitignore'), '.agent\nnode_modules\n');
    writeFileSync(
      join(dir, 'check.mjs'),
      CHECK.replace("'./src/math.mjs'", "'@demo/lib'").replace(
        "import { writeFileSync } from 'node:fs';",
        "import { writeFileSync } from 'node:fs';\nimport { createRequire } from 'node:module';\nconst ext = createRequire(import.meta.url)('ext');\nif (ext !== 1) throw new Error('ext');",
      ),
    );
    const suite = join(dir, '.agent', 'tests', 'math.tests.json');
    writeFileSync(
      suite,
      readFileSync(suite, 'utf8').replace(
        '"codePaths":["src/math.mjs"]',
        '"codePaths":["packages/lib/index.mjs"]',
      ),
    );
    gitIn(dir, ['add', '.']);
    gitIn(dir, ['commit', '-q', '-m', 'monorepo']);

    const checks = new MutationChecks();
    checks.start({ root: dir, appData, file: 'packages/lib/index.mjs' });
    const check = await finished(checks, dir);
    expect(check).toMatchObject({ status: 'done', caught: 1, missed: 0 });
    // Пакет и его ссылка в оригинале целы, копия убрана.
    expect(readFileSync(join(dir, 'packages', 'lib', 'index.mjs'), 'utf8')).toBe(MATH);
    expect(readFileSync(join(dir, 'node_modules', '@demo', 'lib', 'index.mjs'), 'utf8')).toBe(MATH);
    expect(readFileSync(join(dir, 'node_modules', 'ext', 'index.js'), 'utf8')).toContain('1');
    expect(gitIn(dir, ['worktree', 'list']).split('\n')).toHaveLength(1);
  }, 90_000);

  it('уборка при старте снимает копии прошлого процесса вместе с записью worktree', async () => {
    const { dir, appData } = project();
    const copy = join(appData, 'mutation-copies', 'stale');
    mkdirSync(join(appData, 'mutation-copies'), { recursive: true });
    gitIn(dir, ['worktree', 'add', '--detach', copy, 'HEAD']);
    mkdirSync(join(dir, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(dir, 'node_modules', 'pkg', 'index.js'), 'keep');
    // Тот же вид ссылки, что заводит сама проверка: junction под Windows.
    symlinkSync(
      join(dir, 'node_modules'),
      join(copy, 'node_modules'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    expect(await sweepMutationCopies(appData)).toBe(1);
    expect(existsSync(copy)).toBe(false);
    expect(gitIn(dir, ['worktree', 'list']).split('\n')).toHaveLength(1);
    // Ссылка снята, оригинал её цели цел.
    expect(readFileSync(join(dir, 'node_modules', 'pkg', 'index.js'), 'utf8')).toBe('keep');
  });

  /** Вид тома с разделом, включённым на каталог `volume` (S6); ответ ядра — внешняя граница. */
  const volumeView = (volume: string, enabled = true) =>
    createWorkVolumeView({
      readSection: async () => ({ enabled, root: volume, minFreeBytes: 1 }),
    });

  it('рабочий том включён: копия проверки — под <том>/agentdeck/mutate/<панель>, TEMP команды — каталог прогона на томе, оба убраны', async () => {
    const { dir, appData } = project();
    const volume = join(root as string, 'volume');
    mkdirSync(volume);
    const seen = join(root as string, 'seen.json');
    writeFileSync(
      join(dir, 'check.mjs'),
      `import { writeFileSync as seenWrite } from 'node:fs';\nseenWrite(${JSON.stringify(seen)}, JSON.stringify({ temp: process.env.TEMP, tmpdir: process.env.TMPDIR, cwd: process.cwd() }));\n${CHECK}`,
    );
    gitIn(dir, ['commit', '-q', '-am', 'observe']);
    const checks = new MutationChecks(undefined, { volume: () => volumeView(volume) });
    checks.start({ root: dir, appData, file: 'src/math.mjs' });
    expect(await finished(checks, dir)).toMatchObject({ status: 'done', caught: 1 });

    const got = JSON.parse(readFileSync(seen, 'utf8')) as Record<string, string>;
    const copies = join(volume, 'agentdeck', 'mutate', panelScopeOf(appData));
    expect(
      normalize(got.cwd as string)
        .toLowerCase()
        .startsWith(copies.toLowerCase()),
    ).toBe(true);
    const runTemp = join(volume, 'agentdeck', 'tmp', 'panel', panelScopeOf(appData));
    expect(dirname(got.temp as string)).toBe(runTemp);
    expect(got.tmpdir).toBe(got.temp);
    expect(existsSync(got.temp as string)).toBe(false);
    expect(readdirSync(copies)).toEqual([]);
    expect(existsSync(join(appData, 'mutation-copies'))).toBe(false);
    expect(gitIn(dir, ['worktree', 'list']).split('\n')).toHaveLength(1);
  }, 90_000);

  it('том выключен: копия — в каталоге данных панели, TEMP команды — свой временный каталог сервера', async () => {
    const { dir, appData } = project();
    const volume = join(root as string, 'volume');
    mkdirSync(volume);
    const seen = join(root as string, 'seen.json');
    writeFileSync(
      join(dir, 'check.mjs'),
      `import { writeFileSync as seenWrite } from 'node:fs';\nseenWrite(${JSON.stringify(seen)}, JSON.stringify({ temp: process.env.TEMP, cwd: process.cwd() }));\n${CHECK}`,
    );
    gitIn(dir, ['commit', '-q', '-am', 'observe']);
    const checks = new MutationChecks(undefined, { volume: () => volumeView(volume, false) });
    checks.start({ root: dir, appData, file: 'src/math.mjs' });
    expect(await finished(checks, dir)).toMatchObject({ status: 'done', caught: 1 });
    const got = JSON.parse(readFileSync(seen, 'utf8')) as Record<string, string>;
    expect(normalize(got.cwd as string).toLowerCase()).toContain(
      join(appData, 'mutation-copies').toLowerCase(),
    );
    expect(got.temp).toBe(process.env.TEMP);
    expect(existsSync(join(volume, 'agentdeck'))).toBe(false);
  }, 90_000);

  it('уборка при старте снимает копии своей панели на томе — и после выключения тома; чужую панель не трогает', async () => {
    const { dir, appData } = project();
    const volume = join(root as string, 'volume');
    const mine = join(volume, 'agentdeck', 'mutate', panelScopeOf(appData), 'stale');
    const foreign = join(
      volume,
      'agentdeck',
      'mutate',
      panelScopeOf(join(root as string, 'other')),
      'live',
    );
    mkdirSync(dirname(mine), { recursive: true });
    mkdirSync(dirname(foreign), { recursive: true });
    gitIn(dir, ['worktree', 'add', '--detach', mine, 'HEAD']);
    gitIn(dir, ['worktree', 'add', '--detach', foreign, 'HEAD']);

    expect(await sweepMutationCopies(appData, volumeView(volume, false))).toBe(1);
    expect(existsSync(mine)).toBe(false);
    expect(existsSync(foreign)).toBe(true);
    expect(gitIn(dir, ['worktree', 'list']).split('\n')).toHaveLength(2);
  });
});

// Стоп проверки: мягкий сигнал дереву, через 5 с — SIGKILL корню, пропустившему
// его (POSIX `trap '' TERM`). Добивание общее (`stopChildTree` → `stopTreeWithGrace`),
// здесь — что вызов из стопа ведёт себя как прежняя своя копия.
describe('стоп проверки поломкой: добивание глухой команды', () => {
  afterEach(() => vi.useRealTimers());

  /** Команда в полёте: номера нет (дерево не трогаем), сигналы записываются. */
  function running(): {
    checks: MutationChecks;
    root: string;
    child: { exitCode: number | null; signalCode: null; signals: string[] };
  } {
    const signals: string[] = [];
    const child = {
      exitCode: null as number | null,
      signalCode: null,
      signals,
      kill: (signal?: string) => signals.push(signal ?? 'SIGTERM') > 0,
    };
    const checks = new MutationChecks();
    const root = normalize(join(tmpdir(), 'mutation-stop'));
    (checks as unknown as { checks: Map<string, unknown> }).checks.set(root, {
      view: { status: 'running' },
      child,
    });
    return { checks, root, child };
  }

  it('корень пропустил мягкий сигнал — через 5 с SIGKILL, не раньше', () => {
    vi.useFakeTimers();
    const { checks, root, child } = running();
    expect(checks.stop(root)).toMatchObject({ status: 'stopped' });
    expect(child.signals).toEqual(['SIGTERM']);
    vi.advanceTimersByTime(4_999);
    expect(child.signals).toEqual(['SIGTERM']);
    vi.advanceTimersByTime(1);
    expect(child.signals).toEqual(['SIGTERM', 'SIGKILL']);
  });

  it('вышла за отсрочку — SIGKILL не шлётся: номер мог достаться чужому', () => {
    vi.useFakeTimers();
    const { checks, root, child } = running();
    checks.stop(root);
    child.exitCode = 0;
    vi.advanceTimersByTime(5_000);
    expect(child.signals).toEqual(['SIGTERM']);
  });

  it('таймер добивания не держит выход панели', () => {
    const spy = vi.spyOn(globalThis, 'setTimeout');
    const { checks, root } = running();
    checks.stop(root);
    const timer = spy.mock.results.at(-1)?.value as NodeJS.Timeout;
    spy.mockRestore();
    clearTimeout(timer);
    expect(timer.hasRef()).toBe(false);
  });
});
