/**
 * Стенд прогона доказательства (этап 13, P3): одноразовая панель со своим ядром, заглушка форжа
 * на loopback и репозиторий задачи с `origin` на ней. Подменены только сеть (форж) и, в сухом
 * прогоне, модель — `dry-script.ts` и маршрутом ядра `stub:proof`, и адресом модели CLI в
 * settings.json стенда (первый сеанс может начаться раньше, чем ляжет маршрут задачи).
 *
 * `origin` — адрес форжа (по его хосту ядро выбирает сайт MR), а `url.<голый>.insteadOf` уводит
 * сами fetch/push в голый каталог рядом: git заглушке форжа не нужен, ветки MR она видит в нём.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startStubForge } from '../../../packages/stub-forge/src/index.mjs';
import { startStubModel } from '../../../packages/stub-model/src/index.mjs';
import { startStubTracker } from '../../../packages/stub-tracker/src/index.mjs';
import { REAL_HOME } from '../throwaway-stand.mjs';
import { DRY_SCRIPT, REPO } from './harness.mjs';
import { seedScenarios } from './solo.mjs';

export const ROUTE = 'proof';
/** Модели маршрута-заглушки сухого прогона вмешательств: прежняя и та, на которую переводит человек. */
export const DRY_MODELS = ['stub-model', 'stub-model-b'];
export const FORGE_REMOTE_PATH = 'acme/app.git';
/** Учётка человека на заглушке трекера (`DEFAULT_USERS` пакета: `agent`). */
export const TRACKER_EMAIL = 'agent@tracker.example.com';
export const BOARD = {
  inWork: 4,
  perDay: null,
  paused: false,
  stopOnQuestion: false,
  defaultStop: 'mr',
};

function git(cwd, ...args) {
  const r = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} (${cwd}): ${r.stderr}`);
  return r.stdout.trim();
}

/** Голый `origin` рядом с репозиторием, ветка базы запушена. */
export function makeOrigin(repoDir, workDir, baseBranch) {
  const bare = join(workDir, 'origin.git');
  mkdirSync(bare, { recursive: true });
  git(bare, 'init', '-q', '--bare', '-b', baseBranch);
  git(repoDir, 'remote', 'add', 'origin', bare);
  git(repoDir, 'push', '-q', 'origin', baseBranch);
  git(repoDir, 'fetch', '-q', 'origin');
  return bare;
}

/**
 * Ветка чужого MR (дорога `review-link`): `mr.patch` поверх базы коммитом коллеги, запушена в голый
 * `origin` из своего клона — основная папка человека этой ветки не видит. Возвращает голову ветки.
 */
export function pushMrBranch({ bare, workDir, baseBranch, branch, patchFile, title }) {
  const dir = join(workDir, 'mr-author');
  git(workDir, 'clone', '-q', '-b', baseBranch, bare, dir);
  git(dir, 'checkout', '-q', '-b', branch);
  git(dir, 'apply', '--whitespace=nowarn', patchFile);
  git(dir, 'add', '-A');
  git(
    dir,
    '-c',
    'user.name=reviewer',
    '-c',
    'user.email=reviewer@example.invalid',
    'commit',
    '-q',
    '-m',
    title,
  );
  git(dir, 'push', '-q', 'origin', branch);
  return git(dir, 'rev-parse', 'HEAD');
}

/** `origin` смотрит на форж, транспорт — в голый каталог. */
export function pointOriginAtForge(repoDir, bare, forgeUrl) {
  const remote = `${forgeUrl}/${FORGE_REMOTE_PATH}`;
  git(repoDir, 'config', 'remote.origin.url', remote);
  git(repoDir, 'config', `url.${bare.replaceAll('\\', '/')}.insteadOf`, remote);
  git(repoDir, 'fetch', '-q', 'origin');
  return remote;
}

/**
 * Опции `runOnStand` и заглушки прогона. `dry` — модель-заглушка; без неё (`--real`) сессии идут
 * настоящим входом CLI, и стенд модель не подменяет.
 */
/** Слияние наложения плеча в настройку ядра: объекты — вглубь, прочее — заменой. */
export function mergeOverlay(base, overlay) {
  if (!overlay || typeof overlay !== 'object' || Array.isArray(overlay)) return overlay ?? base;
  const out = { ...(base && typeof base === 'object' && !Array.isArray(base) ? base : {}) };
  for (const [k, v] of Object.entries(overlay)) out[k] = mergeOverlay(out[k], v);
  return out;
}

/**
 * Дом ядра в настоящем прогоне — настоящий дом человека (F3 плана): сеансы CLI наследуют дом
 * ядра, вход CLI живёт только там. `CLAUDE_CONFIG_DIR` — как у человека: заданный явно, CLI
 * искал бы `.claude.json` внутри каталога, а не в доме. Панель стенда, дом ядра
 * (`AGENTDECK_CORE_HOME`) и данные панели (токен заглушки форжа) остаются одноразовыми.
 */
export function realCoreEnv(env = process.env, home = REAL_HOME) {
  return {
    HOME: home,
    USERPROFILE: home,
    APPDATA: env.APPDATA || undefined,
    LOCALAPPDATA: env.LOCALAPPDATA || undefined,
    CLAUDE_CONFIG_DIR: env.CLAUDE_CONFIG_DIR || undefined,
  };
}

/** Сухая модель: `proofDryScript` ядра или модель пары с кусками `mechanical` в плане. */
export const DRY_SCRIPT_DEFAULT = Object.freeze({ module: DRY_SCRIPT, export: 'proofDryScript' });
export const DRY_SCRIPT_MECH_PLAN = Object.freeze({
  module: fileURLToPath(new URL('./pair-dry-script.mjs', import.meta.url)),
  export: 'pairDryScript',
});
/**
 * Сухая модель цепочки B с заметками к правкам (P9 + P10): `proofDryScript` ядра плюс ответы чата
 * перехвата на первое слово и на сообщение заметок.
 */
export const DRY_SCRIPT_NOTES = Object.freeze({
  module: fileURLToPath(new URL('./notes-dry-script.mjs', import.meta.url)),
  export: 'proofNotesDryScript',
});
/** Сухая модель задачи настоящего репозитория: по единице на каталог эталона (`--dry-dir-plan`). */
export const DRY_SCRIPT_DIR_PLAN = Object.freeze({
  module: fileURLToPath(new URL('./repo-dry-script.mjs', import.meta.url)),
  export: 'repoDryScript',
});

/**
 * `overlay` — наложение плеча (`--config-overlay`): этап 18 гоняет тот же харнесс с другой настройкой
 * делегирования ядра, ничего в харнессе не меняя.
 * `issues` — засев заглушки трекера (дороги group / inbox): сайт Jira панели стенда на loopback,
 * доступ — учётка `agent` в хранилище панели; нет — трекера у стенда нет.
 * `dryPace` — сухой прогон вмешательств (P9): `{ paceMs, holdFile }` для `proofDryScript` и вторая
 * модель маршрута-заглушки.
 * `env` — окружение панели и ядра стенда поверх своего (плечо P11: порт адреса своей модели).
 * `web` — поднять и фронт панели (Vite): заметки к правкам цепочки B ведёт настоящий браузер;
 * умолчание `false` — только API, как у прочих прогонов.
 * `dryScript` — модуль и экспорт сухой модели (`{ module, export }`); умолчание — `proofDryScript`
 * ядра, сухая пара (`--dry-mech-plan`) — `pairDryScript` с кусками `mechanical` в плане.
 */
export async function proofStand({
  label,
  prepared,
  bare,
  dry,
  extraPath,
  overlay = null,
  issues = null,
  dryPace = null,
  env = null,
  dryScript = DRY_SCRIPT_DEFAULT,
  scenarios = [],
  web = false,
}) {
  const forge = await startStubForge({ repo: bare });
  const tracker = issues ? await startStubTracker({ deployment: 'cloud', issues }) : null;
  pointOriginAtForge(prepared.repoDir, bare, forge.url);
  let cliStub = null;
  if (dry) {
    const made = (await import(pathToFileURL(dryScript.module).href))[dryScript.export];
    cliStub = await startStubModel({
      script: made({ refFile: prepared.refFile, ...(dryPace ?? {}) }),
    });
  }
  const { writeToken } = await import(
    pathToFileURL(join(REPO, 'apps/server/src/domains/integrations/store/store.ts')).href
  );
  const options = {
    label,
    web,
    extraPath,
    ...(env ? { env } : {}),
    ...(dry ? {} : { coreEnv: realCoreEnv() }),
    core: dry
      ? {
          stub: [
            {
              name: ROUTE,
              script: {
                module: dryScript.module,
                export: dryScript.export,
                args: [{ refFile: prepared.refFile, ...(dryPace ?? {}) }],
              },
              // Смена модели посреди шага (P9) просит вторую модель того же маршрута.
              ...(dryPace ? { models: DRY_MODELS } : {}),
            },
          ],
        }
      : true,
    settings: {
      integrations: {
        gitlab: { enabled: true, baseUrl: forge.url, repo: '101' },
        ...(tracker
          ? {
              jira: {
                enabled: true,
                baseUrl: tracker.url,
                email: TRACKER_EMAIL,
                deployment: 'cloud',
              },
            }
          : {}),
      },
    },
    seed: ({ cfg, coreHome }) => {
      if (cliStub) {
        writeFileSync(
          join(cfg, 'settings.json'),
          `${JSON.stringify(
            {
              env: {
                ANTHROPIC_BASE_URL: cliStub.baseUrl,
                ANTHROPIC_API_KEY: 'sk-ant-stand-stub',
                CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
              },
            },
            null,
            2,
          )}\n`,
        );
      }
      writeToken(join(cfg, 'agentdeck'), 'gitlab', forge.tokens.publisher);
      if (tracker) writeToken(join(cfg, 'agentdeck'), 'jira', tracker.tokens.agent);
      const configFile = join(coreHome, 'config.json');
      const config = JSON.parse(readFileSync(configFile, 'utf8'));
      config.board = BOARD;
      config.proof = { ...(config.proof ?? {}), captureTierInputs: true };
      writeFileSync(configFile, `${JSON.stringify(mergeOverlay(config, overlay), null, 2)}\n`);
      // Сценарии библиотеки дома ядра (P7: `solo@1`) — до первого запуска ядра.
      seedScenarios(coreHome, scenarios);
    },
  };
  const close = async () => {
    await forge.close?.();
    await cliStub?.close?.();
    await tracker?.stop();
  };
  return { options, forge, tracker, cliStub, close };
}
