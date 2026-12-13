import type { TFunction } from 'i18next';
import { Typography } from '@shared/ui/typography';
import { defaultOf, type DelegatePresence } from '../../model/delegationGrants';

interface DefaultAdapterLineProps {
  presence?: DelegatePresence;
  t: TFunction;
}

/**
 * Провайдер по умолчанию D так, как его назвало ядро (`GET /v1/routes` `defaultAdapter`, F-377):
 * первый CLI со входом в ядре, не всегда Claude. Его собственный вход ядро не берёт ни делегатом, ни
 * планировщиком — строки ниже метят этот вход по D отсюда. Ядро D не назвало (старое ядро, запрос
 * упал) — «неизвестно», а не угаданный Claude; ответ ещё не пришёл — строки нет.
 */
export function DefaultAdapterLine({ presence, t }: DefaultAdapterLineProps) {
  const P = 'coreLaunch.lead.defaultAdapter';
  const reply = presence?.defaultAdapter;
  if (reply === undefined) return null;
  const d = presence === undefined ? undefined : defaultOf(presence);
  let state: 'unknown' | 'none' | 'known' = 'known';
  if (reply === null) state = 'unknown';
  else if (d === null) state = 'none';
  const name =
    typeof d === 'string'
      ? t(`coreLaunch.lead.delegation.cli.${d}`, { defaultValue: d })
      : undefined;
  return (
    <Typography
      variant="caption"
      color={state === 'known' ? 'muted' : 'warning'}
      as="p"
      data-lead-default-adapter={state === 'known' ? d : state}
    >
      {t(`${P}.${state}`, { name })}
    </Typography>
  );
}
