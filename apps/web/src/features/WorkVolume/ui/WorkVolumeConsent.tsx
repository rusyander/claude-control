import { useTranslation } from 'react-i18next';
import { Button } from '@shared/ui/button';
import { Modal } from '@shared/ui/modal';
import { Stack } from '@shared/ui/stack';
import { TextField } from '@shared/ui/text-field';
import { Typography } from '@shared/ui/typography';
import { isVolumeRoot } from '../model/workVolume';
import type { WorkVolumeConsentProps } from './WorkVolume.types';

/**
 * Согласие на включение тома: корень (прежний или умолчание) и честный список того, что уйдёт на
 * том, и того, что останется. Включает только эта кнопка — переключатель карточки лишь открывает окно.
 */
export function WorkVolumeConsent({
  isOpen,
  onOpenChange,
  root,
  onRootChange,
  example,
  isSaving,
  onConfirm,
}: WorkVolumeConsentProps) {
  const { t } = useTranslation();
  const valid = isVolumeRoot(root);

  return (
    <Modal
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      title={t('workVolume.consentTitle')}
      description={t('workVolume.consentDescription')}
      size="fit"
      footer={
        <>
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            {t('workVolume.cancel')}
          </Button>
          <Button
            variant="primary"
            disabled={!valid}
            isLoading={isSaving}
            onClick={() => onConfirm(root.trim())}
            data-work-volume-confirm
          >
            {t('workVolume.confirm')}
          </Button>
        </>
      }
    >
      <Stack gap="var(--spacing-md)">
        <TextField
          label={t('workVolume.consentRoot')}
          value={root}
          onChange={onRootChange}
          hint={t('workVolume.consentRootHint')}
          isMono
          autoFocus
          {...(valid ? {} : { error: t('workVolume.consentRootError', { example }) })}
        />
        <Stack gap="var(--spacing-3xs)">
          <Typography variant="body-sm" weight="medium">
            {t('workVolume.consentMoves')}
          </Typography>
          <Typography variant="body-sm" color="muted">
            {t('workVolume.consentMovesList')}
          </Typography>
        </Stack>
        <Stack gap="var(--spacing-3xs)">
          <Typography variant="body-sm" weight="medium">
            {t('workVolume.consentStays')}
          </Typography>
          <Typography variant="body-sm" color="muted">
            {t('workVolume.consentStaysList')}
          </Typography>
        </Stack>
      </Stack>
    </Modal>
  );
}
