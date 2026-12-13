import type { TFunction } from 'i18next';
import {
  PLAN_FLOORS,
  type LeadSettingsPatch,
  type PlanFloor,
} from '@agentdeck/contracts/core/lead';
import { Stack } from '@shared/ui/stack';
import { Typography } from '@shared/ui/typography';
import { withPlanFloor } from '../../model/leadSettings';
import styles from './LeadSettingsCard.module.scss';

interface PlanFloorChoiceProps {
  /** Имя группы радиокнопок (`useId` родителя). */
  name: string;
  /** Действующий пол уровня. */
  value: PlanFloor;
  patch: LeadSettingsPatch;
  disabled: boolean;
  t: TFunction;
  onPatch: (next: LeadSettingsPatch) => void;
}

/**
 * Пол модели шага плана (P213): план идёт не ниже выбранной модели на усилии xhigh — и в
 * «Экономно», и под потолком задачи; модель, названная человеком в строке роли «план», главнее.
 * Выбор пишет поле уровня `planFloor`. Без своих хуков (`t` и имя группы — от родителя): запись
 * выбора проверяется вызовом обработчика кнопки, без браузера.
 */
export function PlanFloorChoice({
  name,
  value,
  patch,
  disabled,
  t,
  onPatch,
}: PlanFloorChoiceProps) {
  const P = 'coreLaunch.lead.planFloor';
  return (
    <fieldset className={styles.group} data-lead-plan-floor>
      <legend className={styles.legend}>{t(`${P}.legend`)}</legend>
      <Typography variant="caption" color="muted" as="p">
        {t(`${P}.hint`)}
      </Typography>
      <Stack gap="var(--spacing-3xs)">
        {PLAN_FLOORS.map((choice) => (
          <label key={choice} className={styles.check}>
            <input
              type="radio"
              name={name}
              checked={value === choice}
              disabled={disabled}
              onChange={() => onPatch(withPlanFloor(patch, choice))}
              data-lead-plan-floor-option={choice}
            />
            <span>
              {t(`${P}.${choice}`)}
              <Typography variant="caption" color="muted" as="span">
                {' — '}
                {t(`${P}.${choice}Hint`)}
              </Typography>
            </span>
          </label>
        ))}
      </Stack>
    </fieldset>
  );
}
