import { useTranslation } from 'react-i18next';
import { toast } from '@shared/lib/toast';
import { Button } from '@shared/ui/button';
import { Icon } from '@shared/ui/icon';
import { Stack } from '@shared/ui/stack';
import { Typography } from '@shared/ui/typography';
import { setupSteps } from '../model/workVolume';
import type { WorkVolumeSetupProps } from './WorkVolume.types';
import styles from './WorkVolume.module.scss';

/**
 * «Как завести том»: команды PowerShell для Dev Drive с кнопкой копирования, буква и корень — из
 * корня раздела или умолчания; последний шаг — тот же том через «Параметры» Windows.
 */
export function WorkVolumeSetup({ root, defaultOpen }: WorkVolumeSetupProps) {
  const { t } = useTranslation();
  const steps = setupSteps(root);
  const copy = (command: string): void => {
    void navigator.clipboard.writeText(command).then(() => toast.success(t('workVolume.copied')));
  };

  return (
    <details className={styles.details} open={defaultOpen} data-work-volume-setup>
      <summary className={styles.summary}>
        <Icon name="commands" size={20} />
        <Typography variant="body-sm" weight="medium" as="span">
          {t('workVolume.setupTitle')}
        </Typography>
        <Icon name="chevronRight" size={20} className={styles.chevron} />
      </summary>
      <Stack gap="var(--spacing-sm)" className={styles.body}>
        <Typography variant="caption" color="subtle">
          {t('workVolume.setupHint')}
        </Typography>
        {steps.map((step, index) => (
          <div key={step.hint} className={styles.step} data-setup-step={step.hint}>
            <Typography variant="body-sm">
              {index + 1}. {t(`workVolume.${step.hint}`)}
            </Typography>
            {step.command && (
              <div className={styles.command}>
                <pre className={styles.code}>{step.command}</pre>
                <Button
                  variant="ghost"
                  size="sm"
                  iconOnly
                  icon={<Icon name="copy" size={16} />}
                  aria-label={`${t('workVolume.copy')}: ${t(`workVolume.${step.hint}`)}`}
                  onClick={() => copy(step.command as string)}
                />
              </div>
            )}
          </div>
        ))}
      </Stack>
    </details>
  );
}
