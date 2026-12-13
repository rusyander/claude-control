import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';

/**
 * Запуск долгоживущего процесса на Windows через скрытую консоль: сервер моделей и ядро задач,
 * которое панель поднимает сама (надзор `domains/core-supervisor`).
 *
 * Прямой `spawn(..., { detached: true })` даёт процессу DETACHED_PROCESS — у
 * сервера моделей нет консоли вовсе, и каждый его служебный процесс (поиск видеокарт —
 * полтора десятка за запуск у Ollama, замер 08.10) заводит СВОЮ консоль. При
 * Windows Terminal по умолчанию это вкладка на каждый: живой замер 08.10 —
 * 15 вкладок за запуск, поиск видеокарт 50 с вместо 3, потому что каждый
 * процесс ждал открытия своей вкладки.
 *
 * Поэтому промежуточный PowerShell: панель поднимает его со скрытой консолью
 * (windowsHide), он — процесс со своей скрытой консолью (CREATE_NEW_CONSOLE + SW_HIDE, как
 * `Start-Process -WindowStyle Hidden`), и процесс с его детьми живут в той же невидимой
 * консоли. Из заданий панели и pnpm внук выходит явно (`LAUNCH_SOURCE`), так что переживает
 * перезапуск панели и закрытое окно терминала так же, как прежде с detached.
 */

/** Строка в одинарных кавычках PowerShell: внутри удваивается только `'`. */
export function psQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Аргумент командной строки Windows по правилам CommandLineToArgvW: `Start-Process
 * -ArgumentList` склеивает элементы пробелом как есть, без кавычек. Пробел или `"` —
 * в кавычки; `"` внутри — `\"`; обратные косые перед кавычкой и в конце удваиваются.
 */
function winArg(value: string): string {
  if (value !== '' && !/[\s"]/.test(value)) return value;
  const escaped = value
    .replace(/(\\*)"/g, (_match, slashes: string) => `${slashes}${slashes}\\"`)
    .replace(/(\\+)$/, '$1$1');
  return `"${escaped}"`;
}

/**
 * Запуск в обход задания (job object) родителя. libuv кладёт PowerShell в своё задание с
 * SILENT_BREAKAWAY_OK, и внук неявно выходит из него — но вверх по цепочке заданий только до
 * первого, где «тихого» выхода нет. `pnpm start` / `pnpm dev` (нативный pnpm 12) держат детей
 * в задании с KILL_ON_JOB_CLOSE и BREAKAWAY_OK без тихого выхода (замер 20.11: 0x2800): внук
 * оседал там и умирал, когда закрывали окно терминала. Явный CREATE_BREAKAWAY_FROM_JOB
 * выходит из каждого задания, что это разрешает. Задание без BREAKAWAY_OK отвечает отказом
 * (5) — тогда запуск без флага, как прежде: снаружи такого задания процессу не выйти ничем.
 * Консоль та же, что у `Start-Process -WindowStyle Hidden`: своя, скрытая; свои ручки вывода
 * PowerShell делает ненаследуемыми — трубы панели внуку ни к чему.
 */
const LAUNCH_SOURCE = `using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
public static class AgentdeckHiddenLaunch {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct StartupInfo { public int cb; public string reserved; public string desktop; public string title; public int x, y, xSize, ySize, xChars, yChars, fill, flags; public short showWindow, reserved2; public IntPtr reserved3, stdIn, stdOut, stdErr; }
  [StructLayout(LayoutKind.Sequential)] struct ProcessInfo { public IntPtr process, thread; public int pid, tid; }
  [StructLayout(LayoutKind.Sequential)] struct SecurityAttributes { public int length; public IntPtr descriptor; public bool inherit; }
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref StartupInfo si, out ProcessInfo pi);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateFileW(string name, uint access, uint share, ref SecurityAttributes sa, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int which);
  [DllImport("kernel32.dll")] static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  static IntPtr Open(string path, bool write) {
    SecurityAttributes sa = new SecurityAttributes();
    sa.length = Marshal.SizeOf(sa);
    sa.inherit = true;
    IntPtr h = CreateFileW(path, write ? 0x40000000u : 0x80000000u, 3, ref sa, write ? 2u : 3u, 0x80, IntPtr.Zero);
    if (h == new IntPtr(-1)) throw new Win32Exception(Marshal.GetLastWin32Error(), path);
    return h;
  }
  public static int Start(string app, string cmdLine, string cwd, string outPath, string errPath) {
    if (String.IsNullOrEmpty(cwd)) cwd = null;
    for (int std = -10; std >= -12; std--) SetHandleInformation(GetStdHandle(std), 1, 0);
    IntPtr input = Open("NUL", false);
    IntPtr output = Open(outPath, true);
    IntPtr error = Open(errPath, true);
    try {
      StartupInfo si = new StartupInfo();
      si.cb = Marshal.SizeOf(si);
      si.flags = 0x101;
      si.showWindow = 0;
      si.stdIn = input;
      si.stdOut = output;
      si.stdErr = error;
      ProcessInfo pi;
      uint flags = 0x10 | 0x400;
      if (!CreateProcessW(app, new StringBuilder(cmdLine), IntPtr.Zero, IntPtr.Zero, true, flags | 0x01000000u, IntPtr.Zero, cwd, ref si, out pi)) {
        int code = Marshal.GetLastWin32Error();
        if (code != 5) throw new Win32Exception(code);
        if (!CreateProcessW(app, new StringBuilder(cmdLine), IntPtr.Zero, IntPtr.Zero, true, flags, IntPtr.Zero, cwd, ref si, out pi))
          throw new Win32Exception(Marshal.GetLastWin32Error());
      }
      CloseHandle(pi.thread);
      CloseHandle(pi.process);
      return pi.pid;
    } finally {
      CloseHandle(input);
      CloseHandle(output);
      CloseHandle(error);
    }
  }
}`;

/**
 * Скрипт PowerShell: запустить, перенаправить вывод, напечатать номер процесса. Основной путь —
 * `AgentdeckHiddenLaunch` (выход из задания); запрещён `Add-Type` (режим ограниченного языка) —
 * прежний `Start-Process`, внук тогда переживает панель только вне задания pnpm.
 */
export function hiddenLaunchScript(
  binary: string,
  args: string[],
  log: { out: string; err: string },
  cwd?: string,
): string {
  const list = args.length
    ? ` -ArgumentList ${args.map((arg) => psQuote(winArg(arg))).join(',')}`
    : '';
  const cmdLine = [binary, ...args].map(winArg).join(' ');
  const fallback =
    `$p = Start-Process -FilePath ${psQuote(binary)}${list}${cwd ? ` -WorkingDirectory ${psQuote(cwd)}` : ''} -WindowStyle Hidden -PassThru ` +
    `-RedirectStandardOutput ${psQuote(log.out)} -RedirectStandardError ${psQuote(log.err)}; ` +
    `[Console]::Out.Write($p.Id)`;
  return `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$src = @'
${LAUNCH_SOURCE}
'@
$typed = $false
try { Add-Type -TypeDefinition $src; $typed = $true } catch { }
if ($typed) {
  [Console]::Out.Write([AgentdeckHiddenLaunch]::Start(${psQuote(binary)}, ${psQuote(cmdLine)}, ${cwd ? psQuote(cwd) : '$null'}, ${psQuote(log.out)}, ${psQuote(log.err)}))
} else {
  ${fallback}
}
`;
}

/** Запустить и вернуть номер процесса самого сервера (не PowerShell). */
export function launchHidden(
  binary: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  log: { out: string; err: string },
  cwd?: string,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'powershell.exe',
      // Многострочный скрипт с исходником C# — закодированным: кавычки командной строки ему не страшны.
      [
        '-NoProfile',
        '-NonInteractive',
        '-EncodedCommand',
        Buffer.from(hiddenLaunchScript(binary, args, log, cwd), 'utf16le').toString('base64'),
      ],
      { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk: Buffer) => (out += String(chunk)));
    child.stderr.on('data', (chunk: Buffer) => (err += String(chunk)));
    child.once('error', reject);
    child.once('exit', (code) => {
      const pid = Number(out.trim());
      if (code === 0 && Number.isInteger(pid) && pid > 0) resolve(pid);
      else reject(new Error(err.trim() || `powershell exited ${code ?? -1}`));
    });
  });
}

/** Жив ли процесс: сигнал 0 ничего не шлёт, только проверяет. */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
