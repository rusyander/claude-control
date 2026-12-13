import { join } from 'node:path';
import type { Fact } from '@agentdeck/contracts/core/facts';
import type { Profile, ServiceEndpoint } from '@agentdeck/contracts/core/records';
import {
  prepareUnitCopy,
  removeUnitCopy,
  type ConfiguredInstall,
  type CopyPlaced,
  type CopyRemoveInput,
  type CopyRemoveResult,
  type CopySetupDecision,
  type MirrorSettings,
  type SetupDeps,
} from '../conductor/copy/index.ts';
import type { TaskRegistry } from '../conductor/tasks.ts';
import type { CopyGitOptions } from '../platform/copy-git.ts';
import type { CoreHomeLayout } from '../platform/core-home.ts';
import type { LiveTask } from '../journal/resume.ts';
import { readBaseEnv } from '../platform/base-env.ts';
import { runInstall, type InstallOutcome } from '../platform/install-run.ts';
import { ensureDir } from '../platform/safe-io/files.ts';
import { taskTempOf } from '../platform/session-temp.ts';
import { journalTmpdirOnce } from './work-volume/task-temp.ts';

/**
 * Копия единицы в сборе (04:97-99, G7): дирижёр зовёт `prepare` перед первым шагом единицы и
 * получает решение `copy-setup` (оно же уже в журнале) — `brief` кладётся в задание шага, провал
 * не прячется. `remove` — снятие по ресурсу (01 §Resources). Подключает обвязка шага зоны F
 * (`conductor-wiring/wiring.ts`): старт единицы, отложенная установка, снятие в конце единицы.
 */

export interface CopyWiringDeps {
  registry: Partial<Pick<TaskRegistry, 'live'>>;
  layout: Partial<Pick<CoreHomeLayout, 'logs'>>;
  profileOf(repo: { repoKey: string; path: string }): Promise<Fact<Profile>>;
  /** Свой корень копий вместо соседнего `<репозиторий>-worktrees` (тесты, настройка человека). */
  root?: string;
  git?: CopyGitOptions;
  /** Внешняя граница: запуск установщика. */
  install?: SetupDeps['install'];
  /** Окружение установки; по умолчанию — база ОС + PATH входной оболочки, один раз на ядро. */
  env?: () => Promise<Record<string, string>>;
  /**
   * База временных каталогов на рабочем томе (`WorkVolume.freshTempBase`): установка получает
   * TEMP/TMP/TMPDIR = `<база>/<задача>/install` (каталог задачи снимает уборка её конца). Нет или
   * `undefined` — временный каталог ядра, как прежде.
   */
  tempBase?: () => Promise<string | undefined>;
}

export interface CopyPrepareOptions {
  /**
   * Каталог копий репозитория на рабочем томе, решённый стартом единицы; нет — `root` или соседняя
   * раскладка. Повтору не нужен: каталог закреплён первой попыткой в журнале.
   */
  holder?: string;
  endpoints?: readonly ServiceEndpoint[];
  settings?: MirrorSettings;
  configured?: ConfiguredInstall;
  /** Копия оценки (G6): без установки, её доставит следующий `prepare` без флага. */
  deferInstall?: boolean;
}

export interface CopyPrepared {
  decision: CopySetupDecision;
  placed?: CopyPlaced;
  /** `false` — решение уже было в журнале (возобновление), настройка не повторялась. */
  journaled: boolean;
}

export interface CopyWiring {
  prepare(
    taskId: string,
    unitId: string,
    options?: CopyPrepareOptions,
  ): Promise<Fact<CopyPrepared>>;
  remove(taskId: string, unitId: string, input: CopyRemoveInput): Promise<CopyRemoveResult>;
}

type Install = NonNullable<SetupDeps['install']>;

/** Установщики, что сами доставляют прибитую проектом версию в общий каталог (`.tools`). */
const SELF_INSTALLING = new Set(['pnpm']);

function selfInstalling(command: string): boolean {
  const name = command.replace(/\\/g, '/').split('/').pop() ?? command;
  return SELF_INSTALLING.has(name.toLowerCase().replace(/\.(cmd|exe|bat|ps1)$/, ''));
}

/**
 * Установки одного установщика (`pnpm`, `npm`, …) во всех задачах процесса ядра идут по одной, пока
 * установщик не «прогрет». В свежем доме pnpm сам доставляет свою версию
 * (`manage-package-manager-versions`) в общий `.tools/pnpm/<версия>`; три копии разом гонятся за
 * этот каталог, и проигравшая падает на установке. Ключ очереди — установщик И прибитая проектом
 * версия (`pnpm@12.21.0`): проект с другим пином доставляет другой каталог `.tools` и гонится
 * заново, его прогрев общий ключ не закрыл бы.
 *
 * Прогревает pnpm не вся установка, а проба `pnpm --version` в корне копии с её окружением (пин
 * действует только в cwd): она доставляет версию за секунду, и очередь отпускается до установки —
 * копии не ждут чужую установку целиком (замер 16.11: 5–10 с на копию в очереди). Проба упала
 * чисто — дальше по-старому: установка идёт под очередью и прогрев решает её исход. Установщики без
 * самодоставки прогреваются первой установкой.
 *
 * Прогрет — после пробы или установки, что не упала чисто: прошла, вышла по сроку или отказана.
 * Таймаут и отказ тоже снимают очередь: зависшая установка (недоступный реестр) иначе держала бы
 * установки всех задач до 15 минут, пока те держат места, а гонка длится секунды. Очередь держит
 * только чистый провал (выход ≠ 0 в срок): он и есть след гонки. Стоявшие в очереди, дождавшись
 * прогрева, идут разом. Очередь — на процесс ядра: другой процесс её не видит, его гонку ловит
 * повтор установки на первом шаге правки.
 */
export function serialInstallsUntilWarm(run: Install): Install {
  const queues = new Map<string, Promise<void>>();
  const warmed = new Set<string>();
  const cleanFailure = (outcome: InstallOutcome): boolean =>
    outcome.exit !== 0 && !outcome.timedOut && !outcome.refused;
  return (spec) => {
    const key = `${spec.command}@${spec.pinned ?? ''}`;
    if (warmed.has(key)) return run(spec);
    const before = queues.get(key) ?? Promise.resolve();
    let release = (): void => undefined;
    queues.set(key, new Promise<void>((done) => (release = done)));
    return before.then(async () => {
      if (warmed.has(key)) {
        release();
        return run(spec);
      }
      try {
        if (selfInstalling(spec.command)) {
          const probe = await run({ ...spec, args: ['--version'] });
          if (!cleanFailure(probe)) {
            warmed.add(key);
            release();
            return await run(spec);
          }
        }
        const outcome = await run(spec);
        if (!cleanFailure(outcome)) warmed.add(key);
        return outcome;
      } finally {
        release();
      }
    });
  };
}

export function copyWiring(deps: CopyWiringDeps): CopyWiring {
  const install = serialInstallsUntilWarm(deps.install ?? runInstall);
  let pin: Promise<Record<string, string>> | undefined;
  function envPin(): Promise<Record<string, string>> {
    if (deps.env) return deps.env();
    pin ??= readBaseEnv({ temp: true });
    return pin;
  }
  /** Пин окружения + временный каталог установки на рабочем томе, если том годен (S5.5). */
  async function installEnv(
    task: LiveTask,
    env: Record<string, string>,
  ): Promise<Record<string, string>> {
    const base = await deps.tempBase?.();
    if (base === undefined) return env;
    const taskTemp = taskTempOf(base, task.taskId);
    journalTmpdirOnce(task, taskTemp);
    const temp = join(taskTemp, 'install');
    ensureDir(temp);
    return { ...env, TEMP: temp, TMP: temp, TMPDIR: temp };
  }

  return {
    async prepare(taskId, unitId, options = {}) {
      const task = deps.registry.live?.(taskId);
      if (!task) return { unknown: `task ${taskId} is not live in this core` };
      if (!deps.layout.logs) return { unknown: 'core home has no logs directory' };
      const holder = options.holder;
      const prepared = await prepareUnitCopy(task, unitId, {
        profileOf: deps.profileOf,
        ...(deps.root ? { root: deps.root } : {}),
        ...(holder ? { rootFor: () => holder } : {}),
        ...(deps.git ? { git: deps.git } : {}),
        ...(options.settings ? { settings: options.settings } : {}),
        ...(options.endpoints ? { endpoints: options.endpoints } : {}),
        ...(options.configured ? { configured: options.configured } : {}),
        ...(options.deferInstall ? { deferInstall: true } : {}),
        setup: {
          env: await installEnv(task, await envPin()),
          logDir: join(deps.layout.logs, 'copy', taskId, unitId),
          install,
        },
      });
      return { value: prepared };
    },
    async remove(taskId, unitId, input) {
      const task = deps.registry.live?.(taskId);
      if (!task) return { ok: false, refused: `task ${taskId} is not live in this core` };
      return removeUnitCopy(task, unitId, input);
    },
  };
}
