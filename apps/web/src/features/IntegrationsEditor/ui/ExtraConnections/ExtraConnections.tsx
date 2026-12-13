import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  CONNECTIONS_EXTRA_MAX,
  type ConnectionKind,
} from '@agentdeck/contracts/integration-connections';
import {
  useCheckConnection,
  useIntegrationConnections,
  useRemoveConnection,
} from '@entities/Integration';
import { Badge } from '@shared/ui/badge';
import { Button } from '@shared/ui/button';
import { ConfirmDialog } from '@shared/ui/confirm-dialog';
import { Icon } from '@shared/ui/icon';
import { Stack } from '@shared/ui/stack';
import { Typography } from '@shared/ui/typography';
import type { ExtraRow } from '../../model/extraConnection';
import { STATE_TONE } from '../IntegrationCard/IntegrationCard.constants';
import { ExtraConnectionForm } from './ExtraConnectionForm';
import styles from './ExtraConnections.module.scss';

const P = 'extraConnections';

interface ExtraConnectionsProps {
  kind: ConnectionKind;
  /** `integrations.<вид>.extra` из настроек — адрес, почта, репозиторий (ключа там нет). */
  rows: readonly ExtraRow[];
}

/**
 * «Другие подключения» под основной карточкой (P207): список дополнительных подключений вида,
 * добавление, правка, живая проверка и удаление. Состояние, маска ключа и число источников
 * входящих — из `GET /api/integrations/connections`; удаление подключения с источниками
 * предупреждает числом — источники станут «подключения нет», а не тихо перейдут на соседнее.
 */
export function ExtraConnections({ kind, rows }: ExtraConnectionsProps) {
  const { t } = useTranslation();
  const { data: connections = [] } = useIntegrationConnections();
  const check = useCheckConnection();
  const remove = useRemoveConnection();
  const [editing, setEditing] = useState<string | null>(null);
  const [removing, setRemoving] = useState<ExtraRow | null>(null);

  const statusOf = (id: string) => connections.find((c) => c.kind === kind && c.id === id);
  const taken = rows.map((r) => r.id);
  const nameOf = (row: ExtraRow) => row.label.trim() || statusOf(row.id)?.host || row.id;
  const removingSources = removing ? (statusOf(removing.id)?.sources ?? 0) : 0;

  return (
    <Stack
      as="section"
      gap="var(--spacing-xs)"
      className={styles.root}
      data-extra-connections={kind}
    >
      <Typography variant="body-sm" weight="medium" as="h4">
        {t(`${P}.title`)}
      </Typography>
      <Typography variant="caption" color="subtle" as="p">
        {t(`${P}.hint`)}
      </Typography>
      {rows.length === 0 && editing !== 'new' && (
        <Typography variant="caption" color="subtle" as="p" data-extra-none>
          {t(`${P}.none`)}
        </Typography>
      )}
      {rows.length > 0 && (
        <ul className={styles.list}>
          {rows.map((row) => {
            const status = statusOf(row.id);
            const state = status?.state ?? 'unchecked';
            const name = nameOf(row);
            if (editing === row.id) {
              return (
                <li key={row.id} className={styles.item} data-extra-connection={row.id}>
                  <ExtraConnectionForm
                    kind={kind}
                    row={row}
                    status={status}
                    taken={taken}
                    onClose={() => setEditing(null)}
                  />
                </li>
              );
            }
            return (
              <li key={row.id} className={styles.item} data-extra-connection={row.id}>
                <div className={styles.summary}>
                  <div className={styles.text}>
                    <Stack direction="row" align="center" gap="var(--spacing-xs)" wrap>
                      <Typography variant="body-sm" weight="medium" as="span">
                        {name}
                      </Typography>
                      <Badge tone={STATE_TONE[state] ?? 'neutral'} withDot>
                        {t(`integrations.state.${state}`)}
                      </Badge>
                      {!row.enabled && <Badge tone="neutral">{t(`${P}.off`)}</Badge>}
                    </Stack>
                    <Typography variant="caption" color="subtle" as="span">
                      {[
                        status?.host || row.baseUrl,
                        status?.hasToken
                          ? t(`${P}.keyMask`, { mask: status.maskedToken })
                          : t(`${P}.noKey`),
                        status?.sources ? t(`${P}.sources`, { count: status.sources }) : '',
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </Typography>
                  </div>
                  <Stack direction="row" gap="var(--spacing-2xs)" wrap>
                    <Button
                      variant="secondary"
                      size="sm"
                      leftIcon={<Icon name="edit" size={16} />}
                      aria-label={t(`${P}.editAria`, { name })}
                      onClick={() => setEditing(row.id)}
                      data-extra-edit={row.id}
                    >
                      {t(`${P}.edit`)}
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      leftIcon={<Icon name="refresh" size={16} />}
                      aria-label={t(`${P}.checkAria`, { name })}
                      onClick={() => check.mutate({ kind, connId: row.id })}
                      isLoading={check.isPending && check.variables?.connId === row.id}
                      data-extra-check={row.id}
                    >
                      {t(`${P}.check`)}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      leftIcon={<Icon name="trash" size={16} />}
                      aria-label={t(`${P}.removeAria`, { name })}
                      onClick={() => setRemoving(row)}
                      data-extra-remove={row.id}
                    >
                      {t(`${P}.remove`)}
                    </Button>
                  </Stack>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {editing === 'new' ? (
        <div className={styles.item}>
          <ExtraConnectionForm kind={kind} taken={taken} onClose={() => setEditing(null)} />
        </div>
      ) : (
        <Stack direction="row" align="center" gap="var(--spacing-xs)" wrap>
          <Button
            variant="secondary"
            size="sm"
            leftIcon={<Icon name="plus" size={16} />}
            onClick={() => setEditing('new')}
            disabled={rows.length >= CONNECTIONS_EXTRA_MAX}
            data-extra-add={kind}
          >
            {t(`${P}.add`)}
          </Button>
          {rows.length >= CONNECTIONS_EXTRA_MAX && (
            <Typography variant="caption" color="subtle" as="span">
              {t(`${P}.limit`)}
            </Typography>
          )}
        </Stack>
      )}
      <ConfirmDialog
        isOpen={removing !== null}
        onOpenChange={(open) => !open && setRemoving(null)}
        title={removing ? t(`${P}.removeTitle`, { name: nameOf(removing) }) : ''}
        description={[
          t(`${P}.removeDescription`),
          removingSources > 0 ? t(`${P}.removeSources`, { count: removingSources }) : '',
        ]
          .filter(Boolean)
          .join(' ')}
        confirmLabel={t(`${P}.remove`)}
        isPending={remove.isPending}
        onConfirm={() => {
          if (!removing) return;
          remove.mutate({ kind, connId: removing.id }, { onSuccess: () => setRemoving(null) });
        }}
      />
    </Stack>
  );
}
