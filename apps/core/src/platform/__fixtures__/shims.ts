/**
 * Обёртки ровно в том виде, в каком их пишет npm `cmd-shim` (сняты с установленных здесь
 * обёрток 2026-10-28) — тест разбирает настоящий формат, а не придуманный.
 * `rel` — путь цели от каталога обёртки, через `\` для .cmd и `/` для .ps1.
 */

export function npmCmdShim(rel: string): string {
  return [
    '@ECHO off',
    'GOTO start',
    ':find_dp0',
    'SET dp0=%~dp0',
    'EXIT /b',
    ':start',
    'SETLOCAL',
    'CALL :find_dp0',
    '',
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ') ELSE (',
    '  SET "_prog=node"',
    '  SET PATHEXT=%PATHEXT:;.JS;=;%',
    ')',
    '',
    `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${rel}" %*`,
    '',
  ].join('\r\n');
}

/** Обёртка npm над нативным файлом (как у CLI, поставляющих .exe в пакете). */
export function npmCmdNativeShim(rel: string): string {
  return [
    '@ECHO off',
    'GOTO start',
    ':find_dp0',
    'SET dp0=%~dp0',
    'EXIT /b',
    ':start',
    'SETLOCAL',
    'CALL :find_dp0',
    `"%dp0%\\${rel}"   %*`,
    '',
  ].join('\r\n');
}

export function npmPs1Shim(rel: string): string {
  const call = (node: string) => `& "${node}"  "$basedir/${rel}" $args`;
  return [
    '#!/usr/bin/env pwsh',
    '$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent',
    '',
    '$exe=""',
    'if ($PSVersionTable.PSVersion -lt "6.0" -or $IsWindows) {',
    '  $exe=".exe"',
    '}',
    '$ret=0',
    'if (Test-Path "$basedir/node$exe") {',
    '  if ($MyInvocation.ExpectingInput) {',
    `    $input | ${call('$basedir/node$exe')}`,
    '  } else {',
    `    ${call('$basedir/node$exe')}`,
    '  }',
    '  $ret=$LASTEXITCODE',
    '} else {',
    '  if ($MyInvocation.ExpectingInput) {',
    `    $input | ${call('node$exe')}`,
    '  } else {',
    `    ${call('node$exe')}`,
    '  }',
    '  $ret=$LASTEXITCODE',
    '}',
    'exit $ret',
    '',
  ].join('\n');
}

/**
 * Обёртка pnpm (`node_modules/.bin/tsc.CMD`, снята 2026-10-28): `NODE_PATH` выставляется сама,
 * ветка ELSE дописывает `%NODE_PATH%` — разбор берёт только значение без подстановки.
 */
export function pnpmCmdShim(rel: string, nodePath: string): string {
  return [
    '@SETLOCAL',
    '@IF NOT DEFINED NODE_PATH (',
    `  @SET "NODE_PATH=${nodePath}"`,
    ') ELSE (',
    `  @SET "NODE_PATH=${nodePath};%NODE_PATH%"`,
    ')',
    '@IF EXIST "%~dp0\\node.exe" (',
    `  "%~dp0\\node.exe"  "%~dp0\\${rel}" %*`,
    ') ELSE (',
    '  @SET PATHEXT=%PATHEXT:;.JS;=;%',
    `  node  "%~dp0\\${rel}" %*`,
    ')',
    '',
  ].join('\r\n');
}

/**
 * Обёртка самоустановки pnpm над нативным бинарём (`%LOCALAPPDATA%\pnpm\.tools\pnpm\<версия>\bin\
 * pnpm.CMD`, снята 2026-11-19 с pnpm 12.21.0): цель без расширения, рядом лежит она же с `.exe`.
 */
export function pnpmToolsCmdShim(rel: string): string {
  return ['@SETLOCAL', `@"%~dp0\\${rel}"   %*`, ''].join('\r\n');
}

/**
 * Лаунчер самого npm из установщика node (`C:\Program Files\nodejs\npm.cmd` и `npx.cmd`, сняты
 * 2026-11-29 с node 24.13.0 / npm 11.6.2 байт в байт, CRLF): не cmd-shim — спрашивает префикс
 * через `npm-prefix.js` и зовёт `node <префикс или %~dp0>\node_modules\npm\bin\<tool>-cli.js`.
 */
export function npmLauncherCmd(tool: 'npm' | 'npx'): string {
  const v = tool.toUpperCase();
  return [
    ":: Created by npm, please don't edit manually.",
    '@ECHO OFF',
    '',
    'SETLOCAL',
    '',
    'SET "NODE_EXE=%~dp0\\node.exe"',
    'IF NOT EXIST "%NODE_EXE%" (',
    '  SET "NODE_EXE=node"',
    ')',
    '',
    'SET "NPM_PREFIX_JS=%~dp0\\node_modules\\npm\\bin\\npm-prefix.js"',
    `SET "${v}_CLI_JS=%~dp0\\node_modules\\npm\\bin\\${tool}-cli.js"`,
    `FOR /F "delims=" %%F IN ('CALL "%NODE_EXE%" "%NPM_PREFIX_JS%"') DO (`,
    `  SET "NPM_PREFIX_${v}_CLI_JS=%%F\\node_modules\\npm\\bin\\${tool}-cli.js"`,
    ')',
    `IF EXIST "%NPM_PREFIX_${v}_CLI_JS%" (`,
    `  SET "${v}_CLI_JS=%NPM_PREFIX_${v}_CLI_JS%"`,
    ')',
    '',
    `"%NODE_EXE%" "%${v}_CLI_JS%" %*`,
    '',
  ].join('\r\n');
}

/** Лаунчер npm `.ps1` того же установщика (`npm.ps1`/`npx.ps1`, сняты тогда же, CRLF). */
export function npmLauncherPs1(tool: 'npm' | 'npx'): string {
  const v = tool.toUpperCase();
  return [
    '#!/usr/bin/env pwsh',
    '',
    "Set-StrictMode -Version 'Latest'",
    '',
    '$NODE_EXE="$PSScriptRoot/node.exe"',
    'if (-not (Test-Path $NODE_EXE)) {',
    '  $NODE_EXE="$PSScriptRoot/node"',
    '}',
    'if (-not (Test-Path $NODE_EXE)) {',
    '  $NODE_EXE="node"',
    '}',
    '',
    '$NPM_PREFIX_JS="$PSScriptRoot/node_modules/npm/bin/npm-prefix.js"',
    `$${v}_CLI_JS="$PSScriptRoot/node_modules/npm/bin/${tool}-cli.js"`,
    '$NPM_PREFIX=(& $NODE_EXE $NPM_PREFIX_JS)',
    '',
    'if ($LASTEXITCODE -ne 0) {',
    '  Write-Host "Could not determine Node.js install directory"',
    '  exit 1',
    '}',
    '',
    `$NPM_PREFIX_${v}_CLI_JS="$NPM_PREFIX/node_modules/npm/bin/${tool}-cli.js"`,
    `if (Test-Path $NPM_PREFIX_${v}_CLI_JS) {`,
    `  $${v}_CLI_JS=$NPM_PREFIX_${v}_CLI_JS`,
    '}',
    '',
    'if ($MyInvocation.ExpectingInput) { # takes pipeline input',
    `  $input | & $NODE_EXE $${v}_CLI_JS $args`,
    '} elseif (-not $MyInvocation.Line) { # used "-File" argument',
    `  & $NODE_EXE $${v}_CLI_JS $args`,
    '} else { # used "-Command" argument',
    "  if (($MyInvocation | Get-Member -Name 'Statement') -and $MyInvocation.Statement) {",
    `    $${v}_ORIGINAL_COMMAND = $MyInvocation.Statement`,
    '  } else {',
    `    $${v}_ORIGINAL_COMMAND = (`,
    "      [Management.Automation.InvocationInfo].GetProperty('ScriptPosition', [Reflection.BindingFlags] 'Instance, NonPublic')",
    '    ).GetValue($MyInvocation).Text',
    '  }',
    '',
    '  $NODE_EXE = $NODE_EXE.Replace("``", "````")',
    `  $${v}_CLI_JS = $${v}_CLI_JS.Replace("\`\`", "\`\`\`\`")`,
    '',
    `  $${v}_COMMAND_ARRAY = [Management.Automation.Language.Parser]::ParseInput($${v}_ORIGINAL_COMMAND, [ref] $null, [ref] $null).`,
    '    EndBlock.Statements.PipelineElements.CommandElements.Extent.Text',
    `  $${v}_ARGS = ($${v}_COMMAND_ARRAY | Select-Object -Skip 1) -join ' '`,
    '',
    `  Invoke-Expression "& \`"$NODE_EXE\`" \`"$${v}_CLI_JS\`" $${v}_ARGS"`,
    '}',
    '',
    'exit $LASTEXITCODE',
    '',
  ].join('\r\n');
}

/** Самописная обёртка: не формат npm/pnpm — ядро обязано отказать, а не звать cmd.exe. */
export const CUSTOM_CMD = [
  '@echo off',
  'setlocal',
  'if "%1"=="--fast" goto fast',
  'node "%~dp0\\lib\\main.js" %*',
  'goto :eof',
  ':fast',
  'node "%~dp0\\lib\\fast.js" %*',
  '',
].join('\r\n');
