/**
 * Общее живых ног этапа 13 (P10): одноразовый стенд доказательства (своя панель, своё ядро, свой
 * дом — ни :5178/:8888, ни настоящего `~/.claude`), синтетический репозиторий, чтение журналов ядра,
 * ограниченные ожидания с именем и протокол прогона в каталог ноги.
 *
 * `--dry`: модель — сценарий `model.mjs` и у маршрута-заглушки ядра (`stub:live`), и у входа CLI стенда
 * (`settings.json → env` стенда: сеансы чата и шаги до `set-route` идут туда же); прокси мёртвый, до
 * вендора не дойти. `--real`: у ядра настоящий дом человека (`realCoreEnv`) — сеансы CLI идут
 * настоящей моделью; панель и её данные остаются одноразовыми.
 */
import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startStubModel } from '../../../../packages/stub-model/src/index.mjs';
import { findCli } from '../../foreign-cli.mjs';
import { REAL_HOME, REPO, startStand, wait } from '../../throwaway-stand.mjs';
import { decide } from '../policy.mjs';
import { forgetRealTranscriptsSafe } from '../real-transcripts.mjs';
import { reapStandOwned } from '../../stand-owned-procs.mjs';
import { coreClient } from '../roads.mjs';
import { realCoreEnv } from '../stand.mjs';
import { liveLegsScript } from './model.mjs';

export const MODEL_MODULE = join(dirname(fileURLToPath(import.meta.url)), 'model.mjs');
export const ROUTE_NAME = 'live';
export { REPO, wait };

/** Ожидание с именем: проба вернула истину — её значение; срок вышел — ошибка `timeout: <имя>`. */
export async function until(name, probe, seconds, { every = 1000 } = {}) {
  const deadline = Date.now() + seconds * 1000;
  let last;
  while (Date.now() < deadline) {
    last = await probe();
    if (last) return last;
    await wait(every);
  }
  throw new Error(`timeout: ${name} (${seconds} с)`);
}

/** Протокол ноги: строки в консоль и в `run.log`, вердикт — `verdict.json`. */
export function runLog(dir) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'run.log');
  const line = (text) => {
    const row = `${new Date().toISOString()} ${text}`;
    console.log(row);
    appendFileSync(file, `${row}\n`);
  };
  const json = (name, value) =>
    writeFileSync(join(dir, name), `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  return { dir, file, line, json };
}

/** Каталоги инструментов для PATH панели: claude, pnpm, git — где их нашёл PATH драйвера. */
export function toolDirs() {
  return ['claude', 'pnpm', 'git']
    .map((t) => findCli(t))
    .filter((d, i, all) => d && all.indexOf(d) === i);
}

/** Строки журнала задачи ядра (`tasks/<id>/journal.jsonl`), разобранные; нет журнала — []. */
export function journalOf(coreHome, taskId) {
  const file = join(coreHome, 'tasks', taskId, 'journal.jsonl');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

/**
 * Слова человека, дошедшие до ядра: первое слово каждой задачи (`tasks/<id>/request.md` — у чата
 * просьба лежит файлом, в журнале её нет) и каждое `message-to-step` журналов.
 */
export function humanTexts(coreHome) {
  const out = [];
  for (const id of taskIds(coreHome)) {
    const request = join(coreHome, 'tasks', id, 'request.md');
    if (existsSync(request))
      out.push({ taskId: id, via: 'request.md', text: readFileSync(request, 'utf8') });
    for (const l of journalOf(coreHome, id))
      if (l.kind === 'command.received' && l.data?.kind === 'message-to-step')
        out.push({ taskId: id, via: l.cmdId, text: String(l.data.fields?.text ?? '') });
  }
  return out;
}

/** Все задачи ядра стенда: id каталогов `tasks/`. */
export function taskIds(coreHome) {
  const dir = join(coreHome, 'tasks');
  return existsSync(dir) ? readdirSync(dir) : [];
}

/** Строки модели в следе маршрута-заглушки ядра (`kind: model`). */
export function traceModelLines(file) {
  if (!file || !existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter((r) => r?.kind === 'model');
}

/** Свой рабочий каталог (вне корня стенда): настоящий путь, не 8.3 — ядро сравнивает пути копий. */
export function makeWorkDir() {
  return realpathSync.native(mkdtempSync(join(tmpdir(), 'p10live-')));
}

/**
 * Снять рабочий каталог ноги. `--real` вдобавок уносит разговоры настоящего Claude по его
 * репозиторию и копиям из дома человека в протокол ноги (`outDir/transcripts`) — иначе они
 * оставались в `~/.claude/projects` и в истории чатов панели навсегда.
 */
export function dropWorkDir(
  workDir,
  { dry, outDir, log = () => undefined, impl = {}, projectsDir = undefined },
) {
  const remove = impl.remove ?? rmSync;
  const reap = impl.reap ?? reapStandOwned;
  const tryRemove = (opts) => {
    try {
      remove(workDir, { recursive: true, force: true, ...opts });
      return undefined;
    } catch (err) {
      return err;
    }
  };
  // Снятие зовётся из `finally` ноги: брошенная здесь ошибка заменила бы её вердикт (проход 12.12:
  // обе заметки дошли, а протокол ноги — один EBUSY копии). Каталог держит процесс, переживший
  // стенд, — его называет и снимает по номеру `reapStandOwned` (имя каталога из `mkdtemp`), затем
  // ещё попытка с долгой паузой; не вышло — строка в протоколе, вердикт цел.
  let err = tryRemove({ maxRetries: 5 });
  if (err) {
    // Поиск держателей тоже может упасть (нет снимка процессов): сбой — строка, а не исключение (F-91).
    let reaped;
    try {
      reaped = reap(workDir) ?? {};
    } catch (error) {
      reaped = {};
      log(`держатели каталога не найдены: ${error?.message ?? error}`);
    }
    for (const f of reaped.found ?? []) log(`рабочий каталог держит PID ${f.pid} (${f.why})`);
    if (reaped.unknown) log(`держатели каталога не найдены: ${reaped.unknown}`);
    err = tryRemove({ maxRetries: 10, retryDelay: 500 });
    if (err) log(`рабочий каталог не снят: ${workDir} — ${err.code ?? err.message}`);
  }
  // Перенос разговоров — после снятия каталога и без исключения: его сбой не заменяет вердикт ноги (F-96).
  if (!dry)
    forgetRealTranscriptsSafe(
      workDir,
      { keepIn: outDir, ...(projectsDir ? { projectsDir } : {}) },
      log,
    );
  return !err;
}

/** Синтетический репозиторий доказательства (`repos.ts`) в `dir`: `{ dir, sha }`. */
export async function syntheticRepo(dir) {
  const { materialiseProofRepo } = await import(
    pathToFileURL(join(REPO, 'apps/core/src/stub-tasks/__fixtures__/proof/repos/repos.ts')).href
  );
  return materialiseProofRepo('synthetic', dir);
}

/** `pnpm install` репозитория без сети (магазин pnpm человека): Vite и зависимости сайта. */
export function installOffline(repo, line) {
  const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
  const r = spawnSync(pnpm, ['install', '--offline', '--frozen-lockfile', '--ignore-scripts'], {
    cwd: repo,
    encoding: 'utf8',
    shell: process.platform === 'win32',
    timeout: 300_000,
  });
  line?.(`pnpm install --offline: exit ${r.status}`);
  if (r.status !== 0)
    throw new Error(`pnpm install --offline: ${(r.stderr || r.stdout || '').slice(-1500)}`);
}

export function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

/**
 * Стенд ноги. `dry` — модель-заглушка (сценарий `model.mjs` с `modelOpts`) у маршрута ядра и у
 * входа CLI; `cliEnv` — что ещё положить во вход CLI стенда (нога лимита: вход подписки).
 * Возврат: `{ stand, client, cliStub, trace, close }`; `close` снимает стенд и заглушку.
 */
export async function liveStand({
  label,
  dry,
  modelOpts = {},
  cliEnv = null,
  web = true,
  traceDir,
  log,
}) {
  // Следы модели — в каталог протокола ноги: что модель получила и вернула, остаётся уликой.
  mkdirSync(traceDir, { recursive: true });
  const trace = join(traceDir, 'core-route.jsonl');
  const useStubCli = dry || cliEnv;
  const cliStub = useStubCli
    ? await startStubModel({
        script: liveLegsScript(modelOpts),
        trace: join(traceDir, 'cli.jsonl'),
      })
    : null;
  const env = cliEnv
    ? { ANTHROPIC_BASE_URL: cliStub.baseUrl, ...cliEnv }
    : dry
      ? {
          ANTHROPIC_BASE_URL: cliStub.baseUrl,
          ANTHROPIC_API_KEY: 'sk-ant-stand-stub',
          ANTHROPIC_MODEL: 'stub-model',
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          HTTPS_PROXY: 'http://127.0.0.1:9',
          HTTP_PROXY: 'http://127.0.0.1:9',
          NO_PROXY: '127.0.0.1,localhost',
        }
      : null;
  let stand;
  try {
    stand = await startStand({
      label,
      web,
      extraPath: toolDirs(),
      env: {
        AGENTDECK_CORE_SUPERVISE: '0',
        PLAYWRIGHT_BROWSERS_PATH: join(
          process.env.LOCALAPPDATA ?? join(REAL_HOME, 'AppData', 'Local'),
          'ms-playwright',
        ),
      },
      ...(dry || cliEnv ? {} : { coreEnv: realCoreEnv() }),
      core: {
        stub: [
          {
            name: ROUTE_NAME,
            models: ['stub-model'],
            script: { module: MODEL_MODULE, export: 'liveLegsScript', args: [modelOpts] },
            trace,
          },
        ],
      },
      seed: ({ cfg }) => {
        if (env) writeFileSync(join(cfg, 'settings.json'), `${JSON.stringify({ env }, null, 2)}\n`);
      },
    });
  } catch (err) {
    await cliStub?.close?.();
    throw err;
  }
  log?.(`стенд: панель ${stand.webUrl}, API ${stand.apiUrl}, дом ядра ${stand.coreHome}`);
  const client = coreClient(stand);
  const close = async () => {
    await stand.stop().catch((e) => log?.(`снятие стенда: ${e.message}`));
    await cliStub?.close?.();
  };
  return { stand, client, cliStub, trace, traceDir, close };
}

/** Вид задачи ядра (тот, что читает страница). */
export async function viewOf(client, taskId) {
  return (await client.direct('GET', `/v1/tasks/${taskId}`)).body?.view;
}

/** Оценка задачи формой запуска: id задачи. */
export async function estimate(client, { title, request, repo, preset = 'bug-fix' }) {
  const { uuidv7 } = await import('../../core-scenario-stand.mjs');
  const got = await client.direct('POST', '/v1/estimate', {
    cmdId: uuidv7(),
    fields: {
      title,
      request,
      repos: [{ path: repo, baseRef: null }],
      scenario: { preset },
      launchPolicy: 'confirm',
      ciWait: false,
      lang: 'ru',
    },
    proof: await client.proof(),
  });
  const taskId = got.body?.taskId;
  if (!taskId) throw new Error(`оценка не создала задачу: ${got.status} ${got.text.slice(0, 600)}`);
  return taskId;
}

/** Сухой прогон: задача на маршрут-заглушку `stub:live` с моделью `stub-model`. */
export async function pinStubRoute(client, taskId) {
  for (const [kind, fields] of [
    [
      'set-route',
      {
        scope: 'task',
        scopeId: taskId,
        allowedRoutes: [
          {
            adapter: 'claude',
            route: { kind: 'stub', id: `stub:${ROUTE_NAME}` },
            modelPattern: '*',
          },
        ],
      },
    ],
    [
      'set-model',
      { scope: 'task', scopeId: taskId, model: 'stub-model', effort: null, timing: 'now' },
    ],
  ]) {
    const got = await client.command(taskId, kind, fields, { asSetup: true });
    if (!got.applied) throw new Error(`${kind}: ${got.text.slice(0, 600)}`);
  }
}

/**
 * Ведёт задачу до условия `reached(view)`: открытые блокирующие вопросы — ответ политики харнесса
 * (`decide`), неблокирующие — оставлены ядру. Конец задачи раньше условия — ошибка с именем.
 */
export async function driveUntil({ client, taskId, name, reached, seconds, log }) {
  const done = new Set();
  return until(
    name,
    async () => {
      const view = await viewOf(client, taskId);
      if (view && reached(view)) return view;
      if (view?.ended) throw new Error(`${name}: задача кончилась раньше (${view.state})`);
      for (const ask of (view?.asks ?? []).filter(
        (a) => a.state === 'open' && !done.has(a.askId),
      )) {
        done.add(ask.askId);
        const act = decide(ask, { taskId, stop: null, kind: 'fix' });
        if (act.end || act.leave) continue;
        const got = await client.command(taskId, act.kind, act.fields);
        log?.(`вопрос ${ask.dedupe ?? ask.askId}: ${act.kind} → ${got.body?.status ?? got.status}`);
      }
      return null;
    },
    seconds,
    { every: 2000 },
  );
}

/** Код выхода ноги: 0 — сходится, 1 — провал, 2 — не проверено. */
export const EXIT = { ok: 0, fail: 1, notChecked: 2 };
