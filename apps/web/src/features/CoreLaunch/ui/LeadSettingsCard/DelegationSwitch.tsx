import type { TFunction } from 'i18next';
import type { LeadSettingsPatch } from '@agentdeck/contracts/core/lead';
import type { EffectiveDelegation } from '@agentdeck/contracts/core/lead-resolve';
import { Typography } from '@shared/ui/typography';
import type { DelegatePresence } from '../../model/delegationGrants';
import { withDelegation } from '../../model/leadSettings';
import { DefaultAdapterLine } from './DefaultAdapterLine';
import { DelegationGrants } from './DelegationGrants';
import styles from './LeadSettingsCard.module.scss';

interface DelegationSwitchProps {
  effective: EffectiveDelegation;
  /** Наличие CLI и маршрутов строк разрешений; нет — ответы ещё не пришли. */
  presence?: DelegatePresence;
  patch: LeadSettingsPatch;
  disabled: boolean;
  t: TFunction;
  onPatch: (next: LeadSettingsPatch) => void;
}

/**
 * Несколько провайдеров (этап 18): выключатель — отдавать ли куски другим CLI и маршрутам, под ним
 * строки разрешений (`DelegationGrants`). Выключен по умолчанию; «Максимум качества» держит его
 * выключенным, и экран это называет, а не прячет. Полы и классы маршрутов — в настройке ядра.
 */
export function DelegationSwitch({
  effective,
  presence,
  patch,
  disabled,
  t,
  onPatch,
}: DelegationSwitchProps) {
  const P = 'coreLaunch.lead.delegation';
  const forced = effective.forcedOff !== null;
  const on = effective.delegation.enabled;
  return (
    <fieldset className={styles.group} data-lead-delegation data-lead-delegation-on={on}>
      <legend className={styles.legend}>{t(`${P}.legend`)}</legend>
      <label className={styles.check}>
        <input
          type="checkbox"
          checked={on}
          disabled={disabled || forced}
          onChange={(e) => onPatch(withDelegation(patch, effective.delegation, e.target.checked))}
          data-lead-delegation-switch
        />
        {t(`${P}.switch`)}
      </label>
      <Typography variant="caption" color="muted" as="p">
        {t(`${P}.hint`)}
      </Typography>
      <DefaultAdapterLine presence={presence} t={t} />
      {forced && (
        <Typography variant="caption" color="warning" as="p" data-lead-delegation-forced>
          {t(`${P}.forcedOff`)}
        </Typography>
      )}
      {/* Под «Максимум качества» `delegationOf` уже отдаёт enabled=false — строки прячет `on`. */}
      {on && (
        <DelegationGrants
          delegation={effective.delegation}
          presence={presence}
          patch={patch}
          disabled={disabled}
          t={t}
          onPatch={onPatch}
        />
      )}
    </fieldset>
  );
}
