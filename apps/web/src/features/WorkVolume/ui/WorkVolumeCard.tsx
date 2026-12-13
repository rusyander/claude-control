import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { WorkVolumeState, WorkVolumeStatus } from '@agentdeck/contracts/work-volume';
import { failureOf, failureReason } from '@entities/CoreTask';
import { toErrorMessage } from '@shared/api/toErrorMessage';
import { toast } from '@shared/lib/toast';
import { Badge, type BadgeTone } from '@shared/ui/badge';
import { Card } from '@shared/ui/card';
import { ConfigWarnings } from '@shared/ui/config-warnings';
import { Icon } from '@shared/ui/icon';
import { Stack } from '@shared/ui/stack';
import { Toggle } from '@shared/ui/toggle';
import { Typography } from '@shared/ui/typography';
import { useCoreConfigView, useSaveWorkVolume, useWorkVolumeStatus } from '../api/workVolumeApi';
import { gib, proposedRoot } from '../model/workVolume';
import { WorkVolumeConsent } from './WorkVolumeConsent';
import { WorkVolumeSetup } from './WorkVolumeSetup';
import styles from './WorkVolume.module.scss';

const TONE: Record<Exclude<WorkVolumeState, 'not-needed'>, BadgeTone> = {
  ready: 'success',
  off: 'neutral',
  fallback: 'warning',
  issue: 'danger',
  'core-down': 'warning',
};

/**
 * «Рабочий том» (Настройки → Общие): состояние тома глазами ядра, переключатель и объяснение, почему
 * так быстрее. Включение — только через окно согласия (корень + что уйдёт, что останется), запись —
 * раздел `workVolume` настройки ядра строгим судом. Выключение оставляет корень: по нему узнаются
 * копии, положенные раньше. Ядро не отвечает — переключатель недоступен, карточка говорит почему.
 * Не Windows — одна строка, почему настройка не нужна, без переключателя и команд.
 */
export function WorkVolumeCard() {
  const { t } = useTranslation();
  const status = useWorkVolumeStatus();
  const applicable = status.data !== undefined && status.data.state !== 'not-needed';
  const config = useCoreConfigView(applicable);
  const save = useSaveWorkVolume();
  const [consentRoot, setConsentRoot] = useState<string | null>(null);

  const reasonOf = (error: unknown): string => {
    const failure = failureOf(error);
    if (failure.kind === 'refusal') return t(`coreLaunch.failure.refusal.${failure.code}`);
    return failureReason(failure) || toErrorMessage(error);
  };

  const data = status.data;
  if (!data) {
    return (
      <Card padding="md">
        <Stack gap="var(--spacing-sm)" data-work-volume="loading">
          <Typography variant="body" weight="medium">
            {t('workVolume.title')}
          </Typography>
          <Typography variant="body-sm" color={status.isError ? 'danger' : 'subtle'}>
            {status.isError
              ? t('workVolume.loadFailed', { reason: toErrorMessage(status.error) })
              : t('workVolume.loading')}
          </Typography>
        </Stack>
      </Card>
    );
  }

  if (data.state === 'not-needed') {
    return (
      <Card padding="md">
        <Stack gap="var(--spacing-sm)" data-work-volume="not-needed">
          <Typography variant="body" weight="medium">
            {t('workVolume.title')}
          </Typography>
          <Typography variant="body-sm" color="subtle" className="prose">
            {t('workVolume.notNeeded')}
          </Typography>
        </Stack>
      </Card>
    );
  }

  const state = data.state;
  const enabled = state === 'ready' || state === 'fallback';
  const view = config.data;
  const canWrite = state !== 'core-down' && view !== undefined && !save.isPending;

  const onToggle = (next: boolean): void => {
    if (!view) return;
    if (next) {
      setConsentRoot(proposedRoot(data, view));
      return;
    }
    const root = data.root ?? proposedRoot(data, view);
    save.mutate(
      { view, enabled: false, root },
      {
        onSuccess: () => toast.success(t('workVolume.disabledToast')),
        onError: (error) => toast.error(t('workVolume.saveFailed', { reason: reasonOf(error) })),
      },
    );
  };

  const onConfirm = (root: string): void => {
    if (!view) return;
    save.mutate(
      { view, enabled: true, root },
      {
        onSuccess: () => {
          setConsentRoot(null);
          toast.success(t('workVolume.enabledToast'));
        },
        onError: (error) => toast.error(t('workVolume.saveFailed', { reason: reasonOf(error) })),
      },
    );
  };

  return (
    <Card padding="md">
      <Stack gap="var(--spacing-md)" data-work-volume={state}>
        <Stack direction="row" align="center" justify="between" gap="var(--spacing-md)">
          <Stack direction="row" align="center" gap="var(--spacing-sm)" wrap>
            <Typography variant="body" weight="medium">
              {t('workVolume.title')}
            </Typography>
            <Badge tone={TONE[state]} withDot>
              {t(`workVolume.state_${state}`)}
            </Badge>
          </Stack>
          <Toggle
            checked={enabled}
            onCheckedChange={onToggle}
            disabled={!canWrite}
            aria-label={t('workVolume.toggle')}
          />
        </Stack>

        <ConfigWarnings warnings={save.data?.warnings} />

        <Typography variant="body-sm" color="subtle" className="prose">
          {t('workVolume.lead')}
        </Typography>

        <StateBanner status={data} />
        {enabled && <Facts status={data} />}

        <details className={`${styles.details} ${styles.why}`} open={!enabled} data-work-volume-why>
          <summary className={styles.summary}>
            <Icon name="help" size={20} />
            <Typography variant="body-sm" weight="medium" color="info" as="span">
              {t('workVolume.whyTitle')}
            </Typography>
            <Icon name="chevronRight" size={20} className={styles.chevron} />
          </summary>
          <Stack gap="var(--spacing-xs)" className={styles.body}>
            <Typography variant="body-sm" color="muted">
              {t('workVolume.whyIntro')}
            </Typography>
            <Typography variant="body-sm" color="muted">
              {t('workVolume.whyDevDrive')}
            </Typography>
            <Typography variant="body-sm" color="muted">
              {t('workVolume.whyWhatMoves')}
            </Typography>
            <Typography variant="body-sm" color="muted">
              {t('workVolume.allClis')}
            </Typography>
          </Stack>
        </details>

        {state !== 'ready' && (
          <WorkVolumeSetup
            root={data.root ?? data.defaultRoot}
            defaultOpen={state === 'fallback'}
          />
        )}
      </Stack>

      <WorkVolumeConsent
        isOpen={consentRoot !== null}
        onOpenChange={(open) => {
          if (!open) setConsentRoot(null);
        }}
        root={consentRoot ?? ''}
        onRootChange={setConsentRoot}
        example={data.defaultRoot}
        isSaving={save.isPending}
        onConfirm={onConfirm}
      />
    </Card>
  );
}

/** Плашка состояния: откат с причиной, раздел не действует, ядро не отвечает. */
function StateBanner({ status }: { status: WorkVolumeStatus }) {
  const { t } = useTranslation();
  if (status.state === 'fallback' || status.state === 'issue') {
    return (
      <div
        className={`${styles.banner} ${status.state === 'issue' ? styles.bannerDanger : ''}`}
        role="status"
      >
        <Typography variant="body-sm" weight="medium">
          {t(status.state === 'issue' ? 'workVolume.issueTitle' : 'workVolume.fallbackTitle')}
        </Typography>
        {status.reason && (
          <Typography variant="body-sm" color="muted">
            {t('workVolume.fallbackReason', { reason: status.reason })}
          </Typography>
        )}
      </div>
    );
  }
  if (status.state === 'core-down') {
    return (
      <div className={styles.banner} role="status">
        <Typography variant="body-sm" weight="medium">
          {t('workVolume.coreDownTitle')}
        </Typography>
        <Typography variant="body-sm" color="muted">
          {t('workVolume.coreDownText')}
        </Typography>
        {status.reason && (
          <Typography variant="caption" color="subtle">
            {t('workVolume.fallbackReason', { reason: status.reason })}
          </Typography>
        )}
      </div>
    );
  }
  return null;
}

/** Факты включённого тома: корень, ФС, метка, состояние, место, порог, доверие, что где лежит. */
function Facts({ status }: { status: WorkVolumeStatus }) {
  const { t, i18n } = useTranslation();
  const size = (bytes: number) => t('workVolume.gib', { value: gib(bytes, i18n.language) });
  const volume = status.volume;
  const rows: [string, string][] = [[t('workVolume.root'), status.root ?? '']];
  if (volume) {
    rows.push(
      [t('workVolume.fs'), volume.fs],
      [t('workVolume.label'), volume.label || '—'],
      [t('workVolume.health'), volume.health],
      [
        t('workVolume.space'),
        t('workVolume.spaceValue', { free: size(volume.freeBytes), total: size(volume.sizeBytes) }),
      ],
    );
  }
  if (status.floorBytes !== null) {
    rows.push([t('workVolume.floor'), size(status.floorBytes)]);
  }
  rows.push(
    [t('workVolume.trust'), t('workVolume.trustUnknown')],
    [t('workVolume.copies'), t(status.copies ? 'workVolume.on' : 'workVolume.offPart')],
    [t('workVolume.temp'), t(status.temp ? 'workVolume.on' : 'workVolume.offPart')],
  );
  return (
    <Stack gap="var(--spacing-xs)">
      <dl className={styles.facts} data-work-volume-facts>
        {rows.map(([term, value]) => (
          <div key={term} className={styles.fact}>
            <Typography variant="caption" color="subtle" as="dt">
              {term}
            </Typography>
            <Typography variant="body-sm" as="dd">
              {value}
            </Typography>
          </div>
        ))}
      </dl>
      {status.floorBytes !== null && (
        <Typography variant="caption" color="subtle">
          {t('workVolume.floorHint')}
        </Typography>
      )}
    </Stack>
  );
}
