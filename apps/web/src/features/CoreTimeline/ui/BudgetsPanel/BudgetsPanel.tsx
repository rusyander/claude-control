import { useTranslation } from 'react-i18next';
import { Badge } from '@shared/ui/badge';
import { Card } from '@shared/ui/card';
import { Stack } from '@shared/ui/stack';
import { Typography } from '@shared/ui/typography';
import { formatClock, formatCount, formatUsd } from '../../model/format';
import { tokenTotal } from '../../model/items';
import type { BudgetsPanelProps } from './BudgetsPanel.types';

const VERDICT_TONE = {
  open: 'success',
  warn: 'warning',
  refused: 'danger',
  held: 'warning',
  exhausted: 'danger',
  offline: 'neutral',
} as const;

/** Имена кусков делегирования по единице (куски без имени в карту не попадают). */
function namesOf(
  pieces: NonNullable<BudgetsPanelProps['view']['delegation']>['pieces'],
): ReadonlyMap<string, string> {
  return new Map(pieces.flatMap((p) => (p.name ? [[p.unitId, p.name] as const] : [])));
}

/** Число со знаком: плюс и минус (U+2212) пишутся всегда, нуль — без знака; минус не прячется. */
function signed(value: number, lang: string): string {
  const abs = formatCount(Math.abs(value), lang);
  if (value > 0) return `+${abs}`;
  return value < 0 ? `−${abs}` : abs;
}

/**
 * Экономия окна делегированием (этап 18, §5, P204): итог со знаком и строка на кусок из чисел вида —
 * маршрут, экономия, возврат; английскую `line` ядра экран не показывает. Возвращённый кусок идёт
 * минусом, куски без оценки верха в итог не входят и посчитаны отдельно.
 */
function SavingBlock({
  saving,
  names,
  lang,
}: {
  saving: NonNullable<BudgetsPanelProps['view']['delegation']>['saving'];
  /** Имена кусков по единице: два куска на одном маршруте различаются именем. */
  names: ReadonlyMap<string, string>;
  lang: string;
}) {
  const { t } = useTranslation();
  return (
    <Stack gap="var(--spacing-3xs)">
      <Typography variant="caption" color="muted" as="p">
        {t('coreTimeline.budgets.saving.title')}
      </Typography>
      <Typography
        variant="body"
        weight="medium"
        as="p"
        color={saving.total < 0 ? 'danger' : undefined}
        data-core-saving={saving.total}
      >
        {t('coreTimeline.budgets.saving.total', { value: signed(saving.total, lang) })}
      </Typography>
      {saving.unpriced > 0 && (
        <Typography
          variant="caption"
          color="warning"
          as="p"
          data-core-saving-unpriced={saving.unpriced}
        >
          {t('coreTimeline.budgets.saving.unpriced', { count: saving.unpriced })}
        </Typography>
      )}
      {saving.pieces.map((p) => (
        <Typography
          key={p.unitId}
          variant="caption"
          color={p.returned ? 'danger' : 'muted'}
          as="p"
          data-core-saving-piece={p.unitId}
        >
          {t(
            p.returned
              ? 'coreTimeline.budgets.saving.pieceReturned'
              : 'coreTimeline.budgets.saving.piece',
            {
              route: names.has(p.unitId) ? `${names.get(p.unitId)} · ${p.route}` : p.route,
              value: signed(p.saving, lang),
            },
          )}
        </Typography>
      ))}
    </Stack>
  );
}

/**
 * Расход и лимиты задачи вживую (07:21): токены, деньги и единицы окна — из `spend` вида ядра
 * (`spendOf`, P43), бюджеты и окна — последние `budget.state` / `window.state`. Вид перечитывается
 * на каждую пачку строк потока, поэтому числа идут вместе с лентой, а не по F5.
 */
export function BudgetsPanel({ view }: BudgetsPanelProps) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const { tokens, cost } = view.spend;
  const total = tokenTotal(tokens);
  return (
    <Card padding="md" data-core-budgets>
      <Stack gap="var(--spacing-xs)">
        <Typography variant="heading-sm" as="h2">
          {t('coreTimeline.budgets.title')}
        </Typography>
        <Stack direction="row" gap="var(--spacing-lg)" wrap>
          <Stack gap="var(--spacing-3xs)">
            <Typography variant="caption" color="muted">
              {t('coreTimeline.budgets.tokens')}
            </Typography>
            <Typography
              variant="body"
              weight="medium"
              data-core-tokens={total}
              title={t('coreTimeline.budgets.tokensHint', {
                input: formatCount(tokens.input, lang),
                cacheRead: formatCount(tokens.cacheRead, lang),
                cacheWrite: formatCount(tokens.cacheWrite, lang),
                output: formatCount(tokens.output, lang),
              })}
            >
              {formatCount(total, lang)}
            </Typography>
            <Typography variant="caption" color="subtle">
              {t('coreTimeline.budgets.turns', { count: tokens.turns })}
            </Typography>
          </Stack>
          <Stack gap="var(--spacing-3xs)">
            <Typography variant="caption" color="muted">
              {t('coreTimeline.budgets.cost')}
            </Typography>
            <Typography variant="body" weight="medium" data-core-usd={cost.usd}>
              {t('coreTimeline.budgets.costValue', { usd: formatUsd(cost.usd) })}
            </Typography>
            {cost.unpricedTokens > 0 && (
              <Typography variant="caption" color="warning" data-core-unpriced>
                {t('coreTimeline.budgets.unpriced', {
                  count: formatCount(cost.unpricedTokens, lang),
                })}
              </Typography>
            )}
            {cost.windowUnits > 0 && (
              <Typography variant="caption" color="subtle">
                {t('coreTimeline.budgets.windowUnits', { units: cost.windowUnits })}
              </Typography>
            )}
          </Stack>
        </Stack>
        {view.delegation && (
          <SavingBlock
            saving={view.delegation.saving}
            names={namesOf(view.delegation.pieces)}
            lang={lang}
          />
        )}
        {view.budgets.map((b) => (
          <Stack
            key={b.scope}
            direction="row"
            gap="var(--spacing-xs)"
            align="center"
            data-core-budget={b.scope}
          >
            <Typography variant="body-sm" as="span">
              {t('coreTimeline.budgets.budget', { scope: b.scope })}
            </Typography>
            <Typography variant="body-sm" color="muted" as="span">
              {b.limit === null
                ? t('coreTimeline.budgets.budgetUnlimited', { spent: formatCount(b.spent, lang) })
                : t('coreTimeline.budgets.budgetValue', {
                    spent: formatCount(b.spent, lang),
                    limit: formatCount(b.limit, lang),
                  })}
            </Typography>
          </Stack>
        ))}
        {view.windows.length > 0 && (
          <Typography variant="caption" color="muted">
            {t('coreTimeline.budgets.windows')}
          </Typography>
        )}
        {view.windows.map((w) => (
          <Stack
            key={`${w.routeId}:${w.limitKind}`}
            direction="row"
            gap="var(--spacing-xs)"
            align="center"
            wrap
            data-core-window={w.routeId}
            data-window-verdict={w.verdict}
          >
            <Typography variant="body-sm" as="span">
              {t('coreTimeline.budgets.window', {
                route: w.routeId,
                kind: t(`coreTimeline.budgets.limitKind.${w.limitKind}`),
              })}
            </Typography>
            <Badge tone={VERDICT_TONE[w.verdict]}>
              {t(`coreTimeline.budgets.verdict.${w.verdict}`)}
            </Badge>
            {w.resetAt !== null && (
              <Typography variant="caption" color="subtle" as="span">
                {t('coreTimeline.budgets.resetAt', { time: formatClock(w.resetAt, lang) })}
              </Typography>
            )}
          </Stack>
        ))}
        {view.budgets.length === 0 && view.windows.length === 0 && (
          <Typography variant="caption" color="subtle">
            {t('coreTimeline.budgets.none')}
          </Typography>
        )}
      </Stack>
    </Card>
  );
}
