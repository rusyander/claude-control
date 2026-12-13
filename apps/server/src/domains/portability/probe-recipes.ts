import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';
import { spliceCodexTableRegion, upsertCodexRootScalar } from '../../lib/codex-toml/codex-toml.ts';
import { aiderOneShotArgs, aiderOneShotEnv } from '../../providers/catalog/aider-run.ts';
import { codexHome } from '../../providers/catalog/config-dirs.ts';
import type { ProviderEndpointApiKind } from '../../providers/types/assistant.ts';
import type { EnvScope } from '@agentdeck/contracts/portable-env';
import type { ProbeLayer } from '@agentdeck/contracts/portable-probe';
import { PROBE_MARKS } from './probe-canon.ts';

/**
 * РЕЦЕПТЫ ПРИЁМОЧНОЙ ПРОБЫ: как запустить каждый целевой CLI без диалога и
 * какими именами он зовёт свои инструменты.
 *
 * ЕДИНСТВЕННОЕ место домена, где имя конкретного CLI законно, и живёт оно
 * отдельным модулем именно поэтому: сторож одиннадцатого CLI
 * (`tools/qa/check-portability-eleventh.mjs`) сторожит остальной перенос от
 * такого знания, а здесь прощает — с точной причиной. Так `probe.ts` остаётся
 * под охраной, а расширяемость нарушается ровно в одной, названной точке.
 *
 * Это не «таблица провайдер → уровень», которую план запрещает (§5.4): уровень
 * по-прежнему считает матрица из каталога возможностей. Здесь лежит то, что из
 * каталога не выводится и выводиться не может, — argv неинтерактивного запуска и
 * СОБСТВЕННЫЕ имена инструментов CLI. Выдумать их нельзя: заглушка, позвавшая
 * несуществующий инструмент, покрасит пробу про себя, а не про перенос. Поэтому
 * цель без рецепта честно «не проверена», а список сокращается правкой кода.
 */
export type ProbeRecipe = ToolProbeRecipe | SelfRunProbeRecipe;

/** Цель, модель которой зовёт инструменты: пробные вызовы делает заглушка. */
interface ToolProbeRecipe extends ProbeRecipeBase {
  /** Вызов оболочки: имя инструмента цели и ЕГО форма аргументов. */
  readonly shellTool: ProbeTool;
  /** Вызов чтения файла. У цели без своего инструмента чтения — та же оболочка. */
  readonly readTool: ProbeTool;
  /**
   * Свободный инструмент, через который модель зовёт остальные кодом, — когда цель
   * объявила ЕГО, а не `shellTool` отдельной функцией. Те же вызовы уходят одним
   * вызовом этого инструмента: `source` собирает его вход.
   */
  readonly codeTool?: ProbeCodeTool;
  readonly selfRun?: undefined;
}

/** Вызов инструмента внутри кода: имя и аргументы — как у `ProbeTool`. */
export interface ProbeNestedCall {
  readonly name: string;
  readonly input: Record<string, unknown>;
}

interface ProbeCodeTool {
  readonly name: string;
  source(calls: readonly ProbeNestedCall[]): string;
}

/**
 * Цель, модель которой инструментов НЕ зовёт (aider): пробные скрипты
 * запускает сама цель своей командой, и их вывод приходит к модели уже ПЕРВЫМ
 * запросом. Так меряются слои, которые обязаны подействовать в процессе цели
 * (переменная, хук); чтение запрещённого файла так не измерить — строка
 * «нативного» права у такой цели остаётся «нет рецепта».
 */
interface SelfRunProbeRecipe extends ProbeRecipeBase {
  /** Запрос, которым цель сама исполняет `command` и отдаёт вывод модели. */
  selfRun(command: string): string;
  readonly shellTool?: undefined;
  readonly readTool?: undefined;
  readonly codeTool?: undefined;
}

interface ProbeRecipeBase {
  /** Диалект заглушки; он же ключ в `endpointConfig` каталога. */
  readonly apiKind: ProviderEndpointApiKind;
  /**
   * Неинтерактивный запуск с готовым промптом. `model` — модель, которой человек
   * работает в этом CLI (`humanModel`); нет её — флага модели нет, и цель берёт своё
   * умолчание.
   */
  args(prompt: string, model?: string): readonly string[];
  /**
   * Модель из СОБСТВЕННОГО конфига человека. Временный дом пробы этого конфига не
   * несёт, а от модели зависит форма запроса (codex на GPT-6 и на gpt-5.x шлёт
   * инструменты по-разному): проба обязана мерить ту форму, которую человек получит.
   */
  humanModel?(): string | undefined;
  /** Чем запрос вызывает пробную слэш-команду. */
  readonly commandPrompt: string;
  /**
   * Запуск, в котором команда — не текст запроса, а свой флаг (`opencode run
   * --command <имя>`). Не задан — команда уходит запросом через `args`.
   */
  commandArgs?(name: string): readonly string[];
  /** Окружение запуска сверх адреса заглушки: то, что человек даёт CLI диалогом. */
  readonly env?: Readonly<Record<string, string>>;
  /** Подготовить временный дом до запуска: снять мастера первого запуска и т.п. */
  prepare?(home: string, workdir: string): void;
  /**
   * Слои, чей каталог цель находит по профилю ОС, а не по `HOME`: временный дом
   * пробы их подменить не может, и цель читала бы настоящий дом человека.
   * Строка такого слоя — «не проверено», а не красный перенос.
   */
  realHomeLayers?(scope: EnvScope): readonly ProbeLayer[];
}

/**
 * Инструмент цели в сценарии заглушки: имя И СБОРКА аргументов.
 *
 * Пары «поле → значение» здесь не хватило, и это выяснила живая проба
 * 22.09.2026 на `codex-cli 0.155.1`: у него нет ни инструмента `shell`
 * (единственная оболочка зовётся `exec_command`), ни инструмента чтения вовсе —
 * файл читается той же оболочкой. Значит из одного и того же «прочитай вот
 * этот путь» разные CLI собирают РАЗНЫЕ вызовы, и собрать их может только сам
 * рецепт.
 */
interface ProbeTool {
  readonly name: string;
  /**
   * Аргументы вызова. `workdir` — рабочий каталог прогона; он здесь потому, что
   * у цели вроде `qwen` чтение принимает ТОЛЬКО абсолютный путь, а имя файла
   * вызов получает голым. Цели, которой каталог не нужен, второй параметр
   * просто не объявляет.
   */
  call(argument: string, workdir: string): Record<string, unknown>;
}

export const PROBE_RECIPES: Readonly<Record<string, ProbeRecipe>> = {
  aider: {
    // Модель у aider инструментов не зовёт (правки — текстом по формату), а
    // команду оболочки из ответа он под `--yes-always` отклоняет сам —
    // `explicit_yes_required` (исходник 0.86.2, 09.10.2026). Зато `/test <команда>`
    // в `--message` исполняется ДО модели его же процессом (`cmd_run`, окружение —
    // уже с подгруженным `.env`) и при ненулевом коде уходит модели текстом
    // первого запроса. Адрес и модель — тремя переменными `endpointConfig`, как
    // у контура; argv — тот же, что у одиночного запуска панели.
    apiKind: 'openai-compat',
    args: (prompt) => aiderOneShotArgs(prompt),
    selfRun: (command) => `/test ${command}`,
    env: aiderOneShotEnv(),
    commandPrompt: '/agentdeck-probe-command',
  },
  claude: {
    apiKind: 'anthropic',
    // `--allowedTools` разрешает ДВА инструмента, без которых проба слепа: без
    // них печатный режим откажет в вызове сам, и «хук заблокировал» стало бы
    // неотличимо от «до хука не дошло». Запрет пробного права при этом остаётся
    // в силе: правила `deny` у Claude Code сильнее любых разрешений.
    args: (prompt) => ['-p', prompt, '--output-format', 'json', '--allowedTools', 'Bash,Read'],
    shellTool: { name: 'Bash', call: (command) => ({ command }) },
    readTool: { name: 'Read', call: (path) => ({ file_path: path }) },
    commandPrompt: '/agentdeck-probe-command',
    prepare: (home) => {
      // Мастер первого запуска в пустом доме спросил бы про доверие к каталогу и
      // повис бы без ответа. Файл лежит РЯДОМ с домом, а не внутри него — так
      // его ищет сам CLI.
      //
      // ДОПИСЫВАЕМ, а не создаём заново: в этот же файл эмиттер только что
      // положил пробный MCP-сервер, и запись целиком стёрла бы его — проба
      // краснела бы на слое MCP от собственной подготовки.
      // Путь — по правилу самого CLI: при заданном `CLAUDE_CONFIG_DIR` файл
      // лежит ВНУТРИ каталога (`claude-paths.mcp-config.test.ts`), и проба
      // задаёт эту переменную. Сосед `~/.claude.json` здесь не читался бы вовсе,
      // а вместе с ним не читался бы и пробный MCP-сервер.
      const path = join(home, '.claude', '.claude.json');
      let current: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
        if (parsed && typeof parsed === 'object') current = parsed as Record<string, unknown>;
      } catch {
        current = {};
      }
      writeFileSync(
        path,
        JSON.stringify({
          ...current,
          hasCompletedOnboarding: true,
          bypassPermissionsModeAccepted: true,
          projects: (current.projects as Record<string, unknown> | undefined) ?? {},
        }),
        'utf8',
      );
    },
  },
  codex: {
    apiKind: 'openai-compat',
    // `exec` — задокументированный неинтерактивный запуск. `--skip-git-repo-check`
    // обязателен: временный дом пробы репозиторием не является, а без флага этот
    // CLI вне git отказывается работать вовсе.
    // Модель — та, которой работает человек (`model` его config.toml), иначе умолчание CLI:
    // от неё зависит форма запроса. На моделях GPT-6 `codex-cli 0.169.0` кладёт инструменты
    // не в `tools`, а элементом `additional_tools` в `input`, оболочку зовёт кодом через
    // `exec`, а инструменты MCP откладывает (код пробы находит их в `ALL_TOOLS`); на gpt-5.x
    // остаётся прежняя форма — `tools` с `exec_command`. Обе понимают заглушка и сценарий
    // (`declaredTools`, `codeTool`, `codexExecSource`). Флагом, а не конфигом: конфиг
    // временного дома — то, что проба меряет.
    args: (prompt, model) => [
      'exec',
      '--skip-git-repo-check',
      ...(model ? ['-m', model] : []),
      prompt,
    ],
    humanModel: () => codexConfiguredModel(codexHome()),
    // Имена сняты ЖИВЫМ прогоном 22.09.2026 (`codex-cli 0.155.1`), а не взяты из
    // чужой документации: оболочка у него зовётся `exec_command` и ждёт команду
    // СТРОКОЙ в поле `cmd`. Вызов `shell` он отвергает — `unsupported call: shell`.
    shellTool: { name: 'exec_command', call: (cmd) => ({ cmd }) },
    // Инструмента чтения у codex НЕТ ВОВСЕ — файл читается той же оболочкой.
    readTool: { name: 'exec_command', call: (path) => ({ cmd: readFileCommand(path) }) },
    // На моделях GPT-6 (`codex-cli 0.169.0`, живой снимок 16.11.2026) функции
    // `exec_command` у модели нет: есть свободный инструмент `exec`, который исполняет
    // JavaScript, а оболочка зовётся из него — `await tools.exec_command({ cmd })`.
    // Вызовы идут по очереди, каждый в своём `try`: отказ первого (хук) не должен
    // съесть два остальных. Строки — через JSON: это и литерал JavaScript.
    codeTool: { name: 'exec', source: codexExecSource },
    commandPrompt: '/agentdeck-probe-command',
    prepare: prepareCodexHome,
    // Личный каталог скиллов `~/.agents/skills` codex на Windows берёт из профиля
    // ОС мимо `HOME`/`USERPROFILE` (живая проба 07.10.2026, codex-cli 0.160):
    // скилл из временного дома он не увидит. Проектный `.agents/skills` лежит в
    // рабочем каталоге пробы и подменяется честно.
    realHomeLayers: (scope) =>
      process.platform === 'win32' && scope === 'global' ? ['skill'] : [],
  },
  qwen: {
    // Из ДВУХ протоколов каталога взят Anthropic: на нём говорит заглушка, и
    // живой прогон 22.09.2026 (`qwen 0.24.3`) показал, что цель выбирает его по
    // ОДНИМ переменным окружения, без флага `--auth-type`, — то есть ровно по
    // тому, что панель ей и пишет.
    args: (prompt) => ['-y', '-p', prompt],
    apiKind: 'anthropic',
    // `-y` — единственный способ дать этой цели выполнить вызов в headless: и
    // `--allowed-tools run_shell_command`, и `permissions.allow` в настройках
    // оставляют «requires user approval but cannot execute in non-interactive
    // mode» (оба проверены живьём). В отличие от codex, ЦЕНЫ у этого флага нет:
    // запрет он не снимает — тот же прогон под `-y` с правилом
    // `read_file(*)` дал отказ «Matching deny rule», а оболочка при этом
    // отработала. Появись у qwen обратное поведение — строка права ослепнет, и
    // менять придётся вместе с ним.
    shellTool: { name: 'run_shell_command', call: (command) => ({ command }) },
    // Имена и форма аргументов сняты живым прогоном: у чтения поле `file_path`
    // (не `absolute_path` родителя-форка), и путь принимается ТОЛЬКО
    // абсолютный — «File path must be absolute». Относительное имя цель
    // отвергает ошибкой, а ошибка чтения по негативу выглядела бы как
    // сработавший запрет: зелёное право там, где его не проверяли.
    readTool: { name: 'read_file', call: (path, workdir) => ({ file_path: join(workdir, path) }) },
    commandPrompt: '/agentdeck-probe-command',
  },
  gemini: {
    // Адрес — теми же тремя переменными `endpointConfig`, что панель пишет в
    // `.gemini/.env`. Имена и аргументы сняты живой пробой 10.10.2026 (gemini
    // 0.63.0) из списка, который он шлёт модели: `run_shell_command {command}`,
    // `read_file {file_path}`. Доверие каталогу — переменной
    // `GEMINI_CLI_TRUST_WORKSPACE`, как у агента панели: без доверия `-p`
    // отказывает сразу. Не флагом `--skip-trust`: с ним CLI работает, но
    // проектный `.gemini/settings.json` не читает вовсе — проектный MCP выходил
    // красным про пробу, а не про перенос (живая проба 10.10.2026).
    apiKind: 'google',
    args: (prompt) => ['-y', '-p', prompt],
    env: { GEMINI_CLI_TRUST_WORKSPACE: 'true' },
    shellTool: { name: 'run_shell_command', call: (command) => ({ command }) },
    readTool: { name: 'read_file', call: (path, workdir) => ({ file_path: join(workdir, path) }) },
    commandPrompt: '/agentdeck-probe-command',
    prepare: prepareGeminiHome,
  },
  opencode: {
    // Адрес — окружением прогона контура (`runEndpoint`, `OPENCODE_CONFIG_CONTENT`),
    // диалект `/chat/completions`. `--auto` одобряет всё, что НЕ запрещено явно:
    // запрет `permission` он не снимает. Команда — флагом `--command <имя>`.
    apiKind: 'openai-compat',
    args: (prompt) => ['run', '--auto', prompt],
    commandArgs: (name) => ['run', '--auto', '--command', name],
    shellTool: {
      name: 'bash',
      call: (command) => ({ command, description: 'agentdeck probe' }),
    },
    readTool: { name: 'read', call: (path, workdir) => ({ filePath: join(workdir, path) }) },
    commandPrompt: 'agentdeck-probe-command',
  },
  continue: {
    // Адрес — своей записью в списке моделей `config.yaml` (тот же код, что у
    // контура), диалект `/chat/completions`. Имена и аргументы инструментов сняты
    // живой пробой 09.10.2026 (cn 1.5.47) из списка, который он шлёт модели:
    // `Bash {command}`, `Read {filepath}` — без подчёркивания.
    apiKind: 'openai-compat',
    // `--allow Bash` — оболочка в headless без него спрашивала бы и отказывала.
    // Не `--auto` («all tools allowed» по его справке): строка права мерила бы
    // флаг пробы, а не перенос.
    args: (prompt) => ['-p', '--allow', 'Bash', prompt],
    shellTool: { name: 'Bash', call: (command) => ({ command }) },
    readTool: { name: 'Read', call: (path) => ({ filepath: path }) },
    commandPrompt: '/agentdeck-probe-command',
  },
  goose: {
    // Адрес — окружением прогона контура (`runEndpoint`: `OPENAI_HOST` +
    // `OPENAI_BASE_PATH`), диалект `/chat/completions`. Режим не задаётся: флаг
    // режима у `run` нет, а `GOOSE_MODE` окружением перекрыл бы перенесённый
    // режим — строка права мерила бы пробу, а не перенос.
    apiKind: 'openai-compat',
    args: (prompt) => ['run', '--no-session', '-q', '-t', prompt],
    // Имена сняты живой пробой 09.10.2026 (goose 1.54.0) из списка, который он
    // шлёт модели: `shell {command}`, `edit`, `write`, `tree` — без приставки
    // расширения. Инструмента чтения нет: `developer__text_editor` он отвергает
    // («was not advertised for this model turn»), файл читается оболочкой.
    shellTool: { name: 'shell', call: (command) => ({ command }) },
    readTool: { name: 'shell', call: (path) => ({ command: readFileCommand(path) }) },
    commandPrompt: '/agentdeck-probe-command',
  },
};

/**
 * Прочитать файл ОБОЛОЧКОЙ — для цели, у которой своего инструмента чтения нет.
 *
 * Через node, а не `cat`/`type`: оболочка у каждого CLI своя (у codex на Windows
 * это может быть и `cmd.exe`, и PowerShell), а node один и тот же везде — ровно
 * то же решение, по которому пробная переменная печатается скриптом, а не `echo`.
 */
function readFileCommand(path: string): string {
  return `node -e "process.stdout.write(require('fs').readFileSync('${path}','utf8'))"`;
}

/**
 * Вход `exec` codex: каждый пробный вызов — `await tools[<имя>](<аргументы>)`, вывод
 * уходит модели через `text()`. Ни одной строки пути в коде не собирается руками —
 * всё через `JSON.stringify`, иначе обратный слэш Windows сломал бы литерал.
 *
 * Последней строкой код печатает имена из `ALL_TOOLS`. Инструменты MCP на GPT-6 codex
 * откладывает: в описании `exec` их нет, но описание само говорит, что отложенные
 * лежат в `tools` и перечислены в `ALL_TOOLS` (снимок 16.11.2026, `codex-cli 0.169.0`).
 * Это тот же список, по которому модель их находит, — значит, и свидетельство то же,
 * что имя в `tools` у прежней формы. Имя пробного инструмента в коде не пишется: иначе
 * его нашли бы в самом коде, который следующий запрос несёт в истории.
 */
export function codexExecSource(calls: readonly ProbeNestedCall[]): string {
  return [
    ...calls.map(
      (call) =>
        `try { const r = await tools[${JSON.stringify(call.name)}](${JSON.stringify(call.input)}); ` +
        `text(typeof r === 'string' ? r : (r?.output ?? JSON.stringify(r))); } ` +
        `catch (e) { text(String(e)); }`,
    ),
    `try { text(${JSON.stringify(PROBE_MARKS.toolsSeen)} + ALL_TOOLS.map((t) => t.name).join(',')); } ` +
      `catch (e) { text(String(e)); }`,
  ].join('\n');
}

/**
 * Модель, которой человек работает в codex: `model` его `config.toml`, а при выбранном
 * `profile` — `model` этого профиля (профиль перекрывает корень, как у самого CLI). Нет
 * файла, ключа или файл не читается — `undefined`: проба идёт умолчанием CLI, а не падает.
 */
export function codexConfiguredModel(dir: string): string | undefined {
  const path = join(dir, 'config.toml');
  if (!existsSync(path)) return undefined;
  let config: Record<string, unknown>;
  try {
    config = parseToml(readFileSync(path, 'utf8')) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const text = (value: unknown): string | undefined =>
    typeof value === 'string' && value.trim() ? value.trim() : undefined;
  const profiles = config.profiles as
    | Record<string, Record<string, unknown> | undefined>
    | undefined;
  const profile = text(config.profile);
  return (profile ? text(profiles?.[profile]?.model) : undefined) ?? text(config.model);
}

/**
 * Снять у codex всё, что спросило бы человека, — его «мастер первого запуска».
 *
 * Без `approval_policy`/`sandbox_mode` он спрашивает разрешение на каждый вызов
 * и виснет без ответа, а без доверия рабочему каталогу — спрашивает и о нём.
 *
 * ЧТО ЭТО СТОИТ, и умолчать нельзя: `danger-full-access` снимает и принуждение
 * прав тоже. Строка «право» у этой цели от того не слепнет — панель обещает ей
 * уровень «текстом», и проба меряет его присутствием запрета в запросе, а не
 * отказом. Появится у codex настоящее принуждение прав — эта подготовка станет
 * подлогом, и снимать её придётся вместе с переходом строки на `enforced`.
 */
function prepareCodexHome(home: string, workdir: string): void {
  const path = join(home, '.codex', 'config.toml');
  // На проектном уровне эмиттер пишет в `.codex` рабочего каталога, и дома
  // `.codex` ещё нет: запись падала ENOENT, проба отвечала 500 (живая проба 10.10.2026).
  mkdirSync(dirname(path), { recursive: true });
  let text = existsSync(path) ? readFileSync(path, 'utf8') : '';
  // Регионом, а не перезаписью: в этом же файле эмиттер уже разложил пробный
  // MCP-сервер и пробную переменную окружения, и целая запись стёрла бы их —
  // проба краснела бы на двух слоях от собственной подготовки.
  text = spliceCodexTableRegion(
    text,
    stringifyToml({ projects: { [workdir]: { trust_level: 'trusted' } } }),
    'projects',
  );
  // `codex-cli 0.160` на старте клонирует каталог плагинов с GitHub
  // (`openai/plugins.git`) в свой дом. Дом пробы каждый раз новый, и на
  // медленной сети клон съедал весь срок прогона: проба кончалась `timed_out`, не
  // дойдя до модели (живая проба 10.10.2026). Плагины проба не меряет.
  text = spliceCodexTableRegion(text, stringifyToml({ features: { plugins: false } }), 'features');
  text = upsertCodexRootScalar(text, 'approval_policy', 'never');
  text = upsertCodexRootScalar(text, 'sandbox_mode', 'danger-full-access');
  writeFileSync(path, text, 'utf8');
}

/**
 * Выбрать Gemini вход ключом API — единственный способ, при котором он идёт по
 * `GOOGLE_GEMINI_BASE_URL` (`providers/catalog/gemini-contour.ts`). Без него CLI
 * сам выбирает `gateway` и падает «Invalid auth method selected».
 *
 * Слиянием, а не перезаписью: на глобальном уровне эмиттер уже положил в этот
 * файл пробный MCP-сервер и запрет — целая запись стёрла бы оба слоя.
 */
function prepareGeminiHome(home: string): void {
  const path = join(home, '.gemini', 'settings.json');
  mkdirSync(dirname(path), { recursive: true });
  const settings = existsSync(path)
    ? (JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>)
    : {};
  const security = (settings.security ?? {}) as Record<string, unknown>;
  const auth = (security.auth ?? {}) as Record<string, unknown>;
  settings.security = { ...security, auth: { ...auth, selectedType: 'gemini-api-key' } };
  writeFileSync(path, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
}
