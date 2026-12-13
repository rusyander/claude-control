import { describe, expect, it } from 'vitest';
import type { CapabilityFacts } from '@agentdeck/contracts/core/capability';
import type { Route } from '@agentdeck/contracts/core/routes';
import { capabilityOn } from '../economy/tier-delegate.ts';
import { claudeRunFacts } from '@agentdeck/providers/claude';
import { codexRunFacts } from '@agentdeck/providers/codex';
import { geminiRunFacts } from '@agentdeck/providers/gemini';
import { capabilityFactsOf } from '@agentdeck/providers/ladder';
import { routeAdapterOf, routeModelClassOf } from './route-capability.ts';

/**
 * Класс способности модели на экране маршрутов (этап 18, §5, P201, P230): тот же разрешитель
 * `capabilityOf`, что у суда `delegate`, а не вторая таблица. Источник — поставщик, вы, проект,
 * обучение; факты поставщика читаются только на маршрутах самого поставщика (`cli-login`).
 */

const cliRoute = (adapter: string): Pick<Route, 'id' | 'kind' | 'caps'> =>
  ({
    id: `${adapter}-login`,
    kind: 'cli-login',
    caps: { binding: { via: 'cli-login', adapter } },
  }) as unknown as Pick<Route, 'id' | 'kind' | 'caps'>;

const OWN = {
  id: 'local:own',
  kind: 'local',
  caps: { binding: { via: 'endpoint' } },
} as unknown as Pick<Route, 'id' | 'kind' | 'caps'>;

const FACTS: Record<string, CapabilityFacts> = {
  claude: {
    rungs: [
      { model: 'opus', ids: ['claude-opus'], capability: 'frontier' },
      { model: 'sonnet', ids: ['claude-sonnet'], capability: 'strong' },
    ],
  },
};

const base = {
  facts: FACTS,
  routeCapabilities: {},
  machine: [],
  projects: {},
  demotions: [],
};

const KEY = {
  id: 'anthropic-key',
  kind: 'api-key',
  caps: { binding: { via: 'endpoint' } },
} as unknown as Pick<Route, 'id' | 'kind' | 'caps'>;

describe('route model class view (stage 18 §5)', () => {
  it('F-18: an API-key route finds the adapter by its model names too: Codex and Gemini have no rungs', () => {
    const facts: Record<string, CapabilityFacts> = {
      claude: capabilityFactsOf(claudeRunFacts)!,
      codex: capabilityFactsOf(codexRunFacts)!,
      gemini: capabilityFactsOf(geminiRunFacts)!,
    };
    expect(facts.codex!.rungs).toHaveLength(0);
    expect(routeAdapterOf(KEY, 'gpt-6-luna', facts)).toBe('codex');
    expect(routeAdapterOf(KEY, 'gemini-2.5-pro', facts)).toBe('gemini');
    const screen = routeModelClassOf({ ...base, facts, route: KEY, model: 'gpt-6-luna' });
    expect(screen).toMatchObject({ class: 'light', source: 'provider' });
    const judge = capabilityOn(
      { capabilities: facts },
      { adapter: 'codex', route: { kind: 'api-key', id: KEY.id }, modelPattern: 'gpt-*' },
      'gpt-6-luna',
    );
    expect(screen.class).toBe(judge);
  });

  it('an API-key route reads the vendor facts like the delegate judge (F-28): same class, same source', () => {
    const screen = routeModelClassOf({ ...base, route: KEY, model: 'claude-sonnet-4-5' });
    const judge = capabilityOn(
      { capabilities: FACTS },
      {
        adapter: 'claude',
        route: { kind: 'api-key', id: 'anthropic-key' },
        modelPattern: 'claude-*',
      },
      'claude-sonnet-4-5',
    );
    expect(judge).toBe('strong');
    expect(screen).toMatchObject({ class: judge, source: 'provider' });
    // Модель, которой нет ни у одного поставщика, на ключе API класса не получает.
    expect(routeModelClassOf({ ...base, route: KEY, model: 'qwen3-27b' })).toMatchObject({
      class: 'unknown',
      source: 'none',
    });
  });

  it('the CLI default model (null) is judged by the provider default; a route of another kind reads no vendor facts', () => {
    const withDefault: Record<string, CapabilityFacts> = {
      claude: { ...FACTS.claude!, defaultCapability: 'frontier' },
    };
    const cli = routeModelClassOf({
      ...base,
      facts: withDefault,
      route: cliRoute('claude'),
      model: null,
      demotions: [
        {
          route: 'claude-login',
          model: null,
          project: 'r1',
          role: 'plan',
          why: 'w',
          basis: 'route',
        },
      ],
    });
    expect(cli).toMatchObject({
      class: 'frontier',
      source: 'learned',
      demoted: [{ why: 'w', basis: 'route' }],
    });
    // Маршрут не поставщика (`local`) с той же моделью: факты поставщика не читаются.
    expect(
      routeModelClassOf({ ...base, facts: withDefault, route: OWN, model: 'claude-opus-4-1' }),
    ).toMatchObject({ class: 'unknown', source: 'none' });
  });

  it('a machine row naming a CLI is invisible on a multi-CLI route: the card names it instead of "not set" (F-115)', () => {
    const got = routeModelClassOf({
      ...base,
      route: OWN,
      model: 'x',
      machine: [{ adapter: 'qwen', model: 'x', capability: 'light' }],
    });
    expect(got).toMatchObject({ class: 'unknown', source: 'none' });
    expect(got.why.at(-1)).toBe(
      'machine row x sets light only for qwen on this route: the class above is for any other CLI',
    );
    // Строка без CLI действует и называется как раньше; чужая модель не названа.
    expect(
      routeModelClassOf({
        ...base,
        route: OWN,
        model: 'x',
        machine: [{ model: 'x', capability: 'light' }],
      }),
    ).toMatchObject({ class: 'light', source: 'you' });
    expect(
      routeModelClassOf({
        ...base,
        route: OWN,
        model: 'y',
        machine: [{ adapter: 'qwen', model: 'x', capability: 'light' }],
      }).why,
    ).toEqual(['/local:own/y: no class declared, unknown']);
  });

  it('a vendor rung on the vendor login: class and source are the provider fact', () => {
    const got = routeModelClassOf({ ...base, route: cliRoute('claude'), model: 'claude-opus-4-1' });
    expect(got).toMatchObject({ class: 'frontier', source: 'provider' });
    expect(got.why[0]).toContain('from the provider facts');
  });

  it('the own model with no declared class stays unknown, source none', () => {
    expect(routeModelClassOf({ ...base, route: OWN, model: 'qwen3-27b' })).toMatchObject({
      class: 'unknown',
      source: 'none',
    });
  });

  it('a class the human named in the route config is "you"', () => {
    const got = routeModelClassOf({
      ...base,
      route: OWN,
      model: 'qwen3-27b',
      routeCapabilities: { 'local:own': { 'qwen3-27b': 'light' } },
    });
    expect(got).toMatchObject({ class: 'light', source: 'you' });
  });

  it('a machine row raises above the provider fact and is "you"', () => {
    const got = routeModelClassOf({
      ...base,
      route: cliRoute('claude'),
      model: 'claude-sonnet-4-5',
      machine: [{ model: 'claude-sonnet*', capability: 'frontier' }],
    });
    expect(got).toMatchObject({ class: 'frontier', source: 'you' });
  });

  it('a project row naming another class is listed, the base class is untouched', () => {
    const got = routeModelClassOf({
      ...base,
      route: cliRoute('claude'),
      model: 'claude-opus-4-1',
      projects: { r1: [{ model: 'claude-opus*', capability: 'standard' }] },
    });
    expect(got).toMatchObject({ class: 'frontier', source: 'provider' });
    expect(got.projects).toEqual([{ repoKey: 'r1', class: 'standard' }]);
  });

  it('a project row equal to the base class is not listed', () => {
    const got = routeModelClassOf({
      ...base,
      route: cliRoute('claude'),
      model: 'claude-opus-4-1',
      projects: { r1: [{ model: 'claude-opus*', capability: 'frontier' }] },
    });
    expect(got.projects).toBeUndefined();
  });

  it('a demotion by learning for the route and model flips the source to learned, names why and the (project, role) it was earned in (F-174)', () => {
    const got = routeModelClassOf({
      ...base,
      route: OWN,
      model: 'qwen3-27b',
      routeCapabilities: { 'local:own': { 'qwen3-27b': 'light' } },
      demotions: [
        {
          route: 'local:own',
          model: 'qwen3-27b',
          project: 'r1',
          role: 'mechanical',
          why: 'w1',
          basis: 'capability',
        },
        {
          route: 'local:own',
          model: 'other',
          project: 'r1',
          role: 'mechanical',
          why: 'w2',
          basis: 'route',
        },
      ],
    });
    expect(got).toMatchObject({ class: 'light', source: 'learned' });
    // Охват едет с разжалованием: суд снял делегата для пары (r1, механика), не везде.
    expect(got.demoted).toEqual([
      { why: 'w1', basis: 'capability', project: 'r1', role: 'mechanical' },
    ]);
  });
});
