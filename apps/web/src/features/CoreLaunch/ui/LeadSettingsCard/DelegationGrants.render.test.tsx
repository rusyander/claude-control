import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { isValidElement } from 'react';
import type { ConfigView } from '@agentdeck/contracts/core/config';
import type { DelegationAllow, LeadSettingsPatch } from '@agentdeck/contracts/core/lead';
import { i18n } from '@shared/config/i18n';
import { DELEGATE_ROWS, withGrant, type DelegatePresence } from '../../model/delegationGrants';
import { delegationWith, PILOT_ALLOW, withDelegation } from '../../model/leadSettings';
import { DelegationGrants } from './DelegationGrants';
import { DelegationSwitch } from './DelegationSwitch';

/**
 * Строки разрешений делегирования (этап 18, P2) настоящей разметкой: под включённым выключателем —
 * Claude и Qwen Code на своей модели и Qwen Code на своём входе, у каждой две роли (механика и
 * реализация). Галочка пишет раздел `lead.delegation` целиком; строка без ролей уходит из
 * разрешений; «реализация» включает флаг `implement`, без которого ядро роль отбрасывает. CLI
 * строки нет в PATH — пометка и новая галочка закрыта.
 */

const VIEW: ConfigView = { doc: {}, digest: 'd'.repeat(64), drift: null, issues: [] };
const ON = withDelegation({}, delegationWith(VIEW, '', {}).delegation, true);

const html = (patch: LeadSettingsPatch, presence?: DelegatePresence) =>
  renderToStaticMarkup(
    <DelegationSwitch
      effective={delegationWith(VIEW, '', patch)}
      presence={presence}
      patch={patch}
      disabled={false}
      t={i18n.t}
      onPatch={() => {}}
    />,
  );

function elementsOf(node: React.ReactNode): React.ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(elementsOf);
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  return [node, ...elementsOf(node.props.children as React.ReactNode)];
}

/**
 * Щелчок по галочке `row:role` строк — что ушло в `onPatch`. Прогон фронта идёт без DOM (node,
 * `vitest.config.ts`), поэтому щелчок — вызов `onChange` галочки из дерева разметки; галочка
 * находится по имени для чтеца экрана («строка — роль»), как её находит человек, а не по атрибуту.
 */
function tick(patch: LeadSettingsPatch, grant: string, checked: boolean): LeadSettingsPatch {
  const seen: LeadSettingsPatch[] = [];
  const tree = DelegationGrants({
    delegation: delegationWith(VIEW, '', patch).delegation,
    patch,
    disabled: false,
    t: i18n.t,
    onPatch: (next) => seen.push(next),
  });
  const [rowId, role] = grant.split(':');
  const name = `${i18n.t(`coreLaunch.lead.delegation.row.${rowId}`)} — ${i18n.t(`coreLaunch.lead.delegation.role.${role}`)}`;
  const input = elementsOf(tree).find((e) => e.type === 'input' && e.props['aria-label'] === name);
  (input?.props.onChange as (e: { target: { checked: boolean } }) => void)({
    target: { checked },
  });
  expect(seen).toHaveLength(1);
  return seen[0]!;
}

/** Галочка `row:role` в разметке отмечена. */
function checked(markup: string, grant: string): boolean {
  const tag = new RegExp(`<input[^>]*data-lead-grant="${grant}"[^>]*>`).exec(markup)?.[0];
  if (tag === undefined) throw new Error(`no checkbox ${grant} in ${markup}`);
  return tag.includes('checked=""');
}

describe('delegation grant rows (stage 18 P2)', () => {
  it('off: no rows; on: three rows × two roles, the pilot grant ticked, every row marked unverified', () => {
    expect(html({})).not.toContain('data-lead-delegation-grants');
    const on = html(ON);
    expect(on).toContain('Кто какие роли несёт');
    expect(DELEGATE_ROWS.map((r) => on.includes(`data-lead-grant-row="${r.id}"`))).toEqual([
      true,
      true,
      true,
    ]);
    expect(on).toContain('Qwen Code · свой вход');
    expect(on).not.toContain('второе ревью');
    expect(on.match(/data-lead-grant="/g)).toHaveLength(6);
    expect(checked(on, 'claude-own:mechanical')).toBe(true);
    expect(checked(on, 'qwen-login:mechanical')).toBe(false);
    expect(on.match(/не проверено вживую/g)).toHaveLength(3);
    // Детект ещё не пришёл — пометок «не найден» нет, галочки открыты.
    expect(on).not.toContain('data-lead-grant-missing');
  });

  it('ticking Qwen Code on its own login adds a grant without a route; the pilot grant stays', () => {
    const next = tick(ON, 'qwen-login:mechanical', true);
    expect(next.delegation).toMatchObject({
      enabled: true,
      implement: false,
      allow: [PILOT_ALLOW, { adapter: 'qwen', roles: ['mechanical'] }],
    });
    expect(checked(html(next), 'qwen-login:mechanical')).toBe(true);
    // Строку узнают по маршруту: вход Qwen Code — не «своя модель» того же CLI.
    expect(checked(html(next), 'qwen-own:mechanical')).toBe(false);
  });

  it('Maximum quality keeps delegation off: the rows are hidden even with delegation written on', () => {
    const forced = html({ ...ON, profile: 'max-quality' });
    expect(forced).toContain('data-lead-delegation-forced');
    expect(forced).not.toContain('data-lead-delegation-grants');
  });

  it('implement on a row turns delegation.implement on; untick it and the flag follows', () => {
    const withImpl = tick(ON, 'qwen-own:implement', true);
    expect(withImpl.delegation).toMatchObject({
      implement: true,
      allow: [PILOT_ALLOW, { adapter: 'qwen', route: 'local:own', roles: ['implement'] }],
    });
    const back = tick(withImpl, 'qwen-own:implement', false);
    expect(back.delegation).toMatchObject({ implement: false, allow: [PILOT_ALLOW] });
  });

  it('the last role of a row unticked removes the grant; a hand-written cross-review survives a tick', () => {
    expect(tick(ON, 'claude-own:mechanical', false).delegation?.allow).toEqual([]);
    // Роль второго ревью экран не ставит, но записанную руками галочка соседней роли не стирает.
    const hand: LeadSettingsPatch = {
      ...ON,
      delegation: { ...ON.delegation!, allow: [{ adapter: 'qwen', roles: ['cross-review'] }] },
    };
    expect(tick(hand, 'qwen-login:mechanical', true).delegation?.allow).toEqual([
      { adapter: 'qwen', roles: ['mechanical', 'cross-review'] },
    ]);
    expect(tick(hand, 'qwen-login:implement', true).delegation).toMatchObject({
      implement: true,
      allow: [{ adapter: 'qwen', roles: ['implement', 'cross-review'] }],
    });
    const both = withGrant(ON, ON.delegation!, DELEGATE_ROWS[2]!, 'implement', true);
    const again = withGrant(both, both.delegation!, DELEGATE_ROWS[2]!, 'mechanical', true);
    expect(again.delegation?.allow.at(-1)).toEqual({
      adapter: 'qwen',
      roles: ['mechanical', 'implement'],
    });
  });

  it('a row whose CLI is missing from PATH: marked, a new tick closed, a set tick can still be cleared', () => {
    const onlyClaude = html(ON, { installed: ['claude'] });
    const tagOf = (grant: string) =>
      new RegExp(`<input[^>]*data-lead-grant="${grant}"[^>]*>`).exec(onlyClaude)?.[0] ?? '';
    expect(onlyClaude.match(/CLI не найден/g)).toHaveLength(2);
    expect(onlyClaude).toContain('CLI не найден');
    expect(tagOf('qwen-own:mechanical')).toContain('disabled=""');
    expect(tagOf('qwen-login:implement')).toContain('disabled=""');
    expect(tagOf('claude-own:implement')).not.toContain('disabled');
    // Уже стоящая галочка строки без CLI открыта — снять разрешение можно.
    const qwenSet = tick(ON, 'qwen-own:mechanical', true);
    const later = html(qwenSet, { installed: ['claude'] });
    const set = new RegExp('<input[^>]*data-lead-grant="qwen-own:mechanical"[^>]*>').exec(
      later,
    )?.[0];
    expect(set).toContain('checked=""');
    expect(set).not.toContain('disabled');
    expect(html(ON, { installed: ['claude', 'qwen'] })).not.toContain('data-lead-grant-missing');
  });

  it('each tick is named “row — role” for a screen reader', () => {
    const on = html(ON);
    expect(on).toContain('aria-label="Qwen Code · свой вход — механика"');
    expect(on).toContain('aria-label="Claude · своя модель — реализация"');
  });
});

/** Тег галочки `row:role` в разметке. */
const tagIn = (markup: string, grant: string): string =>
  new RegExp(`<input[^>]*data-lead-grant="${grant}"[^>]*>`).exec(markup)?.[0] ?? '';

/** Текст элемента разметки по его `id`. */
const textOfId = (markup: string, id: string): string =>
  new RegExp(`id="${id}"[^>]*>([^<]*)<`).exec(markup)?.[1] ?? '';

describe('delegation grant rows: round 3 of the stage 18 P2 review', () => {
  it('hand-written duplicate entries of one row: the screen shows their union; one untick merges them and keeps every other role', () => {
    const dup: LeadSettingsPatch = {
      ...ON,
      delegation: {
        ...ON.delegation!,
        implement: true,
        allow: [
          { adapter: 'qwen', roles: ['mechanical'] },
          { adapter: 'qwen', roles: ['cross-review'] },
          { adapter: 'qwen', roles: ['implement'] },
        ],
      },
    };
    const shown = html(dup);
    expect(checked(shown, 'qwen-login:mechanical')).toBe(true);
    expect(checked(shown, 'qwen-login:implement')).toBe(true);
    expect(tick(dup, 'qwen-login:mechanical', false).delegation).toMatchObject({
      implement: true,
      allow: [{ adapter: 'qwen', roles: ['implement', 'cross-review'] }],
    });
  });

  it('a row whose route the core does not have: marked «маршрута нет в ядре», a new tick closed, the set tick still clears', () => {
    const noOwn = html(ON, {
      installed: ['claude', 'qwen'],
      routes: ['cli-login:claude', 'cli-login:qwen'],
    });
    expect(noOwn.match(/маршрута нет в ядре/g)).toHaveLength(2);
    expect(tagIn(noOwn, 'qwen-own:mechanical')).toContain('disabled=""');
    expect(tagIn(noOwn, 'claude-own:implement')).toContain('disabled=""');
    // Пилотная галочка Claude на своей модели стоит — снять её можно.
    expect(tagIn(noOwn, 'claude-own:mechanical')).not.toContain('disabled');
    // Вход Qwen Code — маршрут `cli-login:qwen`: он есть, строка открыта.
    expect(tagIn(noOwn, 'qwen-login:mechanical')).not.toContain('disabled');
    const all = html(ON, { routes: ['cli-login:qwen', 'local:own'] });
    expect(all).not.toContain('маршрута нет в ядре');
  });

  it('detect or the route list failed: every row says presence is not checked, the ticks stay open', () => {
    const failed = html(ON, { installed: null, routes: null });
    expect(failed.match(/наличие CLI не проверено/g)).toHaveLength(3);
    expect(failed.match(/маршруты ядра не прочитаны/g)).toHaveLength(3);
    expect(tagIn(failed, 'qwen-own:mechanical')).not.toContain('disabled');
    // Пока ответы идут — пометок нет вовсе.
    expect(html(ON, {})).not.toMatch(
      /наличие CLI не проверено|не прочитаны|CLI не найден|маршрута нет/,
    );
  });

  it('a closed tick tells a screen reader why: aria-describedby names the row marks', () => {
    const markup = html(ON, { installed: ['claude'], routes: ['cli-login:qwen'] });
    const ids = /aria-describedby="([^"]*)"/.exec(tagIn(markup, 'qwen-own:mechanical'))?.[1] ?? '';
    expect(ids.split(' ').map((id) => textOfId(markup, id))).toEqual([
      'CLI не найден',
      'маршрута нет в ядре',
      'не проверено вживую',
    ]);
  });

  it('a model-pinned grant of a row and a grant of a CLI outside the rows are named and survive a tick', () => {
    const pinned: DelegationAllow = {
      adapter: 'claude',
      route: 'local:own',
      model: 'm1',
      roles: ['mechanical'],
    };
    const foreign: DelegationAllow = { adapter: 'codex', roles: ['mechanical'] };
    const hand: LeadSettingsPatch = {
      ...ON,
      delegation: { ...ON.delegation!, allow: [pinned, foreign] },
    };
    const markup = html(hand);
    expect(markup).toContain('руками с моделью: Claude · своя модель · модель m1 (механика)');
    expect(markup).toContain('Ещё записано руками и сохраняется: Codex · свой вход (механика)');
    expect(checked(markup, 'claude-own:mechanical')).toBe(false);
    expect(tick(hand, 'claude-own:mechanical', true).delegation?.allow).toEqual([
      pinned,
      foreign,
      { adapter: 'claude', route: 'local:own', roles: ['mechanical'] },
    ]);
  });

  it('no presence handed down: no marks, every tick open', () => {
    const bare = renderToStaticMarkup(
      <DelegationGrants
        delegation={delegationWith(VIEW, '', ON).delegation}
        patch={ON}
        disabled={false}
        t={i18n.t}
        onPatch={() => {}}
      />,
    );
    expect(bare).not.toMatch(/не проверено<|не прочитаны|CLI не найден|маршрута нет/);
    for (const row of DELEGATE_ROWS) {
      expect(tagIn(bare, `${row.id}:mechanical`)).not.toContain('disabled');
    }
  });

  it('switch on with no row ticked: the screen says nothing is delegated', () => {
    const none = tick(ON, 'claude-own:mechanical', false);
    expect(none.delegation?.allow).toEqual([]);
    expect(html(none)).toContain('Ни одна строка не отмечена — куски никому не отдаются.');
    expect(html(ON)).not.toContain('Ни одна строка не отмечена');
  });
});

describe('delegation grant rows: round 4 of the stage 18 P2 review', () => {
  const IDLE = 'Отдать некому';
  const withAllow = (allow: DelegationAllow[]): LeadSettingsPatch => ({
    ...ON,
    delegation: { ...ON.delegation!, implement: true, allow },
  });

  it('every ticked row is dead (no CLI or no core route): the screen says nobody can take a piece', () => {
    // Пилотная галочка Claude на своей модели стоит, а маршрута своей модели в ядре нет.
    const dead = html(ON, {
      installed: ['claude', 'qwen'],
      routes: ['cli-login:claude', 'cli-login:qwen'],
    });
    expect(dead).toContain(
      `${IDLE}: у строк и записей с «механикой» или «реализацией» нет CLI или маршрута в ядре`,
    );
    expect(dead).not.toContain('Ни одна строка не отмечена');
    // Тот же набор при живом маршруте — предупреждения нет; ответы ещё не пришли — тоже нет.
    expect(html(ON, { routes: ['local:own'] })).not.toContain(IDLE);
    expect(html(ON)).not.toContain(IDLE);
    // Маршрут есть, а CLI строки в PATH нет — строка тоже мертва.
    expect(html(ON, { installed: ['qwen'], routes: ['local:own'] })).toContain(IDLE);
    // Ничего не отмечено — одно предупреждение «ни одна строка», второго нет.
    const empty = html(withAllow([]));
    expect(empty).toContain('Ни одна строка не отмечена');
    expect(empty).not.toContain(IDLE);
  });

  it('only a second review is ticked: nobody takes a piece — warned; «реализация» on a live row is a delegate (per-piece judge)', () => {
    expect(html(withAllow([{ adapter: 'qwen', roles: ['cross-review'] }]))).toContain(IDLE);
    // Суд по кускам отдаёт реализацию (задача S, риск низкий, пол strong), когда она отмечена.
    expect(html(withAllow([{ adapter: 'qwen', roles: ['implement'] }]))).not.toContain(IDLE);
    expect(html(withAllow([{ adapter: 'codex', roles: ['implement'] }]))).not.toContain(IDLE);
    // Но «реализация» без флага `implement` ядро отбрасывает: брать некому.
    const flagOff: LeadSettingsPatch = {
      ...ON,
      delegation: {
        ...ON.delegation!,
        implement: false,
        allow: [{ adapter: 'qwen', roles: ['implement'] }],
      },
    };
    expect(html(flagOff)).toContain(IDLE);
    // Механика записана руками с моделью на живой строке или для CLI вне строк — кому отдать есть.
    expect(
      html(withAllow([{ adapter: 'qwen', route: 'local:own', model: 'm', roles: ['mechanical'] }])),
    ).not.toContain(IDLE);
    expect(html(withAllow([{ adapter: 'codex', roles: ['mechanical'] }]))).not.toContain(IDLE);
  });

  it('hand-written captions speak the UI language: CLI, route and roles translated, the user names kept', async () => {
    await i18n.loadLanguages('en');
    const hand = withAllow([
      { adapter: 'qwen', route: 'local:own', model: 'm', roles: ['mechanical', 'cross-review'] },
      { adapter: 'codex', route: 'api-key:work', roles: ['implement'] },
      { adapter: 'mycli', roles: ['mechanical'] },
    ]);
    const ru = html(hand);
    expect(ru).toContain(
      'руками с моделью: Qwen Code · своя модель · модель m (механика, второе ревью)',
    );
    expect(ru).toContain(
      'Ещё записано руками и сохраняется: Codex · api-key:work (реализация); mycli · свой вход (механика)',
    );
    const en = renderToStaticMarkup(
      <DelegationGrants
        delegation={delegationWith(VIEW, '', hand).delegation}
        patch={hand}
        disabled={false}
        t={i18n.getFixedT('en')}
        onPatch={() => {}}
      />,
    );
    expect(en).toContain(
      'hand-written with a model: Qwen Code · own model · model m (mechanical, second review)',
    );
    expect(en).toContain(
      'Also written by hand and kept: Codex · api-key:work (implement); mycli · own login (mechanical)',
    );
  });
});

describe('delegation grant rows: round 4b of the stage 18 P2 review', () => {
  const DEAD =
    'Отдать некому: у строк и записей с «механикой» или «реализацией» нет CLI или маршрута в ядре';
  const NO_MECH = 'Отдать некому: ни «механика», ни «реализация» не отмечены ни у одной строки';
  const withAllow = (allow: DelegationAllow[]): LeadSettingsPatch => ({
    ...ON,
    delegation: { ...ON.delegation!, implement: true, allow },
  });
  const QWEN_LIVE: DelegatePresence = { installed: ['qwen'], routes: ['cli-login:qwen'] };

  it('one text per cause: a live row with only a second review is never told it lacks a CLI or route', () => {
    const reviewOnly = html(withAllow([{ adapter: 'qwen', roles: ['cross-review'] }]), QWEN_LIVE);
    expect(reviewOnly).toContain(NO_MECH);
    expect(reviewOnly).not.toContain(DEAD);
    expect(reviewOnly).toContain('data-lead-grant-idle="no-mechanical"');
    // «Реализация» на живой строке — делегат суда по кускам: предупреждения нет.
    expect(html(withAllow([{ adapter: 'qwen', roles: ['implement'] }]), QWEN_LIVE)).not.toContain(
      'Отдать некому',
    );
    // «Реализация» на мёртвой строке — своя причина, как у механики.
    expect(
      html(withAllow([{ adapter: 'qwen', roles: ['implement'] }]), {
        installed: ['claude'],
        routes: ['cli-login:qwen'],
      }),
    ).toContain('data-lead-grant-idle="dead"');
    // Механика отмечена, но её строка мертва — вторая причина, и только она.
    const dead = html(withAllow([{ adapter: 'qwen', roles: ['mechanical'] }]), {
      installed: ['claude'],
      routes: ['cli-login:qwen'],
    });
    expect(dead).toContain(DEAD);
    expect(dead).not.toContain(NO_MECH);
    expect(dead).toContain('data-lead-grant-idle="dead"');
  });

  it('a hand-written grant for a CLI outside the rows is judged by the same live check as a row', () => {
    const codexLogin = withAllow([{ adapter: 'codex', roles: ['mechanical'] }]);
    // CLI нет в PATH — ядро запись отбросит: предупреждение.
    expect(html(codexLogin, { installed: ['claude', 'qwen'] })).toContain(DEAD);
    // CLI есть, маршрута его входа в ядре нет — тоже.
    expect(html(codexLogin, { installed: ['codex'], routes: ['local:own'] })).toContain(DEAD);
    // CLI и вход на месте, или ответы ещё не пришли — молчит.
    expect(html(codexLogin, { installed: ['codex'], routes: ['cli-login:codex'] })).not.toContain(
      'Отдать некому',
    );
    expect(html(codexLogin)).not.toContain('Отдать некому');
    // Свой маршрут записи судится по своему id, не по входу CLI.
    const codexOwn = withAllow([{ adapter: 'codex', route: 'local:own', roles: ['mechanical'] }]);
    expect(html(codexOwn, { installed: ['codex'], routes: ['local:own'] })).not.toContain(
      'Отдать некому',
    );
    expect(html(codexOwn, { installed: ['codex'], routes: ['cli-login:codex'] })).toContain(DEAD);
    // Платный маршрут (ключ API, шлюз) в набор делегата не входит (F-113): запись мёртвая, даже с маршрутом в ядре.
    const codexKey = withAllow([
      { adapter: 'codex', route: 'api-key:work', roles: ['mechanical'] },
    ]);
    expect(html(codexKey, { installed: ['codex'], routes: ['api-key:work'] })).toContain(DEAD);
  });
});

describe('delegation grant rows: round 4c of the stage 18 P2 review', () => {
  const OWN =
    'Отдать некому: «механика» и «реализация» записаны только для собственного входа провайдера по умолчанию';
  const withAllow = (allow: DelegationAllow[]): LeadSettingsPatch => ({
    ...ON,
    delegation: { ...ON.delegation!, implement: true, allow },
  });
  const LIVE: DelegatePresence = {
    installed: ['claude', 'qwen'],
    routes: ['cli-login:claude', 'cli-login:qwen', 'local:own'],
    defaultAdapter: { id: 'claude' },
  };

  it('mechanical written for the default provider’s own login only: the core skips it, the screen says so', () => {
    const own = html(withAllow([{ adapter: 'claude', roles: ['mechanical'] }]), LIVE);
    expect(own).toContain(OWN);
    expect(own).toContain('data-lead-grant-idle="own-login"');
    // Тот же вход, названный маршрутом или шаблоном «*», — тот же пропуск ядра.
    expect(
      html(
        withAllow([
          { adapter: 'claude', route: 'cli-login:claude', model: '*', roles: ['mechanical'] },
        ]),
        LIVE,
      ),
    ).toContain(OWN);
    // Ответы ещё не пришли — D ядро ещё не назвало, и вход Claude собственным входом D не объявлен
    // (F-377: D — первый CLI со входом в ядре, не всегда Claude).
    expect(html(withAllow([{ adapter: 'claude', roles: ['mechanical'] }]))).not.toContain(OWN);
  });

  it('the default provider through another route or with a model is a delegate; another live entry beside it is enough', () => {
    const live = (allow: DelegationAllow[]) => html(withAllow(allow), LIVE);
    expect(live([{ adapter: 'claude', route: 'local:own', roles: ['mechanical'] }])).not.toContain(
      'Отдать некому',
    );
    expect(live([{ adapter: 'claude', model: 'haiku', roles: ['mechanical'] }])).not.toContain(
      'Отдать некому',
    );
    // Чужой CLI, записанный на вход D, — тройка другого переходника: ядро его не пропускает (F-113),
    // экран называет запись и не считает её делегатом.
    const foreign = live([{ adapter: 'qwen', route: 'cli-login:claude', roles: ['mechanical'] }]);
    expect(foreign).toContain('data-lead-grant-idle="dead"');
    expect(foreign).toContain('data-lead-grant-dropped');
    expect(
      live([
        { adapter: 'claude', roles: ['mechanical'] },
        { adapter: 'qwen', roles: ['mechanical'] },
      ]),
    ).not.toContain('Отдать некому');
    // Рядом только мёртвая запись — причина её, а не входа D.
    const dead = html(
      withAllow([
        { adapter: 'claude', roles: ['mechanical'] },
        { adapter: 'codex', roles: ['mechanical'] },
      ]),
      LIVE,
    );
    expect(dead).toContain('data-lead-grant-idle="dead"');
  });

  it('while the settings are not open (disabled) every grant box is closed, ticked or not', () => {
    const tree = DelegationGrants({
      delegation: delegationWith(VIEW, '', ON).delegation,
      patch: ON,
      disabled: true,
      t: i18n.t,
      onPatch: () => {},
    });
    const boxes = elementsOf(tree).filter((e) => e.type === 'input');
    expect(boxes.length).toBe(DELEGATE_ROWS.length * 2);
    expect(boxes.every((e) => e.props.disabled === true)).toBe(true);
  });
});

describe('delegation grant rows: the default provider D is the one the core names (stage 18 F-377)', () => {
  const OWN = 'data-lead-grant-idle="own-login"';
  const withAllow = (allow: DelegationAllow[]): LeadSettingsPatch => ({
    ...ON,
    delegation: { ...ON.delegation!, implement: true, allow },
  });
  const ROUTES = ['cli-login:claude', 'cli-login:qwen', 'local:own'];
  const presence = (d: DelegatePresence['defaultAdapter']): DelegatePresence => ({
    installed: ['claude', 'qwen'],
    routes: ROUTES,
    defaultAdapter: d,
  });
  const QWEN_D = presence({ id: 'qwen' });

  it('D = Qwen Code (only CLI with a login): its own login is the skipped one, Claude’s login is a delegate', () => {
    const qwenOnly = html(withAllow([{ adapter: 'qwen', roles: ['mechanical'] }]), QWEN_D);
    expect(qwenOnly).toContain(OWN);
    expect(qwenOnly).toContain('data-lead-default-adapter="qwen"');
    // Строка входа Qwen Code помечена и новая галочка закрыта, а поставленная снимается.
    const row = /data-lead-grant-row="qwen-login"[^]*?<\/div>/.exec(qwenOnly)?.[0] ?? '';
    expect(row).toContain('data-lead-grant-default-login');
    const box = (grant: string) =>
      new RegExp(`<input[^>]*data-lead-grant="${grant}"[^>]*>`).exec(row)?.[0] ?? '';
    expect(box('qwen-login:implement')).toContain('disabled=""');
    expect(box('qwen-login:mechanical')).not.toContain('disabled=""');
    const claude = html(withAllow([{ adapter: 'claude', roles: ['mechanical'] }]), QWEN_D);
    expect(claude).not.toContain('Отдать некому');
  });

  it('the core did not name D: no own-login claim and the line says «неизвестно»; D = none: no own login at all', () => {
    const unknown = html(withAllow([{ adapter: 'claude', roles: ['mechanical'] }]), presence(null));
    expect(unknown).not.toContain(OWN);
    expect(unknown).not.toContain('data-lead-grant-default-login');
    expect(unknown).toContain('data-lead-default-adapter="unknown"');
    expect(unknown).toContain('неизвестно');
    const none = html(
      withAllow([{ adapter: 'qwen', roles: ['mechanical'] }]),
      presence({ id: null }),
    );
    expect(none).not.toContain(OWN);
    expect(none).toContain('data-lead-default-adapter="none"');
    // Ответ ещё не пришёл — строки D нет вовсе.
    expect(html(ON, presence(undefined))).not.toContain('data-lead-default-adapter');
  });
});

/**
 * F-100, F-113, F-122: экран и ядро согласны — что ядро отбросит, рядом названо, а не выглядит рабочим.
 */
describe('delegation grant rows: what the core drops is named on the screen (F-100, F-113, F-122)', () => {
  const presence: DelegatePresence = {
    installed: ['claude', 'qwen'],
    routes: ['cli-login:claude', 'cli-login:qwen', 'local:own', 'gateway:corp'],
    defaultAdapter: { id: 'claude' },
  };
  const written = (delegation: Partial<NonNullable<LeadSettingsPatch['delegation']>>) =>
    ({
      ...ON,
      delegation: { ...ON.delegation!, ...delegation },
    }) as LeadSettingsPatch;

  it('F-100 the second implement tick over a hand-written implement row turns the flag on: two ticks that really work', () => {
    const hand = written({
      implement: false,
      allow: [{ adapter: 'claude', route: 'local:own', roles: ['implement'] }],
    });
    // Экран до правки: две галочки не работают, а строка говорит «ни реализация не отмечена».
    expect(html(hand, presence)).toContain('data-lead-grant-idle="implement-off"');
    const next = tick(hand, 'qwen-own:implement', true);
    expect(next.delegation?.implement).toBe(true);
    const after = html(next, presence);
    expect(checked(after, 'claude-own:implement')).toBe(true);
    expect(checked(after, 'qwen-own:implement')).toBe(true);
    expect(after).not.toContain('data-lead-grant-idle');
    expect(after).not.toContain('data-lead-grant-implement-off');
  });

  it('F-122 implement ticked while the flag is off: one idle line with the real cause, not «ни реализация не отмечена»', () => {
    const hand = written({
      implement: false,
      allow: [{ adapter: 'claude', route: 'local:own', roles: ['implement'] }],
    });
    const out = html(hand, presence);
    expect(out).toContain('data-lead-grant-idle="implement-off"');
    expect(out).toContain('флаг implement в настройке выключен');
    expect(out).not.toContain('data-lead-grant-idle="no-mechanical"');
    // Механика у другой строки: общей причины нет, флаг назван отдельной строкой.
    const mixed = written({
      implement: false,
      allow: [
        { adapter: 'claude', route: 'local:own', roles: ['implement'] },
        { adapter: 'qwen', route: 'local:own', roles: ['mechanical'] },
      ],
    });
    const both = html(mixed, presence);
    expect(both).not.toContain('data-lead-grant-idle');
    expect(both).toContain('data-lead-grant-implement-off');
  });

  it('F-113 a hand-written entry on a paid route or another CLI login is named; the delegation is not called working', () => {
    const paid = written({
      allow: [{ adapter: 'claude', route: 'gateway:corp', roles: ['mechanical'] }],
    });
    const out = html(paid, presence);
    expect(out).toContain('data-lead-grant-dropped');
    expect(out).toContain('платный маршрут');
    expect(out).toContain('data-lead-grant-idle="dead"');
    const foreignLogin = written({
      allow: [{ adapter: 'claude', route: 'cli-login:qwen', roles: ['mechanical'] }],
    });
    expect(html(foreignLogin, presence)).toContain('вход другого CLI');
    // Годные записи — без строки.
    expect(html(ON, presence)).not.toContain('data-lead-grant-dropped');
    // Список маршрутов не пришёл: ничего не утверждается.
    expect(html(paid, { ...presence, routes: null })).not.toContain('data-lead-grant-dropped');
  });
});
