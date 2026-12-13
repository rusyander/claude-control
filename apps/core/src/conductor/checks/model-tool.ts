/**
 * Инструмент модели `check` (03 §Model tools, 07) поверх единого входа (G21). Фасад: модуль разросся
 * за 400 строк и разложен по папке `model-tool/`, пути импорта прежние.
 *
 * - `run.ts` — вход инструмента и прогон единиц под общим бюджетом ответа;
 * - `scope.ts` — что в `scope` единица реестра, имя теста или путь (путь отклоняется до запуска);
 * - `unit.ts` — ответ входа в строку ответа модели, маска, порядок «худший вердикт решает»;
 * - `log.ts` — хвост журнала красной единицы и чтение журнала окном;
 * - `types.ts` — типы контекста и ответа.
 */
export { readCheckLog } from './model-tool/log.ts';
export { checkTool, modelCheck } from './model-tool/run.ts';
export type {
  CheckLogRefusal,
  CheckLogWindow,
  ModelCheckContext,
  ModelCheckReply,
  ModelCheckUnit,
  ModelCheckVerdict,
} from './model-tool/types.ts';
