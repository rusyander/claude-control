import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  kitTwinKinds,
  type KitTwinKind,
  type KitItem,
  type KitItemContent,
  type KitHooksReach,
  type KitItemKind,
  type KitProviderView,
  type KitResponse,
  type KitWinner,
} from '@agentdeck/contracts/kit';
import type { KitMode } from '@agentdeck/contracts/local-models';
import { readJsonFile, writeJsonFile, writeTextFile } from '../../lib/safe-io/safe-io.ts';
import { diffLines, tooBig } from '../history/diff.ts';
import { SESSION_APPEND_MAX } from '@agentdeck/contracts/core/session-carry';
import { codexKitAppend } from './codex.ts';
import { composeKit, composeQwenHome } from './compose.ts';
import {
  exportToGlobal as exportTwin,
  globalItems,
  importFromGlobal as importTwin,
  sameText,
  twinMain,
  twinRoot,
  type TwinDirs,
} from './global-twin.ts';
import { describe, kitFiles, readText, type KitFile } from './items.ts';
import { kitWinnerLine } from './winner-line.ts';

/**
 * Встроенный набор панели (В2): режим на провайдер, копии «моё», выключенные
 * элементы, выбор в конфликте имён — и то, что из этого получает прогон.
 *
 * Состояние — `kit/` в данных панели. Файлы человека (`~/.claude`) набор не
 * пишет никогда: подключение — флагом запуска (`--plugin-dir`), и после
 * выключения следа нет.
 */

export const KIT_VARIANT_ENV = 'AGENTDECK_KIT_VARIANT';

/** Набор Codex в дописке сеанса ядра: запас под строку о тестах в том же поле. */
export const CODEX_APPEND_MAX = SESSION_APPEND_MAX - 4_000;

/** Каталог плагина в приложении — версия набора едет вместе с панелью. */
export function builtinKitDir(): string {
  return fileURLToPath(new URL('../../../assets/kit/agentdeck-kit/', import.meta.url));
}

/** Наложение для Qwen Code (`variants/qwen`): его манифест `qwen-extension.json`. */
export function qwenVariantDir(): string {
  return fileURLToPath(new URL('../../../assets/kit/variants/qwen/', import.meta.url));
}

/**
 * Claude на локальной модели с набором: вызовы инструментов — по одному. Claude
 * Code сам гоняет параллельно до `CLAUDE_CODE_MAX_TOOL_USE_CONCURRENCY` вызовов
 * (сверено с бинарём 2.1.286: без переменной — 10), а видеокарта отвечает на
 * один запрос за раз: параллельные субагенты стоят в очереди и теряют нить.
 * `rules/local.md` просит о том же словами — здесь это делает сам CLI.
 */
const LOCAL_CLAUDE_ENV = { CLAUDE_CODE_MAX_TOOL_USE_CONCURRENCY: '1' };

/**
 * Потолки окна «только набора» (Фаза G.6): личный `settings.json` в этом режиме
 * не читается, и потолки, что человек держит в нём (вывод Bash 8000 знаков,
 * чтение файла 10 000 токенов), до прогона не доезжали. Переменными, а не ключом
 * настроек: на 2.1.286 `BASH_MAX_OUTPUT_LENGTH` режет ответ в разговор так же,
 * как `bashOutputMaxChars` (живой прогон 22.10: 20 000 знаков → превью 2 336 и
 * путь, у упавшей команды — начало 8 012 знаков в обоих случаях), а ключ из
 * `--settings` сильнее переменной — свой потолок профиля группы её перекрывает.
 * На маршруте со своим пределом (локальная модель) и набор, и группа прижаты к
 * нему: действует меньшее из трёх (`ChatRunRegistry/route-caps.ts`).
 */
/**
 * Стражи набора, которые Claude получает в ЛЮБОМ режиме, — элемент → имя его
 * двойника в `<claudeDir>/hooks/lib/`. Поведение «чтение свободно, запись в git
 * и на хостинг — с согласия, слияние — только человеку, удаление и секреты — под
 * охраной, Node машины `nvm use` не переключают, CI не ждут»
 * держат брокер панели и эти хуки; брокер есть не всегда (полный доступ), а
 * хуки при «Только ваши» не подключались вовсе. Машина со своим `~/.claude`,
 * но без этих стражей, получала в автономном прогоне git-записи без согласия.
 *
 * Есть двойник в слое человека — страж набора уступает ему (два ответа на один
 * вызов спорили бы): так владелец со своим слоем видит то же, что и прежде.
 * Выключенный на странице набора страж не едет нигде.
 */
export const GUARD_TWINS: Readonly<Record<string, string>> = {
  'hooks/git-guard.mjs': 'git-guard',
  'hooks/forge-merge-guard.mjs': 'forge-merge-guard',
  'hooks/destructive-consent.mjs': 'destructive-guard',
  'hooks/guard-destructive.mjs': 'destructive-guard',
  'hooks/secret-guard.mjs': 'secret-guard',
  // `nvm use` на Windows удаляет общую ссылку NVM_SYMLINK, и без прав администратора
  // Node пропадает у всей машины, панели тоже, — та же порча окружения, что удаление.
  'hooks/nvm-use-guard.mjs': 'nvm-use-guard',
  'hooks/pipeline-watch-guard.mjs': 'pipeline-watch-guard',
};

/** Набор-страховка режима «Только ваши»: одни стражи `PreToolUse`, без навыков и правил. */
export const GUARD_HOOKS = {
  events: ['PreToolUse'],
  // Инструменты, которые судят стражи `GUARD_TWINS` (тест сверяет с их `PRE_TOOLS`):
  // `Read` и прочие чтения сюда не входят — им страж не нужен, а запуск node стоит.
  preMatcher:
    'Bash|PowerShell|Write|Edit|NotebookEdit|mcp__.*(gitlab|github|atlassian|jira|confluence).*',
} as const;

/**
 * Модель субагентов по умолчанию — Sonnet: страж набора (`spawn-cost-guard`) отказывает субагенту,
 * который по предсказанию пойдёт на верхнюю модель без названной причины, а субагенту без
 * `model` и без своей модели в описании (general-purpose, `agent()` воркфлоу) её даёт именно эта
 * переменная. Едет в «только наш» и «оба набора» (набор подключён), не на локальную модель (у неё
 * псевдонима `sonnet` нет, а страж там молчит) и не в «глобальные».
 */
export const KIT_CLAUDE_MODEL_ENV = { CLAUDE_CODE_SUBAGENT_MODEL: 'sonnet' };

export const OURS_CLAUDE_CAPS = {
  BASH_MAX_OUTPUT_LENGTH: '8000',
  CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS: '10000',
};

/** Кто и как получает набор. Остальные CLI слоя на прогон не дают — честный «нет». */
const SUPPORT: Record<string, { modes: KitMode[]; localOnly?: boolean; carries?: KitItemKind[] }> =
  {
    claude: { modes: ['global', 'hybrid', 'ours'] },
    // У Qwen Code нет слоя на один запуск: «Наши» — собственный `QWEN_HOME`, без
    // входа человека, поэтому только на контуре локальной модели; «оба набора» не
    // собрать, не трогая `~/.qwen`.
    qwen: { modes: ['global', 'ours'], localOnly: true },
    // Codex: наложение на запуск поверх ваших настроек (`domains/kit/codex.ts`) —
    // только «оба набора»: «только набор» требовал бы подменить `CODEX_HOME`.
    // Доезжают правила и навыки; пайплайнов и субагентов у Codex на запуск нет, а
    // хук без одобрения в `/hooks` самого Codex не сработает.
    codex: { modes: ['global', 'hybrid'], carries: ['rule', 'skill'] },
  };

/**
 * Куда доходят хуки набора (экономия и охрана). На запуск — только Claude и Qwen Code
 * («Наши» на контуре локальной модели). Codex, Gemini CLI, Goose, Kimi Code и OpenCode — вариант
 * руками (`assets/kit/variants/<cli>/`): слоя на один запуск у них нет, у Codex хук ещё и ждёт
 * одобрения в `/hooks`, а `opencode serve` панели общий на все разговоры. Continue — формат есть,
 * выпуск `cn` 1.5.47 хуки не зовёт (`tools/qa/check-kit-variant-live.mjs continue`).
 */
const HOOKS: Record<string, KitHooksReach> = {
  claude: 'run',
  qwen: 'run',
  codex: 'variant',
  gemini: 'variant',
  goose: 'variant',
  kimi: 'variant',
  opencode: 'variant',
  continue: 'never-fire',
  cursor: 'not-runnable',
  aider: 'no-tool-loop',
};

/** Каталоги и файлы, по которым видно, что человек настроил CLI сам. */
const OWN_LAYER_DIRS = ['skills', 'commands', 'agents', 'prompts'];
const OWN_LAYER_FILES = ['CLAUDE.md', 'AGENTS.md'];

/** У человека есть свой слой в этом доме CLI; недоступный каталог считается своим — не трогаем. */
function hasOwnLayer(home: string): boolean {
  try {
    if (!existsSync(home)) return false;
    if (OWN_LAYER_FILES.some((name) => existsSync(join(home, name)))) return true;
    return OWN_LAYER_DIRS.some((name) => {
      const dir = join(home, name);
      return existsSync(dir) && readdirSync(dir).length > 0;
    });
  } catch {
    return true;
  }
}

interface KitState {
  modes: Record<string, KitMode>;
  disabled: string[];
  winners: Record<string, KitWinner>;
}

const EMPTY: KitState = { modes: {}, disabled: [], winners: {} };

const REFUSALS = {
  'kit-item-unknown': 'В наборе панели нет такого элемента',
  'kit-mode-unsupported': 'Этот CLI такой режим набора не поддерживает',
  'kit-global-missing': 'В глобальном слое нет такого элемента',
  'kit-global-unsupported':
    'В глобальный слой и обратно переносятся только навыки, команды и субагенты',
  'kit-hooks-invalid': 'hooks.json не сохранён: это не JSON вида {"hooks": {…}}',
} as const;

function isHooksJson(text: string): boolean {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const hooks = (parsed as { hooks?: unknown }).hooks;
    return !!hooks && typeof hooks === 'object' && !Array.isArray(hooks);
  } catch {
    return false;
  }
}

const isTwinKind = (kind: string): kind is KitTwinKind =>
  (kitTwinKinds as readonly string[]).includes(kind);

/** Отказ с кодом текста: клиент переводит его по коду, а не по русской строке. */
export class KitRefusal extends Error {
  readonly code: keyof typeof REFUSALS;
  readonly messageCode: keyof typeof REFUSALS;

  constructor(code: keyof typeof REFUSALS) {
    super(REFUSALS[code]);
    this.code = code;
    this.messageCode = code;
  }
}

export interface KitServiceDeps {
  appDataDir: string;
  /** Каталог Claude человека — только чтение, для конфликтов имён. */
  claudeDir: () => string;
  providers: () => { id: string; name: string }[];
  builtinDir?: string;
  /** Резервные копии панели — сюда уходит прежняя версия при записи в глобальный слой. */
  backupDir?: string;
  /** Режимы из раздела «Локальная модель», где набор жил до В2. */
  legacyModes?: () => Partial<Record<string, KitMode>>;
  /** Дом Codex человека — только чтение его `developer_instructions`. */
  codexHome?: () => string;
}

export class KitService {
  private readonly deps: KitServiceDeps;
  private readonly root: string;
  private readonly builtin: string;

  constructor(deps: KitServiceDeps) {
    this.deps = deps;
    this.root = join(deps.appDataDir, 'kit');
    this.builtin = deps.builtinDir ?? builtinKitDir();
  }

  get mineDir(): string {
    return join(this.root, 'mine');
  }

  private get statePath(): string {
    return join(this.root, 'state.json');
  }

  private readState(): KitState {
    if (!existsSync(this.statePath)) {
      // Первый запуск после В2: режим, выбранный на странице локальной модели,
      // не должен молча вернуться к «Глобальным».
      const legacy = this.deps.legacyModes?.() ?? {};
      const modes = Object.fromEntries(
        Object.entries(legacy).filter(([, mode]) => mode && mode !== 'global'),
      ) as Record<string, KitMode>;
      return { ...EMPTY, modes };
    }
    const raw = readJsonFile<Partial<KitState>>(this.statePath, {});
    return {
      modes: raw.modes ?? {},
      disabled: Array.isArray(raw.disabled) ? raw.disabled : [],
      winners: raw.winners ?? {},
    };
  }

  private writeState(state: KitState): void {
    mkdirSync(this.root, { recursive: true });
    writeJsonFile(this.statePath, state);
  }

  modeOf(provider: string): KitMode {
    const mode = this.readState().modes[provider] ?? this.defaultMode(provider);
    return SUPPORT[provider]?.modes.includes(mode) ? mode : 'global';
  }

  /**
   * Режим, пока человек его не выбирал. Свой слой есть — работает он, как и
   * прежде. Слоя нет — ни навыков, ни команд, ни субагентов, ни файла
   * инструкций — тогда «Глобальные» значили бы прогон вовсе без навыков, на
   * которые ссылаются строки панели (ревью, конфликт, тесты, сдача MR), и набор
   * встаёт рядом с пустым слоем («оба набора»).
   */
  private defaultMode(provider: string): KitMode {
    if (provider === 'claude') return hasOwnLayer(this.deps.claudeDir()) ? 'global' : 'hybrid';
    const codexHome = this.deps.codexHome?.();
    if (provider === 'codex' && codexHome) return hasOwnLayer(codexHome) ? 'global' : 'hybrid';
    return 'global';
  }

  /**
   * Встроенные элементы и добавленные человеком — те, что есть только в «моё»
   * (взяты из глобального слоя). Хук так не добавляется: без записи в
   * `hooks.json` он не сработал бы.
   */
  private files(): KitFile[] {
    const builtin = kitFiles(this.builtin);
    const known = new Set(builtin.map((file) => file.id));
    const added = kitFiles(this.mineDir).filter(
      (file) => !known.has(file.id) && file.kind !== 'hook',
    );
    return [...builtin, ...added];
  }

  private twinDirs(): TwinDirs {
    return { builtinDir: this.builtin, mineDir: this.mineDir, globalDir: this.deps.claudeDir() };
  }

  /** Текст, который получает прогон: копия «моё», иначе встроенный. */
  private ownText(file: KitFile): string {
    const mine = join(this.mineDir, file.id);
    return readText(existsSync(mine) ? mine : join(this.builtin, file.id));
  }

  private fileById(id: string): KitFile {
    const file = this.files().find((item) => item.id === id);
    if (!file) throw new KitRefusal('kit-item-unknown');
    return file;
  }

  /** Одноимённый навык, команда или субагент у человека, если есть. */
  private userTwin(file: KitFile): string | undefined {
    if (!isTwinKind(file.kind)) return undefined;
    const path = join(this.deps.claudeDir(), twinMain(file.kind, file.name));
    return existsSync(path) ? path : undefined;
  }

  describe(): KitResponse {
    const state = this.readState();
    const items: KitItem[] = this.files().map((file) => {
      const own = this.ownText(file);
      const twin = this.userTwin(file);
      return {
        id: file.id,
        kind: file.kind,
        name: file.name,
        description: describe(own),
        origin: this.originOf(file),
        enabled: !state.disabled.includes(file.id),
        ...(twin
          ? {
              conflict: {
                userPath: twin,
                winner: state.winners[file.id] ?? 'user',
                chosen: state.winners[file.id] !== undefined,
                same: sameText(own, readText(twin)),
              },
            }
          : {}),
      };
    });
    const taken = new Set(items.map((item) => `${item.kind}:${item.name}`));
    const globalOnly = globalItems(this.deps.claudeDir()).filter(
      (item) => !taken.has(`${item.kind}:${item.name}`),
    );
    const providers: KitProviderView[] = this.deps.providers().map(({ id, name }) => {
      const support = SUPPORT[id];
      return {
        id,
        title: name,
        mode: this.modeOf(id),
        modes: support?.modes ?? [],
        ...(support ? {} : { reason: 'no-run-layer' as const }),
        ...(support?.localOnly ? { localOnly: true } : {}),
        ...(support?.carries ? { carries: support.carries } : {}),
        ...(HOOKS[id] ? { hooks: HOOKS[id] } : {}),
      };
    });
    return {
      version: this.version(),
      items,
      providers,
      mineDir: this.mineDir,
      builtinDir: this.builtin,
      globalDir: this.deps.claudeDir(),
      globalOnly,
    };
  }

  private originOf(file: KitFile): KitItem['origin'] {
    if (!existsSync(join(this.builtin, file.id))) return 'added';
    return existsSync(join(this.mineDir, file.id)) ? 'modified' : 'builtin';
  }

  private version(): string {
    try {
      const manifest = JSON.parse(
        readFileSync(join(this.builtin, '.claude-plugin', 'plugin.json'), 'utf8'),
      ) as { version?: string };
      return manifest.version ?? '';
    } catch {
      return '';
    }
  }

  read(id: string): KitItemContent {
    const file = this.fileById(id);
    const mine = join(this.mineDir, file.id);
    const twin = this.userTwin(file);
    const global = twin ? readText(twin) : null;
    const own = this.ownText(file);
    return {
      id: file.id,
      builtin: readText(join(this.builtin, file.id)),
      mine: existsSync(mine) ? readText(mine) : null,
      global,
      diff: global === null || tooBig(global, own) ? null : diffLines(global, own).lines,
    };
  }

  /** Правка ложится копией «моё»: встроенный файл обновится с версией панели и её не затрёт. */
  write(id: string, content: string): void {
    const file = this.fileById(id);
    // Кривой hooks.json сборка не разберёт — и каждый прогон в режиме набора
    // упал бы при сборке. Отказ здесь, пока человек ещё в редакторе.
    if (file.id === 'hooks/hooks.json' && !isHooksJson(content)) {
      throw new KitRefusal('kit-hooks-invalid');
    }
    const path = join(this.mineDir, file.id);
    mkdirSync(dirname(path), { recursive: true });
    writeTextFile(path, content);
  }

  /**
   * «Вернуть встроенный»: копия «моё» не удаляется, а уходит в архив набора —
   * правку, сделанную руками, можно достать.
   */
  reset(id: string): void {
    const file = this.fileById(id);
    // Навык уходит папкой: взятый из глобального слоя приносит соседние файлы, и
    // без них в «моё» остался бы обрывок, который сборка всё ещё подхватит.
    const rel = isTwinKind(file.kind) ? twinRoot(file.kind, file.name) : file.id;
    const path = join(this.mineDir, rel);
    if (!existsSync(path)) return;
    const archived = join(this.root, 'archive', `${Date.now()}`, rel);
    mkdirSync(dirname(archived), { recursive: true });
    renameSync(path, archived);
  }

  /**
   * «В глобальный»: элемент в том виде, в каком его получает прогон, ложится в
   * глобальный слой человека. Прежняя версия — в резервные копии панели (их
   * видно в «Истории изменений»). Возвращает путь копии, если она была.
   */
  exportToGlobal(id: string): string | undefined {
    const file = this.fileById(id);
    if (!isTwinKind(file.kind)) throw new KitRefusal('kit-global-unsupported');
    const backupDir = this.deps.backupDir ?? join(this.root, 'backups');
    return exportTwin(this.twinDirs(), backupDir, file.kind, file.name);
  }

  /** «Из глобального»: глобальная версия становится копией «моё» — поверх встроенного или новым элементом. */
  importFromGlobal(kind: KitTwinKind, name: string): void {
    // Имя — один сегмент пути: «.», «..» и разделители увели бы запись из каталога набора.
    if (!name || name.startsWith('.') || /[\\/]/.test(name)) {
      throw new KitRefusal('kit-global-missing');
    }
    if (!importTwin(this.twinDirs(), join(this.root, 'archive'), kind, name)) {
      throw new KitRefusal('kit-global-missing');
    }
  }

  setEnabled(id: string, enabled: boolean): void {
    this.fileById(id);
    const state = this.readState();
    const disabled = new Set(state.disabled);
    if (enabled) disabled.delete(id);
    else disabled.add(id);
    this.writeState({ ...state, disabled: [...disabled].sort() });
  }

  setWinner(id: string, winner: KitWinner): void {
    this.fileById(id);
    const state = this.readState();
    this.writeState({ ...state, winners: { ...state.winners, [id]: winner } });
  }

  setMode(provider: string, mode: KitMode): void {
    if (!SUPPORT[provider]?.modes.includes(mode)) throw new KitRefusal('kit-mode-unsupported');
    const state = this.readState();
    this.writeState({ ...state, modes: { ...state.modes, [provider]: mode } });
  }

  /** Страж набора, у которого в слое человека есть двойник (`GUARD_TWINS`). */
  private guardYields(id: string): boolean {
    const twin = GUARD_TWINS[id];
    return (
      twin !== undefined && existsSync(join(this.deps.claudeDir(), 'hooks', 'lib', `${twin}.mjs`))
    );
  }

  /** Собранный каталог плагина под режим; `global` — набора нет. */
  composed(mode: Exclude<KitMode, 'global'>): string {
    const state = this.readState();
    // «Оба набора»: одноимённое у человека побеждает, страж — своему двойнику
    // (`GUARD_TWINS`), иначе на один вызов отвечали бы двое.
    const yielded =
      mode === 'hybrid'
        ? this.files()
            .filter(
              (file) =>
                (this.userTwin(file) && (state.winners[file.id] ?? 'user') === 'user') ||
                this.guardYields(file.id),
            )
            .map((file) => file.id)
        : [];
    return composeKit({
      builtinDir: this.builtin,
      mineDir: this.mineDir,
      disabled: state.disabled,
      yielded,
      target: join(this.root, 'effective', mode, 'agentdeck-kit'),
    });
  }

  /**
   * Строка выбора сеансу (`kitWinnerLine`): включённые элементы набора, у которых есть одноимённый
   * у человека и явный выбор «набор». Только «оба набора» — в «только наш» источника `user` нет,
   * спорить не с кем.
   */
  private winnerLine(): string {
    const state = this.readState();
    const won = this.files().flatMap((file) =>
      isTwinKind(file.kind) &&
      state.winners[file.id] === 'kit' &&
      !state.disabled.includes(file.id) &&
      this.userTwin(file)
        ? [{ kind: file.kind, name: file.name }]
        : [],
    );
    return kitWinnerLine(won);
  }

  /**
   * Режим «Только ваши» у Claude: стражи набора, которых нет в слое человека
   * (`GUARD_TWINS`), — и больше ничего. Все уступили или выключены — `null`:
   * прогон идёт, как шёл, без флага.
   */
  guardsOverlay(): string | null {
    const state = this.readState();
    const files = this.files();
    const active = files.filter(
      (file) =>
        GUARD_TWINS[file.id] !== undefined &&
        !state.disabled.includes(file.id) &&
        !this.guardYields(file.id),
    );
    if (active.length === 0) return null;
    const keep = new Set(active.map((file) => file.id));
    // `hooks.json` — служебный файл набора, а не страж: он нужен, иначе ни один хук не встанет.
    keep.add('hooks/hooks.json');
    return composeKit({
      builtinDir: this.builtin,
      mineDir: this.mineDir,
      disabled: state.disabled,
      yielded: files.filter((file) => !keep.has(file.id)).map((file) => file.id),
      target: join(this.root, 'effective', 'guards', 'agentdeck-kit'),
      hooksOnly: GUARD_HOOKS,
    });
  }

  /**
   * Блок дисциплины локальной модели (`rules/local.md`) — тот же текст, что в
   * режимах с набором получает сессия хуком. Копия «моё» читается первой; элемент,
   * выключенный человеком, не едет и здесь. Нет файла — пусто, а не сбой прогона.
   */
  private localDiscipline(): string {
    const id = 'rules/local.md';
    if (this.readState().disabled.includes(id)) return '';
    const file = this.files().find((item) => item.id === id);
    return file ? this.ownText(file).trim() : '';
  }

  /**
   * Что добавить к прогону. Вызывается на КАЖДЫЙ старт: режим, сменённый на
   * странице, действует со следующего сообщения, без перезапуска панели.
   *
   * `local` — прогон идёт через контур локальной модели: правила получают
   * короткий блок дисциплины (`rules/local.md`), а Qwen Code — свой `QWEN_HOME`.
   * `hasSources` — флаг источников уже стоит от слоёв контура.
   */
  runExtras(input: { provider: string; local: boolean; hasSources: boolean }): {
    args: string[];
    env: Record<string, string>;
    /**
     * Дописка к системному промпту: блок дисциплины локальной модели при «глобальных», строка
     * выбора одноимённых при «оба набора» у Claude, набор Codex текстом.
     */
    append?: string;
  } {
    const mode = this.modeOf(input.provider);
    if (mode === 'global') {
      // Режим «глобальные» набор не подключает, но локальная модель без дисциплины
      // ведёт себя хуже всего: на живом разборе 13.10 Qwen спланировал 24 параллельных
      // ревьюера на видеокарте, обслуживающей один запрос. Поэтому на локальном
      // прогоне Claude блок едет и здесь — единственное, что набор даёт при «глобальных».
      const append = input.provider === 'claude' && input.local ? this.localDiscipline() : '';
      // Стражи, которых нет в слое человека, едут и сюда (`GUARD_TWINS`).
      const guards = input.provider === 'claude' ? this.guardsOverlay() : null;
      const args = guards ? ['--plugin-dir', guards] : [];
      return append ? { args, env: {}, append } : { args, env: {} };
    }
    if (input.provider === 'claude') {
      const args = ['--plugin-dir', this.composed(mode)];
      // «Только набор панели»: личный источник `user` снимается тем же флагом,
      // что и у слоёв контура; вход в аккаунт живёт не в настройках и остаётся.
      if (mode === 'ours' && !input.hasSources) args.push('--setting-sources', 'project,local');
      const caps = mode === 'ours' ? OURS_CLAUDE_CAPS : {};
      // «Оба набора» и спор решён в пользу набора: в сеансе оба одноимённых — строка называет,
      // какой звать, иначе выбор человека модель не услышит.
      const winners = mode === 'hybrid' ? this.winnerLine() : '';
      const append = winners ? { append: winners } : {};
      if (!input.local)
        return {
          args,
          env: { [KIT_VARIANT_ENV]: 'standard', ...KIT_CLAUDE_MODEL_ENV, ...caps },
          ...append,
        };
      return { args, env: { [KIT_VARIANT_ENV]: 'local', ...LOCAL_CLAUDE_ENV, ...caps }, ...append };
    }
    if (input.provider === 'qwen' && mode === 'ours' && input.local) {
      const home = composeQwenHome(
        this.composed('ours'),
        join(this.root, 'qwen-home'),
        true,
        qwenVariantDir(),
      );
      // Признак локального прогона — хукам набора тоже (правила сессии, сторож субагентов).
      return { args: [], env: { QWEN_HOME: home, [KIT_VARIANT_ENV]: 'local' } };
    }
    if (input.provider === 'codex' && mode === 'hybrid') {
      // Весь набор («Наши»), а не уступки «оба набора» у Claude: одноимённые
      // навыки Claude лежат в ~/.claude, которого Codex не читает. Разговор Codex —
      // задача ядра (G6): набор едет текстом после брифа ядра, а не файлом наложения
      // в переменной `AGENTDECK_*` — такие ядро держит само и сеансу не пропускает.
      const append = codexKitAppend({
        kitDir: this.composed('ours'),
        local: input.local,
        max: CODEX_APPEND_MAX,
      });
      return append ? { args: [], env: {}, append } : { args: [], env: {} };
    }
    return { args: [], env: {} };
  }
}
