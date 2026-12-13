import { useTranslation } from 'react-i18next';
import { LEAD_ROLES } from '@agentdeck/contracts/core/lead';
import type { EstimateReply } from '@agentdeck/contracts/core/estimate';
import { Button } from '@shared/ui/button';
import { Stack } from '@shared/ui/stack';
import { Typography } from '@shared/ui/typography';
import { useCoreConfig } from '../../api/launchApi';
import { estimateRoles } from '../../model/leadSettings';
import styles from '../rows.module.scss';
import { EstimateFusion } from './EstimateFusion';

interface EstimateLeadProps {
  lead: NonNullable<EstimateReply['lead']>;
  /** Ключ репозитория задачи из ленты; пока не пришёл — `null`. */
  repoKey: string | null;
  /** «Настроить для этого проекта»: область карточки ведения — проект задачи. */
  onScope?: (repoKey: string) => void;
}

/**
 * Ведение в ответе оценки (P144): профиль, класс (до разведки не решён), сколько сеансов сразу,
 * ожидание места сеанса, ступени ролей и делегирование (этап 18). Ступеней ответ ядра не несёт — их считает тот же
 * резолвер по записанной настройке; срезанное пределом машины названо.
 */
export function EstimateLead({ lead, repoKey, onScope }: EstimateLeadProps) {
  const { t, i18n } = useTranslation();
  const P = 'coreLaunch.leadEstimate';
  const L = 'coreLaunch.lead';
  const config = useCoreConfig();
  const roles = estimateRoles(config.data, repoKey, lead.profile);
  const wait = waitText(lead.sessionWaitMs, (key, value) =>
    t(`${P}.${key}`, value === undefined ? {} : { value: value.toLocaleString(i18n.language) }),
  );
  return (
    <Stack
      gap="var(--spacing-xs)"
      data-estimate-lead
      data-lead-profile={lead.profile}
      data-lead-parallelism={lead.parallelism}
    >
      <Typography variant="body-sm" weight="medium" as="h3">
        {t(`${P}.heading`)}
      </Typography>
      <div className={styles.facts}>
        <Fact label={t(`${P}.profile`)} value={t(`${L}.profiles.${lead.profile}`)} />
        <Fact
          label={t(`${P}.class`)}
          value={lead.class ?? t(`${P}.classPending`)}
          marker="data-estimate-lead-class"
        />
        <Fact label={t(`${P}.parallelism`)} value={String(lead.parallelism)} />
        <Fact label={t(`${P}.wait`)} value={wait} marker="data-estimate-lead-wait" />
      </div>
      {lead.delegation && <DelegationLine delegation={lead.delegation} />}
      {lead.fusion && <EstimateFusion fusion={lead.fusion} />}
      {lead.warnings.map((w) => (
        <Typography key={w.field} variant="caption" color="warning" as="p">
          {t(`${L}.parallelismCut`, { asked: w.asked, applied: w.applied })}
        </Typography>
      ))}
      <Stack gap="var(--spacing-3xs)">
        <Typography variant="caption" color="muted" as="span">
          {t(`${P}.roles`)}
        </Typography>
        <ul className={styles.plainList}>
          {LEAD_ROLES.map((role) => {
            const row = roles[role];
            const params = {
              tier: t(`${L}.tier.${row.tier}`),
              effort: row.effort ?? t(`${L}.effortDefault`),
              model: row.model ?? '',
            };
            return (
              <li key={role} data-estimate-lead-role={role}>
                <Typography variant="caption" as="span">
                  {`${t(`${L}.role.${role}`)}: ${t(row.model ? `${P}.roleRowModel` : `${P}.roleRow`, params)}`}
                </Typography>
              </li>
            );
          })}
        </ul>
      </Stack>
      {onScope && (
        <Stack direction="row" gap="var(--spacing-xs)" align="center" wrap>
          <Button
            size="sm"
            variant="secondary"
            disabled={!repoKey}
            onClick={() => {
              if (repoKey) onScope(repoKey);
            }}
            data-lead-scope-this
          >
            {t(`${P}.scopeThis`)}
          </Button>
          {!repoKey && (
            <Typography variant="caption" color="muted" as="span">
              {t(`${P}.scopeWaiting`)}
            </Typography>
          )}
        </Stack>
      )}
    </Stack>
  );
}

/**
 * Строка делегирования оценки (этап 18, §5): включено — маршруты своей модели в наборе задачи и
 * ступени проверки каждого куска; выключено силой — чем. Кусков и экономии оценка не знает.
 */
function DelegationLine({
  delegation,
}: {
  delegation: NonNullable<NonNullable<EstimateReply['lead']>['delegation']>;
}) {
  const { t } = useTranslation();
  const P = 'coreLaunch.leadEstimate';
  let value: string;
  if (delegation.forcedOff !== null)
    value = t(`${P}.delegationOff`, { why: t('coreLaunch.lead.delegation.forcedOff') });
  else if (!delegation.enabled) return null;
  else if (delegation.routes.length === 0) value = t(`${P}.delegationNoRoute`);
  else value = t(`${P}.delegationOn`, { routes: delegation.routes.join(', ') });
  return (
    <Stack gap="var(--spacing-3xs)" data-estimate-lead-delegation={delegation.enabled}>
      <Typography variant="caption" color="muted" as="span">
        {t(`${P}.delegation`)}
      </Typography>
      <Typography variant="body-sm" as="span">
        {value}
      </Typography>
      {delegation.enabled && (
        <Typography variant="caption" color="muted" as="p">
          {t(`${P}.delegationChecks`)}
        </Typography>
      )}
      {delegation.enabled && <DelegationPieces delegation={delegation} />}
    </Stack>
  );
}

/**
 * Куски делегирования оценки (этап 18, §5): вердикт суда по каждому куску, причины словами ядра и
 * ожидаемая экономия окна в токенах бюджета. Куски ядро знает после плана — первый ответ оценки их
 * не несёт, и экран говорит об этом, а не рисует числа. Экономия без оценки — «не оценена», не ноль.
 */
function DelegationPieces({
  delegation,
}: {
  delegation: NonNullable<NonNullable<EstimateReply['lead']>['delegation']>;
}) {
  const { t, i18n } = useTranslation();
  const P = 'coreLaunch.leadEstimate.pieces';
  const pieces = delegation.pieces ?? [];
  const number = (value: number) => value.toLocaleString(i18n.language);
  if (pieces.length === 0)
    return (
      <Typography variant="caption" color="muted" as="p" data-delegation-after-plan>
        {t(`${P}.afterPlan`)}
      </Typography>
    );
  const delegated = pieces.filter((p) => p.verdict === 'delegate').length;
  const total = delegation.expectedSaving ?? null;
  const verdictText = (p: (typeof pieces)[number]) => {
    if (p.verdict !== 'delegate') return t(`${P}.keep`);
    return p.route !== null ? t(`${P}.delegate`, { route: p.route }) : t(`${P}.delegateNoRoute`);
  };
  return (
    <Stack gap="var(--spacing-3xs)" data-delegation-pieces={pieces.length}>
      <Typography variant="caption" color="muted" as="span">
        {`${t(`${P}.heading`)}: ${t(`${P}.count`, { delegated, total: pieces.length })}`}
      </Typography>
      <ul className={styles.plainList}>
        {pieces.map((p, i) => (
          <li key={p.unitId} data-delegation-piece={p.verdict}>
            <Typography variant="caption" as="span">
              {[
                p.name ?? t(`${P}.unnamed`, { n: i + 1 }),
                verdictText(p),
                ...(p.returned ? [t(`${P}.returned`)] : []),
                t(`${P}.meta`, {
                  difficulty: t(`${P}.difficulty.${p.difficulty}`),
                  floor: p.floor,
                }),
                ...(p.verdict === 'delegate'
                  ? [
                      p.expectedSaving === null
                        ? t(`${P}.savingUnknown`)
                        : t(`${P}.saving`, { value: number(p.expectedSaving) }),
                    ]
                  : []),
              ].join(' · ')}
            </Typography>
            {p.reasons.length > 0 && (
              <Typography variant="caption" color="muted" as="p">
                {p.reasons.join('; ')}
              </Typography>
            )}
          </li>
        ))}
      </ul>
      <Stack direction="row" gap="var(--spacing-xs)" align="baseline" wrap>
        <Typography variant="caption" color="muted" as="span">
          {t(`${P}.total`)}
        </Typography>
        <Typography
          variant="body-sm"
          weight="medium"
          as="span"
          data-delegation-saving={total === null ? 'unknown' : total}
        >
          {total === null ? t(`${P}.totalUnknown`) : t(`${P}.totalValue`, { value: number(total) })}
        </Typography>
      </Stack>
    </Stack>
  );
}

/**
 * Ожидание места сеанса из оценки ядра: `null` — ядро не оценило (нет истории сеансов или мест не
 * прочло), 0 — место свободно, иначе секунды до минуты и минуты дальше.
 */
function waitText(
  ms: number | null,
  say: (key: 'waitUnknown' | 'waitNone' | 'waitValue' | 'waitMinutes', value?: number) => string,
): string {
  if (ms === null) return say('waitUnknown');
  if (ms === 0) return say('waitNone');
  const seconds = Math.max(1, Math.round(ms / 1000));
  return seconds < 60 ? say('waitValue', seconds) : say('waitMinutes', Math.round(seconds / 60));
}

function Fact({ label, value, marker }: { label: string; value: string; marker?: string }) {
  return (
    <Stack gap="var(--spacing-3xs)" {...(marker ? { [marker]: '' } : {})}>
      <Typography variant="caption" color="muted" as="span">
        {label}
      </Typography>
      <Typography variant="body" weight="medium" as="span">
        {value}
      </Typography>
    </Stack>
  );
}
