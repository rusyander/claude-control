import path from 'node:path';

// Обёртки — файлы Windows: пути их целей собираются по правилам win32 на любой ОС, чтобы
// разбор проверялся и в контейнере Linux.
const { dirname, extname, resolve } = path.win32;

/**
 * Разбор обёрток npm/pnpm/yarn на Windows, чтобы запускать их цель БЕЗ оболочки
 * (09 §spawn, P54). `.cmd` без оболочки с Node 20.12.2 — EINVAL (CVE-2024-27980), а через
 * cmd.exe многострочный промпт обрезается на первом переводе строки с кодом 0, `%ИМЯ%`
 * подставляется из окружения (F13). Обёртка лишь зовёт `node <скрипт> %*` или нативный
 * бинарь — ту же цель ядро запускает само, и argv доходит как есть.
 *
 * Перенос `apps/server/src/lib/win-shim.ts` (формы `.cmd`, сняты с машины) + новые формы
 * `.ps1` (npm кладёт их рядом; на машине с `PATHEXT` без `.CMD` первым находится `.ps1`).
 * Узнаётся только то, что реально пишут генераторы; всё остальное — `undefined`, и
 * вызывающий ОТКАЗЫВАЕТ: угадывать смысл чужого батника хуже честного отказа.
 */

export interface ShimTarget {
  /** `node` — запустить node со скриптом; `native` — сам бинарь. */
  kind: 'node' | 'native';
  /** Для `native` — путь к бинарю; для `node` — путь к скрипту. */
  target: string;
  /** Флаги node перед скриптом. */
  nodeFlags: string[];
  /** `NODE_PATH`, который обёртка выставила бы сама (pnpm). */
  nodePath?: string;
  /**
   * Лаунчер самого npm (`npm.cmd`/`npx.cmd`/`.ps1` из установки node): перед запуском он зовёт
   * `node <script>` за глобальным префиксом и берёт `<префикс>\<relative>`, если такой файл есть
   * (npm, обновлённый `npm i -g npm`). Разбор чистый — спросить префикс решает вызывающий.
   */
  prefixProbe?: { script: string; relative: string };
}

const FLAGS = String.raw`((?:-[^\s"%^&|<>!]*\s+)*)`;
const TARGET = String.raw`([^"%^&|<>!\r\n]+)`;
const NPM_PROG = new RegExp(
  String.raw`(?:^|&\s*)"%_prog%"\s+${FLAGS}"%dp0%\\${TARGET}"\s+%\*$`,
  'i',
);
const NPM_DIRECT = new RegExp(String.raw`^"%dp0%\\${TARGET}"\s+%\*$`, 'i');
/** Самоустановка pnpm над нативным бинарём: `@SETLOCAL` и одна строка `@"%~dp0\<цель>"   %*`. */
const DP0_DIRECT = new RegExp(String.raw`^"%~dp0\\${TARGET}"\s+%\*$`, 'i');
const LEGACY = new RegExp(
  String.raw`^(?:"%~dp0\\node\.exe"|node)\s+${FLAGS}"%~dp0\\${TARGET}"\s+%\*$`,
  'i',
);
const NODE_PATH_SET = /^SET "NODE_PATH=([^"%]*)"$/i;
/** `$new_node_path="…"` обёртки pnpm `.ps1`; ветка не-Windows пишет POSIX-путь с `/`. */
const PS_NODE_PATH_SET = /^\$new_node_path\s*=\s*"([^"$\x60]*)"$/i;

const PS_TARGET = String.raw`([^"$\x60\r\n]+)`;
const PS_NODE = new RegExp(
  String.raw`^&\s+"(?:\$basedir/node\$exe|node\$exe)"\s+${FLAGS}"\$basedir/${PS_TARGET}"\s+\$args$`,
  'i',
);
const PS_NATIVE = new RegExp(String.raw`^&\s+"\$basedir/${PS_TARGET}"\s+\$args$`, 'i');

function lines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^@/, ''))
    .filter(Boolean);
}

function flags(raw: string | undefined): string[] {
  return (raw ?? '').split(/\s+/).filter(Boolean);
}

function nativeTarget(
  dir: string,
  relative: string,
  isFile: (path: string) => boolean,
): ShimTarget | undefined {
  const binary = resolve(dir, relative.replace(/\//g, '\\'));
  const ext = extname(binary).toLowerCase();
  // Только то, что CreateProcess запускает сам; `.js` по ассоциации — не наше.
  if (ext === '.exe' || ext === '.com')
    return isFile(binary) ? { kind: 'native', target: binary, nodeFlags: [] } : undefined;
  if (ext !== '') return undefined;
  // Цель без расширения cmd.exe ищет по PATHEXT, где `.COM` и `.EXE` первые; дальше — батники
  // и ассоциации, их ядро без оболочки не запускает.
  const found = ['.com', '.exe'].map((add) => `${binary}${add}`).find((file) => isFile(file));
  return found ? { kind: 'native', target: found, nodeFlags: [] } : undefined;
}

/** Строка запуска лаунчера npm: `"%NODE_EXE%" "%NPM_CLI_JS%" %*` (у npx — `NPX_CLI_JS`). */
const NPM_LAUNCHER_RUN = /^"%NODE_EXE%"\s+"%(NP[MX])_CLI_JS%"\s+%\*$/i;

/**
 * Лаунчер npm `.cmd` ровно в том виде, в каком его пишет установщик node (npm 11, снят
 * 2026-11-29): строки после `lines()`, без комментария `::`. Пути — то, что достаёт разбор.
 */
function npmLauncherCmd(v: string, cli: string, prefixJs: string, override: string): string[] {
  return [
    'ECHO OFF',
    'SETLOCAL',
    'SET "NODE_EXE=%~dp0\\node.exe"',
    'IF NOT EXIST "%NODE_EXE%" (',
    'SET "NODE_EXE=node"',
    ')',
    `SET "NPM_PREFIX_JS=%~dp0\\${prefixJs}"`,
    `SET "${v}_CLI_JS=%~dp0\\${cli}"`,
    `FOR /F "delims=" %%F IN ('CALL "%NODE_EXE%" "%NPM_PREFIX_JS%"') DO (`,
    `SET "NPM_PREFIX_${v}_CLI_JS=%%F\\${override}"`,
    ')',
    `IF EXIST "%NPM_PREFIX_${v}_CLI_JS%" (`,
    `SET "${v}_CLI_JS=%NPM_PREFIX_${v}_CLI_JS%"`,
    ')',
    `"%NODE_EXE%" "%${v}_CLI_JS%" %*`,
  ];
}

/** Лаунчер npm `.ps1` (тот же установщик): все строки после `lines()`, кроме шебанга. */
function npmLauncherPs1(v: string, cli: string, prefixJs: string, override: string): string[] {
  const cliVar = `$${v}_CLI_JS`;
  const overrideVar = `$NPM_PREFIX_${v}_CLI_JS`;
  return [
    "Set-StrictMode -Version 'Latest'",
    '$NODE_EXE="$PSScriptRoot/node.exe"',
    'if (-not (Test-Path $NODE_EXE)) {',
    '$NODE_EXE="$PSScriptRoot/node"',
    '}',
    'if (-not (Test-Path $NODE_EXE)) {',
    '$NODE_EXE="node"',
    '}',
    `$NPM_PREFIX_JS="$PSScriptRoot/${prefixJs}"`,
    `${cliVar}="$PSScriptRoot/${cli}"`,
    '$NPM_PREFIX=(& $NODE_EXE $NPM_PREFIX_JS)',
    'if ($LASTEXITCODE -ne 0) {',
    'Write-Host "Could not determine Node.js install directory"',
    'exit 1',
    '}',
    `${overrideVar}="$NPM_PREFIX/${override}"`,
    `if (Test-Path ${overrideVar}) {`,
    `${cliVar}=${overrideVar}`,
    '}',
    'if ($MyInvocation.ExpectingInput) { # takes pipeline input',
    `$input | & $NODE_EXE ${cliVar} $args`,
    '} elseif (-not $MyInvocation.Line) { # used "-File" argument',
    `& $NODE_EXE ${cliVar} $args`,
    '} else { # used "-Command" argument',
    "if (($MyInvocation | Get-Member -Name 'Statement') -and $MyInvocation.Statement) {",
    `$${v}_ORIGINAL_COMMAND = $MyInvocation.Statement`,
    '} else {',
    `$${v}_ORIGINAL_COMMAND = (`,
    "[Management.Automation.InvocationInfo].GetProperty('ScriptPosition', [Reflection.BindingFlags] 'Instance, NonPublic')",
    ').GetValue($MyInvocation).Text',
    '}',
    '$NODE_EXE = $NODE_EXE.Replace("``", "````")',
    `${cliVar} = ${cliVar}.Replace("\`\`", "\`\`\`\`")`,
    `$${v}_COMMAND_ARRAY = [Management.Automation.Language.Parser]::ParseInput($${v}_ORIGINAL_COMMAND, [ref] $null, [ref] $null).`,
    'EndBlock.Statements.PipelineElements.CommandElements.Extent.Text',
    `$${v}_ARGS = ($${v}_COMMAND_ARRAY | Select-Object -Skip 1) -join ' '`,
    `Invoke-Expression "& \`"$NODE_EXE\`" \`"${cliVar}\`" $${v}_ARGS"`,
    '}',
    'exit $LASTEXITCODE',
  ];
}

/**
 * Лаунчер npm узнаётся только целиком: переменные часть пути достаются из своих строк, затем
 * текст обязан совпасть с формой генератора строка в строку (регистр — как у cmd, не важен).
 * Цель — встроенный `npm-cli.js` рядом с лаунчером; переопределение префиксом — `prefixProbe`.
 */
function npmLauncher(
  all: string[],
  dir: string,
  isFile: (path: string) => boolean,
  form: 'cmd' | 'ps1',
): ShimTarget | undefined {
  const pick = (re: RegExp) => all.map((line) => re.exec(line)?.[1]).find((x) => x !== undefined);
  const root = form === 'cmd' ? '%~dp0\\\\' : '\\$PSScriptRoot/';
  const v =
    form === 'cmd'
      ? pick(NPM_LAUNCHER_RUN)
      : pick(/^&\s+\$NODE_EXE\s+\$(NP[MX])_CLI_JS\s+\$args$/i);
  if (v === undefined) return undefined;
  const set = (name: string, base: string) =>
    form === 'cmd'
      ? pick(new RegExp(String.raw`^SET "${name}=${base}${TARGET}"$`, 'i'))
      : pick(new RegExp(String.raw`^\$${name}="${base}${PS_TARGET}"$`, 'i'));
  const cli = set(`${v}_CLI_JS`, root);
  const prefixJs = set('NPM_PREFIX_JS', root);
  const override = set(`NPM_PREFIX_${v}_CLI_JS`, form === 'cmd' ? '%%F\\\\' : '\\$NPM_PREFIX/');
  if (cli === undefined || prefixJs === undefined || override === undefined) return undefined;
  const expected = (form === 'cmd' ? npmLauncherCmd : npmLauncherPs1)(v, cli, prefixJs, override);
  const same =
    expected.length === all.length &&
    expected.every((line, i) => line.toLowerCase() === all[i]?.toLowerCase());
  if (!same) return undefined;
  const win = (rel: string) => rel.replace(/\//g, '\\');
  const script = resolve(dir, win(cli));
  if (!isFile(script)) return undefined;
  return {
    kind: 'node',
    target: script,
    nodeFlags: [],
    prefixProbe: { script: resolve(dir, win(prefixJs)), relative: win(override) },
  };
}

/** Разбор `.cmd`; `shimPath` — его полный путь (каталог даёт `%dp0%`). */
export function parseCmdShim(
  text: string,
  shimPath: string,
  isFile: (path: string) => boolean,
): ShimTarget | undefined {
  const dir = dirname(shimPath);
  const all = lines(text);
  // Лаунчер самого npm (установщик node) — своя форма, не cmd-shim: опознаётся по строке запуска.
  if (all.some((line) => NPM_LAUNCHER_RUN.test(line))) {
    const body = all.filter((line) => !line.startsWith('::'));
    return npmLauncher(body, dir, isFile, 'cmd');
  }
  const runs = all.filter((line) => /%\*$/.test(line));
  const dp0 = all.some((line) => /^SET dp0=%~dp0$/i.test(line));

  if (dp0 && runs.length === 1) {
    const prog = NPM_PROG.exec(runs[0] ?? '');
    const progs = all
      .map((line) => /^SET "_prog=([^"]*)"$/i.exec(line)?.[1])
      .filter((value): value is string => value !== undefined);
    const nodeOnly = progs.length > 0 && progs.every((p) => /^(?:%dp0%\\node\.exe|node)$/i.test(p));
    if (prog && nodeOnly) {
      const script = resolve(dir, prog[2] ?? '');
      return isFile(script)
        ? { kind: 'node', target: script, nodeFlags: flags(prog[1]) }
        : undefined;
    }
    const direct = NPM_DIRECT.exec(runs[0] ?? '');
    if (direct && progs.length === 0) return nativeTarget(dir, direct[1] ?? '', isFile);
    return undefined;
  }

  const direct = runs.length === 1 ? DP0_DIRECT.exec(runs[0] ?? '') : null;
  if (direct) {
    // Ровно две строки генератора: любая лишняя команда меняла бы смысл запуска.
    const onlyShim = all.every((line) => line === runs[0] || /^SETLOCAL$/i.test(line));
    return onlyShim ? nativeTarget(dir, direct[1] ?? '', isFile) : undefined;
  }

  if (runs.length === 0 || runs.length > 2) return undefined;
  const parsed = runs.map((line) => LEGACY.exec(line));
  if (parsed.some((match) => !match)) return undefined;
  const [first] = parsed;
  if (!first || parsed.some((m) => m?.[1] !== first[1] || m?.[2] !== first[2])) return undefined;
  const script = resolve(dir, first[2] ?? '');
  if (!isFile(script)) return undefined;
  const nodePaths = all
    .map((line) => NODE_PATH_SET.exec(line)?.[1])
    .filter((value): value is string => value !== undefined);
  if (all.some((line) => /NODE_PATH/i.test(line)) && nodePaths.length !== 1) return undefined;
  return {
    kind: 'node',
    target: script,
    nodeFlags: flags(first[1]),
    ...(nodePaths[0] !== undefined ? { nodePath: nodePaths[0] } : {}),
  };
}

/**
 * Разбор `.ps1` npm (cmd-shim): ветки `& "$basedir/node$exe" … $args` и `& "node$exe" …`
 * обязаны звать один скрипт с одними флагами; нативная цель — `& "$basedir/x.exe" $args`.
 * Строки `$input | & …` (ввод из конвейера) — те же цели, разбираются наравне.
 */
export function parsePs1Shim(
  text: string,
  shimPath: string,
  isFile: (path: string) => boolean,
): ShimTarget | undefined {
  const dir = dirname(shimPath);
  const all = lines(text);
  if (all.some((line) => /^&\s+\$NODE_EXE\s+\$NP[MX]_CLI_JS\s+\$args$/i.test(line))) {
    return npmLauncher(
      all.filter((line) => !line.startsWith('#!')),
      dir,
      isFile,
      'ps1',
    );
  }
  const runs = all
    .map((line) => line.replace(/^\$input\s*\|\s*/i, ''))
    .filter((line) => /^&\s/.test(line));
  if (runs.length === 0) return undefined;
  const nodes = runs.map((line) => PS_NODE.exec(line));
  if (nodes.every(Boolean)) {
    const [first] = nodes;
    if (!first || nodes.some((m) => m?.[1] !== first[1] || m?.[2] !== first[2])) return undefined;
    const script = resolve(dir, (first[2] ?? '').replace(/\//g, '\\'));
    if (!isFile(script)) return undefined;
    // NODE_PATH pnpm (F-115): ровно одно присваивание Windows-ветки, как у `.cmd`; иначе отказ.
    const nodePaths = all
      .map((line) => PS_NODE_PATH_SET.exec(line)?.[1])
      .filter((value): value is string => value !== undefined && !value.startsWith('/'));
    if (all.some((line) => /\$new_node_path\s*=/i.test(line)) && nodePaths.length !== 1)
      return undefined;
    return {
      kind: 'node',
      target: script,
      nodeFlags: flags(first[1]),
      ...(nodePaths[0] !== undefined ? { nodePath: nodePaths[0] } : {}),
    };
  }
  const natives = runs.map((line) => PS_NATIVE.exec(line));
  if (!natives.every(Boolean)) return undefined;
  const target = natives[0]?.[1] ?? '';
  if (natives.some((m) => m?.[1] !== target)) return undefined;
  return nativeTarget(dir, target, isFile);
}
