import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { JournalCorruptError } from '../../journal/journal.types.ts';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import {
  greenIntegrations,
  openAfterPublish,
  publishedSplitUnits,
} from '../requirements/after-publish.ts';

/** Зоны единиц после MR: то, что `decideNext` получает как `openAfterPublish`. */
export type AfterPublishZones = ReturnType<typeof openAfterPublish>;

/**
 * Ответ кэша: зоны (или `null` — единиц после MR нет), либо `unknown` — журнал не прочитан.
 * `failures` — номер сбоя в полосе подряд (1 — первый: заметка пишется раз, а не на каждом повторе;
 * по нему же реже повтор). `lasting` — сбой, который повтором не проходит: журнал испорчен
 * (`JournalCorruptError`), в отличие от занятого файла (EBUSY/EPERM).
 */
export type AfterPublishRead =
  | { zones: AfterPublishZones | null }
  | { unknown: string; failures: number; lasting: boolean };

/**
 * Зона единицы, сдавшей MR (и требования зелёной интеграции, P216), судится по строкам журнала
 * (остаток D5), а чтение журнала — файл целиком.
 * Пересчёт идёт только когда в журнале появилась новая строка (`state.seq` сменился): цикл
 * исполнителя крутится и без новых строк (такты, ожидания), и чтение на каждом обороте читало бы
 * один и тот же файл (F-59). Без единицы после MR журнал не читается вовсе.
 *
 * Сбой чтения (EBUSY/EPERM — антивирус держит файл) — `unknown`, а не выброс: выброс кончал цикл
 * исполнителя (F-35). Прежние зоны не отдаются — они могут не знать требования, открытого
 * непрочитанными строками, а суд без зоны закрыл бы единицу как «открытых нет»; запомненный seq не
 * сдвигается, и следующий вызов читает снова (повтор ведёт цикл по своему таймеру).
 */
export function createAfterPublishCache(
  read: () => readonly JournalLine[],
): (state: TaskFoldState) => AfterPublishRead {
  let last: { seq: number; zones: AfterPublishZones | null } | null = null;
  let failures = 0;
  return (state) => {
    if (last?.seq === state.seq) return { zones: last.zones };
    let zones: AfterPublishZones | null = null;
    if (publishedSplitUnits(state).length > 0 || greenIntegrations(state).length > 0) {
      try {
        zones = openAfterPublish(state, read());
      } catch (err) {
        failures += 1;
        return {
          unknown: (err instanceof Error ? err.message : String(err)).slice(0, 300),
          failures,
          lasting: err instanceof JournalCorruptError,
        };
      }
    }
    failures = 0;
    last = { seq: state.seq, zones };
    return { zones };
  };
}
