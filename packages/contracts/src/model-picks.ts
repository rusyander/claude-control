/**
 * Какие модели каталога предлагать в выборе: только самую свежую модель каждого
 * семейства (владелец, 15.11.2026: старые версии нигде не предлагаются).
 *
 * Сам каталог при этом остаётся полным — по старым записям сервер решает
 * автозамену дефолта и считает цены, а карточка каталога раскрывает весь список.
 * Режется только выбор: панель (`modelSelectOptions`) и телефон (композер) зовут
 * эту одну функцию, а не два расчёта.
 *
 * Правила:
 * - модель, пропавшая у контура (`retired`), не предлагается и места свежей в
 *   семействе не занимает;
 * - модель без семейства (каталог контура семейств не объявляет) не
 *   сравнивается ни с кем и остаётся;
 * - внутри семейства остаётся модель с самой поздней датой выхода; у равных дат
 *   остаются все — какую из них выкинуть, по данным не решить;
 * - `keep` (уже выбранное значение) остаётся, даже старое: поле обязано
 *   показывать то, что реально стоит в настройках. Пропавшую у контура выбранную
 *   модель возвращает не этот список, а `withCurrentValue` — голым id, без
 *   подписи «можно выбрать».
 * Порядок каталога сохраняется.
 *
 * Модуль самодостаточен — ни одного импорта: телефон резолвит его прямо в
 * исходник (`VALUE_MODULES` в `apps/mobile/metro.config.js`).
 */
export interface PickableModel {
  id: string;
  family: string;
  releaseDate?: string;
  retired?: boolean;
}

/** Дата выхода `YYYY`, `YYYY-MM` или `YYYY-MM-DD` в сравнимый ключ; пусто — самая ранняя. */
function releaseKey(date: string | undefined): string {
  if (!date) return '0000-00-00';
  const [year = '0000', month = '01', day = '01'] = date.split('-');
  return `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
}

export function newestPerFamily<T extends PickableModel>(models: readonly T[], keep?: string): T[] {
  const newest = new Map<string, string>();
  for (const model of models) {
    if (model.retired || !model.family) continue;
    const key = releaseKey(model.releaseDate);
    const best = newest.get(model.family);
    if (best === undefined || key > best) newest.set(model.family, key);
  }

  return models.filter((model) => {
    if (model.retired) return false;
    if (keep && model.id === keep) return true;
    if (!model.family) return true;
    return releaseKey(model.releaseDate) === newest.get(model.family);
  });
}
