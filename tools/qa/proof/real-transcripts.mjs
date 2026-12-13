/**
 * Разговоры настоящего Claude в `--real`-прогонах. Ядро такого прогона живёт в настоящем доме
 * человека (`realCoreEnv`), и CLI пишет транскрипты в его `~/.claude/projects/<каталог>` — по
 * каталогу на каждый временный репозиторий и копию прогона. Отсюда две беды, которые этот модуль
 * снимает:
 *
 * - Мусор у человека. Без уборки каждый живой прогон оставлял свои каталоги навсегда: к 12.12 их
 *   накопилось больше тысячи (1,4 ГБ), и все они видны в истории чатов панели. `forgetRealTranscripts`
 *   удаляет каталоги, чьё имя начинается с имени рабочего каталога прогона, — только их.
 * - Слепая панель стенда. Панель стенда читает одноразовый `CLAUDE_CONFIG_DIR`, а разговор чата
 *   перехвата лежит в настоящем доме: списка с ним у панели нет, страница чата падала на вкладку
 *   проекта, и окно «Код проекта» показывало основной репозиторий вместо копии (живая цепочка B,
 *   12.12). `mirrorRealTranscripts` зеркалит каталог копии в настройки стенда: панель видит тот же
 *   разговор, что у человека, где панель и ядро делят один дом.
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Настоящий дом человека — снятый при загрузке, как `REAL_HOME` стенда (HOME процесса не меняется). */
const REAL_HOME = homedir();

/** Имя каталога проекта в словаре Claude Code: всё, кроме латиницы и цифр, — дефис. */
export const projectDirName = (cwd) => cwd.replace(/[^a-zA-Z0-9]/g, '-');

/** Каталог `projects` настоящего Claude человека: заданный `CLAUDE_CONFIG_DIR` или `~/.claude`. */
export function realProjectsDir(env = process.env, home = REAL_HOME) {
  return join(env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'projects');
}

/** Имя рабочего каталога прогона: `proof-` (proof-run) и `p10live-` (живые ноги) + хвост `mkdtemp`. */
const RUN_DIR_NAME = /^(proof|p10live)-[A-Za-z0-9]+/;

/**
 * Уносит транскрипты прогона из настоящего дома: каталоги, чьё имя — имя `workDir` или его
 * продолжение через дефис (репозиторий, копии `repo-worktrees/...`). Чужие каталоги не трогаются:
 * имя `workDir` — случайный `mkdtemp`. `keepIn` — каталог протокола: транскрипты ложатся туда
 * (`<keepIn>/transcripts/<имя>`) уликой прогона; без него — просто удаляются. Возврат — сколько унесено.
 */
export function forgetRealTranscripts(workDir, { keepIn, projectsDir = realProjectsDir() } = {}) {
  if (!workDir || !existsSync(projectsDir)) return 0;
  // Уносится только по рабочему каталогу прогона (`mkdtemp` с этими началами имени): общий путь вроде
  // `C:\work` дал бы префикс `C--work` и унёс бы настоящие проекты человека (F-168).
  const base = String(workDir).split(/[\\/]/).filter(Boolean).pop() ?? '';
  if (!RUN_DIR_NAME.test(base)) return 0;
  const prefix = projectDirName(workDir);
  let moved = 0;
  for (const name of readdirSync(projectsDir)) {
    if (name !== prefix && !name.startsWith(`${prefix}-`)) continue;
    const from = join(projectsDir, name);
    if (keepIn) cpSync(from, join(keepIn, 'transcripts', name), { recursive: true });
    rmSync(from, { recursive: true, force: true, maxRetries: 5 });
    moved += 1;
  }
  return moved;
}

/**
 * Уборка, что не роняет вызывающего: транскрипты уносятся из дома человека на стороне `finally` и
 * снятия рабочего каталога, и исключение отсюда (занятый файл, диск протокола) не должно ни пропустить
 * `rmSync(workDir)`, ни подменить код выхода (F-91, F-96, F-452). Сбой уходит в `log` строкой;
 * возврат — сколько унесено (0 при сбое).
 */
export function forgetRealTranscriptsSafe(workDir, opts = {}, log = () => {}) {
  try {
    return forgetRealTranscripts(workDir, opts);
  } catch (error) {
    log(`Разговоры прогона не унесены из дома: ${error?.message ?? error}`);
    return 0;
  }
}

/**
 * Каталог разговоров копии `cwd` в `projectsDir`. Имя длиннее 200 знаков CLI обрезает и дописывает
 * `-<хеш>` (F-167): точное имя там не найти, ищется каталог с началом из первых 200 знаков.
 */
export function transcriptDirOf(projectsDir, cwd) {
  return resolveTranscriptDir(projectsDir, cwd) ?? projectDirName(cwd);
}
const MAX_DIR_NAME = 200;

/**
 * Каталог разговоров копии, если он уже есть: короткое имя — само имя (каталога может ещё не быть),
 * длинное — найденный по первым 200 знакам; `null`, пока CLI его не завёл. Соседние копии с общим
 * началом и разным хвостом хеша различаются по разговору: каталог чужой копии не берётся (F-464).
 */
export function resolveTranscriptDir(projectsDir, cwd) {
  const name = projectDirName(cwd);
  if (name.length <= MAX_DIR_NAME) return name;
  if (!existsSync(projectsDir)) return null;
  const head = `${name.slice(0, MAX_DIR_NAME)}-`;
  const found = readdirSync(projectsDir).filter((n) => n.startsWith(head));
  if (found.length <= 1) return found[0] ?? null;
  return found.find((n) => claimsCwd(join(projectsDir, n), cwd)) ?? null;
}

/** Разговор каталога называет `cwd` (строка `"cwd":"…"` каждой записи Claude Code). */
function claimsCwd(dir, cwd) {
  const needle = JSON.stringify(cwd).slice(1, -1);
  try {
    return readdirSync(dir)
      .filter((n) => n.endsWith('.jsonl'))
      .some((n) => readFileSync(join(dir, n), 'utf8').includes(needle));
  } catch {
    return false;
  }
}

/**
 * Зеркалит каталог разговоров копии `cwd` из настоящего дома в `projects` стенда (`standCfg`):
 * сразу и затем каждые `everyMs`, пока не снят. Именно копией, не соединением (junction): список
 * чатов панели (`ChatHistory.ts`) обходит `projects` через `readdir` с типами и берёт только
 * каталоги — соединение там ссылка и пропускается (живая нога 12.12 с соединением осталась красной).
 * Настоящий дом только читается. Возврат — `{ dir, sync, stop }`; копия живёт в настройках стенда
 * и уходит вместе с ними.
 */
export function mirrorRealTranscripts({
  standCfg,
  cwd,
  projectsDir = realProjectsDir(),
  everyMs = 1000,
}) {
  // Каталог разговоров с длинным именем CLI заводит позже, чем зеркало (с первой записью): имя
  // ищется на каждом такте, а каталог в стенде создаётся только когда источник найден (F-111).
  let dir = join(standCfg, 'projects', projectDirName(cwd));
  const locate = () => {
    const name = resolveTranscriptDir(projectsDir, cwd);
    if (!name) return null;
    dir = join(standCfg, 'projects', name);
    return { source: join(projectsDir, name), target: dir };
  };
  const first = locate();
  if (first) mkdirSync(first.target, { recursive: true });
  const sync = () => {
    const found = locate();
    if (!found || !existsSync(found.source)) return;
    mkdirSync(found.target, { recursive: true });
    cpSync(found.source, found.target, { recursive: true, force: true });
  };
  // Первый проход не роняет вызывающего: файл занят CLI (EBUSY) — его скопирует следующий (F-470).
  try {
    sync();
  } catch {
    // тот же случай, что в таймере ниже
  }
  const timer = setInterval(() => {
    try {
      sync();
    } catch {
      // CLI как раз пишет файл (EBUSY на Windows) — следующий проход скопирует его целиком.
    }
  }, everyMs);
  timer.unref();
  // `dir` — геттер: пока длинный каталог не найден, это полное имя (его нет), потом — найденный.
  return {
    get dir() {
      return dir;
    },
    sync,
    stop: () => clearInterval(timer),
  };
}

/**
 * Ждёт, пока в зеркале появится файл разговора (`*.jsonl`): каждый такт — копирование из дома. Возврат —
 * `true`, если файл появился до срока (F-133). Сбой копирования такта — не отказ: следующий такт повторит.
 */
export async function waitForTranscript(mirror, { timeoutMs = 60_000, pollMs = 500 } = {}) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    try {
      mirror.sync();
    } catch {
      // файл занят CLI — следующий такт
    }
    if (existsSync(mirror.dir) && readdirSync(mirror.dir).some((n) => n.endsWith('.jsonl')))
      return true;
    if (Date.now() >= end) return false;
    await sleep(pollMs);
  }
}
