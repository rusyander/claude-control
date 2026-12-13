import { expect } from 'vitest';
import { i18n } from '@shared/config/i18n';
import { clearToasts, getToasts } from '@shared/lib/toast';

/**
 * Общая проверка записей настройки ядра (F-102): ответ ядра с `warnings` называется человеку, а не
 * выбрасывается. Вызывается `onSuccess` настоящей мутации (её параметры перехвачены у `useMutation`),
 * ответ — заглушка; ждём предупреждение с названием раздела и словами ядра.
 */
const WIDENED_REPLY = {
  view: { doc: {}, digest: 'd' },
  replayed: false,
  warnings: [{ section: 'workVolume', detail: 'рабочий том включён' }],
};

type OnSuccess = ((reply: never) => unknown) | undefined;

const call = (onSuccess: OnSuccess, reply: typeof WIDENED_REPLY) =>
  (onSuccess as ((reply: typeof WIDENED_REPLY) => unknown) | undefined)?.(reply);

export async function expectWideningNamed(onSuccess: OnSuccess): Promise<void> {
  await i18n.changeLanguage('ru');
  clearToasts();
  await call(onSuccess, WIDENED_REPLY);
  const warned = getToasts().filter((item) => item.tone === 'warning');
  expect(warned).toHaveLength(1);
  expect(warned[0]!.message).toContain('(рабочий том)');
  expect(warned[0]!.message).toContain('рабочий том включён');
  clearToasts();
}

/** Ответ записи с одним расширением — для карточек, которые показывают его под кнопкой. */
export const WIDENED_SAVE = { warnings: WIDENED_REPLY.warnings };
/** Строка под кнопкой: раздел и слова ядра в общем тексте `coreLaunch.lead.widened`. */
export const WIDENED_INLINE_TEXT = 'Запись расширила настройку (рабочий том): рабочий том включён';

/** Карточка с записью, ответившей расширением: строка стоит в разметке ровно один раз. */
export function expectInlineWidening(html: string): void {
  expect(html).toContain('data-config-widened="workVolume"');
  expect(html).toContain(WIDENED_INLINE_TEXT);
  expect(html.split(WIDENED_INLINE_TEXT)).toHaveLength(2);
}

/** Карточка без расширения в ответе записи строки не рисует. */
export function expectNoInlineWidening(html: string): void {
  expect(html).not.toContain('data-config-widened');
}

/**
 * Запись, у карточки которой есть своя строка под кнопкой, тоста о расширении не даёт: одно
 * расширение — одно место на экране.
 */
export async function expectNoWideningToast(onSuccess: OnSuccess): Promise<void> {
  clearToasts();
  await call(onSuccess, WIDENED_REPLY);
  expect(getToasts().filter((item) => item.tone === 'warning')).toEqual([]);
  clearToasts();
}

/** Ответ без расширения не шумит. */
export async function expectNoWideningNoise(onSuccess: OnSuccess): Promise<void> {
  clearToasts();
  await call(onSuccess, { ...WIDENED_REPLY, warnings: [] });
  expect(getToasts().filter((item) => item.tone === 'warning')).toEqual([]);
}
