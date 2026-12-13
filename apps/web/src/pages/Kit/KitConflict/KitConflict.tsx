import { useTranslation } from 'react-i18next';
import type { KitWinner } from '@agentdeck/contracts/kit';
import { Badge } from '@shared/ui/badge';
import { Button } from '@shared/ui/button';
import { SelectField } from '@shared/ui/select-field';
import { Stack } from '@shared/ui/stack';
import { Typography } from '@shared/ui/typography';
import { toast } from '@shared/lib/toast';
import { useKitConflictWinner } from '@entities/Kit';
import { insideGlobal } from '../model/globalPath';
import type { KitConflictProps } from './KitConflict.types';
import styles from './KitConflict.module.scss';
import { toErrorMessage } from '../../../shared/api/toErrorMessage';

const WINNERS: readonly KitWinner[] = ['user', 'kit'];

/**
 * Одноимённый элемент есть и у человека в `~/.claude`, и в наборе панели.
 * - Тексты разные, выбора нет: спор виден явно — «наш и ваш» рядом (разница в окне элемента)
 *   и два шага выбора. Пока человек не выбрал, берётся его глобальный: шаги встроенных групп
 *   и режим «Ваши и набор панели» молча решают в его пользу.
 * - Выбор сделан или тексты совпадают: спокойный выбор победителя, как был.
 */
export function KitConflict({ item, globalDir, onCompare }: KitConflictProps) {
  const { t } = useTranslation();
  const winner = useKitConflictWinner();
  const twin = item.conflict;
  if (!twin) return null;
  const onError = (error: unknown) => toast.error(toErrorMessage(error));
  const pick = (value: KitWinner): void =>
    winner.mutate({ id: item.id, winner: value }, { onError });
  const path = insideGlobal(twin.userPath, globalDir);

  if (!twin.chosen && !twin.same) {
    return (
      <div
        className={`${styles.conflict} ${styles.open}`}
        role="group"
        aria-label={t('kit.clash.title')}
      >
        <Stack gap="var(--spacing-xs)">
          <Stack direction="row" align="center" gap="var(--spacing-xs)" wrap>
            <Badge tone="warning">{t('kit.clash.badge')}</Badge>
            <Typography variant="body-sm" as="span">
              {t('kit.clash.title')}
            </Typography>
          </Stack>
          <Typography variant="body-sm" color="muted">
            {t('kit.clash.text', { path })}
          </Typography>
          <Stack direction="row" align="center" gap="var(--spacing-xs)" wrap>
            <Button variant="secondary" size="sm" onClick={() => onCompare(item)}>
              {t('kit.clash.compare')}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={winner.isPending}
              onClick={() => pick('user')}
            >
              {t('kit.clash.keepYours')}
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={winner.isPending}
              onClick={() => pick('kit')}
            >
              {t('kit.clash.useKit')}
            </Button>
          </Stack>
        </Stack>
      </div>
    );
  }

  return (
    <div className={styles.conflict}>
      <Stack gap="var(--spacing-xs)">
        <SelectField
          label={t('kit.item.conflict', { path })}
          value={twin.winner}
          options={WINNERS.map((value) => ({ value, label: t(`kit.item.winner.${value}`) }))}
          onChange={(value) => pick(value as KitWinner)}
        />
        {twin.same ? null : (
          <div>
            <Button variant="ghost" size="sm" onClick={() => onCompare(item)}>
              {t('kit.clash.compare')}
            </Button>
          </div>
        )}
      </Stack>
    </div>
  );
}
