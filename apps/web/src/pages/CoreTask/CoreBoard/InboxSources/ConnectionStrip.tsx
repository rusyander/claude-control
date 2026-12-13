import { useTranslation } from 'react-i18next';
import { Link } from '@tanstack/react-router';
import { SETTINGS_ROUTE } from '@shared/config/routes';
import { Button } from '@shared/ui/button';
import { Icon } from '@shared/ui/icon';
import { Stack } from '@shared/ui/stack';
import { StatusDot } from '@shared/ui/status-dot';
import { Typography } from '@shared/ui/typography';
import { connectionLabel } from './inboxSources.lib';
import styles from './ConnectionStrip.module.scss';
import type { ConnectionChoice } from './inboxSources.types';

const P = 'coreInbox.sources.connections';

interface ConnectionStripProps {
  connections: readonly ConnectionChoice[];
  loading: boolean;
  failed: boolean;
  /** Сколько источников черновика на подключении. */
  countOf: (connection: ConnectionChoice) => number;
  onAdd: (connection: ConnectionChoice) => void;
  /** Источников нет, а пригодные подключения есть — «Добавить все». */
  onAddAll?: () => void;
}

/**
 * «Подключённые системы» (P207): подключение, подключённое один раз в Настройках, видно здесь и
 * добавляется источником в одно нажатие. GitHub — серым (входящих у него нет, D16); выключенное
 * или без ключа — серым со ссылкой в Настройки. Источник появляется только в черновике окна —
 * пишет его «Сохранить» (D28: ядро источников само не заводит).
 */
export function ConnectionStrip({
  connections,
  loading,
  failed,
  countOf,
  onAdd,
  onAddAll,
}: ConnectionStripProps) {
  const { t } = useTranslation();
  const settingsLink = (
    <Link
      to={SETTINGS_ROUTE}
      search={{ tab: 'integrations' }}
      className={styles.link}
      data-inbox-open-settings
    >
      {t(`${P}.openSettings`)}
    </Link>
  );

  return (
    <Stack as="section" gap="var(--spacing-xs)" aria-label={t(`${P}.title`)} data-inbox-connections>
      <Typography variant="body-sm" weight="medium" as="h3">
        {t(`${P}.title`)}
      </Typography>
      {loading && (
        <Typography variant="body-sm" color="subtle" as="p">
          {t(`${P}.loading`)}
        </Typography>
      )}
      {failed && (
        <Typography variant="body-sm" color="danger" as="p" role="alert">
          {t(`${P}.failed`)}
        </Typography>
      )}
      {!loading && !failed && connections.length === 0 && (
        <Typography variant="body-sm" color="subtle" as="p" data-inbox-connections-none>
          {t(`${P}.none`)} {settingsLink}
        </Typography>
      )}
      {connections.length > 0 && (
        <ul className={styles.list}>
          {connections.map((c) => {
            const github = c.kind === 'github';
            const grey = github || !c.usable;
            const name = connectionLabel(c, t(`${P}.primary`));
            return (
              <li
                key={`${c.kind}:${c.id}`}
                className={styles.item}
                data-grey={grey}
                data-inbox-connection-chip={`${c.kind}:${c.id}`}
              >
                <div className={styles.head}>
                  <StatusDot tone={grey ? 'neutral' : 'success'} />
                  <div className={styles.text}>
                    <Typography variant="body-sm" weight="medium" as="span">
                      {t(`coreInbox.sources.systems.${c.kind}`)} · {name}
                    </Typography>
                    <Typography variant="caption" color="subtle" as="span">
                      {c.host}
                      {' · '}
                      {github && t(`${P}.github`)}
                      {!github && !c.usable && t(`${P}.off`)}
                      {!github && c.usable && t(`${P}.sources`, { count: countOf(c) })}
                    </Typography>
                  </div>
                </div>
                {!github && c.usable && (
                  <Button
                    variant="secondary"
                    size="sm"
                    leftIcon={<Icon name="plus" size={14} />}
                    aria-label={t(`${P}.addAria`, { name })}
                    onClick={() => onAdd(c)}
                    data-inbox-add={`${c.kind}:${c.id}`}
                  >
                    {t(`${P}.add`)}
                  </Button>
                )}
                {!github && !c.usable && settingsLink}
              </li>
            );
          })}
        </ul>
      )}
      {onAddAll && (
        <Stack direction="row" gap="var(--spacing-sm)" align="center" wrap>
          <Button variant="primary" size="sm" onClick={onAddAll} data-inbox-add-all>
            {t(`${P}.addAll`)}
          </Button>
          <Typography variant="caption" color="subtle" as="span">
            {t(`${P}.addAllHint`)}
          </Typography>
        </Stack>
      )}
    </Stack>
  );
}
