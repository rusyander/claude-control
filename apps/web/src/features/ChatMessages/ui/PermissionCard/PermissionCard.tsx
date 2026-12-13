import { useTranslation } from 'react-i18next';
import { Stack } from '@shared/ui/stack';
import { Typography } from '@shared/ui/typography';
import { Icon } from '@shared/ui/icon';
import { Button } from '@shared/ui/button';
import { permissionBadge } from '../../lib/permissionBadge';
import { summarize } from '../../lib/summarize';
import type { PermissionGuardReason } from '@agentdeck/contracts';
import { visibleControls } from '@agentdeck/contracts/visible-controls';
import type { PermissionCardProps } from './PermissionCard.types';
import styles from './PermissionCard.module.scss';

/**
 * Причина защиты бэкенда — словами до самой команды, чтобы «Разрешить» не нажимали по привычке:
 * каждое попадание, папка вызова и то, что разрешение — один запуск.
 */
function GuardReason({ guard }: { guard: PermissionGuardReason }) {
  const { t } = useTranslation();
  const hits = guard.hits && guard.hits.length > 0 ? guard.hits : [guard];
  return (
    <div className={styles.permissionGuard}>
      <Icon name="lock" size={16} />
      <div className={styles.permissionGuardBody}>
        <strong>{t('chat.permissionGuardTitle')}</strong>
        <ul className={styles.permissionGuardHits}>
          {hits.map((hit) => (
            <li key={`${hit.rule}:${hit.match}`}>
              {t(`chat.permissionGuardRules.${hit.rule}`)}{' '}
              <span className={styles.permissionGuardMatch}>{visibleControls(hit.match)}</span>
            </li>
          ))}
        </ul>
        {guard.cwd && (
          <span>
            {t('chat.permissionGuardCwd')}{' '}
            <span className={styles.permissionGuardMatch}>{visibleControls(guard.cwd)}</span>
          </span>
        )}
        <span>{t('chat.permissionGuardOneRun')}</span>
      </div>
    </div>
  );
}

/**
 * Запрос агента на разрешение инструмента. Работа стоит, пока человек не решит:
 * поэтому карточка заметная, а решение — в один клик прямо в чате, без перехода
 * в терминал. Показываем, что именно агент хочет сделать (команду, файл, адрес).
 */
export function PermissionCard({ permissions, onDecide }: PermissionCardProps) {
  const { t } = useTranslation();
  if (permissions.length === 0) return null;

  return (
    <div className={`${styles.question} ${styles.permission}`}>
      <Stack
        direction="row"
        align="center"
        gap="var(--spacing-2xs)"
        className={`${styles.questionHead} ${styles.permissionHead}`}
      >
        <Icon name="permissions" size={20} />
        <Typography as="span" variant="body-sm" weight="semibold" color="warning">
          {t('chat.permissionTitle')}
        </Typography>
      </Stack>

      {permissions.map((permission) => (
        <div key={permission.toolUseId} className={styles.questionItem}>
          <span className={styles.questionBadge}>{permissionBadge(permission.toolName, t)}</span>
          {permission.guard && <GuardReason guard={permission.guard} />}
          {permission.guard?.call ? (
            // Вызов целиком: человек разрешает то, что видит. Длинный — прокрутка внутри
            // блока; блок в порядке Tab, чтобы прокрутить его и с клавиатуры. Знаки смены
            // направления и невидимые — метками `⟨U+202E⟩`: иначе они переставляли показ.
            <pre
              className={`${styles.permissionInput} ${styles.permissionCall}`}
              tabIndex={0}
              aria-label={t('chat.permissionGuardCall')}
            >
              {visibleControls(permission.guard.call)}
            </pre>
          ) : (
            <pre className={styles.permissionInput}>
              {visibleControls(summarize(permission.input))}
            </pre>
          )}
          <Stack
            direction="row"
            justify="end"
            gap="var(--spacing-2xs)"
            marginTop="var(--spacing-2xs)"
          >
            <Button
              size="sm"
              variant="secondary"
              onClick={() => onDecide(permission.toolUseId, 'deny')}
            >
              {t('chat.deny')}
            </Button>
            <Button
              size="sm"
              variant="primary"
              onClick={() => onDecide(permission.toolUseId, 'allow')}
            >
              {t('chat.allow')}
            </Button>
          </Stack>
        </div>
      ))}
    </div>
  );
}
