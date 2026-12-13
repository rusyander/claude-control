import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CapabilityClass, CapabilityFacts } from '@agentdeck/contracts/core/capability';
import type { CapabilityClass as ProviderCapabilityClass } from '@agentdeck/providers/types';
import { describe, expect, it } from 'vitest';
import type { CliAdapter } from '../../adapters/adapter.types.ts';
import { createAiderAdapter } from '../../adapters/aider/index.ts';
import { createClaudeAdapter } from '../../adapters/claude/claude.ts';
import { createCodexAdapter } from '../../adapters/codex/codex.ts';
import { createGeminiAdapter } from '../../adapters/gemini/gemini.ts';
import { createQwenAdapter } from '../../adapters/qwen/qwen.ts';
import { capabilitiesOf } from '../../bootstrap/economy-wiring/capabilities.ts';
import { canReview, capabilityOf, effectiveFloor, meetsFloor } from './index.ts';

// Списки классов фактов и контрактов обязаны совпасть: пакет фактов контрактов не читает, и
// расхождение (новый класс в одном месте) ловит эта проверка типов, а не прогон.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const SAME_CLASSES: Same<CapabilityClass, ProviderCapabilityClass> = true;
void SAME_CLASSES;

/**
 * Разрешитель класса способности (этап 18, §3.2): порядок источников, отказ подъёма уровня 4,
 * выученное только понижает, и единственный читатель таблиц классов.
 */

const CLAUDE: CapabilityFacts = createClaudeAdapter().capability!;
const QWEN: CapabilityFacts = createQwenAdapter().capability!;

const at = (model: string | null, more: Partial<Parameters<typeof capabilityOf>[0]> = {}) =>
  capabilityOf({ adapter: 'claude', routeId: 'claude-login', model, provider: CLAUDE, ...more });

describe('stage 18: capability class resolution (economy/capability)', () => {
  it('provider facts: rung name and full-id prefix both resolve, the longest name wins', () => {
    expect(at('haiku').capability).toBe('standard');
    expect(at('claude-sonnet-4-5').capability).toBe('strong');
    expect(at('opus')).toMatchObject({ capability: 'frontier', source: 'provider' });
  });

  it('overlapping rung names: the longest prefix wins whatever the order of the rungs (F-299)', () => {
    const rung = (model: string, capability: 'light' | 'frontier') => ({
      model,
      ids: [],
      capability,
    });
    const facts = (rungs: ReturnType<typeof rung>[]): CapabilityFacts =>
      ({ rungs }) as CapabilityFacts;
    const names = [rung('m', 'light'), rung('m-big', 'frontier')];
    for (const rungs of [names, [...names].reverse()])
      expect(
        capabilityOf({ adapter: 'x', routeId: 'r', model: 'm-big-2', provider: facts(rungs) })
          .capability,
      ).toBe('frontier');
  });

  it('a route declaration is read by own keys: a model named like an Object.prototype member is not declared (F-300)', () => {
    const r = capabilityOf({
      adapter: 'claude',
      routeId: 'local:own',
      model: 'constructor',
      route: { 'qwen-coder': 'frontier' },
    });
    expect(r).toMatchObject({ capability: 'unknown', source: 'none' });
  });

  it('a model off the ladder or the CLI default takes the provider default class', () => {
    expect(at('some-new-model').capability).toBe('strong');
    expect(at(null).capability).toBe('strong');
    expect(
      capabilityOf({ adapter: 'qwen', routeId: 'qwen-login', model: null, provider: QWEN })
        .capability,
    ).toBe('standard');
  });

  it('F-111: Codex and Gemini name their families: a junior family is below strong, a made-up name is unknown, the default model keeps its class', () => {
    const codex = createCodexAdapter().capability!;
    const gemini = createGeminiAdapter().capability!;
    const of = (adapter: string, provider: CapabilityFacts, model: string | null) =>
      capabilityOf({ adapter, routeId: `${adapter}-login`, model, provider });
    expect(of('codex', codex, null)).toMatchObject({ capability: 'strong', source: 'provider' });
    expect(of('codex', codex, 'gpt-6.1-sol').capability).toBe('strong');
    expect(of('codex', codex, 'gpt-6.1-terra').capability).toBe('standard');
    expect(of('codex', codex, 'gpt-6-luna').capability).toBe('light');
    expect(of('codex', codex, 'no-such-model').capability).toBe('unknown');
    expect(of('gemini', gemini, null).capability).toBe('strong');
    expect(of('gemini', gemini, 'gemini-3-pro').capability).toBe('strong');
    expect(of('gemini', gemini, 'gemini-3-flash').capability).toBe('standard');
    expect(of('gemini', gemini, 'gemini-3-flash-lite').capability).toBe('light');
    expect(of('gemini', gemini, 'typo-model').capability).toBe('unknown');
    // Шаблоны называют звено имени, а не подстроку: имя с «sol»/«pro» внутри слова — выдуманное (F-309, F-419).
    for (const made of ['gpt-isolation', 'gpt-solar', 'console', 'prototype-gpt', 'gpt-lunatic'])
      expect(of('codex', codex, made).capability, made).toBe('unknown');
    for (const made of ['gemini-prod-x', 'improved', 'gemini-3-profile', 'flashback'])
      expect(of('gemini', gemini, made).capability, made).toBe('unknown');
    // Настоящие имена семейства: в конце, в середине и целиком.
    expect(of('codex', codex, 'gpt-6.1-sol-mini').capability).toBe('strong');
    expect(of('codex', codex, 'astra').capability).toBe('frontier');
    expect(of('gemini', gemini, 'gemini-2.5-pro-preview').capability).toBe('strong');
    expect(of('gemini', gemini, 'gemini-3-flash-lite-preview').capability).toBe('light');
    expect(of('gemini', gemini, 'gemini-3-flash-preview').capability).toBe('standard');
    // Пол делегата и пол ревьюера больше не пропускают младшее семейство и выдуманное имя.
    for (const model of ['gpt-6-luna', 'gpt-6.1-terra', 'no-such-model']) {
      const got = of('codex', codex, model).capability;
      expect(meetsFloor(got, 'strong')).toBe(false);
      expect(canReview(got, 'strong')).toBe(false);
    }
    // Строка человека по-прежнему назначает класс любой названной модели.
    expect(
      capabilityOf({
        adapter: 'codex',
        routeId: 'codex-login',
        model: 'no-such-model',
        provider: codex,
        machine: [{ adapter: 'codex', model: 'no-such-model', capability: 'strong' }],
      }),
    ).toMatchObject({ capability: 'strong', source: 'machine' });
  });

  it('F-420: two family patterns of equal length that both match: the lower class wins, whatever the table order', () => {
    const names = [
      { pattern: '*aa*', capability: 'strong' as const },
      { pattern: '*bb*', capability: 'light' as const },
    ];
    for (const order of [names, [...names].reverse()])
      expect(
        capabilityOf({
          adapter: 'x',
          routeId: 'x-login',
          model: 'aabb',
          provider: { rungs: [], defaultCapability: 'strong', names: order },
        }).capability,
      ).toBe('light');
  });

  it('no provider facts and no declaration: unknown, source none, the reason says so', () => {
    const r = capabilityOf({ adapter: 'aider', routeId: 'x', model: 'm' });
    expect(r).toMatchObject({ capability: 'unknown', source: 'none' });
    expect(r.why.join('\n')).toContain('no class declared, unknown');
  });

  it('precedence: the route config beats the provider, the machine row (level 2) beats both, up or down', () => {
    expect(at('haiku', { route: { haiku: 'light' } })).toMatchObject({
      capability: 'light',
      source: 'route',
    });
    const up = at('haiku', { machine: [{ model: 'haiku', capability: 'frontier' }] });
    expect(up).toMatchObject({ capability: 'frontier', source: 'machine' });
    const down = at('opus', { machine: [{ model: '*', capability: 'light' }] });
    expect(down).toMatchObject({ capability: 'light', source: 'machine' });
    // Последняя подходящая строка человека побеждает.
    const last = at('opus', {
      machine: [
        { model: '*', capability: 'light' },
        { model: 'op*', capability: 'standard' },
      ],
    });
    expect(last.capability).toBe('standard');
  });

  it('a machine row bound to another adapter or route does not apply; a null model matches only "*"', () => {
    expect(
      at('opus', { machine: [{ adapter: 'codex', model: '*', capability: 'light' }] }).capability,
    ).toBe('frontier');
    expect(
      at('opus', { machine: [{ route: 'other', model: '*', capability: 'light' }] }).capability,
    ).toBe('frontier');
    expect(at(null, { machine: [{ model: 'opus', capability: 'light' }] }).capability).toBe(
      'strong',
    );
    expect(at(null, { machine: [{ model: '*', capability: 'light' }] }).capability).toBe('light');
  });

  it('a repo row (level 4) lowers a class; a raise is rejected and named, the class stays', () => {
    const lowered = at('opus', { repo: [{ model: 'opus', capability: 'standard' }] });
    expect(lowered).toMatchObject({ capability: 'standard', source: 'repo' });
    const raised = at('haiku', { repo: [{ model: 'haiku', capability: 'frontier' }] });
    expect(raised).toMatchObject({ capability: 'standard', source: 'provider' });
    expect(raised.why.join('\n')).toContain(
      'repo row haiku asks frontier above standard: rejected, repo files only lower a class',
    );
    // Строка того же класса — не подъём и не понижение: ни отказа, ни шага.
    const same = at('haiku', { repo: [{ model: 'haiku', capability: 'standard' }] });
    expect(same.why.join('\n')).not.toContain('rejected');
  });

  it('learned evidence only demotes: a lower class wins, a higher one is named and ignored', () => {
    expect(at('opus', { learned: 'strong' })).toMatchObject({
      capability: 'strong',
      source: 'learned',
    });
    const up = at('haiku', { learned: 'frontier' });
    expect(up.capability).toBe('standard');
    expect(up.why.join('\n')).toContain('measured evidence only demotes');
    expect(at('haiku', { learned: 'standard' }).why.join('\n')).not.toContain('demote');
    expect(at('haiku', { learned: null }).source).toBe('provider');
  });

  it('meetsFloor / canReview / effectiveFloor: unknown never passes a floor and never reviews', () => {
    expect(meetsFloor('strong', 'standard')).toBe(true);
    expect(meetsFloor('standard', 'strong')).toBe(false);
    expect(meetsFloor('unknown', 'light')).toBe(false);
    expect(canReview('frontier', 'strong')).toBe(true);
    expect(canReview('standard', 'strong')).toBe(false);
    expect(canReview('unknown', 'light')).toBe(false);
    expect(canReview('light', 'unknown')).toBe(true);
    expect(effectiveFloor('top', 'strong')).toBe('strong');
    // Верх неизвестен — пол не сжимается (F-104): названный остаётся, относительный — самый высокий.
    expect(effectiveFloor('top', 'unknown')).toBe('frontier');
    expect(effectiveFloor('strong', 'unknown')).toBe('strong');
    expect(effectiveFloor('frontier', 'standard')).toBe('standard');
    expect(effectiveFloor('light', 'frontier')).toBe('light');
  });

  it('adapter facts: an adapter whose CLI names no class is absent from the record', () => {
    const bare = { id: 'nope' } as CliAdapter;
    const facts = capabilitiesOf({
      all: () => [createClaudeAdapter(), createAiderAdapter(), bare],
    });
    expect(Object.keys(facts)).toEqual(['claude']);
    expect(facts['claude']?.rungs.length).toBeGreaterThan(0);
  });

  it('single reader: only this module ranks classes or reads rung classes; only the adapter of each CLI reads provider facts', () => {
    const src = fileURLToPath(new URL('../..', import.meta.url));
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        if (e.isDirectory()) return e.name === '__fixtures__' ? [] : walk(join(dir, e.name));
        return e.name.endsWith('.ts') && !e.name.endsWith('.test.ts') ? [join(dir, e.name)] : [];
      });
    const readers = (re: RegExp) =>
      walk(src)
        .filter((f) => re.test(readFileSync(f, 'utf8')))
        .map((f) => relative(src, f).replace(/\\/g, '/'))
        .sort();
    expect(readers(/capabilityRank\(|\brung\.capability\b|\.defaultCapability\b/)).toEqual([
      // Сравнивает два класса одной правки настроек (расширение прав), модели класс не выводит.
      'bootstrap/core-config/widen.ts',
      'economy/capability/capability.ts',
    ]);
    expect(readers(/capabilityFactsOf\b/)).toEqual([
      'adapters/claude/claude.ts',
      'adapters/codex/codex.ts',
      'adapters/gemini/gemini.ts',
      'adapters/goose/goose.ts',
      'adapters/kimi/kimi.ts',
      'adapters/opencode/opencode.ts',
      'adapters/qwen/qwen.ts',
    ]);
  });
});
