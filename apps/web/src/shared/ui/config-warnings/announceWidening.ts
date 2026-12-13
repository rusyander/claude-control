import type { ConfigWidening } from '@agentdeck/contracts/core/config';
import { i18n } from '@shared/config/i18n';
import { toast } from '@shared/lib/toast';
import { sectionLabel } from './sectionLabel';

/** Расширение держится на экране дольше обычного тоста: его читают, чтобы решить, откатывать ли. */
const WIDENING_TOAST_MS = 8000;

/**
 * То же, что `ConfigWarnings`, для записей настройки, у которых нет своей строки под кнопкой
 * (переключатель, поле, карточка в другом срезе): каждое расширение — тост с разделом и словами
 * ядра. Вызывается из `onSuccess` записи с ответом `set-config`; без предупреждений молчит.
 */
export function announceWidening(
  reply: { warnings?: readonly ConfigWidening[] } | null | undefined,
): void {
  for (const w of reply?.warnings ?? []) {
    const section = sectionLabel((key) => i18n.t(key), w.section);
    toast.warning(i18n.t('coreLaunch.lead.widened', { section, detail: w.detail }), {
      duration: WIDENING_TOAST_MS,
    });
  }
}
