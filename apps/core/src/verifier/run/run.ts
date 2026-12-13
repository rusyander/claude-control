import { join, resolve } from 'node:path';
import type { CheckLeaseEnv } from '@agentdeck/contracts/core/records';
import type { Fact } from '@agentdeck/contracts/core/facts';
import { fileExists } from '../../platform/copy-fs.ts';
import { currentOs } from '../../platform/os-kind.ts';
import { identityOfPid, type ProcessIdentity } from '../../platform/process-identity.ts';
import { ensureDir, pathExists } from '../../platform/safe-io/files.ts';
import { removeVerified } from '../../platform/safe-io/remove.ts';
import { spawnResolved } from '../../platform/spawn.ts';
import { stopTree } from '../../platform/tree-stop.ts';
import { namedPathsAsync } from '../key/index.ts';
import { outputKind, parseFailing, passingOf } from './failing.ts';
import { locatedIn } from './located.ts';
import type { RunDeps, RunEnd, RunLease, RunResult, RunSpec } from './run.types.ts';
import { failedCountOf } from './verdict.ts';

/**
 * Прогон одной проверки под арендой слота (04:15, D§3.8). Окружение — пин профиля целиком,
 * плюс метка `AGENTDECK_CHECK_LEASE=<leaseId>`: дети прогона не захватываются второй раз
 * (03:126), и по той же метке снимается всё дерево. Свой временный каталог на прогон —
 * снимается и перечитывается после (P40). Срок — learned p95 × 3; вышел, сняли извне, аренду
 * отобрали — дерево снимается, вердикт не «красный» (04:63: aborted ≠ red). Эпоха стенда до и
 * после: сменилась — `standMoved` (04:76). Вывод — голова + хвост до 2 МБ.
 */

export const CHECK_LEASE_ENV: CheckLeaseEnv = 'AGENTDECK_CHECK_LEASE';
export const LOG_CAP_BYTES = 2 * 1024 * 1024;
/** Сколько снятие дерева ждёт личность корня: чтение таблицы процессов на Windows идёт 1–2 с. */
export const IDENTITY_WAIT_MS = 5_000;
/** Повтор удаления каталога прогона после снятого дерева: раундов и пауза между ними (≈ 3 с всего). */
export const TEMP_RETRY_ROUNDS = 10;
export const TEMP_RETRY_MS = 300;

/**
 * Ожидание `p` не дольше `ms`, затем `fallback`. Проигравший гонку таймер снимается сразу, а не живёт
 * до своего срока (F-70 r3: голый `sleep` в гонке держал таймер до 5 с после конца снятия).
 */
async function within<T, F = undefined>(p: Promise<T>, ms: number, fallback?: F): Promise<T | F> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<F>((done) => {
        timer = setTimeout(() => done(fallback as F), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Голова + хвост вывода (archived store.cjs LOG_CAP): начало объясняет запуск, конец — исход. */
export class CappedLog {
  private head: Buffer[] = [];
  private headBytes = 0;
  private tail: Buffer[] = [];
  private tailBytes = 0;
  total = 0;
  private readonly half: number;
  constructor(cap = LOG_CAP_BYTES) {
    this.half = Math.floor(cap / 2);
  }
  push(chunk: Buffer): void {
    this.total += chunk.length;
    if (this.headBytes < this.half) {
      const take = chunk.subarray(0, this.half - this.headBytes);
      this.head.push(take);
      this.headBytes += take.length;
      chunk = chunk.subarray(take.length);
      if (chunk.length === 0) return;
    }
    this.tail.push(chunk);
    this.tailBytes += chunk.length;
    while (this.tailBytes > this.half && this.tail.length > 0) {
      const first = this.tail[0]!;
      const over = this.tailBytes - this.half;
      if (first.length <= over) {
        this.tail.shift();
        this.tailBytes -= first.length;
      } else {
        this.tail[0] = first.subarray(over);
        this.tailBytes -= over;
      }
    }
  }
  get truncated(): boolean {
    return this.total > this.headBytes + this.tailBytes;
  }
  text(): string {
    const head = Buffer.concat(this.head).toString('utf8');
    const tail = Buffer.concat(this.tail).toString('utf8');
    if (!this.truncated) return head + tail;
    const cut = this.total - this.headBytes - this.tailBytes;
    return `${head}\n[… ${cut} bytes cut …]\n${tail}`;
  }
}

async function epochOf(deps: RunDeps, taskId: string): Promise<number | null> {
  try {
    return await deps.standEpoch(taskId);
  } catch {
    // Эпоха не прочиталась — сравнивать не с чем; `null` до и после не даёт «стенд сдвинулся».
    return null;
  }
}

/**
 * Файлы строк ошибок красного вывода от корня репо: корень — каталог копии над cwd проверки
 * (`entry.cwd` звеньев вверх), существование — по диску копии. Поле только непустое.
 */
function locatedField(text: string, spec: RunSpec): Pick<RunResult, 'located'> {
  const root = copyRootOf(spec);
  const files = locatedIn(text, { root, cwd: spec.entry.cwd }, fileExists);
  return files.length > 0 ? { located: files } : {};
}

/** Корень копии: каталог над cwd проверки (`entry.cwd` звеньев вверх). */
function copyRootOf(spec: RunSpec): string {
  const up = spec.entry.cwd.split('/').filter((s) => s !== '' && s !== '.');
  return resolve(spec.cwd, ...up.map(() => '..'));
}

/**
 * Какие из путей, названных красным выводом, лежат в копии сейчас (от её корня, как читает свежесть
 * записей — `freshRecords`). Свежесть по спрятанному от git имени различает «было и пропало» (граница
 * сдвигается) и «здесь не было» (слово из названия теста под `*.local`, граница не нужна) только по
 * этому снимку: позже узнать, лежал ли файл при прогоне, не из чего. Разбор уступает цикл ядра.
 */
async function namedPresentField(
  text: string,
  spec: RunSpec,
): Promise<Pick<RunResult, 'namedPresent'>> {
  const root = copyRootOf(spec);
  const present: string[] = [];
  // Файл или каталог (`dist/`); не читается — в снимок не берётся, как до этого поля.
  for (const rel of await namedPathsAsync(text, root, ''))
    if (pathExists(join(root, ...rel.split('/')))) present.push(rel);
  return present.length > 0 ? { namedPresent: present } : {};
}

export async function runCheck(spec: RunSpec, lease: RunLease, deps: RunDeps): Promise<RunResult> {
  // Часы — первой строкой: `startedAt + ms` обязан быть настоящим концом прогона (см. RunResult).
  const started = deps.now();
  const temp = join(spec.tempRoot, spec.checkRunId);
  ensureDir(temp);
  const env = {
    ...spec.env,
    // `env:` шага CI — поверх окружения прогона, как у раннера CI; аренда и временный каталог — свои.
    ...spec.entry.env,
    [CHECK_LEASE_ENV]: lease.leaseId,
    TMPDIR: temp,
    TMP: temp,
    TEMP: temp,
  };
  const epochBefore = await epochOf(deps, spec.taskId);
  const log = new CappedLog();
  let stopping: RunEnd | null = null;
  const finish = async (
    end: RunEnd,
    exit: number | null,
    signal: string | null,
    extra: Partial<RunResult> = {},
  ): Promise<RunResult> => {
    const ms = deps.now() - started;
    const epochAfter = await epochOf(deps, spec.taskId);
    let removed = removeVerified(temp);
    // Снятое дерево отпускает рабочие каталоги не мгновенно: Windows держит каталог, пока ушедший
    // процесс не освободит дескриптор (сирота проверки внутри каталога прогона). Недолгий повтор —
    // иначе каталог прогона оставался бы до чужой уборки.
    for (let round = 0; stopping && !removed.removed && round < TEMP_RETRY_ROUNDS; round += 1) {
      await within(new Promise<void>(() => undefined), TEMP_RETRY_MS);
      removed = removeVerified(temp);
    }
    const text = log.text();
    // Итог раннера — и у проверки CI со своим повтором по имени (F9): без него флаки её красный
    // не повторит. Только `report` (`pnpm -r`) итог не берёт: сумма по пакетам — не одно число.
    const failedCount = failedCountOf(end, spec.entry.filter?.kind ?? spec.entry.retry?.kind, text);
    const redEnd = end === 'exit' && exit !== 0;
    return {
      end,
      exit,
      signal,
      ms,
      startedAt: started,
      log: text,
      logBytes: log.total,
      truncated: log.truncated,
      failing: end === 'exit' && exit !== 0 ? parseFailing(outputKind(spec.entry), text) : [],
      ...passingOf(end, outputKind(spec.entry), text),
      ...(redEnd ? locatedField(text, spec) : {}),
      ...(redEnd ? await namedPresentField(text, spec) : {}),
      ...(failedCount !== undefined ? { failedCount } : {}),
      standEpoch: epochAfter,
      standMoved: epochBefore !== null && epochAfter !== null && epochBefore !== epochAfter,
      temp: removed.removed ? { removed: true } : { removed: false, reason: removed.reason },
      ...extra,
    };
  };

  const [command, ...args] = spec.argv;
  if (!command) return finish('spawn-failed', null, null, { reason: 'empty argv' });
  // Запуск синхронный, слушатели — сразу: быстрый прогон успевает выйти, пока читается личность,
  // и `close`, пропущенный до подписки, повесил бы прогон до срока.
  const launched = spawnResolved({ command, args, cwd: spec.cwd, env, ownGroup: true });
  if (!launched.ok) {
    // Причина — и в журнал записи: модель и человек читают лог, а `reason` прогона дальше не идёт.
    log.push(Buffer.from(`[agentdeck] not started: ${launched.reason}\n`));
    return finish('spawn-failed', null, null, { reason: launched.reason });
  }
  const child = launched.child;
  child.stdout?.on('data', (d: Buffer) => log.push(d));
  child.stderr?.on('data', (d: Buffer) => log.push(d));
  let release: (end: { code: number | null; signal: string | null }) => void = () => undefined;
  const closed = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    release = resolve;
    child.on('close', (code, signal) => resolve({ code, signal }));
    child.on('error', () => resolve({ code: null, signal: null }));
  });
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  // Личность читается параллельно с ударами и сроком, а не перед ними: чтение таблицы процессов на
  // Windows идёт 1,3–1,5 с (под нагрузкой дольше), и всё это время аренда прогона не билась —
  // короткий прогон кончался без единого удара. Нужна личность только снятию дерева, оно её ждёт.
  const identityRead: Promise<ProcessIdentity | null> =
    child.pid === undefined
      ? Promise.resolve(null)
      : identityOfPid(child.pid).then(
          (known: Fact<ProcessIdentity>) => ('value' in known ? known.value : null),
          () => null,
        );

  let stopped: Promise<void> = Promise.resolve();
  let residual: string | undefined;
  /** Корень вышел и собран (`exit` пришёл): его номер больше не его. */
  const rootGone = (): boolean => child.exitCode !== null || child.signalCode !== null;
  /**
   * Снятие без личности корня (F-29). Windows: `kill()` — принудительно. POSIX: корень — лидер
   * своей группы (`ownGroup`), TERM уходит группе, через `graceMs` — KILL ей же (один TERM корню
   * не снимал процесс, что его игнорирует, и потомков группы). После этого вывод ждётся недолго:
   * потомок вне группы, держащий stdout, не должен держать прогон — каналы закрываются, прогон
   * считается законченным.
   */
  const killBlind = async (): Promise<string> => {
    const pid = child.pid;
    const os = deps.os ?? currentOs();
    const graceMs = deps.graceMs ?? 5_000;
    if (os === 'win32' || pid === undefined) child.kill();
    else {
      const send = deps.killProcess ?? ((to, name) => process.kill(to, name));
      const toGroup = (name: NodeJS.Signals): void => {
        try {
          send(-pid, name);
        } catch {
          // Группы уже нет (корень вышел и потомков нет) или она не наша — по номеру корня, но только
          // пока корень не собран: номер собранного корня система может отдать чужому процессу, и
          // сигнал ушёл бы ему (F-68, F-69 r3).
          if (rootGone()) return;
          try {
            send(pid, name);
          } catch {
            // Процесса нет: снимать нечего.
          }
        }
      };
      toGroup('SIGTERM');
      await within(exited, graceMs);
      toGroup('SIGKILL');
    }
    const settled = await within(
      closed.then(() => true),
      Math.min(graceMs, 2_000),
      false as const,
    );
    if (!settled) {
      child.stdout?.destroy();
      child.stderr?.destroy();
      release({ code: child.exitCode, signal: child.signalCode });
    }
    return os === 'win32'
      ? 'root identity unknown: tree not swept'
      : 'root identity unknown: process group signalled, tree not verified';
  };
  const sweep = async (): Promise<void> => {
    // Чтение таблицы процессов без срока (`identityOfPid`) повисло бы вместе со снятием: срок и
    // потеря аренды остались бы без действия. Не прочиталось за срок — как не прочиталось.
    let waiting: NodeJS.Timeout | undefined;
    const identity = await Promise.race([
      identityRead,
      new Promise<null>((resolve) => {
        waiting = setTimeout(() => resolve(null), IDENTITY_WAIT_MS);
      }),
    ]);
    clearTimeout(waiting);
    if (!identity) {
      // Личность не прочиталась — снимаем корень (и его группу) по номеру; остаток назван.
      residual = await killBlind();
      return;
    }
    const report = await stopTree(identity, {
      marker: { name: CHECK_LEASE_ENV, value: lease.leaseId },
      group: true,
      ...(deps.graceMs !== undefined ? { graceMs: deps.graceMs } : {}),
    });
    if (report.residual.length > 0 || report.unknown)
      residual = [
        report.residual.length > 0
          ? `residual pids ${report.residual.map((r) => r.pid).join(',')}`
          : '',
        report.unknown ?? '',
      ]
        .filter(Boolean)
        .join('; ');
  };
  const stop = (why: RunEnd): void => {
    if (stopping) return;
    stopping = why;
    stopped = sweep();
  };

  const deadline = setTimeout(() => stop('deadline'), spec.deadlineMs);
  const beat = setInterval(() => {
    let answer: ReturnType<RunLease['heartbeat']>;
    try {
      answer = lease.heartbeat();
    } catch (error) {
      // Брошенное из таймера — необработанное исключение процесса: умерло бы всё ядро со всеми
      // задачами. Удар, который бросил, — непрочитанный удар (F25): следующий попробует снова.
      answer = { unknown: error instanceof Error ? error.message : String(error) };
    }
    // Аренду отобрали (снята как устаревшая) — слот уже чужой: прогон снимается. Непрочитанная
    // аренда — не «отобрали» (F25): следующий удар прочтёт снова.
    if (answer === 'lost') stop('lease-lost');
  }, lease.beatMs);
  const onAbort = (): void => stop('aborted');
  deps.signal?.addEventListener('abort', onAbort, { once: true });
  if (deps.signal?.aborted) onAbort();

  const exit = await closed;
  clearTimeout(deadline);
  clearInterval(beat);
  deps.signal?.removeEventListener('abort', onAbort);
  // Корень вышел раньше, чем остановка дошла до конца дерева: ждём её отчёт об остатке.
  await stopped;
  const end: RunEnd = stopping ?? 'exit';
  return finish(end, exit.code, exit.signal, residual ? { residual } : {});
}
