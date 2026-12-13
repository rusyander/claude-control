import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import styles from './CoreTaskCardModal.module.scss';

interface FactProps {
  name: string;
  term: string;
  /** `null` — факта нет: «нет данных», никогда не 0 (P160). */
  children: ReactNode | null;
}

/** Строка списка фактов окна карточки: термин и значение, `data-card-fact` для проверок. */
export function Fact({ name, term, children }: FactProps) {
  const { t } = useTranslation();
  const absent = children === null || children === undefined;
  return (
    <>
      <dt className={styles.term}>{term}</dt>
      <dd
        className={styles.value}
        data-card-fact={name}
        data-card-fact-absent={absent || undefined}
      >
        {absent ? <span className={styles.noData}>{t('coreBoard.modal.noData')}</span> : children}
      </dd>
    </>
  );
}
