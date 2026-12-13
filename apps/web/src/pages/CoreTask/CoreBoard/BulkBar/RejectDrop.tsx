import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '@shared/lib/cn';
import { Typography } from '@shared/ui/typography';
import type { BoardDrag } from '../useBoardDrag';
import styles from './BulkBar.module.scss';

/** Полоса «Отклонить» на время перетаскивания: появляется, если хоть одной тянутой карточке ход разрешён. */
export function RejectDrop({ drag }: { drag: BoardDrag }) {
  const { t } = useTranslation();
  const [over, setOver] = useState(false);
  if (!drag.active || !drag.canDrop('rejected')) return null;
  return (
    <div
      className={cn(styles.reject, over && styles.rejectOver)}
      onDragOver={(e) => {
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        drag.drop('rejected');
      }}
      data-board-drop="rejected"
    >
      <Typography variant="body-sm" weight="medium" as="span">
        {t('coreBoard.bulk.drag.reject')}
      </Typography>
    </div>
  );
}
