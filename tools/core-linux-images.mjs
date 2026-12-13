/**
 * Имена образов `tools/core-linux.mjs` — одно место для самого скрипта и для проверок, которые
 * берут его образ (`tools/qa/check-kimi-permission-modes.mjs`): имя, переписанное в проверке
 * руками, отстаёт от прибитых версий молча. Модуль без побочных эффектов — его можно
 * импортировать, не запуская контейнер.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { fixtureLockDigest, fixturePnpmVersion, SYNTHETIC_DIR } from './fixture-store.mjs';

// Claude Code и Qwen Code (этап 13, P13a) — те версии, по которым сверены факты провайдеров и
// записи потоков (`packages/providers/src/claude.ts` — справка 2.1.310, фикстуры qwen 0.24.3):
// живые наборы доказательства идут на Linux настоящим CLI против заглушки модели с фальшивым
// токеном. Go (`golang:<GO_PIN>`, go.mod синтетики требует 1.22) и python3 — раннеры скрытых
// тестов библиотеки: без них Go/Python-задачи на Linux дали бы только названный пропуск.
export const CLI_PINS = { gemini: '0.66.0', kimi: '2.4.1', claude: '2.1.310', qwen: '0.24.3' };
export const GO_PIN = '1.22';

/** Версия pnpm из `packageManager` корня репозитория; без пина — мажор 10, как раньше. */
export function pnpmVersion(root) {
  const manager = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).packageManager ?? '';
  const match = /^pnpm@([\d.]+)/.exec(manager);
  return match ? match[1] : '10';
}

/**
 * Ревизия слоя доступа (`accessLayers` в `core-linux.mjs`), который кладётся поверх ядра и поверх
 * ядра с CLI: образ с тем же тегом не пересобирается, поэтому правка слоя поднимает ревизию — иначе
 * машины с собранным образом молча остались бы на старом. r2 (19.11): кэш corepack ядра перенесён
 * в общий `COREPACK_HOME`, видимый пользователю `node`, от которого идут тесты, — в кэше root он был
 * ему не виден, и каждый контейнер качал pnpm и его бинарник заново (без сети — отказ, при
 * медленной — 15 минут ожидания); туда же поставлен pnpm синтетического репозитория эталона и
 * запечено его хранилище пакетов (`fixtureLockDigest`). r3 (06.12): метаданные pnpm пина корня в кэше
 * `node` — pnpm 12 разрешает пин из `packageManager` как зависимость настройки, и воркспейс без
 * lockfile под `--offline` падал ERR_PNPM_BAD_CONFIG_DEP (base-tree.pnpm только на Linux).
 */
export const IMAGE_RECIPE = 'r3';

// Пин pnpm синтетики эталона и отпечаток её lockfile — в теге рабочего образа: слой доступа ставит
// этот pnpm и запекает пакеты lockfile в хранилище (в свежем контейнере оно пустое).
export { fixtureLockDigest, fixturePnpmVersion, SYNTHETIC_DIR };

/** Имя контейнера прогона: `<префикс><pid хоста>-<время старта>`. */
export const CONTAINER_PREFIX = 'agentdeck-core-linux-';

/** Репозиторий своих образов и прежнее имя основного (докер-тесты ядра берут его без сети). */
export const IMAGE_REPO = 'agentdeck-core-linux';
export const BASE_ALIAS = `${IMAGE_REPO}:22`;

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/**
 * Контейнеры прогонов, чей процесс на хосте умер. Блок «Тесты» снимает просроченный прогон деревом
 * процессов (на Windows — taskkill /F, обработчики SIGINT/SIGTERM не успевают), и контейнер
 * оставался работать: 19.11 сирота 20 минут качал пакеты, деля медленную сеть со следующим кейсом.
 * Имя несёт pid хоста; живой pid (свой или соседнего прогона) и чужое имя не трогаются.
 */
export function orphanContainers(names, isAlive = alive) {
  return names.filter((name) => {
    const match = /^agentdeck-core-linux-(\d+)-\d+$/.exec(name);
    return match !== null && !isAlive(Number(match[1]));
  });
}

/**
 * Два уровня. Ядро (`core`: node, git, pnpm пина) и ядро с CLI (`clisCore`: плюс CLI и Go —
 * гигабайты из сети) несут в теге только то, из чего собраны: пин pnpm корня и версии CLI.
 * Рабочие образы (`image`, `engine`, `clis`) — те же плюс слой доступа: их тег несёт ещё пин pnpm
 * эталона, отпечаток его lockfile и ревизию слоя. Смена эталона или правка слоя пересобирает только
 * слой сверху; смена пина корня или версии CLI — всё, и старый образ молча не берётся.
 */
export function coreLinuxImages(root) {
  const core = `agentdeck-core-linux:22-pnpm${pnpmVersion(root)}`;
  const fixture = fixturePnpmVersion(root);
  const lock = fixtureLockDigest(root);
  const image = `${core}${fixture ? `-fx${fixture}` : ''}${lock ? `-l${lock}` : ''}-${IMAGE_RECIPE}`;
  const clis = `-clis-g${CLI_PINS.gemini}-k${CLI_PINS.kimi}-c${CLI_PINS.claude}-q${CLI_PINS.qwen}-go${GO_PIN}`;
  return {
    core,
    clisCore: `${core}${clis}`,
    image,
    engine: `${image}-engine`,
    clis: `${image}${clis}`,
  };
}

/**
 * Теги, которые вычисляет копия `path` своим кодом — её `tools/core-linux-images.mjs`, в отдельном
 * процессе: модуль копии тянет свои зависимости, и их побочные эффекты остаются там. Модуля нет
 * (код до него) или он упал — `null`: имена копии неизвестны.
 */
export function namesOfCopy(path) {
  const module = join(path, 'tools', 'core-linux-images.mjs');
  if (!existsSync(module)) return null;
  const script = `const m = await import(${JSON.stringify(pathToFileURL(module).href)});
console.log(JSON.stringify(Object.values(m.coreLinuxImages(process.argv[1]))));`;
  const printed = spawnSync(process.execPath, ['--input-type=module', '-e', script, path], {
    encoding: 'utf8',
    windowsHide: true,
  });
  if (printed.status !== 0) return null;
  try {
    const names = JSON.parse(printed.stdout.trim().split(/\r?\n/).at(-1) ?? '');
    return Array.isArray(names) && names.every((name) => typeof name === 'string') ? names : null;
  } catch {
    return null;
  }
}

/** Пути копий из `git worktree list --porcelain`; запись с пометкой `prunable` (каталога нет) не берётся. */
export function worktreePaths(porcelain) {
  return porcelain
    .split(/\r?\n\r?\n/)
    .map((block) => block.split(/\r?\n/))
    .filter(
      (lines) =>
        lines[0]?.startsWith('worktree ') && !lines.some((line) => line.startsWith('prunable')),
    )
    .map((lines) => lines[0].slice('worktree '.length));
}

/**
 * Свои теги, которые не вычисляет ни одна живая копия репозитория: после смены пина или эталона
 * старые образы копились (20.11 — шесть лишних тегов). `present` — теги `IMAGE_REPO` на машине,
 * `copies` — `{ path, names }` каждой копии, где `names` — её теги, `null` — имён не вычислить (код
 * до этого модуля или он упал). Одна копия с неизвестными именами — не снимается ничего: её образ
 * ушёл бы из-под неё. `BASE_ALIAS` держится всегда, висячие `<none>` не трогаются.
 */
export function staleImageTags(present, copies) {
  const unknown = copies.find((copy) => copy.names === null);
  if (unknown) return { refused: unknown.path, remove: [] };
  const keep = new Set([BASE_ALIAS, ...copies.flatMap((copy) => copy.names)]);
  const remove = present.filter(
    (tag) => tag.startsWith(`${IMAGE_REPO}:`) && !tag.endsWith(':<none>') && !keep.has(tag),
  );
  return { refused: null, remove };
}
