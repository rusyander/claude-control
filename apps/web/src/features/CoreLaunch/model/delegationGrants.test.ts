import { describe, expect, it } from 'vitest';
import type { Delegation, DelegationAllow } from '@agentdeck/contracts/core/lead';
import {
  DELEGATE_ROWS,
  droppedGrants,
  entryFault,
  entryRoute,
  idleCause,
  implementOff,
  withGrant,
  type DelegatePresence,
} from './delegationGrants';
import { PILOT_ALLOW, withDelegation } from './leadSettings';

/**
 * Разрешения делегирования (этап 18, P2) без разметки: запись без маршрута и запись с `cli-login:<cli>`
 * — одна строка (так их читает ядро), флаг `implement` правит галочка роли, а не любая перестановка
 * записей, и включение делегирования кладёт копию разрешения пилота, а не саму константу.
 */

const [claudeOwn, qwenOwn, qwenLogin] = DELEGATE_ROWS;
const base = (over: Partial<Delegation> = {}): Delegation =>
  ({ enabled: true, allow: [], implement: false, ...over }) as Delegation;

describe('delegation grants: row identity and the implement flag', () => {
  it('a missing route and a hand-written cli-login route are the same entry route', () => {
    expect(entryRoute({ adapter: 'qwen' })).toBe('cli-login:qwen');
    expect(entryRoute({ adapter: 'qwen', route: 'cli-login:qwen' })).toBe('cli-login:qwen');
    expect(entryRoute({ adapter: 'qwen', route: 'local:own' })).toBe('local:own');
  });

  it('a role ticked on the row that was written with cli-login:qwen joins that entry, not a second one', () => {
    const written = base({
      allow: [{ adapter: 'qwen', route: 'cli-login:qwen', roles: ['mechanical'] }],
    });
    const out = withGrant({}, written, qwenLogin!, 'implement', true);
    expect(out.delegation?.allow).toHaveLength(1);
    expect(out.delegation?.allow[0]?.roles).toEqual(['mechanical', 'implement']);
  });

  it('the implement flag follows the ticks only when the presence of the role in the list changes', () => {
    const on = withGrant({}, base(), claudeOwn!, 'implement', true);
    expect(on.delegation?.implement).toBe(true);
    // Строка с механикой и реализацией + вторая с реализацией: снятие у одной флаг не гасит.
    const two = base({
      implement: true,
      allow: [
        { adapter: 'claude', route: 'local:own', roles: ['mechanical', 'implement'] },
        { adapter: 'qwen', route: 'local:own', roles: ['implement'] },
      ],
    });
    expect(withGrant({}, two, claudeOwn!, 'implement', false).delegation?.implement).toBe(true);
    expect(withGrant({}, two, qwenOwn!, 'implement', false).delegation?.implement).toBe(true);
    // Флаг, поставленный руками при записях без реализации, галочка механики не трогает.
    const manual = base({
      implement: true,
      allow: [{ adapter: 'claude', route: 'local:own', roles: ['mechanical'] }],
    });
    expect(withGrant({}, manual, claudeOwn!, 'mechanical', false).delegation?.implement).toBe(true);
  });

  it('F-100 F-122 an explicit implement tick turns the flag on even when the flag was written off by hand', () => {
    // «Реализация» уже есть у другой строки, флаг записан выключенным (раздел написан руками).
    const hand = base({
      implement: false,
      allow: [{ adapter: 'qwen', route: 'local:own', roles: ['implement'] }],
    });
    expect(withGrant({}, hand, claudeOwn!, 'implement', true).delegation?.implement).toBe(true);
    // Без «реализации» ни у кого — то же; снятие последней гасит флаг; тик механики его не трогает.
    const noImpl = base({ implement: false, allow: [] });
    expect(withGrant({}, noImpl, claudeOwn!, 'implement', true).delegation?.implement).toBe(true);
    const only = base({
      implement: true,
      allow: [{ adapter: 'claude', route: 'local:own', roles: ['implement'] }],
    });
    expect(withGrant({}, only, claudeOwn!, 'implement', false).delegation?.implement).toBe(false);
    expect(withGrant({}, hand, claudeOwn!, 'mechanical', true).delegation?.implement).toBe(false);
  });

  it('turning delegation on with no entries writes a copy of the pilot grant, not the constant', () => {
    const out = withDelegation({}, base({ enabled: false }), true);
    const written = out.delegation?.allow[0];
    expect(written).toEqual(PILOT_ALLOW);
    expect(written).not.toBe(PILOT_ALLOW);
    expect(written?.roles).not.toBe(PILOT_ALLOW.roles);
  });
});

/**
 * F-113, F-122: что ядро отбросит, экран называет тем же правилом (`launchRowFault` контракта) — запись
 * на платном маршруте или входе чужого CLI не делает делегирование «рабочим», а «реализация» при
 * выключенном флаге — не «отдавать некому» без причины.
 */
describe('delegation grants: what the core drops, the screen names (F-113, F-122)', () => {
  const presence: DelegatePresence = {
    installed: ['claude', 'qwen'],
    routes: [
      'cli-login:claude',
      'cli-login:qwen',
      'local:own',
      'gateway:corp',
      'api-key:anthropic',
    ],
    defaultAdapter: { id: 'claude' },
  };
  const paid: DelegationAllow = { adapter: 'claude', route: 'gateway:corp', roles: ['mechanical'] };
  const foreign: DelegationAllow = {
    adapter: 'claude',
    route: 'cli-login:qwen',
    roles: ['mechanical'],
  };

  it('a paid route or another CLI login is a fault; a login of its own CLI and an own model are not', () => {
    expect(entryFault(presence, paid)).toBe('paid-route');
    expect(entryFault(presence, { adapter: 'qwen', route: 'api-key:anthropic' })).toBe(
      'paid-route',
    );
    expect(entryFault(presence, foreign)).toBe('foreign-login');
    expect(entryFault(presence, { adapter: 'qwen' })).toBeNull();
    expect(entryFault(presence, { adapter: 'claude', route: 'local:own' })).toBeNull();
    // Реестр назвал вид — он главнее начала id.
    expect(
      entryFault(
        { ...presence, routes: ['corp-line'], routeKinds: { 'corp-line': 'gateway' } },
        { adapter: 'qwen', route: 'corp-line' },
      ),
    ).toBe('paid-route');
  });

  it('no claim while the route list is unread or the route is not in it', () => {
    expect(entryFault({ ...presence, routes: undefined }, paid)).toBeNull();
    expect(entryFault({ ...presence, routes: null }, paid)).toBeNull();
    expect(entryFault({ ...presence, routes: ['cli-login:claude'] }, paid)).toBeNull();
  });

  it('F-113 an entry on a paid route is not a live delegate: the screen says nobody can take a piece and names the entry', () => {
    const allow = [paid];
    expect(idleCause(base({ allow: [...allow] }), presence)).toBe('dead');
    expect(
      droppedGrants(base({ allow: [...allow, foreign] }), presence).map((d) => d.fault),
    ).toEqual(['paid-route', 'foreign-login']);
    // Рядом живая механика — «отдать некому» нет, а запись всё равно названа.
    const live = base({
      allow: [paid, { adapter: 'qwen', route: 'local:own', roles: ['mechanical'] }],
    });
    expect(idleCause(live, presence)).toBeNull();
    expect(droppedGrants(live, presence)).toHaveLength(1);
  });

  it('F-122 implement ticked while the flag is off: its own idle cause, and the flag reads off', () => {
    const off = base({
      implement: false,
      allow: [{ adapter: 'qwen', route: 'local:own', roles: ['implement'] }],
    });
    expect(implementOff(off)).toBe(true);
    expect(idleCause(off, presence)).toBe('implement-off');
    // Механика у другой строки: причины «отдать некому» нет, но флаг по-прежнему назван.
    const mixed = base({
      implement: false,
      allow: [
        { adapter: 'qwen', route: 'local:own', roles: ['implement'] },
        { adapter: 'claude', route: 'local:own', roles: ['mechanical'] },
      ],
    });
    expect(implementOff(mixed)).toBe(true);
    expect(idleCause(mixed, presence)).toBeNull();
    expect(implementOff({ ...off, implement: true })).toBe(false);
    expect(implementOff(base({ allow: [] }))).toBe(false);
  });
});
