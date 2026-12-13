import { describe, expect, it } from 'vitest';
import { hiddenLaunchScript, psQuote } from './hidden-launch.ts';

/**
 * Скрипт запуска сервера моделей на Windows. Пути пользователя бывают с пробелами
 * и апострофами (`C:\Users\O'Brien\…`): кавычка, не удвоенная внутри строки
 * PowerShell, обрывает её, и сервер не стартует вовсе.
 */

describe('hiddenLaunchScript', () => {
  it('апостроф в пути удваивается, пробелы остаются внутри одной строки', () => {
    expect(psQuote("C:\\Users\\O'Brien\\My Apps\\ollama.exe")).toBe(
      "'C:\\Users\\O''Brien\\My Apps\\ollama.exe'",
    );
  });

  it('скрытое окно, номер процесса, вывод в журналы', () => {
    const script = hiddenLaunchScript('C:\\o\\ollama.exe', ['serve'], {
      out: 'C:\\l\\ollama.out.log',
      err: 'C:\\l\\ollama.log',
    });
    // Основной путь — свой запуск с выходом из задания (CREATE_BREAKAWAY_FROM_JOB).
    expect(script).toContain(
      "[AgentdeckHiddenLaunch]::Start('C:\\o\\ollama.exe', 'C:\\o\\ollama.exe serve', $null, 'C:\\l\\ollama.out.log', 'C:\\l\\ollama.log')",
    );
    expect(script).toContain('0x01000000u');
    // Запасной путь без Add-Type — прежний Start-Process.
    expect(script).toContain("-FilePath 'C:\\o\\ollama.exe' -ArgumentList 'serve'");
    expect(script).toContain('-WindowStyle Hidden -PassThru');
    expect(script).toContain("-RedirectStandardError 'C:\\l\\ollama.log'");
    expect(script).toContain("-RedirectStandardOutput 'C:\\l\\ollama.out.log'");
    expect(script).toContain('[Console]::Out.Write($p.Id)');
  });
});

/**
 * Настоящий путь Windows: PowerShell `Start-Process -ArgumentList` склеивает элементы
 * пробелом КАК ЕСТЬ, а процесс разбирает строку по правилам CommandLineToArgvW. Без
 * своих кавычек JSON `--chat-template-kwargs` теряет `"` и сервер не стартует, путь с
 * пробелом рвётся на два аргумента. Запускается node, который пишет свой argv в файл.
 */
describe.runIf(process.platform === 'win32')('launchHidden: аргументы доходят как есть', () => {
  it('JSON с кавычками, путь с пробелом, обратные косые перед кавычкой и в конце', async () => {
    const { mkdtempSync, readFileSync, writeFileSync, existsSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { launchHidden } = await import('./hidden-launch.ts');
    const dir = mkdtempSync(join(tmpdir(), 'hidden launch '));
    const out = join(dir, 'argv.json');
    const script = join(dir, 'dump.cjs');
    writeFileSync(
      script,
      `require('fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(2)));`,
    );
    const args = [
      '--chat-template-kwargs',
      '{"reasoning_effort":"medium"}',
      '-m',
      'C:\\Models dir\\Qwen 3.8\\model.gguf',
      'trailing dir\\',
      'quote\\"inside',
      'plain',
    ];
    await launchHidden(process.execPath, [script, ...args], process.env, {
      out: join(dir, 'out.log'),
      err: join(dir, 'err.log'),
    });
    for (let waited = 0; waited < 15_000 && !existsSync(out); waited += 100)
      await new Promise((resolve) => setTimeout(resolve, 100));
    expect(JSON.parse(readFileSync(out, 'utf8'))).toEqual(args);
  }, 30_000);
});

/**
 * `pnpm start` / `pnpm dev` на Windows: нативный pnpm 12 держит детей в задании с
 * KILL_ON_JOB_CLOSE и BREAKAWAY_OK, но без SILENT_BREAKAWAY_OK (замер 20.11: флаги 0x2800).
 * Неявный выход внука из задания libuv поднимается по цепочке заданий только до первого без
 * «тихого» выхода — внук оседал в задании pnpm и умирал вместе с ним: закрытое окно терминала
 * снимало ядро, хотя ядро обязано пережить панель. Держатель задания здесь — PowerShell с теми
 * же флагами; панель под ним — node, зовущий `launchHidden`. Держатель снят — внук жив.
 */
describe.runIf(process.platform === 'win32')('launchHidden: внук переживает задание pnpm', () => {
  it('задание без тихого выхода закрыто — запущенный процесс жив', async () => {
    const { mkdtempSync, readFileSync, writeFileSync, existsSync } = await import('node:fs');
    const { spawn } = await import('node:child_process');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { pathToFileURL } = await import('node:url');
    const dir = mkdtempSync(join(tmpdir(), 'hidden launch job '));
    const pidFile = join(dir, 'grandchild.pid');
    const panel = join(dir, 'panel.mjs');
    writeFileSync(
      panel,
      [
        `const { launchHidden } = await import(${JSON.stringify(pathToFileURL(join(import.meta.dirname, 'hidden-launch.ts')).href)});`,
        `const pid = await launchHidden(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], process.env, { out: ${JSON.stringify(join(dir, 'gc.out'))}, err: ${JSON.stringify(join(dir, 'gc.err'))} });`,
        `(await import('node:fs')).writeFileSync(${JSON.stringify(pidFile)}, String(pid));`,
        'setInterval(() => {}, 1000);',
      ].join('\n'),
    );
    const holder = join(dir, 'holder.ps1');
    writeFileSync(holder, JOB_HOLDER_PS1);
    const held = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        holder,
        process.execPath,
        panel,
      ],
      { windowsHide: true, stdio: 'ignore' },
    );
    let grandchild = 0;
    try {
      for (let waited = 0; waited < 30_000 && !existsSync(pidFile); waited += 100)
        await new Promise((resolve) => setTimeout(resolve, 100));
      grandchild = Number(readFileSync(pidFile, 'utf8'));
      expect(alive(grandchild)).toBe(true);
      // Закрытое окно терминала: держатель задания умер, задание закрыто.
      held.kill();
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(alive(grandchild)).toBe(true);
    } finally {
      held.kill();
      if (grandchild && alive(grandchild)) process.kill(grandchild);
    }
  }, 60_000);
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Держатель задания с флагами pnpm 12: KILL_ON_JOB_CLOSE | BREAKAWAY_OK, без тихого выхода. */
const JOB_HOLDER_PS1 = `param([string]$Node, [string]$Script)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class PnpmLikeJob {
  [StructLayout(LayoutKind.Sequential)] struct Basic { public long a; public long b; public uint LimitFlags; public UIntPtr c; public UIntPtr d; public uint e; public UIntPtr f; public uint g; public uint h; }
  [StructLayout(LayoutKind.Sequential)] struct Io { public ulong a, b, c, d, e, f; }
  [StructLayout(LayoutKind.Sequential)] struct Extended { public Basic BasicLimit; public Io IoInfo; public UIntPtr a; public UIntPtr b; public UIntPtr c; public UIntPtr d; }
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateJobObjectW(IntPtr attrs, IntPtr name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int cls, ref Extended info, int len);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  public static void Enter() {
    IntPtr job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
    Extended info = new Extended();
    info.BasicLimit.LimitFlags = 0x2000 | 0x800;
    if (!SetInformationJobObject(job, 9, ref info, Marshal.SizeOf(typeof(Extended)))) throw new Exception("set " + Marshal.GetLastWin32Error());
    if (!AssignProcessToJobObject(job, GetCurrentProcess())) throw new Exception("assign " + Marshal.GetLastWin32Error());
  }
}
'@
[PnpmLikeJob]::Enter()
& $Node --experimental-strip-types --no-warnings $Script
`;
