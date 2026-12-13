import type { TFunction } from 'i18next';
import type { Fusion } from '@agentdeck/contracts/core/fusion';
import type { LeadSettingsPatch } from '@agentdeck/contracts/core/lead';
import { Typography } from '@shared/ui/typography';
import { rowMarks, type DelegatePresence } from '../../model/delegationGrants';
import {
  droppedPlanners,
  foreignPlanners,
  ignoredPlanners,
  PLANNER_ROWS,
  plannerPicked,
  plannersFull,
  withFusionOn,
  withPlanner,
} from '../../model/fusionPlanners';
import { entryWhere } from './entryWords';
import styles from './LeadSettingsCard.module.scss';

/** Пометки строки, как у разрешений делегирования: ключ текста, признак `data-lead-fusion-<mark>`, тон. */
const MARKS = [
  { mark: 'missing', key: 'notInstalled', data: 'missing', warn: true },
  { mark: 'noRoute', key: 'noRoute', data: 'no-route', warn: true },
  { mark: 'cliUnknown', key: 'cliUnknown', data: 'cli-unknown', warn: false },
  { mark: 'routesUnknown', key: 'routesUnknown', data: 'routes-unknown', warn: false },
  { mark: 'defaultLogin', key: 'defaultLogin', data: 'default-login', warn: true },
] as const;

interface FusionSwitchProps {
  fusion: Fusion;
  /** Наличие CLI и маршрутов строк; нет — ответы ещё не пришли, строки без пометок. */
  presence?: DelegatePresence;
  patch: LeadSettingsPatch;
  disabled: boolean;
  t: TFunction;
  onPatch: (next: LeadSettingsPatch) => void;
}

/**
 * Слияние планов (этап 18, P229): выключатель уровня и до трёх планировщиков. Включено — задача
 * класса L или XL перед шагом плана получает планы-кандидаты от выбранных CLI, а план провайдера по
 * умолчанию выбирает один, сливает их или пишет свой и называет почему. Выключено по умолчанию;
 * «Максимум качества» его не выключает. Каждый кандидат — лишний сеанс плана, экран это говорит.
 * CLI строки нет в PATH или маршрута нет в ядре — пометка, новую галочку не поставить (ядро
 * планировщика отбросит); снять стоящую можно.
 */
export function FusionSwitch({
  fusion,
  presence = {},
  patch,
  disabled,
  t,
  onPatch,
}: FusionSwitchProps) {
  const P = 'coreLaunch.lead.fusion';
  const D = 'coreLaunch.lead.delegation';
  const on = fusion.enabled;
  const full = plannersFull(fusion);
  const foreign = foreignPlanners(fusion);
  const ignored = ignoredPlanners(fusion, presence);
  const dropped = droppedPlanners(fusion, presence);
  return (
    <fieldset className={styles.group} data-lead-fusion data-lead-fusion-on={on}>
      <legend className={styles.legend}>{t(`${P}.legend`)}</legend>
      <label className={styles.check}>
        <input
          type="checkbox"
          checked={on}
          disabled={disabled}
          onChange={(e) => onPatch(withFusionOn(patch, fusion, e.target.checked))}
          data-lead-fusion-switch
        />
        {t(`${P}.switch`)}
      </label>
      <Typography variant="caption" color="muted" as="p">
        {t(`${P}.hint`)}
      </Typography>
      {on && (
        <div className={styles.grants} data-lead-fusion-planners>
          <Typography variant="body-sm" weight="medium" as="p">
            {t(`${P}.planners`)}
          </Typography>
          {fusion.planners.length === 0 && (
            <Typography variant="caption" color="warning" as="p" data-lead-fusion-none>
              {t(`${P}.none`)}
            </Typography>
          )}
          {PLANNER_ROWS.map((row) => {
            const picked = plannerPicked(fusion, row);
            const marks = rowMarks(presence, row);
            const closed = marks.missing || marks.noRoute || marks.defaultLogin;
            const name = t(`${D}.row.${row.id}`);
            const shown = MARKS.filter((m) => marks[m.mark]);
            const captionId = (what: string) => `lead-fusion-${row.id}-${what}`;
            // Причина закрытой галочки — её описание для чтеца экрана, как у разрешений делегирования.
            const described = [
              ...shown.map((m) => captionId(m.data)),
              ...(row.verified ? [] : [captionId('unverified')]),
            ].join(' ');
            return (
              <div key={row.id} className={styles.grantRow} data-lead-fusion-row={row.id}>
                <label className={styles.check}>
                  <input
                    type="checkbox"
                    checked={picked}
                    disabled={disabled || (!picked && (closed || full))}
                    aria-label={name}
                    aria-describedby={described || undefined}
                    onChange={(e) => onPatch(withPlanner(patch, fusion, row, e.target.checked))}
                    data-lead-fusion-planner={row.id}
                  />
                  {name}
                </label>
                {shown.map((m) => (
                  <Typography
                    key={m.mark}
                    id={captionId(m.data)}
                    variant="caption"
                    color={m.warn ? 'warning' : 'muted'}
                    as="span"
                    {...{ [`data-lead-fusion-${m.data}`]: true }}
                  >
                    {t(`${D}.${m.key}`)}
                  </Typography>
                ))}
                {!row.verified && (
                  <Typography
                    id={captionId('unverified')}
                    variant="caption"
                    color="muted"
                    as="span"
                    data-lead-fusion-unverified
                  >
                    {t(`${D}.unverified`)}
                  </Typography>
                )}
              </div>
            );
          })}
          {full && (
            <Typography variant="caption" color="muted" as="p" data-lead-fusion-full>
              {t(`${P}.full`)}
            </Typography>
          )}
          {foreign.length > 0 && (
            <Typography variant="caption" color="muted" as="p" data-lead-fusion-foreign>
              {t(`${P}.foreign`, {
                list: foreign.map((p) => entryWhere(t, p)).join('; '),
              })}
            </Typography>
          )}
          {dropped.length > 0 && (
            <Typography variant="caption" color="warning" as="p" data-lead-fusion-dropped>
              {t(`${P}.dropped`, {
                list: dropped
                  .map(
                    ({ planner, fault }) =>
                      `${entryWhere(t, planner)} — ${t(`${D}.droppedReason.${fault}`)}`,
                  )
                  .join('; '),
              })}
            </Typography>
          )}
          {ignored.length > 0 && (
            <Typography variant="caption" color="warning" as="p" data-lead-fusion-ignored>
              {t(`${P}.ignored`)}
            </Typography>
          )}
        </div>
      )}
    </fieldset>
  );
}
