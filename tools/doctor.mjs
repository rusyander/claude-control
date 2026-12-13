/**
 * Проверка окружения перед запуском: `pnpm run doctor` или `node tools/doctor.mjs` (голое
 * `pnpm doctor` — встроенная команда pnpm, с 11.14 — своя диагностика pnpm; этот скрипт она не
 * запускает). Глобальный pnpm, что не переключается на прибитый, роняет и `pnpm run doctor` —
 * тогда только `node tools/doctor.mjs`.
 *
 * Одна команда на любой системе отвечает на вопрос «почему не работает».
 * Ничего не чинит и ничего не пишет на диск — только смотрит и объясняет (кроме пробы удаления
 * во временном каталоге: её каталоги убираются тут же).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir, platform, release } from 'node:os';
import { join, dirname } from 'node:path';
import { BRAND_SLUG, panelHomeDirPath, panelHomeFile } from '../apps/server/src/lib/brand.mjs';
import { keychainServiceNames } from '../apps/server/src/lib/keychain-names.mjs';
import { nodeVersionVerdict } from '../apps/server/src/lib/node-floor.mjs';
import { posixPathMatches } from '../apps/server/src/lib/path-lookup.mjs';
import { pnpmPinOf, pnpmSwitchVerdict } from '../apps/server/src/lib/pnpm-switch.mjs';
import { PROVIDER_CLI_NAMES } from '../apps/server/src/lib/provider-cli-names.mjs';
import { probeRmSync } from '../packages/fs-repair/src/rm-sync.mjs';

const OS_NAME = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' }[platform()] ?? platform();

const results = [];
const add = (status, title, detail) => results.push({ status, title, detail });

const ok = (title, detail) => add('ok', title, detail);
const warn = (title, detail) => add('warn', title, detail);
const fail = (title, detail) => add('fail', title, detail);

// === Node === (граница и её причины — apps/server/src/lib/node-floor.mjs, там же тест)
const nodeVerdict = nodeVersionVerdict(process.versions.node);
add(nodeVerdict.status, `Node.js ${process.versions.node}`, nodeVerdict.detail);

// === Удаление файлов: Node 23.0–24.13 на Windows молча не удаляет нелатинские пути ===
//
// Проба та же, что у сервера и ядра на старте (`packages/fs-repair`): настоящее удаление во
// временном каталоге и чтение назад; свои каталоги проба убирает сама. Не блокирует: панель
// чинит удаление у себя в процессе.
const RM_FAULTS = {
  'non-ascii': 'пути с нелатинскими буквами (молча)',
  'dir-link': 'ссылки на каталоги (битую оставляет молча, живую без recursive — с ошибкой)',
};
const rmProbe = probeRmSync();
if (rmProbe.state === 'healthy') {
  ok('Удаление файлов (fs.rmSync) работает, в том числе с нелатинскими путями');
} else if (rmProbe.state === 'broken') {
  warn(
    `Node.js ${process.versions.node}: fs.rmSync не удаляет ${rmProbe.faults.map((f) => RM_FAULTS[f]).join(' и ')}`,
    'Панель, ядро и команды pnpm из tools/ чинят это у себя в процессе (удаление поштучно). Рекомендуется Node 22 LTS или 24.14+.',
  );
} else {
  warn(
    'Проверить удаление файлов не удалось',
    `${rmProbe.reason ?? 'временный каталог недоступен'} — панель оставит стандартное удаление Node.`,
  );
}

// === Провайдеры: какой выбран и чьи CLI есть в PATH ===
//
// Claude Code — провайдер по умолчанию, но не обязательный: панель стартует и
// работает с другим CLI (Qwen Code, Codex, …), а её данные тогда лежат в
// `~/.agentdeck/data`. Поэтому отсутствие Claude блокирует запуск только когда
// работать не с чем вовсе — ни Claude, ни другого CLI.
const configDir = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');
const configSource = process.env.CLAUDE_CONFIG_DIR
  ? 'из CLAUDE_CONFIG_DIR'
  : 'по домашнему каталогу';
const hasConfigDir = existsSync(configDir);
const chosenId = readChosenProvider();
const chosen = PROVIDER_CLI_NAMES.find((item) => item.id === chosenId) ?? PROVIDER_CLI_NAMES[0];
// Чужие CLI только ищем в PATH, `--version` не спрашиваем — как и панель
// (`providers/detect/detect.ts`): незнакомый CLI может зависнуть на первом запуске.
const foundOthers = PROVIDER_CLI_NAMES.filter(
  (item) => item.id !== 'claude' && whichCli(item) !== undefined,
);

// === Claude Code в PATH ===
const claudeBinary = platform() === 'win32' ? 'claude.cmd' : 'claude';
let claudeVersion;
try {
  // На Windows `.cmd` запускается только через оболочку, а передавать при этом
  // отдельный массив аргументов Node не даёт (DEP0190) — поэтому одной строкой.
  claudeVersion =
    platform() === 'win32'
      ? execFileSync(`${claudeBinary} --version`, {
          encoding: 'utf8',
          timeout: 20_000,
          shell: true,
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim()
      : execFileSync(claudeBinary, ['--version'], {
          encoding: 'utf8',
          timeout: 20_000,
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();

  ok(`Claude Code найден: ${claudeVersion}`);
} catch {
  const others = foundOthers.map((item) => item.name).join(', ');
  (chosen.id !== 'claude' || foundOthers.length > 0 ? warn : fail)(
    'Claude Code не найден в PATH',
    foundOthers.length > 0
      ? `Панель будет работать с другим CLI: найдены ${others}. Выберите его в мастере первого запуска или в Настройках → Провайдеры.`
      : `Панель запускает его командой «${claudeBinary}». Установите Claude Code или другой поддерживаемый CLI и убедитесь, что команда работает в терминале.`,
  );
}

// === Выбранный провайдер ===
if (chosen.id !== 'claude') {
  const path = whichCli(chosen);
  if (path) ok(`Выбранный провайдер: ${chosen.name} — CLI найден`, path);
  else
    (foundOthers.length > 0 || claudeVersion ? warn : fail)(
      `Выбранный провайдер: ${chosen.name} — CLI «${cliName(chosen)}» не найден в PATH`,
      'Разделы конфигурации работают с файлами и без него; чат и ассистент — нет. Установите CLI или выберите другого провайдера в Настройках → Провайдеры.',
    );
}

// === Каталог конфигурации Claude ===
const claudeOptional = chosen.id !== 'claude' || foundOthers.length > 0;
if (hasConfigDir) {
  ok(`Каталог конфигурации Claude найден ${configSource}`, configDir);
} else {
  (claudeOptional ? warn : fail)(
    `Каталог конфигурации Claude не найден: ${configDir}`,
    claudeOptional
      ? `Для работы с другим CLI он не нужен: данные панели будут в ${join(panelHomeDirPath(), 'data')}. Каталог появится сам, если позже установить и запустить Claude Code.`
      : 'Запустите Claude Code хотя бы раз — каталог создаётся при первом запуске. Если он в нестандартном месте, задайте CLAUDE_CONFIG_DIR.',
  );
}

if (hasConfigDir) checkClaudeFiles();

// === Порты ===
const ports = [
  ['API', Number(process.env.PORT ?? 5178)],
  ['интерфейс', Number(process.env.WEB_PORT ?? 8888)],
];

for (const [label, port] of ports) {
  const busy = await isPortBusy(port);
  if (busy) {
    warn(
      `Порт ${port} (${label}) занят`,
      `Освободите его или задайте другой: ${label === 'API' ? 'PORT' : 'WEB_PORT'}=<номер>.`,
    );
  } else {
    ok(`Порт ${port} (${label}) свободен`);
  }
}

// === Зависимости ===
if (existsSync(join(process.cwd(), 'node_modules'))) ok('Зависимости установлены');
else fail('Зависимости не установлены', 'Выполните: pnpm install');

// === pnpm: глобальный переключается на прибитый в packageManager ===
//
// Версия спрашивается из домашнего каталога: там пин проекта не действует, и отвечает сам
// глобальный pnpm, а не прибитый, на который он переключился бы. Граница и причины —
// apps/server/src/lib/pnpm-switch.mjs, там же тест.
const pnpmPin = pnpmPinOf(readRootPackageManager());
if (pnpmPin) {
  let globalPnpm;
  try {
    globalPnpm = execFileSync(platform() === 'win32' ? 'pnpm.cmd --version' : 'pnpm --version', {
      cwd: homedir(),
      encoding: 'utf8',
      timeout: 20_000,
      shell: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    globalPnpm = undefined;
  }
  const verdict = pnpmSwitchVerdict(globalPnpm, pnpmPin);
  add(verdict.status, verdict.title, verdict.detail);
}

// === Длинные пути Windows: без них параллельные копии показывают ложные удаления ===
//
// Замерено 2 сентября 2026 на живом прогоне в рабочем репозитории: агент внутри копии
// получал «could not open directory …: Filename too long» и видел настоящие
// файлы УДАЛЁННЫМИ, а `git add -A` в такой копии записал бы эти удаления.
// Панель включает ключ в конфиге каждого репозитория, где заводит копию, но
// защищает это только те репозитории и только после первой копии — общесистемная
// настройка шире и делается один раз, поэтому о ней и говорим.
if (platform() === 'win32') {
  const registryOn = (() => {
    try {
      const out = execFileSync(
        'reg',
        ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\FileSystem', '/v', 'LongPathsEnabled'],
        { encoding: 'latin1', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] },
      );
      return /LongPathsEnabled\s+REG_DWORD\s+0x1/i.test(out);
    } catch {
      return false;
    }
  })();

  const gitOn = (() => {
    try {
      return (
        execFileSync('git', ['config', '--get', 'core.longpaths'], {
          encoding: 'utf8',
          timeout: 10_000,
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim() === 'true'
      );
    } catch {
      return false;
    }
  })();

  if (registryOn || gitOn) {
    ok(
      'Длинные пути разрешены',
      [registryOn && 'настройкой Windows', gitOn && 'ключом git core.longpaths']
        .filter(Boolean)
        .join(' и '),
    );
  } else {
    warn(
      'Длинные пути не разрешены — параллельные копии будут показывать ложные удаления',
      'Выполните: git config --global core.longpaths true. Надёжнее — включить и в самой Windows: «Редактор локальной групповой политики» → Конфигурация компьютера → Административные шаблоны → Система → Файловая система → «Включить длинные пути Win32» (или HKLM\\SYSTEM\\CurrentControlSet\\Control\\FileSystem\\LongPathsEnabled = 1, нужны права администратора). Подробности в docs/TROUBLESHOOTING.ru.md → Параллельные копии показывают удалённые файлы.',
    );
  }
}

// === Место под телефонное приложение ===
// Нативная сборка оставляет объектные файлы внутри node_modules — гигабайты,
// которых нет ни в APK, ни в репозитории. Сборка убирает их за собой, но
// прерванная сборка или `--keep-build` могут их оставить.
if (existsSync(join(process.cwd(), 'apps', 'mobile', 'android'))) {
  const { mobileBuildFootprint, formatGb } = await import('./clean-mobile-build.mjs');
  const bytes = mobileBuildFootprint();
  if (bytes > 2 * 1024 ** 3) {
    warn(
      `Промежуточные файлы сборки телефона: ${formatGb(bytes)}`,
      'Это мусор нативной сборки внутри node_modules или в короткой копии сборки APK. Уберите: pnpm mobile:clean',
    );
  } else if (bytes > 0) {
    ok(`Промежуточные файлы сборки телефона: ${formatGb(bytes)}`);
  }
}

// === Вывод ===
const MARK = { ok: '✓', warn: '!', fail: '✗' };

console.log(`\nAgentDeck — проверка окружения\n${OS_NAME} ${release()}\n`);

for (const { status, title, detail } of results) {
  console.log(`${MARK[status]} ${title}`);
  if (detail) console.log(`   ${detail}`);
}

const failed = results.filter((r) => r.status === 'fail').length;
const warned = results.filter((r) => r.status === 'warn').length;

console.log(
  failed > 0
    ? `\nЗапустить не получится: ${failed} блокирующих. Исправьте отмеченное знаком ✗.`
    : warned > 0
      ? `\nЗапустится. Замечаний: ${warned} — они не мешают старту.`
      : '\nВсё готово: pnpm dev',
);

process.exit(failed > 0 ? 1 : 0);

/** Занят ли порт: пытаемся встать на него сами. */
async function isPortBusy(port) {
  const net = await import('node:net');

  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(true));
    server.once('listening', () => server.close(() => resolve(false)));
    server.listen(port, '127.0.0.1');
  });
}

/** Файлы и доступ Claude — только когда его каталог есть: иначе проверять нечего. */
function checkClaudeFiles() {
  // === Файлы конфигурации ===
  // `.claude.json` лежит ВНУТРИ каталога, когда тот задан переменной, и рядом с
  // ним, когда каталог домашний: правило CLI, проверенное живьём (см. комментарий
  // в `apps/server/src/lib/claude-paths/claude-paths.ts`). Проверять не тот файл — значит
  // говорить «отсутствует» про существующий и наоборот.
  const claudeJson = process.env.CLAUDE_CONFIG_DIR
    ? join(configDir, '.claude.json')
    : join(dirname(configDir), '.claude.json');

  for (const [name, path] of [
    ['settings.json', join(configDir, 'settings.json')],
    ['CLAUDE.md', join(configDir, 'CLAUDE.md')],
    ['.claude.json', claudeJson],
  ]) {
    if (existsSync(path)) ok(`${name} на месте`);
    else warn(`${name} отсутствует`, `Появится сам, когда вы что-нибудь настроите. Путь: ${path}`);
  }

  // === Доступ к аккаунту: главное различие между системами ===
  const credentialsFile = join(configDir, '.credentials.json');
  const panelFile = panelHomeFile('credentials.json');

  if (existsSync(panelFile)) {
    // Заданное вручную идёт первым и в самой панели — ради этого оно и есть.
    ok('Доступ: задан вручную', `${panelFile} — перебивает автоматический источник`);
  } else if (existsSync(credentialsFile)) {
    ok('Доступ: файл .credentials.json');
  } else if (platform() === 'darwin') {
    // Те же имена и в том же порядке, что ищет сервер: с нестандартным
    // каталогом запись названа с хешем каталога.
    const found = keychainServiceNames(configDir).find((service) => {
      try {
        const value = execFileSync('security', ['find-generic-password', '-s', service, '-w'], {
          encoding: 'utf8',
          timeout: 10_000,
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
        return value.startsWith('{');
      } catch {
        return false;
      }
    });

    if (found) {
      ok(`Доступ: связка ключей macOS («${found}»)`);
    } else {
      warn(
        'Доступ не найден ни файлом, ни в связке ключей',
        'Обычный чат и все разделы работают — не заработает только песочница. Три пути: войти командой «claude» в терминале; задать имя записи в AGENTDECK_KEYCHAIN_SERVICE; либо ввести доступ вручную в Настройках панели. Подробности в docs/SETUP.ru.md → Различия между системами.',
      );
    }
  } else {
    warn(
      'Доступ не найден',
      `Ожидался в ${credentialsFile}. Войдите командой «claude» в терминале либо задайте доступ вручную в Настройках панели — без него не заработает только песочница.`,
    );
  }
}

/** Выбранный провайдер из настроек панели; файла нет — Claude, как у самой панели. */
function readChosenProvider() {
  const candidates = [
    join(configDir, BRAND_SLUG, 'state.json'),
    join(panelHomeDirPath(), 'data', 'state.json'),
  ];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      const provider = JSON.parse(readFileSync(file, 'utf8'))?.settings?.provider;
      if (typeof provider === 'string') return provider;
    } catch {
      // Битый state.json — панель сама покажет; здесь считаем выбор по умолчанию.
    }
    return 'claude';
  }
  return 'claude';
}

function cliName(item) {
  return platform() === 'win32' ? item.windowsCommand : item.command;
}

/** Поле `packageManager` корневого package.json репозитория; не прочиталось — undefined. */
function readRootPackageManager() {
  try {
    return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
      .packageManager;
  } catch {
    return undefined;
  }
}

/** Первая копия CLI в PATH (`where` / обход PATH) или undefined. */
function whichCli(item) {
  // macOS и Linux — обходом PATH, как в самой панели: внешнего `which` в части
  // дистрибутивов нет, и доктор ругался бы на установленный CLI.
  if (platform() !== 'win32') return posixPathMatches(cliName(item))[0];
  try {
    const out = execFileSync('where', [cliName(item)], {
      encoding: 'utf8',
      timeout: 5_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const lines = out.split(/\r?\n/);
    return lines.find((line) => line.trim())?.trim();
  } catch {
    return undefined;
  }
}
