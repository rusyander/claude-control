import type { JournalLine } from '@agentdeck/contracts/core/journal';
import type { AdapterEvent } from '../../adapters/index.ts';
import type { SessionBinding } from '../../conductor/model-tools/model-tools.types.ts';
import type { LiveTask } from '../../journal/resume.ts';
import type { ObserverNote, ObserverTap } from './observer-wiring.types.ts';

/**
 * Кран активности сессий (этап 8, F9): по потоку каждой сессии — когда было последнее живое
 * событие (рабочее монотонное время ядра, сон машины вычтен), идёт ли наш ход (`turn.started` без
 * `turn.ended`), каких инструментов сессия ждёт (запрос без результата → класс действия) и не ждёт
 * ли CLI ответа о праве в самом потоке (после `permit.request` разговор не двигался). Тик тишины
 * (`stall.ts`) читает это и пишет переходы; сам кран пишет только `output` — первое живое событие
 * затихшей сессии возвращает её в `live` (quiet → live, никогда live → live).
 *
 * История прикреплённой заново сессии (`inHistory`) восстанавливает ход и ожидания, но живым
 * событием не считается: её строки старые, отсчёт тишины после перезапуска идёт от прикрепления.
 */

export interface SessionActivity {
  /** Последнее живое событие (или первое знакомство с сессией) в рабочем монотонном времени. */
  lastAt: number;
  /** Наш ход в работе. */
  turn: boolean;
  /**
   * CLI сказал хоть слово (любое событие потока, история прикрепления тоже, либо строка журнала
   * по его слову — засев при знакомстве, `spokenInJournal`): до первого слова отосланная вводная —
   * ход в работе, которого книга по эху ещё не видит.
   */
  spoke: boolean;
  /**
   * CLI подал голос жизни до хода (`cli.alive`: начались хуки SessionStart) — немым стартом он не
   * судится, пока хуки идут (`hooksOpen`, `hooksEndedAt`). Словом это не считается: ни хода, ни вывода, ни отсчёта тишины оно не трогает —
   * тишина после него судится обычным путём (silent, проба, сигнал).
   */
  alive: boolean;
  /** Хуки старта, начатые и ещё не ответившие (`cli.alive` с `hook`; D4). */
  hooksOpen: number;
  /**
   * Когда ответил последний хук; нет — голос жизни без счёта хуков (немой старт снят). Читается
   * только при `hooksOpen === 0`: все хуки ответили, а эха вводной нет — немой старт снова
   * судится, отсчёт не раньше этого мига.
   */
  hooksEndedAt?: number;
  /** Ждущие вызовы: id → класс действия. */
  pending: Map<string, string>;
  /** CLI спросил о праве строкой потока и ждёт ответа (после вопроса разговор не двигался). */
  permitWaiting: boolean;
}

/** Класс действия запрошенного вызова: тот же словарь, что `tool.event.effectClass`. */
export type ToolClassOf = (
  task: LiveTask,
  binding: SessionBinding,
  call: { tool: string; input: unknown },
) => string;

/** Без классификатора — один класс на все вызовы: порог тогда только из значения спеки. */
export const UNCLASSIFIED_TOOL = 'tool';

export interface ActivityDeps {
  now: () => number;
  note?: ObserverNote;
  classOf?: ToolClassOf;
}

export interface ActivityBook {
  tap: ObserverTap;
  /** Активность сессии; нет — кран её ещё не видел. */
  get(sessionId: string): SessionActivity | undefined;
  /** Активность сессии, заведённая сейчас, если её не было (тик знакомится с сессией). */
  touch(sessionId: string): SessionActivity;
  forget(sessionId: string): void;
  /** Сессии, о которых кран что-то знает. */
  sessions(): string[];
}

/**
 * Строки журнала, которые пишутся только по слову CLI: расход хода, ход самого CLI, вызовы и их
 * начало, субагенты и фон, заявление шага, возврат из тишины (`output`). Вводная, проба, `silent`
 * и прочие строки ядра — не слово: их пишут и о немом CLI.
 */
const SPOKEN_KINDS: ReadonlySet<string> = new Set([
  'turn.usage',
  'turn.cli-initiated',
  'tool.event',
  'tool.started',
  'agent.spawned',
  'agent.ended',
  'bg.started',
  'bg.ended',
  'step.claimed',
]);

/**
 * Сессии, о которых журнал уже знает, что их CLI говорил. Книга активности живёт в памяти ядра:
 * после перезапуска она пуста, а история потока доходит до неё только при прикреплении сессии
 * к шагу — оно бывает минутами позже (задача держится на нечитаемой жизни, шаг ждёт исполнителя).
 * Без этого засева заговорившая сессия судилась бы немым стартом (ревью 16.11).
 */
export function spokenInJournal(lines: readonly JournalLine[]): Set<string> {
  const spoken = new Set<string>();
  for (const l of lines) {
    const data = l.data as { sessionId?: unknown; event?: unknown } | null;
    const said =
      SPOKEN_KINDS.has(l.kind) || (l.kind === 'session.transition' && data?.event === 'output');
    if (!said) continue;
    const sessionId = l.sessionId ?? (typeof data?.sessionId === 'string' ? data.sessionId : null);
    if (sessionId) spoken.add(sessionId);
  }
  return spoken;
}

/** Предел ждущих вызовов на сессию: поток с потерянными результатами не раздувает память. */
const PENDING_LIMIT = 256;

/**
 * Снимает ли событие ожидание права: да — только движение самого разговора (ход, вызов, его
 * результат, текст, расход, вопрос/отказ, ошибка) — оно идёт лишь после ответа. Строки жизни
 * субагентов и фона (`agent.*`, `bg.*`) и факт окна CLI пишет сам, пока ждёт: ответом они не
 * являются, иначе ждущая права сессия считалась бы затихшей. `true` у самого вопроса — он ставит
 * ожидание. Запись по каждому типу: новый тип события обязан решить здесь (проверка типов).
 */
const ANSWERS_PERMIT: Readonly<Record<AdapterEvent['type'], boolean>> = {
  init: true,
  'turn.started': true,
  'turn.ended': true,
  'turn.cli-initiated': true,
  'tool.requested': true,
  'tool.result': true,
  'text.delta': true,
  usage: true,
  ask: true,
  'permit.request': true,
  'hook.refused': true,
  error: true,
  window: false,
  'cli.alive': false,
  'agent.spawned': false,
  'agent.ended': false,
  'bg.started': false,
  'bg.ended': false,
};

export function createActivityBook(deps: ActivityDeps): ActivityBook {
  const book = new Map<string, SessionActivity>();
  const classOf = deps.classOf ?? (() => UNCLASSIFIED_TOOL);

  const touch = (sessionId: string): SessionActivity => {
    let entry = book.get(sessionId);
    if (!entry) {
      entry = {
        lastAt: deps.now(),
        turn: false,
        spoke: false,
        alive: false,
        hooksOpen: 0,
        pending: new Map(),
        permitWaiting: false,
      };
      book.set(sessionId, entry);
    }
    return entry;
  };

  const classify = (
    task: LiveTask,
    binding: SessionBinding,
    event: Extract<AdapterEvent, { type: 'tool.requested' }>,
  ): string => {
    try {
      return classOf(task, binding, { tool: event.name, input: event.input });
    } catch (error) {
      deps.note?.('observer.activity.class-failed', {
        taskId: binding.taskId,
        sessionId: binding.sessionId,
        tool: event.name,
        reason: error instanceof Error ? error.message : String(error),
      });
      return UNCLASSIFIED_TOOL;
    }
  };

  const tap: ObserverTap = {
    onEvent(task, binding, event, meta) {
      const entry = touch(binding.sessionId);
      // Голос жизни до хода — только против немого старта: не слово, не вывод, тишину не сбрасывает.
      if (event.type === 'cli.alive') {
        // Воспроизведённая история — прошлое ядро: пары хуков оттуда не должны сдвигать окно
        // немого старта (`hooksEndedAt`) и считаться голосом жизни нынешнего сеанса.
        if (meta.inHistory) return;
        entry.alive = true;
        if (event.hook === 'started') entry.hooksOpen += 1;
        if (event.hook === 'ended') {
          entry.hooksOpen = Math.max(0, entry.hooksOpen - 1);
          entry.hooksEndedAt = deps.now();
        }
        return;
      }
      entry.spoke = true;
      switch (event.type) {
        case 'turn.started':
          entry.turn = true;
          break;
        case 'turn.ended':
          entry.turn = false;
          entry.pending.clear();
          break;
        case 'tool.requested':
          // Вызов, начатый самим CLI (фон), не держит наш ход: его ожидание порог не растягивает.
          if (!event.cliInitiated && entry.pending.size < PENDING_LIMIT)
            entry.pending.set(event.toolUseId, classify(task, binding, event));
          break;
        case 'tool.result':
          entry.pending.delete(event.toolUseId);
          break;
        default:
      }
      if (ANSWERS_PERMIT[event.type]) entry.permitWaiting = event.type === 'permit.request';
      if (meta.inHistory) return;
      entry.lastAt = deps.now();
      const session = task.state.sessions[binding.sessionId];
      if (session?.state !== 'quiet') return;
      task.append({
        kind: 'session.transition',
        actor: 'core',
        sessionId: binding.sessionId,
        stepId: binding.stepId,
        data: { sessionId: binding.sessionId, event: 'output', from: 'quiet', to: 'live' },
      });
    },
  };

  return {
    tap,
    get: (sessionId) => book.get(sessionId),
    touch,
    forget: (sessionId) => {
      book.delete(sessionId);
    },
    sessions: () => [...book.keys()],
  };
}
