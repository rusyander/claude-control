import type { JournalLine } from '@agentdeck/contracts/core/journal';
import type { UserLayerInventory } from '@agentdeck/contracts/core/user-layer';
import type { CliAdapter, LayerRun } from '../../adapters/adapter.types.ts';
import { modelRank as rankOnLadder } from '../../economy/tier-ladder.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import type { LiveTask } from '../../journal/resume.ts';
import type { PermitContext } from '../../policy/permit/permit.types.ts';
import { inventorySession } from './layer-journal.ts';
import { isLeadWorker } from './lead-worker.ts';
import type { RoadStart } from './road.types.ts';

/**
 * Факты слоя человека у сеанса для судьи права (06:115, 06:124, G5) и крана слоя: режим навыков,
 * подагенты, опись слоя. Опись считает старт сеанса (`journalLayerStart`); сеанс прежнего ядра,
 * прикреплённый заново, считает её лениво — с тем слоем репозитория, с которым он запущен на деле
 * (`session.started.layer`), один раз за жизнь сеанса в этом процессе.
 */

export interface SessionLayerBook {
  /** Опись, посчитанная стартом сеанса (`null` — переходник описи не даёт). */
  started(sessionId: string, inventory: UserLayerInventory | null): void;
  /**
   * Поля слоя `PermitContext`; заодно ставит ленивую опись сеанса, если старт её ещё не дал.
   * `leaseModel` — маршрут сеанса знает только модель аренды, и привязка направила в неё имена
   * ступеней (`aliasesToLeaseModel`, F-36): имя модели на проводе (под ним её знает сервер).
   * `null` — имена ступеней никуда не направлены.
   */
  context(
    start: RoadStart,
    adapter: CliAdapter | undefined,
    leaseModel?: string | null,
  ): Pick<PermitContext, 'layer' | 'subagents'>;
  /** Опись сеанса для крана слоя; сеанса нет в книге — `null` (кандидатов отказа нет). */
  inventoryOf(sessionId: string): UserLayerInventory | null;
  forget(sessionId: string): void;
}

/**
 * Слой сеанса из его `session.started`: слой репозитория и режим на деле. Строки нет или в ней нет
 * слоя — слой репозитория `true` (опись с определениями репозитория строже: больше определений
 * подагентов судится по их модели), режим — запрошенный шагом.
 */
function layerOf(task: LiveTask, start: RoadStart): Pick<LayerRun, 'repoLayer' | 'ran'> {
  const line = readJournalLines(task.dir, task.taskId).lines.find(
    (l) => l.kind === 'session.started' && l.sessionId === start.sessionId,
  ) as JournalLine<'session.started'> | undefined;
  const layer = line?.data.layer;
  return { repoLayer: layer?.repoLayer ?? true, ran: layer?.ran ?? start.layer.hooks };
}

function once<T>(read: () => T): () => T {
  let done = false;
  let value: T;
  return () => {
    if (!done) {
      value = read();
      done = true;
    }
    return value;
  };
}

export function createSessionLayerBook(): SessionLayerBook {
  const book = new Map<string, () => UserLayerInventory | null>();
  const inventoryOf = (sessionId: string): UserLayerInventory | null => {
    const read = book.get(sessionId);
    if (!read) return null;
    try {
      return read();
    } catch {
      // Опись не прочлась (журнал, файлы слоя) — определений не знаем: судится модель вызова.
      return null;
    }
  };
  return {
    started(sessionId, inventory) {
      book.set(sessionId, () => inventory);
    },
    context(start, adapter, leaseModel = null) {
      const { task, sessionId } = start;
      // Слой сеанса из журнала — одно чтение на обе ленивые выборки (опись и окружение подагента).
      const runOf = once(() => layerOf(task, start));
      if (!book.has(sessionId)) {
        const inventory = adapter?.inventory;
        book.set(
          sessionId,
          once(() => {
            if (!inventory) return null;
            const layer = runOf();
            return inventory(
              start.pin,
              start.cwd,
              layer.repoLayer,
              inventorySession(layer, start.layer),
            );
          }),
        );
      }
      // Ранг модели — лестница переходника сеанса (факты запуска CLI): алиас и полное имя одной
      // модели — одна ступень. Лестницы нет — ранг неизвестен, подагент с названной моделью
      // отказывается, с моделью сеанса идёт.
      const ladder = adapter?.ladder;
      const modelRank = (model: string): number | null => rankOnLadder(ladder, model);
      // Потолок (03:147, модель человека = потолок): задачи → названная модель сеанса → модель,
      // которую CLI сам назвал ЭТОМУ сеансу (`modelServed` журнала, читается в момент суда —
      // сеанс на модели CLI по умолчанию имени при старте не имеет). Догадки нет: не назвал никто —
      // чат без потолка задачи пускает модель с рангом, единица задачи отказывает.
      const ceiling = task.state.created?.modelCeiling ?? start.model;
      const reportedCeiling = () => {
        const sessions = task.state.sessions;
        const served = Object.hasOwn(sessions, sessionId) ? sessions[sessionId]!.modelServed : null;
        return served === null ? null : { model: served, rank: modelRank(served) };
      };
      // `subagentHooks` по контракту — и хук ядра, и запреты держатся внутри подагента (проба G5).
      const holds = adapter?.caps.subagentHooks === true;
      // Окружение модели подагента (D1): слой сеанса — один раз, файлы настроек — на каждом суде
      // (CLI перечитывает их посреди сеанса). Не прочлось или управляемые настройки не дают
      // однозначного ответа — `null`, судья отказывает.
      const envOf = adapter?.subagentModelEnv;
      const subagentEnv = envOf
        ? () => {
            try {
              const layer = runOf();
              return envOf(
                start.pin,
                start.cwd,
                layer.repoLayer,
                inventorySession(layer, start.layer),
              );
            } catch {
              return null;
            }
          }
        : null;
      return {
        layer: { skills: start.layer.skills },
        subagents: {
          allowed: holds,
          ceilingRank: ceiling === null ? null : modelRank(ceiling),
          ...(ceiling === null
            ? { reportedCeiling, openWithoutCeiling: start.stepKind === 'chat' }
            : {}),
          modelRank,
          // `'inherit'` — слово определения (модель сеанса), `null` — строки нет: решает окружение.
          // Агента с этим именем в описи нет — встроенный агент CLI (определение человека старше).
          definitionModel: (type) => {
            const own = inventoryOf(sessionId)?.agents.find((a) => a.name === type);
            if (own) return own.model;
            const builtIn = adapter?.builtInAgentModels;
            return builtIn && Object.hasOwn(builtIn, type) ? (builtIn[type] ?? null) : null;
          },
          ...(subagentEnv ? { subagentEnv } : {}),
          // Маршрут знает одну модель (F-36): её имя на проводе и написания ступеней, которые
          // привязка переходника направила в неё, — модель сеанса; переходник без такой привязки не
          // направляет ничего. Написания переходник даёт в нижнем регистре: CLI сводит регистр и
          // пробелы по краям сам, прежде чем развернуть имя ступени.
          ...(leaseModel !== null
            ? {
                servedAsSession: (model: string) =>
                  model === leaseModel ||
                  (adapter?.aliasedRungs ?? []).includes(model.trim().toLowerCase()),
              }
            : {}),
          readOnlyHolds: holds,
          // Единица задачи под ведением (этап 11, P141); чат под ведением только наблюдается.
          // Шаг ревью — не исполнитель ведущего: его дорожки и проверяющие — субагенты режима ревью.
          leadWorker: isLeadWorker(task.state, start.stepKind),
        },
      };
    },
    inventoryOf,
    forget(sessionId) {
      book.delete(sessionId);
    },
  };
}
