/**
 * Набор `apps/core` на Linux с машины Windows (09 §OS coverage, P60): одноразовый контейнер
 * из сохранённого образа `agentdeck-core-linux:22-pnpm<пин>-fx<пин эталона>-l<отпечаток его
 * lockfile>-r<ревизия слоя>`: ядро `agentdeck-core-linux:22-pnpm<пин>` (node:22 bookworm + git +
 * procps + pnpm из `packageManager`) плюс слой доступа (`accessLayers`: pnpm и хранилище пакетов
 * эталона для `node`); на машине без `agentdeck-core-linux:22` он помечен и этим именем.
 *
 *   node tools/core-linux.mjs [vitest args…]   # без аргументов — весь набор apps/core
 *   node tools/core-linux.mjs src/platform/tree-stop.test.ts --reporter=verbose
 *   node tools/core-linux.mjs --rebuild         # пересобрать образ (иначе берётся сохранённый)
 *   node tools/core-linux.mjs --prune           # только снять свои теги, не нужные ни одной копии
 *   node tools/core-linux.mjs --mutants plan.json  # мутанты POSIX-свойств по копии в контейнере
 *   node tools/core-linux.mjs --coverage-out <file>  # весь набор + карта покрытия Linux наружу
 *   node tools/core-linux.mjs --engine src/conductor/services.test.ts  # + движок хоста (09:48)
 *   node tools/core-linux.mjs --clis src/adapters/gemini  # + Gemini CLI, Kimi CLI, Cursor Agent (этап 10)
 *   node tools/core-linux.mjs --clis src/stub-tasks  # + Claude Code, Qwen Code, Go, python3 (этап 13)
 *   node tools/core-linux.mjs --tmpfs src/bootstrap   # /tmp (os.tmpdir) на tmpfs, а не на overlay
 *
 * `--engine` (фаза 3, сервисы в контейнерах): образ `<основной>-engine` — тот же
 * плюс docker CLI — и сокет движка хоста внутрь (`/var/run/docker.sock`, группа 0 для
 * пользователя `node`). Контейнеры, которые поднимут тесты, — соседи на хосте, не вложенные; их
 * метки (`claude.ephemeral=1`) и снятие — дело тестов. Без флага сокета нет: набор других зон не
 * видит движка и не начинает поднимать контейнеры сам.
 *
 * Рабочая копия КОПИРУЕТСЯ внутрь архивом (манифесты воркспейса + `apps/core` +
 * `packages/*` + замыкание импортов прокладки панели для P23, без node_modules), зависимости
 * ставятся внутри — Linux-сборки
 * нативных пакетов не смешиваются с Windows-деревом. Контейнер `--rm --init` (init собирает
 * зомби: тесты остановки дерева их порождают), метка `claude.ephemeral=1`, без именованных
 * томов; тесты идут от пользователя `node`, не root (права и exec-бит проверяются как у
 * человека). После основного прогона — второй проход `*.alone.test.ts` поодиночке с тем же
 * фильтром (`AGENTDECK_CORE_ALONE=1`, vitest.config.ts). В конце — чтение назад: контейнера с этим
 * именем больше нет.
 * macOS отсюда не запустить: там только разбор записанного вывода, отчёт — «not run on macOS».
 *
 * `--tmpfs` (скорость собственных прогонов): `/tmp` контейнера — tmpfs 4 ГиБ (exec: тесты запускают
 * скрипты из временных каталогов) вместо слоя overlay; тот же набор дважды — с флагом и без — даёт
 * обе цифры временных каталогов в памяти и на диске. Первой строкой печатается тип ФС `/tmp`.
 */
// Первым: починка fs.rmSync (Node 23.0–24.13, Windows) до загрузки остального кода — пути
// %APPDATA%, temp и проекта с нелатинскими буквами иначе молча остаются на диске.
import '../packages/fs-repair/src/install.mjs';
import { spawn, spawnSync } from 'node:child_process';
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BASE_ALIAS,
  CLI_PINS,
  CONTAINER_PREFIX,
  coreLinuxImages,
  fixturePnpmVersion,
  GO_PIN,
  IMAGE_REPO,
  namesOfCopy,
  orphanContainers,
  pnpmVersion,
  staleImageTags,
  SYNTHETIC_DIR,
  worktreePaths,
} from './core-linux-images.mjs';
import { describeMutation, foreignMutation } from './mutation-guard.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
// Имена образов (ядро, ядро с CLI и рабочие образы со слоем доступа) — `core-linux-images.mjs`.
const {
  core: CORE_IMAGE,
  clisCore: CLIS_CORE_IMAGE,
  image: IMAGE,
  engine: ENGINE_IMAGE,
  clis: CLIS_IMAGE,
} = coreLinuxImages(ROOT);
const NAME = `${CONTAINER_PREFIX}${process.pid}-${Date.now()}`;
// Хранилище pnpm корня между прогонами — именованный том-кэш: образ несёт pnpm и пакеты эталона,
// но не пакеты агентдека, и каждый контейнер качал их заново (около 350 пакетов; на медленной
// сети 19.11 — дольше 10 минут предела кейса блока «Тесты»). Хранилище адресовано содержимым:
// установка по lockfile даёт то же дерево, том лишь избавляет от загрузки.
const STORE_VOLUME = 'agentdeck-core-linux-pnpm-store';
const STORE_DIR = '/pnpm-store';

const args = process.argv.slice(2);
const rebuild = args.includes('--rebuild');
const withEngine = args.includes('--engine');
// `--clis` — образ с CLI, которых нет на машине разработки (этап 10): Gemini CLI (npm),
// Kimi Code (установщик вендора; прежний `kimi-cli` из PyPI вендор закрыл), Cursor Agent
// (установщик вендора, версию не прибить). Версии прибиты в имени образа: сменилась — новый
// образ строится сам, запись потока живого CLI годится, только пока известно, чем она снята.
const withClis = args.includes('--clis');
const withTmpfs = args.includes('--tmpfs');
// `--prune` — только уборка своих тегов, которые не вычисляет ни одна живая копия (`pruneStaleTags`);
// без флага она идёт сама после сборки нового образа.
const pruneOnly = args.includes('--prune');
// Прибитые версии CLI и Go (`CLI_PINS`, `GO_PIN`) и зачем они — `core-linux-images.mjs`.
// Прибитые версии уходят в контейнер (`AGENTDECK_CORE_CLI_PINS`): живой тест там сверяет
// `--version` CLI с прибитой и при расхождении или отсутствии CLI падает, а не пропускается
// молча (`stub-tasks/__fixtures__/e2e/stand.ts` hasCli). Cursor Agent версию не прибить — его нет.
// `AGENTDECK_CORE_CLI_PINS` хоста перекрывает список и уходит внутрь и без `--clis` — так
// доказывается красное сверки: чужая версия в `--clis` или CLI, которого нет в простом образе.
const CLI_PIN_ENV =
  process.env.AGENTDECK_CORE_CLI_PINS ??
  (withClis
    ? Object.entries(CLI_PINS)
        .map(([cli, version]) => `${cli}=${version}`)
        .join(',')
    : '');
// `--mutants <plan.json>` — прогон плана мутантов в контейнере (core-linux-mutants.mjs).
const mutantsAt = args.indexOf('--mutants');
const mutantPlan =
  mutantsAt >= 0 ? Buffer.from(readFileSync(args[mutantsAt + 1], 'utf8')).toString('base64') : '';
// `--coverage-out <file>` — карта покрытия Linux (coverage-final.json) наружу для слитого
// порога (core-coverage-merge.mjs). Контейнер `--rm`, рабочее дерево не монтируется (см.
// copyList; том — только кэш хранилища pnpm) — карта выходит через stdout контейнера: весь
// прочий вывод внутри уходит в stderr.
const coverageAt = args.indexOf('--coverage-out');
const coverageOut = coverageAt >= 0 ? resolve(args[coverageAt + 1]) : '';
const valued = new Set(
  [mutantsAt, coverageAt].filter((at) => at >= 0).flatMap((at) => [at, at + 1]),
);
const vitestArgs = args.filter(
  (arg, index) =>
    arg !== '--rebuild' &&
    arg !== '--engine' &&
    arg !== '--clis' &&
    arg !== '--tmpfs' &&
    !valued.has(index),
);

function docker(argv, options = {}) {
  return spawnSync('docker', argv, { encoding: 'utf8', windowsHide: true, ...options });
}

/**
 * Строит образ `tag` по рецепту `lines` (контекст сборки — `context`, без него контекста нет), если
 * его нет или задан `--rebuild`; сборка упала — выход 2.
 */
let builtAny = false;
function buildImage(tag, lines, what, context) {
  const present = docker(['image', 'inspect', tag, '--format', '{{.Id}}']).status === 0;
  if (present && !rebuild) return;
  builtAny = true;
  console.log(`[core-linux] building ${tag} (kept for next runs)`);
  const built = docker(['build', '-t', tag, ...(context ? ['-f', '-', context] : ['-'])], {
    input: [...lines, ''].join('\n'),
    stdio: ['pipe', 'inherit', 'inherit'],
  });
  if (built.status !== 0) {
    console.error(`[core-linux] ${what} build failed`);
    process.exit(2);
  }
}

/**
 * Слой доступа (ревизия `IMAGE_RECIPE`) поверх ядра и поверх ядра с CLI. Ядро запекает pnpm в кэш
 * corepack root, а тесты идут от `node` (`--user node`): кэш root им не виден, и каждый контейнер
 * качал pnpm и его нативный бинарник заново. Кэш переносится в общий `COREPACK_HOME` — без сети;
 * туда же ставится pnpm синтетического репозитория эталона: corepack берёт версию из его
 * `packageManager`, и без неё в образе `pnpm install --offline` там идёт в сеть. И хранилище pnpm
 * пользователя `node` с пакетами lockfile синтетики (`fixtureLockDigest`): это пакеты синтетики, а не
 * агентдека, и установка воркспейса в контейнере их не приносит. Слоем сверху, а не правкой ядра:
 * слои CLI и Go стоят на ядре, и правка слоя их не пересобирает. Контекст сборки слоя — каталог
 * шаблонов синтетики (`context`).
 */
function accessLayers() {
  const fixture = fixturePnpmVersion(ROOT);
  const synthetic = join(ROOT, SYNTHETIC_DIR);
  const has = (name) => existsSync(join(synthetic, name));
  // Пин pnpm синтетики берётся из её package.json — `pnpm fetch` наполняет хранилище той версии,
  // которой синтетику потом ставят.
  const store = has('package.json.tmpl') && has('pnpm-lock.yaml.tmpl');
  const into = '/home/node/synthetic-store';
  const warm = '/home/node/pin-warm';
  const lines = [
    'ENV COREPACK_HOME=/opt/corepack',
    [
      'RUN mv /root/.cache/node/corepack /opt/corepack',
      // Повторная установка пина репозитория возвращает его версией по умолчанию.
      ...(fixture
        ? [`corepack install -g pnpm@${fixture}`, `corepack install -g pnpm@${pnpmVersion(ROOT)}`]
        : []),
      'pnpm --version',
      'chmod -R a+rX /opt/corepack',
    ].join(' && '),
    // pnpm 12 разрешает свой пин из `packageManager` как зависимость настройки: воркспейс без
    // lockfile (тесты F6 base-tree.pnpm) ставится `--offline` только при метаданных pnpm в кэше
    // `node`, иначе ERR_PNPM_BAD_CONFIG_DEP. Одна установка пустого воркспейса с пином их кладёт.
    'USER node',
    `RUN ${[
      `mkdir -p ${warm}`,
      `cd ${warm}`,
      `printf '{"name":"pin-warm","private":true,"packageManager":"pnpm@${pnpmVersion(ROOT)}"}' > package.json`,
      'pnpm install',
      'cd /',
      `rm -rf ${warm}`,
    ].join(' && ')}`,
    'USER root',
    ...(store
      ? [
          `COPY --chown=node:node package.json.tmpl ${into}/package.json`,
          `COPY --chown=node:node pnpm-lock.yaml.tmpl ${into}/pnpm-lock.yaml`,
          ...(has('pnpm-workspace.yaml.tmpl')
            ? [`COPY --chown=node:node pnpm-workspace.yaml.tmpl ${into}/pnpm-workspace.yaml`]
            : []),
          'USER node',
          `RUN cd ${into} && pnpm fetch && cd / && rm -rf ${into}`,
          'USER root',
        ]
      : []),
  ];
  return { lines, context: store ? synthetic : undefined };
}

/** Ядро (node:22 bookworm + git + procps + pnpm пина) и основной образ — ядро со слоем доступа. */
function ensureImage() {
  buildImage(
    CORE_IMAGE,
    [
      'FROM node:22-bookworm-slim',
      'RUN apt-get update && apt-get install -y --no-install-recommends git procps ca-certificates && rm -rf /var/lib/apt/lists/*',
      'ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0',
      // pnpm 12 под corepack докачивает свой нативный бинарник при первом запуске: `--version` при
      // сборке запекает его в образ, и контейнеры `--rm` не качают его заново.
      `RUN corepack enable && corepack install -g pnpm@${pnpmVersion(ROOT)} && pnpm --version`,
      'LABEL agentdeck.purpose="core-linux-tests"',
    ],
    'core image',
  );
  const access = accessLayers();
  buildImage(IMAGE, [`FROM ${CORE_IMAGE}`, ...access.lines], 'image', access.context);
  // `BASE_ALIAS` — прежнее имя: docker-тесты ядра берут его как локальный образ node без сети, и на
  // свежей машине без него они бы пропускались. Ставится только туда, где его нет: занятое имя —
  // образ, который ещё берут копии с другим пином pnpm, и подмена молча сменила бы им pnpm.
  if (docker(['image', 'inspect', BASE_ALIAS, '--format', '{{.Id}}']).status !== 0) {
    docker(['tag', IMAGE, BASE_ALIAS]);
  }
}

/**
 * Снимает свои теги, которые не вычисляет ни одна живая копия репозитория (`git worktree list`),
 * — правило в `staleImageTags`. `docker rmi` без `--force`: тег под контейнером остаётся, а слои,
 * общие с живыми образами, — на месте.
 */
function pruneStaleTags() {
  const listed = spawnSync('git', ['worktree', 'list', '--porcelain'], {
    cwd: ROOT,
    encoding: 'utf8',
    windowsHide: true,
  });
  const images = docker(['image', 'ls', IMAGE_REPO, '--format', '{{.Repository}}:{{.Tag}}']);
  if (listed.status !== 0 || images.status !== 0) {
    console.log('[core-linux] stale tags kept: git worktree list or docker image ls failed');
    return;
  }
  const copies = worktreePaths(listed.stdout)
    .filter((path) => existsSync(path))
    .map((path) => ({ path, names: namesOfCopy(path) }));
  const present = images.stdout.split(/\r?\n/).filter(Boolean);
  const { refused, remove } = staleImageTags(present, copies);
  if (refused) {
    console.log(
      `[core-linux] stale tags kept: copy ${refused} does not name its images (older code)`,
    );
    return;
  }
  if (remove.length === 0) console.log('[core-linux] no stale tags');
  for (const tag of remove) {
    const removed = docker(['rmi', tag]);
    const why = (removed.stderr ?? '').trim().split(/\r?\n/)[0];
    console.log(
      removed.status === 0
        ? `[core-linux] removed stale tag ${tag}`
        : `[core-linux] kept ${tag}: ${why}`,
    );
  }
}

/** Образ с docker CLI поверх основного: CLI берётся из официального `docker:29-cli`, не из apt. */
function ensureEngineImage() {
  buildImage(
    ENGINE_IMAGE,
    [
      `FROM ${IMAGE}`,
      'COPY --from=docker:29-cli /usr/local/bin/docker /usr/local/bin/docker',
      'LABEL agentdeck.purpose="core-linux-tests-engine"',
    ],
    'engine image',
  );
}

/**
 * Ядро с чужими CLI (установки — от `node`, как у человека) и рабочий образ `--clis` — оно же со
 * слоем доступа.
 */
function ensureClisImage() {
  buildImage(
    CLIS_CORE_IMAGE,
    [
      `FROM ${CORE_IMAGE}`,
      'RUN apt-get update && apt-get install -y --no-install-recommends curl && rm -rf /var/lib/apt/lists/*',
      `RUN npm i -g @google/gemini-cli@${CLI_PINS.gemini} && npm cache clean --force`,
      'USER node',
      'ENV PATH=/home/node/.local/bin:/home/node/.kimi-code/bin:$PATH',
      `RUN curl -fsSL https://code.kimi.com/kimi-code/install.sh | KIMI_VERSION=${CLI_PINS.kimi} bash`,
      'RUN curl -fsS https://cursor.com/install | bash',
      'USER root',
      // Слои выше — те же, что у прежнего образа (кэш сборки их берёт); новые CLI — следом.
      `RUN npm i -g @anthropic-ai/claude-code@${CLI_PINS.claude} @qwen-code/qwen-code@${CLI_PINS.qwen} && npm cache clean --force`,
      `COPY --from=golang:${GO_PIN}-bookworm /usr/local/go /usr/local/go`,
      'RUN apt-get update && apt-get install -y --no-install-recommends python3 python-is-python3 && rm -rf /var/lib/apt/lists/*',
      'ENV PATH=$PATH:/usr/local/go/bin',
      'LABEL agentdeck.purpose="core-linux-tests-clis"',
    ],
    'clis core image',
  );
  const access = accessLayers();
  buildImage(
    CLIS_IMAGE,
    [`FROM ${CLIS_CORE_IMAGE}`, ...access.lines],
    'clis image',
    access.context,
  );
}

function quote(arg) {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/**
 * Что копируется внутрь: манифесты всех пакетов воркспейса (lockfile их перечисляет) +
 * исходники ядра и общих пакетов; node_modules, coverage и .git — нет. Копия идёт архивом
 * через stdin, не монтированием: Docker Desktop на Windows отказывает в bind-монтировании
 * диска (`mkdir /run/desktop/mnt/host/c: file exists`, замер 28.10), а чтение архива от
 * этого не зависит.
 */
/**
 * Тесты ядра, которые поднимают кусок панели отдельным процессом (P23: прокладка
 * `apps/server/src/routes/core-proxy`), — их входы. Внутрь идёт только замыкание
 * относительных импортов от входа, а не весь `apps/server/src` (~40 МБ): pid пира читается
 * по-разному на каждой ОС, и Linux должен судить настоящий код прокладки. `dev-watch.mjs` и
 * `dev-boot-probe.mjs` копирует в одноразовый корень тест P131 (запись звена панели при
 * перезапуске): без них в копии он падал на ENOENT, а не на поведении.
 */
const PANEL_ENTRIES = [
  'apps/server/src/routes/core-proxy/__fixtures__/proxy-host.ts',
  'apps/server/src/lib/dev-watch.mjs',
  'apps/server/src/lib/dev-boot-probe.mjs',
  // Мост панели вопроса ядра (`bootstrap/ask.integration.test.ts`): MCP SDK он берёт из
  // зависимостей `apps/server` — они в контейнере ставятся (`--filter @agentdeck/server...`).
  'tools/mcp/panel.mjs',
  // `tests-cli delivery` процессом (`publish-wiring/delivery.cli.integration.test.ts`).
  'tools/tests-cli.mjs',
];

/**
 * Данные панели, которые тесты ядра читают как данные, а не импорт: записанная строка CLI
 * (окно лимита Claude, `adapters/claude/window.test.ts`) и шаблоны чата llama-server
 * (пометка отложенных инструментов, `hop-host/.../deferred-tools.test.ts`).
 */
const PANEL_DATA = [
  'apps/server/src/domains/chat/__fixtures__/stream-json-2.1.177.jsonl',
  'apps/server/src/domains/local-models/data/templates',
  // Настоящие файлы хуков набора панели — kit-hooks.test.ts (этап 11) собирает из них плагин.
  'apps/server/assets/kit/agentdeck-kit/.claude-plugin/plugin.json',
  'apps/server/assets/kit/agentdeck-kit/hooks/hooks.json',
  // Список переменных git песочницы панели сверяется с ядром (vitest.temp-sandbox.test.ts): без
  // файла в копии сверка падала на ENOENT, а не на расхождении списков (22.11).
  'apps/server/vitest.temp-sandbox.ts',
];

const RELATIVE_IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"](\.{1,2}\/[^'"]+)['"]/g;

/** Файлы (от корня, через `/`), до которых доходят относительные импорты входов. */
function importClosure(root, entries) {
  const seen = new Set();
  const queue = [...entries];
  while (queue.length) {
    const rel = queue.pop();
    if (seen.has(rel)) continue;
    const abs = join(root, rel);
    if (!existsSync(abs)) throw new Error(`[core-linux] import closure: ${rel} not found`);
    seen.add(rel);
    // Строки комментариев пропускаются: пример `import './x'` в комментарии — не импорт.
    const code = readFileSync(abs, 'utf8')
      .split('\n')
      .filter((line) => !/^\s*(?:\/\/|\/\*|\*)/.test(line))
      .join('\n');
    for (const [, spec] of code.matchAll(RELATIVE_IMPORT)) {
      queue.push(posix.normalize(posix.join(posix.dirname(rel), spec)));
    }
  }
  return [...seen].sort();
}

function copyList() {
  const list = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'tsconfig.base.json'];
  for (const app of readdirSync(join(ROOT, 'apps'))) {
    if (existsSync(join(ROOT, 'apps', app, 'package.json'))) list.push(`apps/${app}/package.json`);
  }
  list.push('packages', 'apps/core');
  list.push(...importClosure(ROOT, PANEL_ENTRIES));
  // Конфигурация ядра импортирует общие помощники из `tools/` (разбор «весь ли набор», отчёт
  // ворот): без них vitest в копии не загружает конфигурацию. Замыкание, а не список: новый
  // импорт конфигурации доезжает сам. Сами `apps/core` и `packages` уже скопированы целиком.
  const own = (rel) => rel.startsWith('apps/core/') || rel.startsWith('packages/');
  list.push(...importClosure(ROOT, ['apps/core/vitest.config.ts']).filter((rel) => !own(rel)));
  for (const rel of PANEL_DATA) {
    if (!existsSync(join(ROOT, rel))) throw new Error(`[core-linux] panel data: ${rel} not found`);
    list.push(rel);
  }
  // Правила линта ядра проверяются тестом ядра (`*.lint.test.ts`) — без них он падает на импорте.
  if (existsSync(join(ROOT, 'tools', 'eslint-rules'))) list.push('tools/eslint-rules');
  // globalSetup ядра (vitest.config.ts); в копии без .git он видит «мутации нет».
  list.push('tools/mutation-guard.mjs');
  // globalSetup ядра: проверка хранилища pnpm синтетики эталона (в образе оно запечено).
  list.push('tools/fixture-store.mjs');
  if (mutantPlan) list.push('tools/core-linux-mutants.mjs');
  return list;
}

function tarFile() {
  return process.platform === 'win32'
    ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
    : 'tar';
}

function containerScript() {
  const filters = vitestArgs.map(quote).join(' ');
  return [
    'set -e',
    // Карта покрытия наружу — только она идёт в stdout (fd 3), остальное в stderr.
    ...(coverageOut ? ['exec 3>&1 1>&2'] : []),
    'W=/home/node/w',
    'mkdir -p "$W"',
    'tar -xf - -C "$W"',
    'cd "$W"',
    'echo "[core-linux] $(node --version) pnpm $(pnpm --version) $(uname -sr) /tmp=$(stat -f -c %T /tmp)"',
    // Не frozen: соседний пакет рабочей копии может ещё не попасть в lockfile; правка lockfile
    // остаётся внутри одноразового контейнера и наружу не выходит.
    // Хранилище — флагом только здесь: переменная окружения дошла бы до установок синтетики
    // (свой pnpm, своё хранилище, запечённое в образе) и увела бы их в пустой каталог.
    `CI=true pnpm install --no-frozen-lockfile --ignore-scripts --store-dir ${STORE_DIR} --filter "@agentdeck/core..." --filter "@agentdeck/server..." --reporter=append-only > /tmp/install.log 2>&1 || { tail -40 /tmp/install.log; exit 3; }`,
    'cd apps/core',
    ...(mutantPlan
      ? ['exec node ../../tools/core-linux-mutants.mjs']
      : [
          'set +e',
          ...(coverageOut
            ? [
                // Каталог назван явно: по умолчанию у прогона свой `coverage/run-<pid>` (vitest.coverage-dir.ts).
                `pnpm exec vitest run --coverage.reportsDirectory=coverage ${filters}`,
                'code=$?',
                '[ -f coverage/coverage-final.json ] && cat coverage/coverage-final.json >&3',
              ]
            : [`pnpm exec vitest run ${filters}`, 'code=$?']),
          // Второй проход — `*.alone.test.ts` поодиночке, когда соседей уже нет (vitest.config.ts);
          // фильтр тот же, файлов под ним может не быть.
          `AGENTDECK_CORE_ALONE=1 pnpm exec vitest run --passWithNoTests ${filters}`,
          'alone=$?',
          '[ "$code" -ne 0 ] && exit "$code"',
          'exit "$alone"',
        ]),
  ].join('\n');
}

function gone() {
  const left = docker(['ps', '-a', '--filter', `name=${NAME}`, '--format', '{{.Names}}']);
  return left.status === 0 && left.stdout.trim() === '';
}

/** Контейнеры прогонов, чей процесс на хосте умер (`orphanContainers`), — прочь до своего запуска. */
function reapOrphans() {
  const listed = docker([
    'ps',
    '-a',
    '--filter',
    'label=claude.ephemeral=1',
    '--filter',
    `name=^${CONTAINER_PREFIX}`,
    '--format',
    '{{.Names}}',
  ]);
  if (listed.status !== 0) return;
  for (const name of orphanContainers(listed.stdout.split(/\r?\n/).filter(Boolean))) {
    const removed = docker(['rm', '-f', name]).status === 0;
    console.log(
      `[core-linux] container of a dead run ${name}: ${removed ? 'removed' : 'removal failed'}`,
    );
  }
}

/** Том хранилища pnpm; новый том принадлежит root — каталог отдаётся `node`, от которого идут тесты. */
function ensureStoreVolume(image) {
  if (docker(['volume', 'inspect', STORE_VOLUME]).status === 0) return;
  const created = docker(['volume', 'create', STORE_VOLUME]);
  const owned =
    created.status === 0 &&
    docker([
      'run',
      '--rm',
      '--label',
      'claude.ephemeral=1',
      '--user',
      'root',
      '-v',
      `${STORE_VOLUME}:${STORE_DIR}`,
      image,
      'chown',
      'node:node',
      STORE_DIR,
    ]).status === 0;
  if (!owned) {
    console.error(`[core-linux] pnpm store volume ${STORE_VOLUME}: create or chown failed`);
    process.exit(2);
  }
  console.log(`[core-linux] pnpm store volume ${STORE_VOLUME} created (kept for next runs)`);
}

// Уборка тегов дерево не копирует — чужая подмена файлов ей не помеха.
if (pruneOnly) {
  pruneStaleTags();
  process.exit(0);
}
// Копия снимается архивом с рабочего дерева: чужой живой mustfail в этот момент уехал бы в
// контейнер подменённым файлом, а guard внутри (копия без .git) его уже не увидит.
const mutation = foreignMutation({ cwd: ROOT });
if (mutation) {
  console.error(describeMutation(mutation));
  process.exit(4);
}
reapOrphans();
ensureImage();
if (withEngine) ensureEngineImage();
if (withClis) ensureClisImage();
if (builtAny) pruneStaleTags();
if (withClis && withEngine) {
  console.error('[core-linux] --clis and --engine are separate images; pick one');
  process.exit(2);
}
let runImage = IMAGE;
if (withEngine) runImage = ENGINE_IMAGE;
if (withClis) runImage = CLIS_IMAGE;
ensureStoreVolume(runImage);
// Сокет — путь внутри ВМ движка (Docker Desktop), не путь Windows: node передаёт его как есть.
const engineArgs = withEngine
  ? ['-v', '/var/run/docker.sock:/var/run/docker.sock', '--group-add', '0']
  : [];
const child = spawn(
  'docker',
  [
    'run',
    '--rm',
    '--init',
    '--label',
    'claude.ephemeral=1',
    '--name',
    NAME,
    '--user',
    'node',
    '-e',
    'HOME=/home/node',
    // Тест, которому нужно то, чего копия не несёт (`tools/` целиком, корневые зависимости), знает,
    // что идёт в ней, — и пропускается с причиной, а не падает на импорте.
    '-e',
    'AGENTDECK_CORE_LINUX_COPY=1',
    ...(mutantPlan ? ['-e', `MUTANT_PLAN=${mutantPlan}`] : []),
    ...(CLI_PIN_ENV ? ['-e', `AGENTDECK_CORE_CLI_PINS=${CLI_PIN_ENV}`] : []),
    ...engineArgs,
    '-v',
    `${STORE_VOLUME}:${STORE_DIR}`,
    ...(withTmpfs ? ['--tmpfs', '/tmp:rw,exec,nosuid,size=4g,mode=1777'] : []),
    '-i',
    runImage,
    'bash',
    '-c',
    containerScript(),
  ],
  { stdio: ['pipe', coverageOut ? 'pipe' : 'inherit', 'inherit'], windowsHide: true },
);
let coverageWritten = Promise.resolve();
if (coverageOut) {
  mkdirSync(dirname(coverageOut), { recursive: true });
  const sink = createWriteStream(coverageOut);
  child.stdout.pipe(sink);
  coverageWritten = new Promise((done) => sink.on('close', done));
}
const archive = spawn(
  tarFile(),
  ['-C', ROOT, '-cf', '-', '--exclude', 'node_modules', '--exclude', 'coverage', ...copyList()],
  { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true },
);
archive.stdout.pipe(child.stdin);
archive.on('close', (code) => {
  if (code !== 0) console.error(`[core-linux] archive of the working copy failed (exit ${code})`);
});

const stop = () => {
  docker(['rm', '-f', NAME]);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

child.on('close', async (code) => {
  await coverageWritten;
  let exitCode = code ?? 1;
  if (coverageOut) {
    // Пустой файл — покрытие было выключено (прогон не весь набор) или контейнер упал до карты:
    // пустая «карта» не остаётся на диске, иначе слияние приняло бы её за замер Linux (ревью m5).
    if (statSync(coverageOut).size === 0) {
      rmSync(coverageOut, { force: true });
      console.error(`[core-linux] no Linux coverage map produced; ${coverageOut} not written`);
      if (exitCode === 0) exitCode = 2;
    } else console.log(`[core-linux] Linux coverage map → ${coverageOut}`);
  }
  if (!gone()) {
    stop();
    console.error(`[core-linux] container ${NAME} was still present; removed`);
  }
  console.log(`[core-linux] container gone: ${gone()} · exit ${exitCode}`);
  console.log('[core-linux] macOS: not run on macOS (fixture parsers only)');
  process.exit(exitCode);
});
