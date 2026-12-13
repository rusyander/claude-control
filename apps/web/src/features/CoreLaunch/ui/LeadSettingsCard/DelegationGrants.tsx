import type { TFunction } from 'i18next';
import type {
  Delegation,
  DelegationAllow,
  LeadSettingsPatch,
} from '@agentdeck/contracts/core/lead';
import { Typography } from '@shared/ui/typography';
import {
  DELEGATE_ROWS,
  droppedGrants,
  foreignGrants,
  GRANT_ROLES,
  idleCause,
  implementOff,
  pinnedOfRow,
  rolesOfRow,
  rowMarks,
  withGrant,
  type DelegatePresence,
  type IdleCause,
} from '../../model/delegationGrants';
import { entryWhere } from './entryWords';
import styles from './LeadSettingsCard.module.scss';

interface DelegationGrantsProps {
  delegation: Delegation;
  patch: LeadSettingsPatch;
  disabled: boolean;
  /** Наличие CLI и маршрутов строк; нет — ответы ещё не пришли, строки без пометок. */
  presence?: DelegatePresence;
  t: TFunction;
  onPatch: (next: LeadSettingsPatch) => void;
}

/** Пометки строки: ключ текста и признак `data-lead-grant-<mark>`; цвет — предупреждение или тихий. */
const MARKS = [
  { mark: 'missing', key: 'notInstalled', warn: true },
  { mark: 'noRoute', key: 'noRoute', warn: true },
  { mark: 'cliUnknown', key: 'cliUnknown', warn: false },
  { mark: 'routesUnknown', key: 'routesUnknown', warn: false },
  { mark: 'defaultLogin', key: 'defaultLogin', warn: true },
] as const;

/** Текст причины «механику отдать некому» — по одному на причину. */
const IDLE_TEXT: Record<IdleCause, string> = {
  dead: 'coreLaunch.lead.delegation.idleDead',
  'no-mechanical': 'coreLaunch.lead.delegation.idleNoMechanical',
  'implement-off': 'coreLaunch.lead.delegation.idleImplementOff',
  'own-login': 'coreLaunch.lead.delegation.idleOwnLogin',
};

const dataOf = (mark: string): string =>
  `data-lead-grant-${mark.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;

/**
 * Разрешения делегирования по строкам (этап 18, P2): CLI и маршрут — строка, роль — галочка
 * («механика», «реализация»). Пишется раздел `lead.delegation` целиком; строка без ролей уходит из
 * разрешений. Ни одна строка не прогонялась вживую — каждая помечена: путь доказан кодом и
 * заглушкой. CLI строки нет в PATH или маршрута нет в ядре — пометка и новую галочку не поставить
 * (ядро такое разрешение молча отбросит); уже стоящую снять можно. Детект или список маршрутов не
 * пришли — пометка «не проверено», галочки открыты. Имя галочки для чтеца экрана — «строка —
 * роль», причина недоступности — её описание (`aria-describedby` на пометки строки). Разрешения,
 * записанные руками с моделью или для CLI вне строк, названы: галочки их не правят и не стирают.
 */
export function DelegationGrants({
  delegation,
  patch,
  disabled,
  presence = {},
  t,
  onPatch,
}: DelegationGrantsProps) {
  const P = 'coreLaunch.lead.delegation';
  // Запись руками словами экрана (`entryWhere`) и её роли — переведёнными именами.
  const listOf = (entries: readonly DelegationAllow[]) =>
    entries
      .map((e) => `${entryWhere(t, e)} (${e.roles.map((r) => t(`${P}.role.${r}`)).join(', ')})`)
      .join('; ');
  const foreign = foreignGrants(delegation);
  const none = delegation.allow.length === 0;
  // Отмечено, но механику взять некому — причина своим текстом: записи с механикой без CLI или
  // маршрута в ядре, механики нет ни у кого (одна «реализация», второе ревью) или механика только
  // у собственного входа провайдера по умолчанию.
  const idle = none ? null : idleCause(delegation, presence);
  // Что ядро отбросит, а экран иначе назвал бы рабочим (F-113, F-122): записи на платном маршруте или
  // входе чужого CLI и «реализация» при выключенном флаге. Причина «реализации» — в общей строке, если
  // механики нет совсем (`idle`), иначе отдельной.
  const dropped = droppedGrants(delegation, presence);
  const implementIdle = implementOff(delegation) && idle !== 'implement-off';
  return (
    <div className={styles.grants} data-lead-delegation-grants>
      <Typography variant="body-sm" weight="medium" as="p">
        {t(`${P}.grants`)}
      </Typography>
      <Typography variant="caption" color="muted" as="p">
        {t(`${P}.grantsHint`)}
      </Typography>
      {/* Выключатель включён, а разрешений нет — делегировать некому; общая подсказка этого не видна. */}
      {none && (
        <Typography variant="caption" color="warning" as="p" data-lead-grant-none>
          {t(`${P}.noneGranted`)}
        </Typography>
      )}
      {idle !== null && (
        <Typography variant="caption" color="warning" as="p" data-lead-grant-idle={idle}>
          {t(IDLE_TEXT[idle])}
        </Typography>
      )}
      {implementIdle && (
        <Typography variant="caption" color="warning" as="p" data-lead-grant-implement-off>
          {t(`${P}.implementOff`)}
        </Typography>
      )}
      {dropped.length > 0 && (
        <Typography variant="caption" color="warning" as="p" data-lead-grant-dropped>
          {t(`${P}.dropped`, {
            list: dropped
              .map(
                ({ entry, fault }) =>
                  `${entryWhere(t, entry)} — ${t(`${P}.droppedReason.${fault}`)}`,
              )
              .join('; '),
          })}
        </Typography>
      )}
      {DELEGATE_ROWS.map((row) => {
        const roles = rolesOfRow(delegation, row);
        const name = t(`${P}.row.${row.id}`);
        const marks = rowMarks(presence, row);
        const pinned = pinnedOfRow(delegation, row);
        const captionId = (what: string) => `lead-grant-${row.id}-${what}`;
        const shown = MARKS.filter((m) => marks[m.mark]);
        const described = [
          ...shown.map((m) => captionId(m.mark)),
          ...(row.verified ? [] : [captionId('unverified')]),
          ...(pinned.length > 0 ? [captionId('pinned')] : []),
        ].join(' ');
        // Вход самого D ядро делегатом не берёт: новую галочку не поставить, как у отброшенных строк.
        const closed = marks.missing || marks.noRoute || marks.defaultLogin;
        return (
          <div key={row.id} className={styles.grantRow} data-lead-grant-row={row.id}>
            <span className={styles.roleName}>
              <Typography variant="body-sm" as="span">
                {name}
              </Typography>
              {shown.map((m) => (
                <Typography
                  key={m.mark}
                  id={captionId(m.mark)}
                  variant="caption"
                  color={m.warn ? 'warning' : 'muted'}
                  as="span"
                  {...{ [dataOf(m.mark)]: true }}
                >
                  {t(`${P}.${m.key}`)}
                </Typography>
              ))}
              {!row.verified && (
                <Typography
                  id={captionId('unverified')}
                  variant="caption"
                  color="muted"
                  as="span"
                  data-lead-grant-unverified
                >
                  {t(`${P}.unverified`)}
                </Typography>
              )}
              {pinned.length > 0 && (
                <Typography
                  id={captionId('pinned')}
                  variant="caption"
                  color="muted"
                  as="span"
                  data-lead-grant-pinned
                >
                  {t(`${P}.pinned`, { list: listOf(pinned) })}
                </Typography>
              )}
            </span>
            {GRANT_ROLES.map((role) => {
              const on = roles.includes(role);
              const roleName = t(`${P}.role.${role}`);
              return (
                <label key={role} className={styles.check}>
                  <input
                    type="checkbox"
                    checked={on}
                    disabled={disabled || (closed && !on)}
                    aria-label={`${name} — ${roleName}`}
                    aria-describedby={described || undefined}
                    onChange={(e) =>
                      onPatch(withGrant(patch, delegation, row, role, e.target.checked))
                    }
                    data-lead-grant={`${row.id}:${role}`}
                  />
                  {roleName}
                </label>
              );
            })}
          </div>
        );
      })}
      {foreign.length > 0 && (
        <Typography variant="caption" color="muted" as="p" data-lead-grant-foreign>
          {t(`${P}.foreign`, { list: listOf(foreign) })}
        </Typography>
      )}
    </div>
  );
}
