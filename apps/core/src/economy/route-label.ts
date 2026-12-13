/**
 * Метка маршрута для строк журнала и причин решений. Id маршрута ядра уже несёт свой вид
 * (`cli-login:claude`, `stub:<имя>`, `gateway:<контур>`, `local:own`), поэтому второй префикс
 * не дописывается — иначе лента показывала `cli-login:cli-login:claude`. Id без вида получает `вид:`.
 */
export const routeLabel = (r: { kind: string; id: string }): string =>
  r.id.startsWith(`${r.kind}:`) ? r.id : `${r.kind}:${r.id}`;
