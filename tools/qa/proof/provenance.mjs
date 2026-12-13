/**
 * Происхождение прогона доказательства (этап 13, план §6): на каком коде, каким CLI и поверх какого
 * слоя человека шёл прогон. Эталон этапа 18 сравнивает плечи только при одинаковом происхождении:
 * код — `treeSha` (дерево git всего рабочего каталога, неотслеживаемые не из .gitignore включены),
 * а не только HEAD — прогоны на грязном дереве иначе выглядели бы одинаковыми.
 *
 * Дерево собирается во ВРЕМЕННОМ индексе (`GIT_INDEX_FILE`) и ЛИЧНОМ каталоге объектов снимка
 * (`GIT_OBJECT_DIRECTORY`; общий `.git/objects` git только читает — `GIT_ALTERNATE_OBJECT_DIRECTORIES`):
 * ни настоящий индекс, ни общее хранилище объектов не трогаются. Писать в общее нельзя: на Windows
 * git, пишущий тот же объект, что и соседний процесс, падает «unable to write file … Permission
 * denied» (D8: три прогона за 16 с; воспроизведено — 12 одновременных снимков одного дерева, 147
 * отказов из 180). `treeSha` — только имя дерева для сверки «один код»: сами объекты после снимка не
 * нужны и уходят с временным каталогом.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join, relative, resolve } from 'node:path';

/** Слой человека — тот же набор, что сажает `owner-layer.ts` (P5), плюс `settings.json` целиком. */
export const LAYER_ENTRIES = ['CLAUDE.md', 'rules', 'skills', 'agents', 'hooks', 'settings.json'];
const SKIP = new Set(['node_modules', '.git']);

function git(repo, args, env = {}) {
  const r = spawnSync('git', args, {
    cwd: repo,
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, ...env },
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${(r.stderr || r.stdout).trim()}`);
  return r.stdout.trim();
}

/** Отказ ОС git-у в записи файла объекта (EACCES / EPERM в тексте ошибки git). */
const WRITE_DENIED = /Permission denied|Operation not permitted/i;

/** Рамка повторов снимка: попыток не больше, пауза между ними не длиннее (мс, растёт с номером попытки). */
const MAX_ATTEMPTS = 10;
const MAX_PAUSE_MS = 5_000;

/** Снимок дерева во временном индексе и личном каталоге объектов; `run` — вызов git. */
function captureTree(repo, run) {
  const dir = mkdtempSync(join(tmpdir(), 'proof-index-'));
  try {
    const index = join(dir, 'index');
    const objects = join(dir, 'objects');
    mkdirSync(objects);
    // Корень рабочего дерева: `repo` может лежать в подкаталоге, а git читает относительные записи
    // `GIT_ALTERNATE_OBJECT_DIRECTORIES` от корня (сам встаёт в него перед командой).
    const top = resolve(repo, run(repo, ['rev-parse', '--show-toplevel']));
    // `--git-path` отдаёт путь от каталога вызова или абсолютный (связанная копия) — отсюда resolve.
    const realIndex = resolve(repo, run(repo, ['rev-parse', '--git-path', 'index']));
    const shared = resolve(repo, run(repo, ['rev-parse', '--git-path', 'objects']));
    if (existsSync(realIndex)) copyFileSync(realIndex, index);
    // Относительную запись унаследованного `GIT_ALTERNATE_OBJECT_DIRECTORIES` git считает от своего
    // рабочего каталога (корня копии, `cwd` вызова), а не от каталога объектов (проверено живым
    // git 2.55: запись `../X/objects` из корня копии принимается, `../../../X/objects` от
    // `.git/objects` — «unable to normalize alternate object path»). Снимок передаёт абсолютный путь.
    const inherited = (process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES ?? '')
      .split(delimiter)
      .filter(Boolean)
      .map((entry) => resolve(top, entry));
    const env = {
      GIT_INDEX_FILE: index,
      GIT_OBJECT_DIRECTORY: objects,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: [shared, ...inherited].join(delimiter),
    };
    run(repo, ['add', '-A'], env);
    return run(repo, ['write-tree'], env);
  } finally {
    // Уборка не подменяет результат: файл в temp снимка может держать антивирус (EBUSY/EPERM).
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // Каталог в temp останется до очистки temp; sha уже посчитан.
    }
  }
}

/** «1 попытка», «3 попытки», «5 попыток». */
function attemptsText(n) {
  const tail = n % 100;
  if (tail >= 11 && tail <= 14) return `${n} попыток`;
  if (n % 10 === 1) return `${n} попытка`;
  return n % 10 >= 2 && n % 10 <= 4 ? `${n} попытки` : `${n} попыток`;
}

/**
 * Дерево git рабочего каталога целиком. Одновременные прогоны не сталкиваются: каждый пишет в свой
 * каталог объектов. Отказ ОС в записи (файл держит антивирус или индексатор) повторяется
 * `attempts` раз с паузой и, не пройдя, называется причиной; прочие сбои git — сразу, как есть.
 */
export function workTreeSha(repo, { attempts: wanted = 3, pauseMs = 300, git: run = git } = {}) {
  // Меньше одной попытки не бывает: снимок делается хотя бы раз. Не число (`NaN`, `Infinity`) — как
  // по умолчанию: иначе `attempt >= NaN` никогда не истинно, и постоянный отказ записи крутил бы цикл вечно.
  // Верх рамки: огромное конечное число (1e9) крутило бы цикл с растущей паузой так же долго, как бесконечное.
  const attempts = Number.isFinite(wanted)
    ? Math.min(MAX_ATTEMPTS, Math.max(1, Math.trunc(wanted)))
    : 3;
  // Пауза — тот же порядок: `Atomics.wait(…, NaN | Infinity)` ждёт без срока.
  const pause = Number.isFinite(pauseMs) ? Math.min(MAX_PAUSE_MS, Math.max(0, pauseMs)) : 300;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return captureTree(repo, run);
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      if (!WRITE_DENIED.test(text)) throw error;
      if (attempt >= attempts)
        throw new Error(
          `дерево рабочего каталога не снято: ОС отказала git в записи объекта (${attemptsText(attempts)}) в личный каталог объектов снимка — соседние прогоны туда не пишут, файл держит другой процесс (антивирус, индексатор) или нет прав на temp: ${text}`,
          { cause: error },
        );
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pause * attempt);
    }
  }
}

function walk(root, dir, out) {
  const st = lstatSync(dir);
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    for (const name of readdirSync(dir).sort())
      if (!SKIP.has(name)) walk(root, join(dir, name), out);
    return;
  }
  out.push(dir);
}

/**
 * Отпечаток слоя человека: sha256 по отсортированным относительным путям и содержимому. Только
 * чтение; содержимое (в `settings.json` бывают ключи) наружу не выходит — только хеш и число файлов.
 */
export function layerHash(configDir = join(homedir(), '.claude')) {
  const files = [];
  for (const entry of LAYER_ENTRIES) {
    const p = join(configDir, entry);
    if (existsSync(p)) walk(configDir, p, files);
  }
  const h = createHash('sha256');
  for (const f of files) {
    h.update(relative(configDir, f).replace(/\\/g, '/'));
    h.update('\0');
    h.update(readFileSync(f));
    h.update('\0');
  }
  return { sha256: h.digest('hex'), files: files.length };
}

/** Версия CLI по `--version`; нет CLI — null (прогон на заглушке модели его и не зовёт). */
export function cliVersion(bin = 'claude') {
  const r = spawnSync(bin, ['--version'], {
    encoding: 'utf8',
    windowsHide: true,
    shell: process.platform === 'win32',
  });
  if (r.status !== 0) return null;
  return r.stdout.trim().split(/\s+/)[0] || null;
}

/** Происхождение прогона: код, грязь дерева, CLI и слой человека (последние два — только `real`). */
export function provenance({ repo, real, configDir }) {
  const coreSha = git(repo, ['rev-parse', 'HEAD']);
  const dirtyPaths = git(repo, ['status', '--porcelain']).split('\n').filter(Boolean).length;
  return {
    coreSha,
    treeSha: workTreeSha(repo),
    dirty: dirtyPaths > 0,
    dirtyPaths,
    claudeVersion: real ? cliVersion('claude') : null,
    userLayer: real ? layerHash(configDir) : null,
  };
}
