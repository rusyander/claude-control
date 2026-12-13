/**
 * Отчёт ворот для блока тестов: прогон ВСЕГО набора пакета (`pnpm test`) пишет JUnit в
 * `.agent/tests/gate-junit/<пакет>.xml` и рядом `<пакет>.tree` — отпечаток дерева на старте.
 * `tests-cli run --stale` засчитывает такой отчёт без второго прогона тех же тестов, пока дерево
 * не менялось (`gate-junit.ts`): один прогон — и ворота, и запись в истории блока.
 *
 * Отпечаток ложится ПОСЛЕ отчёта и только когда прогон дошёл до конца: прерванный прогон
 * оставляет отчёт без отпечатка, и его не засчитают. Старый отпечаток снимается на старте —
 * иначе обрезанный новым прогоном отчёт встал бы в пару с отпечатком прошлого.
 *
 * Пишется только там, где блок тестов включён (`.agent/tests` есть — в CI его нет);
 * `AGENTDECK_GATE_JUNIT=0` выключает. `JUnitReporter` приходит из конфига пакета: у корня
 * репозитория своего vitest нет, `tools/` его не разрешит (тот же приём, что parseCLI в
 * vitest-whole-suite.mjs).
 *
 * Починка `rmSync` — первым импортом: модуль грузит процесс vitest, до которого починка сервера и
 * ядра не доходит. Без неё на Node 23.0–24.13 под Windows в клоне по пути с кириллицей старый
 * отпечаток молча не снимается и встаёт в пару с обрезанным отчётом нового прогона.
 */
import '../packages/fs-repair/src/install.mjs';
import { spawnSync } from 'node:child_process';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('..', import.meta.url));

/** Папка отчётов ворот — та, что читает `gateReports` (`gate-junit.ts`). */
export function gateJunitDir(repo = REPO) {
  return join(repo, '.agent', 'tests', 'gate-junit');
}

/** Имя отчёта пакета: путь от корня репозитория через «-» (`apps/server` → `apps-server`). */
export function reportName(pkgRoot, repo = REPO) {
  return relative(repo, pkgRoot).replace(/\\/g, '/').split('/').filter(Boolean).join('-') || 'root';
}

/**
 * Отпечаток дерева — тот же, что у `tests-cli tree` и у сверки при `run --stale` (`check-memo`).
 * Не снялся (не git, вложенный репозиторий, много неотслеживаемых) — `undefined`: отчёт тогда
 * остаётся без пары и не засчитывается.
 */
export function treeFingerprint(project = REPO) {
  const cli = join(REPO, 'tools', 'tests-cli.mjs');
  const run = spawnSync(process.execPath, [cli, 'tree', '--project', project], {
    encoding: 'utf8',
    windowsHide: true,
  });
  const tree = run.status === 0 ? run.stdout.trim() : '';
  return /^[0-9a-f]{64}$/.test(tree) ? tree : undefined;
}

/** Класс репортёра поверх JUnitReporter того vitest, что гонит пакет. */
export function gateJunitReporterClass(JUnitReporter) {
  return class GateJunitReporter extends JUnitReporter {
    constructor({ name, repo = REPO, fingerprint = treeFingerprint }) {
      const dir = gateJunitDir(repo);
      super({
        outputFile: join(dir, `${name}.xml`),
        // Вывод консоли в отчёт не идёт: набор сервера пишет мегабайты, а блоку нужен вердикт.
        includeConsoleOutput: false,
        // classname — путь от корня репозитория, а не от пакета: у кейса-набора пакета ключ
        // `src` общий для всех пакетов, и импорт без группы такой путь не отдаёт никому;
        // `packages/keys/src/…` находит свой набор по каталогу.
        classnameTemplate: ({ filepath }) => relative(repo, filepath).replace(/\\/g, '/'),
      });
      this.treeFile = join(dir, `${name}.tree`);
      this.repo = repo;
      this.fingerprint = fingerprint;
      this.tree = undefined;
    }

    async onInit(ctx) {
      rmSync(this.treeFile, { force: true });
      this.tree = this.fingerprint(this.repo);
      await super.onInit(ctx);
    }

    async onTestRunEnd(testModules, unhandledErrors, reason) {
      await super.onTestRunEnd(testModules, unhandledErrors, reason);
      if (this.tree && reason !== 'interrupted') writeFileSync(this.treeFile, `${this.tree}\n`);
    }
  };
}

/**
 * Репортёры ворот для `test.reporters` конфига: пусто, если прогон — часть набора. `configUrl` —
 * `import.meta.url` самого vitest.config.ts: по нему назван отчёт пакета.
 */
export function gateJunitReporters(
  configUrl,
  { wholeSuite, JUnitReporter, repo = REPO, env = process.env, fingerprint = treeFingerprint },
) {
  if (!wholeSuite || env.AGENTDECK_GATE_JUNIT === '0') return [];
  if (!existsSync(join(repo, '.agent', 'tests'))) return [];
  const Reporter = gateJunitReporterClass(JUnitReporter);
  const name = reportName(fileURLToPath(new URL('.', configUrl)), repo);
  return [new Reporter({ name, repo, fingerprint })];
}
