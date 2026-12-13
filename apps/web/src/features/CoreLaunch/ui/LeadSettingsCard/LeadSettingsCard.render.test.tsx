import { beforeAll, describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ConfigView } from '@agentdeck/contracts/core/config';
import type { EstimateReply } from '@agentdeck/contracts/core/estimate';
import type { ProviderDetectResponse } from '@agentdeck/contracts';
import { queryKeys } from '@shared/api/query-keys';
import { i18n } from '@shared/config/i18n';
import { isValidElement } from 'react';
import {
  delegationWith,
  effectiveWith,
  PILOT_ALLOW,
  withDelegation,
  withPlanFloor,
  withProfile,
  withReviewMode,
} from '../../model/leadSettings';
import { fusionWith } from '../../model/fusionPlanners';
import { EstimateCard } from '../EstimateCard/EstimateCard';
import { EstimateLead } from '../EstimateCard/EstimateLead';
import { LeadBlock } from '../LeadBlock/LeadBlock';
import { DelegationSwitch } from './DelegationSwitch';
import { LeadAdvanced } from './LeadAdvanced';
import { PlanFloorChoice } from './PlanFloorChoice';

/**
 * Блок «Ведение задачи» настоящей разметкой (этап 11, W3-16): обе карточки в блоке, профиль из
 * записанной области, подробности без усилия `max` и с пределом машины, ведение на оценке —
 * профиль, класс, ожидание и семь строк ролей.
 */

const VIEW: ConfigView = {
  doc: { lead: { projects: { 'repo-1a2b3c4d': { profile: 'economy' } } } },
  digest: 'd'.repeat(64),
  drift: null,
  issues: [],
};

function client(): QueryClient {
  const qc = new QueryClient();
  qc.setQueryData(queryKeys.core.config, VIEW);
  qc.setQueryData(queryKeys.core.mcpOffers, { kinds: [], clis: [], noReader: [] });
  return qc;
}

const wrap = (node: React.ReactNode) =>
  renderToStaticMarkup(<QueryClientProvider client={client()}>{node}</QueryClientProvider>);

const options = (html: string, marker: string): string[][] =>
  [...html.matchAll(new RegExp(`<select[^>]*${marker}[^>]*>(.*?)</select>`, 'g'))].map((m) =>
    [...(m[1] ?? '').matchAll(/value="([^"]*)"/g)].map((v) => v[1] ?? ''),
  );

beforeAll(async () => {
  await i18n.changeLanguage('ru');
});

describe('lead block render (W3-16)', () => {
  it('holds the lead settings card and the MCP picks card', () => {
    const html = wrap(<LeadBlock scope="" onScope={() => {}} seen={[]} />);
    expect(html).toContain('data-lead-block');
    expect(html).toContain('data-lead-settings');
    expect(html).toContain('data-launch-section="mcp-picks"');
    expect(html).toContain('Ведение задачи');
  });

  it('the project scope shows its written profile; the machine scope the default', () => {
    const project = wrap(<LeadBlock scope="repo-1a2b3c4d" onScope={() => {}} seen={[]} />);
    const checked = (html: string) =>
      [...html.matchAll(/<input type="radio"[^>]*>/g)]
        .filter((m) => m[0].includes('checked=""'))
        .map((m) => /data-lead-profile="([^"]+)"/.exec(m[0])?.[1]);
    expect(checked(project)).toEqual(['economy']);
    expect(project).toContain('Проект repo-1a2b3c4d');
    const machine = wrap(<LeadBlock scope="" onScope={() => {}} seen={[]} />);
    expect(checked(machine)).toEqual(['balanced']);
  });

  it('details: seven role rows, no max effort, parallelism and the machine cap named', () => {
    const patch = withProfile({}, 'max-quality');
    const html = wrap(
      <LeadAdvanced
        patch={patch}
        effective={effectiveWith(VIEW, '', patch)}
        delegation={delegationWith(VIEW, '', patch)}
        fusion={fusionWith(VIEW, '', patch)}
        cap={6}
        scope=""
        disabled={false}
        onPatch={() => {}}
      />,
    );
    expect(html.match(/data-lead-role="/g)).toHaveLength(7);
    const efforts = options(html, 'data-lead-role-effort');
    expect(efforts).toHaveLength(7);
    for (const list of efforts) {
      expect(list).not.toContain('max');
      expect(list).toContain('xhigh');
    }
    expect(html).toMatch(/data-lead-parallelism=""[\s\S]*?value="6"/);
    expect(html).toContain('Предел машины: 6');
  });

  it('the review mode radio: three modes, the effective one checked (profile → mixed, the level patch wins)', () => {
    const checkedMode = (patch: Parameters<typeof effectiveWith>[2]) =>
      [
        ...wrap(
          <LeadAdvanced
            patch={patch}
            effective={effectiveWith(VIEW, '', patch)}
            delegation={delegationWith(VIEW, '', patch)}
            fusion={fusionWith(VIEW, '', patch)}
            cap={6}
            scope=""
            disabled={false}
            onPatch={() => {}}
          />,
        ).matchAll(/<input type="radio"[^>]*data-lead-review-mode-option="([^"]+)"[^>]*>/g),
      ]
        .filter((m) => m[0].includes('checked=""'))
        .map((m) => m[1]);
    expect(checkedMode({})).toEqual(['mixed']);
    expect(checkedMode(withReviewMode({}, 'fast'))).toEqual(['fast']);
    const html = wrap(
      <LeadAdvanced
        patch={{}}
        effective={effectiveWith(VIEW, '', {})}
        delegation={delegationWith(VIEW, '', {})}
        fusion={fusionWith(VIEW, '', {})}
        cap={6}
        scope=""
        disabled={false}
        onPatch={() => {}}
      />,
    );
    expect(html.match(/data-lead-review-mode-option="/g)).toHaveLength(3);
    expect(html).toContain('Режим моделей ревью');
  });
});

/** Все элементы дерева JSX без отрисовки компонентов: дети берутся из `props.children`. */
function elementsOf(node: React.ReactNode): React.ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(elementsOf);
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  return [node, ...elementsOf(node.props.children as React.ReactNode)];
}

describe('plan floor radio (P213)', () => {
  const advanced = (patch: Parameters<typeof effectiveWith>[2]) =>
    wrap(
      <LeadAdvanced
        patch={patch}
        effective={effectiveWith(VIEW, '', patch)}
        delegation={delegationWith(VIEW, '', patch)}
        fusion={fusionWith(VIEW, '', patch)}
        cap={6}
        scope=""
        disabled={false}
        onPatch={() => {}}
      />,
    );
  const checkedFloor = (html: string) =>
    [...html.matchAll(/<input type="radio"[^>]*data-lead-plan-floor-option="([^"]+)"[^>]*>/g)]
      .filter((m) => m[0].includes('checked=""'))
      .map((m) => m[1]);

  it('two choices, the effective one checked: the profile gives standard, the level patch wins', () => {
    const html = advanced({});
    expect(html.match(/data-lead-plan-floor-option="/g)).toHaveLength(2);
    expect(html).toContain('Модель для шага плана');
    expect(html).toContain('Fable у Claude — дороже');
    expect(checkedFloor(html)).toEqual(['standard']);
    expect(checkedFloor(advanced(withPlanFloor({}, 'strongest')))).toEqual(['strongest']);
  });

  it('picking a choice writes patch.planFloor and keeps the rest of the level', () => {
    const seen: unknown[] = [];
    const tree = PlanFloorChoice({
      name: 'g',
      value: 'standard',
      patch: { profile: 'economy' },
      disabled: false,
      t: i18n.t,
      onPatch: (next) => seen.push(next),
    });
    const strongest = elementsOf(tree).find(
      (e) => e.type === 'input' && e.props['data-lead-plan-floor-option'] === 'strongest',
    );
    (strongest?.props.onChange as () => void)();
    expect(seen).toEqual([{ profile: 'economy', planFloor: 'strongest' }]);
  });
});

describe('estimate card: the pinned plan floor (P213)', () => {
  const reply = (planFloor?: EstimateReply['planFloor']): EstimateReply =>
    ({
      taskId: '01a19701-3a30-7000-8d2f-ebe5ef2ea4b5',
      state: 'estimating',
      replayed: false,
      estimate: { minutes: null, tokens: null, spread: null, basis: 'no-history' },
      problems: [],
      ...(planFloor ? { planFloor } : {}),
    }) as unknown as EstimateReply;

  it('names the floor model and effort and where the choice came from; no pin — no fact', () => {
    const one = wrap(
      <EstimateCard
        reply={reply({
          choice: 'standard',
          source: 'profile',
          floors: [{ adapter: 'claude', model: 'opus', effort: 'xhigh' }],
        })}
      />,
    );
    expect(one).toContain('data-estimate-plan-floor="standard"');
    expect(one).toContain('data-estimate-plan-floor-source="profile"');
    expect(one).toContain('Модель плана');
    expect(one).toContain('Opus · xhigh');
    expect(one).toContain('«Стандартный» по профилю');
    const several = wrap(
      <EstimateCard
        reply={reply({
          choice: 'strongest',
          source: 'project',
          floors: [
            { adapter: 'claude', model: 'fable', effort: 'xhigh' },
            { adapter: 'codex', model: null, effort: null },
          ],
        })}
      />,
    );
    expect(several).toContain('claude: Fable · xhigh · codex: модель CLI по умолчанию');
    expect(several).toContain('«Сильнейший» из настройки проекта');
    expect(wrap(<EstimateCard reply={reply()} />)).not.toContain('data-estimate-plan-floor');
  });
});

describe('estimate card: the pinned review mode (D3)', () => {
  const reply = (reviewMode?: EstimateReply['reviewMode']): EstimateReply =>
    ({
      taskId: '01a19701-3a30-7000-8d2f-ebe5ef2ea4b5',
      state: 'estimating',
      replayed: false,
      estimate: { minutes: null, tokens: null, spread: null, basis: 'no-history' },
      problems: [],
      ...(reviewMode ? { reviewMode } : {}),
    }) as unknown as EstimateReply;

  it('names the pinned mode and where it came from; no pin — no fact', () => {
    const words = wrap(
      <EstimateCard reply={reply({ mode: 'strict', source: 'words', word: 'строгое' })} />,
    );
    expect(words).toContain('data-estimate-review-mode="strict"');
    expect(words).toContain('data-estimate-review-source="words"');
    expect(words).toContain('Режим ревью');
    expect(words).toContain('Строгий');
    expect(words).toContain('по слову «строгое»');
    const profile = wrap(<EstimateCard reply={reply({ mode: 'mixed', source: 'profile' })} />);
    expect(profile).toContain('Смешанный');
    expect(profile).toContain('по профилю');
    expect(wrap(<EstimateCard reply={reply()} />)).not.toContain('data-estimate-review-mode');
  });
});

describe('estimate lead render (W3-16)', () => {
  const lead: NonNullable<EstimateReply['lead']> = {
    profile: 'economy',
    class: null,
    parallelism: 2,
    warnings: [],
    sessionWaitMs: null,
  };

  it('names profile, class pending, wait not estimated and seven role rungs', () => {
    const html = wrap(<EstimateLead lead={lead} repoKey="repo-1a2b3c4d" onScope={() => {}} />);
    expect(html).toContain('data-lead-profile="economy"');
    expect(html).toContain('data-lead-parallelism="2"');
    expect(html).toContain('Экономно');
    expect(html).toContain('решится после разведки');
    expect(html).toContain('не оценено');
    expect(html.match(/data-estimate-lead-role="/g)).toHaveLength(7);
    expect(html).toMatch(/data-lead-scope-this/);
  });

  it.each([
    [0, 'сразу — место свободно'],
    [40_000, '≈ 40 с'],
    [240_000, '≈ 4 мин'],
  ])('a core wait of %i ms reads «%s»', (sessionWaitMs, text) => {
    const html = wrap(<EstimateLead lead={{ ...lead, sessionWaitMs }} repoKey={null} />);
    expect(html).toContain(text);
    expect(html).not.toContain('не оценено');
  });

  it('the scope button waits for the project key', () => {
    const html = wrap(<EstimateLead lead={lead} repoKey={null} onScope={() => {}} />);
    expect(html).toMatch(
      /disabled=""[^>]*data-lead-scope-this|data-lead-scope-this[^>]*disabled=""/,
    );
    expect(html).toContain('Ключ проекта придёт из ленты задачи.');
  });
});

describe('delegation switch (stage 18 pilot)', () => {
  const advanced = (patch: Parameters<typeof effectiveWith>[2]) =>
    wrap(
      <LeadAdvanced
        patch={patch}
        effective={effectiveWith(VIEW, '', patch)}
        delegation={delegationWith(VIEW, '', patch)}
        fusion={fusionWith(VIEW, '', patch)}
        cap={6}
        scope=""
        disabled={false}
        onPatch={() => {}}
      />,
    );
  const switchTag = (html: string) =>
    /<input[^>]*data-lead-delegation-switch[^>]*>/.exec(html)?.[0] ?? '';

  it('off by default, named «Несколько провайдеров (пилот)»; a written level turns it on', () => {
    const off = advanced({});
    expect(off).toContain('Несколько провайдеров (пилот)');
    expect(off).toContain('Ни одна строка делегата ещё не прогонялась вживую.');
    expect(switchTag(off)).not.toContain('checked=""');
    const on = advanced(withDelegation({}, delegationWith(VIEW, '', {}).delegation, true));
    expect(switchTag(on)).toContain('checked=""');
    expect(on).not.toContain('data-lead-delegation-forced');
  });

  it('turning it on writes the whole section with the pilot grant; off keeps the grants', () => {
    const seen: unknown[] = [];
    const tree = DelegationSwitch({
      effective: delegationWith(VIEW, '', {}),
      patch: { profile: 'economy' },
      disabled: false,
      t: i18n.t,
      onPatch: (next) => seen.push(next),
    });
    const input = elementsOf(tree).find(
      (e) => e.type === 'input' && e.props['data-lead-delegation-switch'] !== undefined,
    );
    (input?.props.onChange as (e: { target: { checked: boolean } }) => void)({
      target: { checked: true },
    });
    expect(seen).toEqual([
      {
        profile: 'economy',
        delegation: {
          enabled: true,
          implement: false,
          allow: [PILOT_ALLOW],
          capabilities: [],
          keepDraft: false,
        },
      },
    ]);
    const on = withDelegation({}, delegationWith(VIEW, '', {}).delegation, true);
    const off = withDelegation(on, on.delegation!, false);
    expect(off.delegation).toMatchObject({ enabled: false, allow: [PILOT_ALLOW] });
  });

  it('«Максимум качества» holds it off: the switch is disabled and the reason named', () => {
    const on = withDelegation({}, delegationWith(VIEW, '', {}).delegation, true);
    const html = advanced(withProfile(on, 'max-quality'));
    expect(switchTag(html)).toContain('disabled=""');
    expect(switchTag(html)).not.toContain('checked=""');
    expect(html).toContain('Профиль «Максимум качества» держит делегирование выключенным.');
  });
});

describe('delegation rows: CLI detect and core routes reach the rows (stage 18 P2, round 3)', () => {
  const on = withDelegation({}, delegationWith(VIEW, '', {}).delegation, true);
  /** Подробности с кэшем ответов: детект провайдеров и маршруты ядра, или их сбой (`'error'`). */
  const rendered = (
    detect: ProviderDetectResponse | 'error',
    routes: string[] | 'error' | 'loading',
    /** `defaultAdapter` ответа маршрутов; не задан — ответ без поля, как у ядра старше F-377. */
    defaultAdapter?: string | null,
  ) => {
    const qc = client();
    const seed = (key: readonly unknown[], data: unknown) => {
      if (data !== 'error') return qc.setQueryData(key, data);
      // Сбой без повтора при монтировании: иначе запрос снова «идёт», а не «не удался».
      qc.setQueryDefaults(key, { retryOnMount: false });
      qc.getQueryCache()
        .build(qc, { queryKey: key })
        .setState({ status: 'error', error: new Error('down'), fetchStatus: 'idle' });
    };
    seed(queryKeys.providerDetect, detect);
    // `'loading'`: маршруты не засеяны — запрос ещё идёт, ответа нет.
    if (routes !== 'loading') {
      seed(
        queryKeys.core.routes,
        routes === 'error'
          ? 'error'
          : {
              routes: routes.map((id) => ({ id })),
              ...(defaultAdapter === undefined ? {} : { defaultAdapter }),
            },
      );
    }
    return renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <LeadAdvanced
          patch={on}
          effective={effectiveWith(VIEW, '', on)}
          delegation={delegationWith(VIEW, '', on)}
          fusion={fusionWith(VIEW, '', on)}
          cap={6}
          scope=""
          disabled={false}
          onPatch={() => {}}
        />
      </QueryClientProvider>,
    );
  };
  const detected = (installed: Record<string, boolean>) =>
    ({
      providers: Object.entries(installed).map(([id, cliInstalled]) => ({ id, cliInstalled })),
    }) as unknown as ProviderDetectResponse;
  const ALL_ROUTES = ['cli-login:claude', 'cli-login:qwen', 'local:own'];

  it('a detected but not installed CLI marks its rows «CLI не найден»; an installed one does not', () => {
    const html = rendered(detected({ claude: true, qwen: false }), ALL_ROUTES);
    const missing = [...html.matchAll(/data-lead-grant-row="([^"]+)"[^]*?<\/div>/g)]
      .filter((m) => m[0].includes('data-lead-grant-missing'))
      .map((m) => m[1]);
    expect(missing).toEqual(['qwen-own', 'qwen-login']);
    expect(html).not.toContain('маршрута нет в ядре');
  });

  it('the core has no own-model route: the own-model rows are marked «маршрута нет в ядре»', () => {
    const html = rendered(detected({ claude: true, qwen: true }), [
      'cli-login:claude',
      'cli-login:qwen',
    ]);
    expect(html.match(/data-lead-grant-no-route/g)).toHaveLength(2);
    expect(html).not.toContain('data-lead-grant-missing');
  });

  it('detect and routes both failed: every row says so instead of staying silent', () => {
    const html = rendered('error', 'error');
    expect(html.match(/наличие CLI не проверено/g)).toHaveLength(3);
    expect(html.match(/маршруты ядра не прочитаны/g)).toHaveLength(3);
  });

  it('the default provider D is the one the core names, not a guessed Claude; a core without the field reads «неизвестно» (F-377)', () => {
    const all = detected({ claude: true, qwen: true });
    const qwenD = rendered(all, ALL_ROUTES, 'qwen');
    expect(qwenD).toContain('data-lead-default-adapter="qwen"');
    expect(qwenD).toContain('Провайдер по умолчанию ядра — Qwen Code');
    // Вход Qwen Code — собственный вход D: строка помечена, новая галочка закрыта.
    const login = /data-lead-grant-row="qwen-login"[^]*?<\/div>/.exec(qwenD)?.[0] ?? '';
    expect(login).toContain('data-lead-grant-default-login');
    expect(/<input[^>]*data-lead-grant="qwen-login:mechanical"[^>]*>/.exec(login)?.[0]).toContain(
      'disabled=""',
    );
    const claudeD = rendered(all, ALL_ROUTES, 'claude');
    expect(claudeD).toContain('data-lead-default-adapter="claude"');
    expect(claudeD).not.toContain('data-lead-grant-default-login');
    const old = rendered(all, ALL_ROUTES);
    expect(old).toContain('data-lead-default-adapter="unknown"');
    expect(old).toContain('Провайдер по умолчанию ядра: неизвестно');
    expect(rendered(all, ALL_ROUTES, null)).toContain('data-lead-default-adapter="none"');
    expect(rendered(all, 'error')).toContain('data-lead-default-adapter="unknown"');
  });

  it('routes still loading (F-378): no D line, no «маршрута нет в ядре», no «не прочитаны» claim through the whole card', () => {
    const html = rendered(detected({ claude: true, qwen: true }), 'loading');
    expect(html).not.toContain('data-lead-default-adapter');
    expect(html).not.toContain('data-lead-grant-no-route');
    expect(html).not.toContain('маршруты ядра не прочитаны');
    expect(html).not.toContain('data-lead-grant-dropped');
    // Строки при этом на месте: ждём ответ, а не прячем делегирование.
    expect(html.match(/data-lead-grant-row="/g)).toHaveLength(3);
  });
});

describe('lead settings card: the config still loading (stage 18 P2, round 3)', () => {
  it('no config yet: the closed fields say why; with the config the note is gone', () => {
    const empty = new QueryClient();
    empty.setQueryData(queryKeys.core.mcpOffers, { kinds: [], clis: [], noReader: [] });
    const loading = renderToStaticMarkup(
      <QueryClientProvider client={empty}>
        <LeadBlock scope="" onScope={() => {}} seen={[]} />
      </QueryClientProvider>,
    );
    expect(loading).toContain('Настройка ядра читается — поля откроются, когда она придёт.');
    expect(loading).toMatch(/<input type="radio"[^>]*disabled=""[^>]*data-lead-profile/);
    expect(wrap(<LeadBlock scope="" onScope={() => {}} seen={[]} />)).not.toContain(
      'data-lead-config-loading',
    );
  });
});

describe('estimate lead: the delegation line (stage 18 pilot)', () => {
  const lead: NonNullable<EstimateReply['lead']> = {
    profile: 'balanced',
    class: null,
    parallelism: 2,
    warnings: [],
    sessionWaitMs: null,
  };
  const render = (delegation: NonNullable<EstimateReply['lead']>['delegation']) =>
    wrap(<EstimateLead lead={{ ...lead, ...(delegation ? { delegation } : {}) }} repoKey={null} />);

  it('on: the own-model routes and the checks of every piece; pieces and saving after the plan', () => {
    const html = render({ enabled: true, forcedOff: null, routes: ['claude/local:own/*'] });
    expect(html).toContain('Делегирование');
    expect(html).toContain('механика → claude/local:own/*');
    expect(html).toContain('ревью на провайдере по умолчанию');
    // Куски и экономия — в блоке оценки после плана (`pieces.afterPlan`) и в ленте задачи, не «после деления».
    expect(html).toContain('видно после плана');
    expect(html).not.toContain('видно после деления');
  });

  it('on with no own model in the task set says everything runs on the default provider', () => {
    expect(render({ enabled: true, forcedOff: null, routes: [] })).toContain(
      'своей модели в наборе задачи нет',
    );
  });

  it('forced off names the profile; plain off or absent shows no line', () => {
    const forced = render({ enabled: false, forcedOff: 'profile max-quality …', routes: [] });
    expect(forced).toContain('выключено — Профиль «Максимум качества»');
    expect(render({ enabled: false, forcedOff: null, routes: [] })).not.toContain(
      'data-estimate-lead-delegation',
    );
    expect(render(undefined)).not.toContain('data-estimate-lead-delegation');
  });
});
