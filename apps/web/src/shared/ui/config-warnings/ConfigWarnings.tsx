import { useTranslation } from 'react-i18next';
import type { ConfigWidening } from '@agentdeck/contracts/core/config';
import { Typography } from '../typography';
import { sectionLabel } from './sectionLabel';

/**
 * Что запись настройки ядра расширила (пункт человека снят, `ask → auto`, класс модели поднят,
 * делегирование или слияние включено): раздел и слова самого ядра. Показ ОДИН на все карточки,
 * которые пишут настройку, — под кнопкой «Сохранить». Одинаковое предупреждение от ядра два раза
 * подряд не теряет строку: ключ несёт номер. Текст — общий ключ `coreLaunch.lead.widened`.
 */
export function ConfigWarnings({ warnings }: { warnings: readonly ConfigWidening[] | undefined }) {
  const { t } = useTranslation();
  if (!warnings || warnings.length === 0) return null;
  return (
    <>
      {warnings.map((w, i) => (
        <Typography
          key={`${i}:${w.section}:${w.detail}`}
          variant="caption"
          color="warning"
          as="p"
          role="status"
          data-config-widened={w.section}
        >
          {t('coreLaunch.lead.widened', { section: sectionLabel(t, w.section), detail: w.detail })}
        </Typography>
      ))}
    </>
  );
}
