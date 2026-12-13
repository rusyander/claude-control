import { describe, expect, it } from 'vitest';
import { aliasesToLeaseModel, type RouteKind } from '@agentdeck/contracts/core/routes';

// Все виды `ROUTE_KINDS` (route-schema.ts): `Record` ловит новый вид при проверке типов.
const ROUTE_KINDS = Object.keys({
  'cli-login': 0,
  'api-key': 0,
  local: 0,
  gateway: 0,
  stub: 0,
} satisfies Record<RouteKind, 0>) as RouteKind[];

/**
 * Какой маршрут получает перенаправление имён ступеней CLI в модель аренды (F-36): локальный —
 * всегда; адрес панели и шлюз — когда модель аренды не модель вендора CLI (звено отдаёт имя как
 * есть, локальный сервер полного id ступени не знает); вход CLI и подставной маршрут — никогда.
 */
describe('aliasesToLeaseModel', () => {
  it('local always; api-key and gateway only off the CLI ladder; cli-login and stub never', () => {
    const table = Object.fromEntries(
      ROUTE_KINDS.map((kind) => [
        kind,
        [aliasesToLeaseModel(kind, true), aliasesToLeaseModel(kind, false)],
      ]),
    );
    expect(table).toEqual({
      local: [true, true],
      'api-key': [false, true],
      gateway: [false, true],
      'cli-login': [false, false],
      stub: [false, false],
    });
  });
});
