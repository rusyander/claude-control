/**
 * Машина не засыпает по простою, пока жив настоящий прогон доказательства (Windows): прогон ts-l-01
 * шёл 4,6 ч, затем машина проспала 12,7 ч, и 600-минутное ожидание задачи сработало на пробуждении
 * как `timeout`. Скрытый дочерний PowerShell зовёт `SetThreadExecutionState(ES_CONTINUOUS |
 * ES_SYSTEM_REQUIRED)` и ждёт выхода процесса прогона — запрос живёт, пока жив его поток, и
 * снимается системой вместе с процессом.
 *
 * Ручной сон (меню «Пуск», крышка ноутбука, кнопка питания) запрос НЕ держит: Windows отменяет только
 * сон по простою. Такой сон прогон увидит строками `clock.jump` (`run-evidence.mjs`), а заморозка
 * откажет прогону, срок которого истёк во сне.
 *
 * Выключатель — `AGENTDECK_PROOF_KEEP_AWAKE=0`. Окна нет (`windowsHide`, `-WindowStyle Hidden`);
 * снимается только по своему PID (дескриптор `spawn`), никогда по имени процесса.
 */
import { spawn as nodeSpawn, spawnSync } from 'node:child_process';

/** 0x80000000 | 0x00000001: ES_CONTINUOUS | ES_SYSTEM_REQUIRED (дисплей может гаснуть). */
export const ES_CONTINUOUS_SYSTEM_REQUIRED = 0x80000001;
export const KEEP_AWAKE_OFF_ENV = 'AGENTDECK_PROOF_KEEP_AWAKE';
/** PID держателя, уже запущенного родителем (пара плеч — два прогона-ребёнка под одним держателем). */
export const KEEP_AWAKE_HOLDER_ENV = 'AGENTDECK_PROOF_KEEP_AWAKE_HOLDER';

/** Метка скрипта держателя (пространство имён `Add-Type`): по ней в командной строке PowerShell узнают держателя. */
export const HOLDER_MARK = 'AgentDeckProof';

/** Строка в stdout держателя:запрос сна принят системой, дальше он ждёт процесс прогона. */
export const KEEP_AWAKE_HELD_LINE = 'held';
/** Сколько прогон ждёт подтверждения держателя: старт PowerShell и `Add-Type` занимают секунды. */
export const KEEP_AWAKE_READY_MS = 15_000;

/** Скрипт держателя: запрос состояния, подтверждение `held`, затем ожидание процесса прогона `parentPid`. */
export function keepAwakeScript(parentPid) {
  if (!Number.isInteger(parentPid) || parentPid <= 0) throw new Error(`плохой PID ${parentPid}`);
  return [
    // Ошибка компиляции `Add-Type` в PowerShell не обрывает скрипт: `$k` остаётся `$null`, вызов на нём
    // обрывает только свой оператор, и ниже печаталось бы `held` без запроса в систему. `Stop` —
    // сбой завершает держатель кодом 1, а `ready` сообщает `failed`; проверка `$k` — второй замок.
    "$ErrorActionPreference = 'Stop'",
    '$sig = \'[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint f);\'',
    `$k = Add-Type -MemberDefinition $sig -Name KeepAwake -Namespace ${HOLDER_MARK} -PassThru`,
    'if ($null -eq $k) { exit 4 }',
    `if ($k::SetThreadExecutionState([uint32]${ES_CONTINUOUS_SYSTEM_REQUIRED}) -eq 0) { exit 3 }`,
    `[Console]::Out.WriteLine('${KEEP_AWAKE_HELD_LINE}')`,
    `Wait-Process -Id ${parentPid} -ErrorAction SilentlyContinue`,
  ].join('\n');
}

/**
 * Строка прогона о защите от сна по итогу `ready` держателя (`{ held: true }` или `{ failed }`):
 * о запрете сна говорится только по подтверждению держателя, а не по тому, что у процесса есть pid.
 */
export function keepAwakeLine(pid, outcome) {
  return outcome?.held
    ? `сон по простою запрещён на время прогона (держатель pid ${pid})`
    : `сон по простою НЕ запрещён: ${outcome?.failed ?? 'причина неизвестна'}`;
}

/** Жив ли процесс: сигнал 0 только проверяет, есть ли он (`EPERM` — есть, но чужой). */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/**
 * Жив ли держатель из окружения: живой процесс с образом `powershell.exe`, чья командная строка несёт
 * скрипт держателя (Windows). Одного `pidAlive` мало: pid убитого держателя, доставшийся чужому
 * процессу, выдавал бы его за держателя, и прогон шёл бы без защиты и без предупреждения. Одного образа
 * тоже мало: pid, доставшийся чужому PowerShell, читался держателем. Поэтому после образа читается
 * командная строка (`-EncodedCommand` — скрипт `keepAwakeScript`, в нём `HOLDER_MARK`). Сбой
 * `tasklist` или чтения командной строки — «не держатель»: лишний второй держатель безвреден,
 * пропущенный — нет. `run` — `spawnSync`, подменяется в тесте.
 */
export function holderAlive(pid, run = spawnSync) {
  if (!pidAlive(pid)) return false;
  const r = run('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10_000,
  });
  if (r.status !== 0 || typeof r.stdout !== 'string') return false;
  const row = r.stdout.split(/\r?\n/).find((l) => l.trim().startsWith('"'));
  const [image, id] = (row ?? '').split('","').map((f) => f.replace(/^"|"$/g, ''));
  if (image?.toLowerCase() !== 'powershell.exe' || Number(id) !== pid) return false;
  const q = run(
    'powershell.exe',
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`,
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 20_000 },
  );
  if (q.status !== 0 || typeof q.stdout !== 'string') return false;
  const encoded = /-EncodedCommand\s+([A-Za-z0-9+/=]+)/.exec(q.stdout)?.[1];
  if (!encoded) return false;
  return Buffer.from(encoded, 'base64').toString('utf16le').includes(HOLDER_MARK);
}

/** Аргументы PowerShell: скрытое окно, без профиля, скрипт кодирован (без кавычек в командной строке). */
export function keepAwakeArgs(parentPid) {
  const encoded = Buffer.from(keepAwakeScript(parentPid), 'utf16le').toString('base64');
  return [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-WindowStyle',
    'Hidden',
    '-ExecutionPolicy',
    'Bypass',
    '-EncodedCommand',
    encoded,
  ];
}

/**
 * Почему держатель не нужен (или null): не Windows, выключен переменной, или его уже держит
 * родительский прогон (пара плеч). Держатель из окружения, которого уже нет (родитель убит жёстко,
 * и держатель кончился вместе с ним), не считается: ребёнок заводит своего.
 */
export function keepAwakeSkip({
  platform = process.platform,
  env = process.env,
  alive = holderAlive,
} = {}) {
  if (platform !== 'win32') return 'не Windows';
  if (env[KEEP_AWAKE_OFF_ENV] === '0') return `${KEEP_AWAKE_OFF_ENV}=0`;
  const holder = env[KEEP_AWAKE_HOLDER_ENV];
  if (holder && alive(Number(holder))) return `держатель уже есть (pid ${holder})`;
  return null;
}

/**
 * Запускает держателя для процесса `pid`; итог — `{ pid, stop, ready }` или `{ skipped }`. `ready` —
 * промис `{ held: true }` (держатель написал `held` после того, как система приняла запрос) или
 * `{ failed: причина }` (PowerShell не запустился, `Add-Type` запрещён, `SetThreadExecutionState`
 * вернул 0, держатель вышел или молчит дольше `readyMs`): прогон пишет о защите по нему, а не по
 * одному факту запуска процесса. Держатель не держит цикл событий прогона (`unref`), выходит сам,
 * когда процесс прогона кончился (Wait-Process), а при обычном выходе прогона снимается раньше —
 * по своему дескриптору в обработчике `exit`. Его PID уходит в окружение: прогоны-дети пары
 * второго держателя не заводят; упавшего держателя из окружения убирают.
 */
export function startKeepAwake({
  pid = process.pid,
  platform = process.platform,
  env = process.env,
  spawn = nodeSpawn,
  onExit = (fn) => process.once('exit', fn),
  alive = holderAlive,
  readyMs = KEEP_AWAKE_READY_MS,
} = {}) {
  const skipped = keepAwakeSkip({ platform, env, alive });
  if (skipped) return { skipped };
  const child = spawn('powershell.exe', keepAwakeArgs(pid), {
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
    detached: false,
  });
  child.unref?.();
  child.stdout?.unref?.();
  if (child.pid) env[KEEP_AWAKE_HOLDER_ENV] = String(child.pid);
  const ready = new Promise((resolve) => {
    let settled = false;
    let out = '';
    const settle = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.destroy?.();
      if (result.failed && env[KEEP_AWAKE_HOLDER_ENV] === String(child.pid)) {
        delete env[KEEP_AWAKE_HOLDER_ENV];
      }
      resolve(result);
    };
    // По сроку держатель снимается по своему дескриптору: медленный `Add-Type` иначе мог бы сработать
    // позже строки «НЕ запрещён», а дети пары, не найдя держателя в окружении, завели бы второго.
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill?.();
      settle({ failed: `держатель не подтвердил запрос за ${readyMs / 1000} с` });
    }, readyMs);
    // Таймер не `unref`: пока ждут `ready`, он держит цикл событий (сам держатель и его stdout
    // не держат); `settle` снимает его.
    child.stdout?.on?.('data', (chunk) => {
      out += chunk;
      if (out.split(/\r?\n/).includes(KEEP_AWAKE_HELD_LINE)) settle({ held: true });
    });
    child.on?.('error', (error) => settle({ failed: `держатель не запустился: ${error.message}` }));
    // `close`, не `exit`: подтверждение, написанное перед выходом, успевает дойти.
    child.on?.('close', (code, signal) =>
      settle({ failed: `держатель вышел с кодом ${code ?? signal} без подтверждения` }),
    );
  });
  const stop = () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  };
  onExit(stop);
  return { pid: child.pid, stop, ready };
}
