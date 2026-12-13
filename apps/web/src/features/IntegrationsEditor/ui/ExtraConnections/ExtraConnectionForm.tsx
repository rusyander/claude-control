import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ConnectionKind } from '@agentdeck/contracts/integration-connections';
import type { IntegrationConnection } from '@agentdeck/contracts';
import { useSaveConnection } from '@entities/Integration';
import { Button } from '@shared/ui/button';
import { Stack } from '@shared/ui/stack';
import { TextField } from '@shared/ui/text-field';
import { Toggle } from '@shared/ui/toggle';
import { Typography } from '@shared/ui/typography';
import {
  connectionBody,
  connectionIdFor,
  extraDraftFrom,
  extraMissing,
  type ExtraRow,
} from '../../model/extraConnection';
import { IntegrationFields } from '../IntegrationFields/IntegrationFields';
import styles from './ExtraConnections.module.scss';

const P = 'extraConnections';

interface ExtraConnectionFormProps {
  kind: ConnectionKind;
  /** Сохранённая запись; нет — новое подключение. */
  row?: ExtraRow;
  status?: IntegrationConnection;
  /** Занятые id этого вида — новое получает свободный. */
  taken: readonly string[];
  onClose: () => void;
}

/**
 * Форма одного дополнительного подключения. Как у основной карточки, ключ — пустое поле с маской в
 * подсказке: непустое значит «заменить», пустое уходит как «не трогать». Id нового подключения
 * виден до сохранения и после не меняется (на нём держатся источники входящих).
 */
export function ExtraConnectionForm({
  kind,
  row,
  status,
  taken,
  onClose,
}: ExtraConnectionFormProps) {
  const { t } = useTranslation();
  const save = useSaveConnection();
  const [draft, setDraft] = useState(() => extraDraftFrom(kind, row));
  const [token, setToken] = useState('');
  const [enabled, setEnabled] = useState(row?.enabled ?? true);

  const connId = row?.id ?? connectionIdFor(kind, draft.label ?? '', draft.baseUrl ?? '', taken);
  const missing = extraMissing(kind, draft);
  const blocked = enabled && missing.length > 0;
  const name = (draft.label ?? '').trim() || connId;

  const submit = (): void => {
    save.mutate(
      {
        kind,
        connId,
        settings: connectionBody(kind, draft, enabled),
        token: token.trim() ? token.trim() : undefined,
      },
      { onSuccess: onClose },
    );
  };

  return (
    <Stack gap="var(--spacing-sm)" className={styles.form} data-extra-form={row?.id ?? 'new'}>
      <TextField
        label={t(`${P}.label`)}
        value={draft.label ?? ''}
        onChange={(value) => setDraft((current) => ({ ...current, label: value }))}
        hint={t(`${P}.labelHint`)}
      />
      <IntegrationFields
        id={kind}
        draft={draft}
        onChange={(key, value) => setDraft((current) => ({ ...current, [key]: value }))}
        missing={missing}
      />
      <TextField
        label={t(`${P}.token`)}
        type="password"
        value={token}
        onChange={setToken}
        placeholder={t('integrations.card.tokenPlaceholder')}
        hint={[
          status?.hasToken
            ? t('integrations.card.tokenSaved', { mask: status.maskedToken })
            : t('integrations.card.tokenEmpty'),
          t(`integrations.card.${kind}.tokenHint`),
        ].join(' ')}
      />
      <Stack direction="row" align="center" gap="var(--spacing-xs)" wrap>
        <Toggle
          checked={enabled}
          onCheckedChange={setEnabled}
          aria-label={t(`${P}.enabledAria`, { name })}
        />
        <Typography variant="body-sm" as="span">
          {t(`${P}.enabled`)}
        </Typography>
      </Stack>
      {!row && (
        <Typography variant="caption" color="subtle" as="p" data-extra-id={connId}>
          {t(`${P}.idLine`, { id: connId })}
        </Typography>
      )}
      {missing.length > 0 && (
        <Typography variant="caption" color="warning" as="p">
          {t('integrations.card.missing', {
            fields: missing.map((key) => t(`integrations.field.${kind}.${key}`)).join(', '),
          })}
        </Typography>
      )}
      <Stack direction="row" gap="var(--spacing-xs)" wrap>
        <Button
          variant="primary"
          size="sm"
          onClick={submit}
          disabled={blocked}
          isLoading={save.isPending}
          data-extra-save
        >
          {t('common.save')}
        </Button>
        <Button variant="secondary" size="sm" onClick={onClose} data-extra-cancel>
          {t('common.cancel')}
        </Button>
      </Stack>
    </Stack>
  );
}
