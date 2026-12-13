import type { Fact } from '@agentdeck/contracts/core/facts';
import type { CheckAnswer, CheckRegistry, CheckRequest } from '@agentdeck/contracts/core/records';
import type { CheckService } from '../../conductor/checks/index.ts';
import type { ConductorHooks, HookVerdict, StepCtx } from '../../conductor/run/run.types.ts';
import { maskSink } from '../../context/sinks/index.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { clip } from '../../lib/clip.ts';
import type { CheckScope } from '../verifier-wiring/context.ts';
import type { ConductorWiringDeps } from './conductor-wiring.types.ts';
import { armOf, mayBeDelegated } from './delegation-arm.ts';
import { copyBaseOf } from './delegation-mutate.ts';

/**
 * Ступень L3 работы делегата (этап 18, WP4, P222): статические проверки реестра копии (класс
 * `static` — линт, проверка типов), суженные до тронутых единиц, идут зелёными до ревью. Тест не
 * трогает ошибку типов — L1 её не видит, L4 мутирует строки, а не типы; эта ступень — единственная,
 * что её ловит. Прогон — тем же входом проверок ядра (`requestCheck`, дорога `conductor`), что у
 * итога: очередь, запись, повтор по ключу. Красная — отказ шага `delegated-static-red`, тот же путь
 * возврата на D, что у красной ступени (`delegated-failure`, P197). Ступени нечего судить (реестр
 * копии не прочитан, класса `static` нет, правка не задела ни одной единицы, вход проверок не готов,
 * ответ без вердикта) — она названа «не прогнана» сигналом `delegate-static-not-run`, а не пропущена
 * молча: повтор на D такого не исправит, а человек должен видеть, что ступени не было.
 */

export const STATIC_RED_CODE = 'delegated-static-red';
export const STATIC_NOT_RUN_SIGNAL = 'delegate-static-not-run';
/** Ждать ответа с записью (`running` — переспросить, P68), как ждёт итог. */
export const L3_WAIT_MS = 30 * 60_000;
const POLL_MS = 500;
/** Строки вывода красной проверки в причине: компилятор называет файл, строку и код ошибки. */
const EXCERPT_LINES = 6;
const EXCERPT_LINE_CHARS = 300;
const REASON_CHARS = 2000;

/** Вход проверок ядра — та же обвязка очереди, что у инструмента `check` и итога. */
export interface StaticPort {
  scope(
    repo: { repoKey: string; path: string; baseRef: string | null },
    taskId?: string,
  ): Promise<CheckScope>;
  service(): Promise<Fact<Pick<CheckService, 'requestCheck' | 'log'>>>;
}

export interface StaticAsk {
  checkId: string;
  unit: string;
}

/**
 * Что гнать: каждая запись класса `static`. Проверка уровня пакета — по каждой тронутой единице
 * (изменённые против базы и их потребители — `changedUnitsOf`), проекта или набора файлов — один раз
 * на `.`, если что-то тронуто и её выборка (`selects`) задевает тронутое. Порядок — порядок реестра,
 * единицы по алфавиту: две ступени на одном дереве просят одно и то же.
 */
export function staticAsks(registry: CheckRegistry, changedUnits: readonly string[]): StaticAsk[] {
  const touched = [...new Set(changedUnits)].filter((u) => registry.units[u]).sort();
  const out: StaticAsk[] = [];
  if (touched.length === 0) return out;
  for (const entry of registry.checks) {
    if (entry.class !== 'static') continue;
    if (entry.unit === 'package') {
      for (const unit of touched) out.push({ checkId: entry.id, unit });
      continue;
    }
    // `selects: []` — весь репозиторий (контракт), выборка есть только у непустого списка (F-195).
    // Единица выборки, которой нет в реестре, — задета, как у шлюза (`compose.inChangedClosure`):
    // сомнение не ослабляет проверку, она идёт, а не пропадает молча (FP-2).
    if (
      entry.selects &&
      entry.selects.length > 0 &&
      !entry.selects.some((u) => registry.units[u] === undefined || touched.includes(u))
    )
      continue;
    out.push({ checkId: entry.id, unit: '.' });
  }
  return out;
}

type Outcome =
  | { kind: 'green' }
  | { kind: 'red'; recordId: string | null; why: string }
  | { kind: 'not-run'; why: string };

/** Ответ входа → исход ступени. Вердикт без записи зелёным не считается (как у инструмента модели). */
export function outcomeOf(answer: CheckAnswer): Outcome {
  switch (answer.kind) {
    case 'replay':
      if (answer.verdict === 'pass' || answer.verdict === 'pass-flaky') return { kind: 'green' };
      if (answer.verdict === 'fail')
        return { kind: 'red', recordId: answer.recordId, why: answer.header };
      return { kind: 'not-run', why: `replay without a verdict: ${answer.header}` };
    case 'ran': {
      const v = answer.verdict;
      if (v.kind === 'fail') {
        const names = answer.failing.slice(0, 3).map((f) => f.name);
        return {
          kind: 'red',
          recordId: answer.recordId,
          why: `exit ${answer.exit ?? 'none'}${names.length > 0 ? `, failing ${names.join(', ')}` : ''}`,
        };
      }
      if (v.kind === 'no-verdict') return { kind: 'not-run', why: `no verdict (${v.reason})` };
      if (answer.recordId === null)
        return { kind: 'not-run', why: `green not recorded: ${answer.note ?? 'store refused'}` };
      return { kind: 'green' };
    }
    case 'defer':
      return { kind: 'not-run', why: `deferred until ${answer.until}: ${answer.reason}` };
    case 'refuse':
      return { kind: 'not-run', why: `refused: ${answer.unmet.map((u) => u.code).join(', ')}` };
    case 'narrow':
      return { kind: 'not-run', why: `narrowed to ${answer.units.join(', ')}: ${answer.reason}` };
    case 'running':
      return { kind: 'not-run', why: `still running since ${answer.since}` };
    case 'leased':
      return { kind: 'not-run', why: 'leased to a caller' };
    case 'absent':
      return { kind: 'not-run', why: 'no record' };
  }
}

/**
 * Строки вывода, что называют ошибку (предупреждения — только если ошибок нет, F-196); нет таких —
 * хвост лога. Маска — та же, что у выдержек.
 */
export function excerptOf(log: string): string {
  const lines = log.split(/\r?\n/).filter((l) => l.trim() !== '');
  // Итог линтера «0 errors, 5 warnings» ошибку не называет (F-216): без него строки предупреждений остаются.
  const errors = lines.filter((l) => /error|✗|×/i.test(l.replace(/\b0 errors?\b/gi, '')));
  const named = errors.length > 0 ? errors : lines.filter((l) => /warning/i.test(l));
  const shown = (named.length > 0 ? named : lines.slice(-EXCERPT_LINES)).slice(0, EXCERPT_LINES);
  // Маска — на каждой строке ДО среза: срез посреди ключа оставил бы хвост, который детектор не узнает (F-07).
  return shown.map((l) => clip(maskSink(l.trim(), 'excerpt').text, EXCERPT_LINE_CHARS)).join(' | ');
}

/** Одна красная проверка: имя (`проверка@единица`) и весь её текст (имя, причина, выдержка). */
export interface StaticRed {
  name: string;
  text: string;
}

const REASON_HEAD = 'delegate edit red at the static checks (L3): ';
const REASON_SEP = '; ';

/**
 * Причина отказа L3 целиком в пределах `REASON_CHARS` (F-51): её читают сигнал `step-red` и бриф
 * следующего круга, и они режут по этому пределу. Маска — на каждой красной ДО среза (F-07). Доля
 * длинных красных — остаток после коротких; не хватает даже на имя — перечисляются одни имена, а
 * что не влезло, названо числом. Имя красной не отрезается выдержкой другой.
 */
export function redReason(reds: readonly StaticRed[]): string {
  const parts = reds.map((r) => ({
    name: maskSink(r.name, 'excerpt').text,
    text: maskSink(r.text, 'excerpt').text,
  }));
  const room = REASON_CHARS - REASON_HEAD.length;
  let budget = room - REASON_SEP.length * (parts.length - 1);
  const caps = new Map<number, number>();
  let left = parts.length;
  for (const i of parts
    .map((_, at) => at)
    .sort((a, b) => parts[a]!.text.length - parts[b]!.text.length)) {
    const cap = Math.min(parts[i]!.text.length, Math.floor(budget / left));
    caps.set(i, cap);
    budget -= cap;
    left -= 1;
  }
  const fits = parts.every((p, i) => caps.get(i)! >= Math.min(p.text.length, p.name.length + 1));
  if (fits)
    return `${REASON_HEAD}${parts.map((p, i) => clip(p.text, caps.get(i)!)).join(REASON_SEP)}`;
  const names = parts.map((p) => `${p.name} red`);
  const shown: string[] = [];
  let used = 0;
  for (const [i, n] of names.entries()) {
    const more = names.length - i - 1;
    const tail = more > 0 ? ` (+${more} more)` : '';
    if (used + n.length + tail.length > room - REASON_SEP.length && shown.length > 0) break;
    shown.push(n);
    used += n.length + REASON_SEP.length;
  }
  const rest = names.length - shown.length;
  return clip(
    `${REASON_HEAD}${shown.join(REASON_SEP)}${rest > 0 ? ` (+${rest} more)` : ''}`,
    REASON_CHARS,
  );
}

export interface StaticRung {
  facts: Record<string, unknown>;
  refusal?: Extract<HookVerdict, { ok: false }>;
}

export interface StaticRungDeps {
  now?: () => number;
  pollMs?: number;
  waitMs?: number;
}

const why = (f: Fact<unknown>): string => ('unknown' in f ? f.unknown : 'absent');

/**
 * Один срок на всю ступень (`until`) и выход по концу задачи: отменённая задача не держит цикл
 * N×30 минут (F-32). Конец задачи — `ended`, ответ не просится.
 */
async function ask(
  task: LiveTask,
  service: Pick<CheckService, 'requestCheck'>,
  req: CheckRequest,
  until: number,
  deps: StaticRungDeps,
): Promise<CheckAnswer | { kind: 'ended'; why: string }> {
  const now = deps.now ?? Date.now;
  for (;;) {
    if (task.state.ended !== null)
      return { kind: 'ended', why: `task ended (${task.state.ended})` };
    const answer = await service.requestCheck(req);
    if (answer.kind !== 'running' || now() >= until) return answer;
    await new Promise((done) => setTimeout(done, deps.pollMs ?? POLL_MS));
  }
}

/**
 * L3 над копией шага, отданного делегату. Красная хоть одна проверка — отказ с выдержкой вывода
 * каждой красной; не прогнанные названы сигналом при любом итоге (и рядом с красной).
 */
export async function delegatedStaticRung(
  task: LiveTask,
  s: StepCtx,
  port: StaticPort,
  deps: StaticRungDeps = {},
): Promise<StaticRung> {
  const notRun: string[] = [];
  const named = (reasons: string[]): void => {
    task.append({
      kind: 'signal',
      actor: 'core',
      unitId: s.unitId,
      stepId: s.stepId,
      data: {
        signal: STATIC_NOT_RUN_SIGNAL,
        severity: 'info',
        subject: 'L3',
        detail: clip(`not run: ${reasons.join('; ')}`, REASON_CHARS),
      },
    });
  };
  const skipped = (reason: string): StaticRung => {
    named([reason]);
    return { facts: { static: `not run: ${reason}` } };
  };
  if (!s.copyDir) return skipped('the step has no copy');
  const unit = task.state.units[s.unitId];
  const repo = task.state.created?.repos.find((r) => r.repoKey === unit?.repoKey);
  if (!repo) return skipped('the unit has no repository');
  const base = copyBaseOf(task, s.unitId);
  if (typeof base !== 'string') return skipped(`unit base: ${base.unknown}`);
  // Вход проверок упал (F-137): ступень «не прогнана» названа сигналом, шаг цикла не падает.
  // Сообщение исключения может нести ключ из окружения: маска, как у красной причины (F-217).
  const failed = (err: unknown): string =>
    maskSink(`check entry failed: ${err instanceof Error ? err.message : String(err)}`, 'excerpt')
      .text;
  let scope: CheckScope;
  try {
    scope = await port.scope(
      { repoKey: repo.repoKey, path: s.copyDir, baseRef: base },
      task.taskId,
    );
  } catch (err) {
    return skipped(failed(err));
  }
  if (!('value' in scope.registry)) return skipped(`copy registry: ${why(scope.registry)}`);
  const registry = scope.registry.value;
  if (!registry.checks.some((c) => c.class === 'static'))
    return skipped('no static check in the copy registry');
  const asks = staticAsks(registry, scope.changedUnits);
  if (asks.length === 0) return skipped('the delegate edit touches no unit of the copy registry');
  let service: Fact<Pick<CheckService, 'requestCheck' | 'log'>>;
  try {
    service = await port.service();
  } catch (err) {
    return skipped(failed(err));
  }
  if (!('value' in service)) return skipped(`check entry: ${why(service)}`);
  const reds: StaticRed[] = [];
  const ran: string[] = [];
  const now = deps.now ?? Date.now;
  const until = now() + (deps.waitMs ?? L3_WAIT_MS);
  for (const a of asks) {
    const req: CheckRequest = {
      road: 'conductor',
      origin: 'core',
      taskId: task.taskId,
      stepId: s.stepId,
      project: repo.repoKey,
      copyDir: s.copyDir,
      class: 'work',
      phase: 'mid-task',
      checkId: a.checkId,
      unit: a.unit,
      changedUnits: scope.changedUnits,
      exec: 'core',
    };
    const name = `${a.checkId}@${a.unit}`;
    let got: Outcome;
    try {
      const answer = await ask(task, service.value, req, until, deps);
      got = answer.kind === 'ended' ? { kind: 'not-run', why: answer.why } : outcomeOf(answer);
    } catch (err) {
      got = { kind: 'not-run', why: failed(err) };
    }
    if (got.kind === 'not-run') {
      notRun.push(`${name} ${got.why}`);
      // Задача кончилась — остальным проверкам спрашивать некого (F-32).
      if (task.state.ended !== null) break;
      continue;
    }
    ran.push(name);
    if (got.kind === 'green') continue;
    let excerpt = '';
    try {
      const log = got.recordId === null ? null : service.value.log(req, got.recordId);
      excerpt = log && 'value' in log ? excerptOf(log.value) : '';
    } catch {
      // Вывод красной не прочитан — красная остаётся красной, без выдержки.
    }
    reds.push({ name, text: `${name} red (${got.why})${excerpt ? `: ${excerpt}` : ''}` });
  }
  if (notRun.length > 0) named(notRun);
  const facts: Record<string, unknown> = {
    static: reds.length > 0 ? 'red' : ran.length > 0 ? 'green' : 'not run',
    ...(ran.length > 0 ? { staticRan: ran } : {}),
    ...(notRun.length > 0 ? { staticNotRun: notRun } : {}),
  };
  if (reds.length === 0) return { facts };
  return {
    facts,
    refusal: {
      ok: false,
      stop: 'step',
      code: STATIC_RED_CODE,
      // Каждой красной — своя доля причины, вся причина — в REASON_CHARS (F-197, F-51).
      reason: redReason(reds),
    },
  };
}

const OK: HookVerdict = { ok: true };

/**
 * Зона L3: после суда владения и L4 (`splitHooks`) — до ревью. Шаг не делегата и задача без
 * делегата в наборе ступень не видят: прежний путь, ни одного запроса проверки.
 */
export function delegationStaticHooks(
  deps: Pick<ConductorWiringDeps, 'registry'> & {
    verifier: { queue: StaticPort };
  },
  rung: StaticRungDeps = {},
): ConductorHooks {
  return {
    // Шагу, которому уже отказали суд владения L2 или мутанты L4, настоящие проверки не гоняются
    // (F-33): обход крючков (`hooks.postStep`) на первом отказе останавливается (F-199), сюда такой
    // шаг не доходит.
    async postStep(s: StepCtx) {
      const task = deps.registry.live(s.taskId);
      if (!task || !mayBeDelegated(task) || !armOf(task, s).delegated)
        return { verdict: OK, facts: {} };
      const got = await delegatedStaticRung(task, s, deps.verifier.queue, rung);
      return { verdict: got.refusal ?? OK, facts: got.facts };
    },
  };
}
