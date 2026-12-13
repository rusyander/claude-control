import { useTranslation } from 'react-i18next';
import type { EstimateReply } from '@agentdeck/contracts/core/estimate';
import { Stack } from '@shared/ui/stack';
import { Typography } from '@shared/ui/typography';

type FusionReply = NonNullable<NonNullable<EstimateReply['lead']>['fusion']>;

/**
 * Строка слияния планов оценки (этап 18, P229): планировщики, сколько сеансов, оценка токенов по
 * истории и предел минут; локальные кандидаты окна не тратят, кандидат без истории — «цена
 * неизвестна», не ноль. После плана повтор оценки несёт вердикт судьи и его причины. Выключено —
 * строки нет.
 */
export function EstimateFusion({ fusion }: { fusion: FusionReply }) {
  const { t, i18n } = useTranslation();
  const P = 'coreLaunch.leadEstimate.fusion';
  // Закреплено, но ни одного кандидата (планировщики записаны, в набор задачи не вошли): ядро шлёт
  // `enabled: false, pinned: true, slots: 0`; пустой список и «≈ 0 токенов» вводят в заблуждение —
  // как в настройке, говорим, что слияния не будет. Выключено у задачи — строки нет.
  const noCandidates = fusion.pinned === true && fusion.slots === 0;
  if (!fusion.enabled && !noCandidates) return null;
  if (fusion.slots === 0)
    return (
      <Typography variant="caption" color="muted" as="p" data-estimate-lead-fusion="0">
        {t('coreLaunch.lead.fusion.none')}
      </Typography>
    );
  const { cost, verdict } = fusion;
  const num = (n: number): string => n.toLocaleString(i18n.language);
  return (
    <Stack gap="var(--spacing-3xs)" data-estimate-lead-fusion={fusion.slots}>
      <Typography variant="caption" color="muted" as="span">
        {t(`${P}.heading`)}
      </Typography>
      <Typography variant="body-sm" as="span">
        {t(`${P}.planners`, {
          list: fusion.planners.join(', '),
          classes: fusion.classes.join(', '),
          count: fusion.classes.length,
        })}
      </Typography>
      <Typography variant="caption" color="muted" as="p" data-estimate-fusion-cost>
        {[
          t(`${P}.sessions`, { count: cost.sessions, minutes: num(cost.minutesMax) }),
          cost.tokens === null
            ? t(`${P}.tokensUnknown`)
            : t(`${P}.tokens`, { value: num(cost.tokens) }),
          cost.offline.length > 0 ? t(`${P}.offline`, { list: cost.offline.join(', ') }) : null,
          cost.unpriced.length > 0 ? t(`${P}.unpriced`, { list: cost.unpriced.join(', ') }) : null,
        ]
          .filter((x) => x !== null)
          .join(' · ')}
      </Typography>
      {verdict && (
        <Typography variant="caption" as="p" data-estimate-fusion-verdict={verdict.verdict}>
          {t(`${P}.verdict.${verdict.verdict}`, {
            picked: verdict.picked ?? '',
            from: verdict.from.join(', '),
          })}
          {' — '}
          {verdict.reasons.join('; ')}
        </Typography>
      )}
    </Stack>
  );
}
