import type { TFunction } from 'i18next';

/**
 * Запись настройки руками словами экрана (общая у делегирования и слияния планов): CLI — переведённое
 * имя, «local:own» и вход CLI — как у строк, свой маршрут и модель — имена человека, как он их записал.
 */
export function entryWhere(
  t: TFunction,
  e: { adapter: string; route?: string | undefined; model?: string | undefined },
): string {
  const P = 'coreLaunch.lead.delegation';
  const isLogin = e.route === undefined || e.route === `cli-login:${e.adapter}`;
  let route = e.route ?? '';
  if (e.route === 'local:own') route = t(`${P}.entry.own`);
  else if (isLogin) route = t(`${P}.entry.login`);
  return [
    t(`${P}.cli.${e.adapter}`, { defaultValue: e.adapter }),
    route,
    e.model === undefined ? undefined : t(`${P}.entry.model`, { name: e.model }),
  ]
    .filter(Boolean)
    .join(' · ');
}
