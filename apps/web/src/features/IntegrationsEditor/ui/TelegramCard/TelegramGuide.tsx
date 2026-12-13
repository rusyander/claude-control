import { useTranslation } from 'react-i18next';
import type { ReactNode } from 'react';
import { HelpShot } from '@shared/ui/help-shot';
import { Typography } from '@shared/ui/typography';
import styles from './TelegramCard.module.scss';

/** Шаги настройки по порядку — ключи `telegramCard.guide.stepN`. */
const STEPS = ['step1', 'step2', 'step3', 'step4', 'step5', 'step6'] as const;

/**
 * Кадры «Как это выглядит в Telegram»: настоящие сообщения панели (снятые
 * `tools/help-shots/telegram-examples.mjs`), те же, что в справке «Интеграции».
 */
const EXAMPLES = [
  { frame: '01-question', caption: 'exampleQuestion' },
  { frame: '02-permission', caption: 'examplePermission' },
  { frame: '03-turn-end', caption: 'exampleTurnEnd' },
] as const;

/** «Зачем это»: две-три строки о том, что даёт Telegram. */
export function TelegramWhy() {
  const { t } = useTranslation();
  return (
    <div className={styles.why} data-telegram-why>
      <Typography variant="body-sm" weight="semibold" as="span">
        {t('telegramCard.guide.why')}
      </Typography>
      <Typography variant="caption" color="subtle">
        {t('telegramCard.guide.whyText')}
      </Typography>
    </div>
  );
}

/**
 * «Как настроить по шагам»: открыто до подключения, свёрнуто после. В
 * подключённой карточке «Зачем это» живёт здесь же, чтобы не занимать место.
 */
export function TelegramHowTo({ open, withWhy }: { open: boolean; withWhy: boolean }) {
  const { t } = useTranslation();
  return (
    <details className={styles.details} open={open} data-telegram-howto>
      <summary>{t('telegramCard.guide.howTo')}</summary>
      <div className={styles.detailsBody}>
        {withWhy ? <TelegramWhy /> : null}
        <ol className={styles.steps}>
          {STEPS.map((step) => (
            <li key={step} data-telegram-step={step}>
              <Typography variant="caption" as="span">
                {t(`telegramCard.guide.${step}`)}
              </Typography>
            </li>
          ))}
        </ol>
      </div>
    </details>
  );
}

/** «Как это выглядит в Telegram»: три настоящих сообщения, свёрнуто. */
export function TelegramExamples() {
  const { t } = useTranslation();
  return (
    <details className={styles.details} data-telegram-examples>
      <summary>{t('telegramCard.guide.examples')}</summary>
      <div className={styles.examples}>
        {EXAMPLES.map((example) => (
          <HelpShot
            key={example.frame}
            topic="integrations"
            scenario="telegram-examples"
            frame={example.frame}
            side="phone"
            caption={t(`telegramCard.guide.${example.caption}`)}
          />
        ))}
      </div>
    </details>
  );
}

/**
 * Пишут ли сюда сессии в терминале и VS Code: это пересылка «Агент на
 * компьютере» (Настройки → Телефон). Выключена — ссылка туда же; ссылку
 * собирает контейнер (роутер), как «?» справки.
 */
export function TelegramRelayLine({ on, enable }: { on: boolean; enable: ReactNode }) {
  const { t } = useTranslation();
  return (
    <span className={styles.relay} data-telegram-relay={on ? 'on' : 'off'}>
      <Typography variant="caption" color={on ? 'subtle' : 'default'} as="span">
        {t(on ? 'telegramCard.guide.relayOn' : 'telegramCard.guide.relayOff')}
      </Typography>
      {on ? null : enable}
    </span>
  );
}
