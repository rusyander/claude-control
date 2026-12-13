import { claudeRunFacts } from '@agentdeck/providers/claude';
import { codexRunFacts } from '@agentdeck/providers/codex';
import { capabilityFactsOf } from '@agentdeck/providers/ladder';
import { CLI_RUN_FACTS, cliRunFacts } from '@agentdeck/providers/registry';
import { describe, expect, it } from 'vitest';
import { createClaudeAdapter } from './claude/claude.ts';
import { createCodexAdapter } from './codex/codex.ts';
import { createAdapterRegistry } from './index.ts';

/**
 * Классы способности ступеней модели (этап 18, P196) доходят от фактов запуска CLI до переходника:
 * общие сборщики `createSdkAdapter` и `createRpcAdapter` кладут `capability` в переходник, суд
 * экономии читает класс именно оттуда. Потеряй сборщик поле — ответ `capabilityOn` стал бы
 * `unknown` у каждого CLI, а пол ревьюера и делегирование молча отключились бы.
 */

/**
 * Переходники — те, что собирает реестр (`createAdapterRegistry`), а не список, вписанный в тест:
 * новый переходник с фактами способности без записи в тест не остаётся непроверенным (F-174).
 */
const ADAPTERS = createAdapterRegistry().all();

describe('adapter capability facts come from the CLI run facts', () => {
  it.each(ADAPTERS.map((adapter) => [adapter.id, adapter] as const))(
    '%s: the adapter carries exactly what the facts name',
    (id, adapter) => {
      const facts = cliRunFacts(id);
      expect(facts, `${id} has run facts in the registry`).toBeDefined();
      const expected = capabilityFactsOf(facts!);
      if (expected === undefined) expect(adapter).not.toHaveProperty('capability');
      else expect(adapter.capability).toEqual(expected);
    },
  );

  it('every CLI whose facts name a capability has an adapter in the registry that carries it', () => {
    const named = CLI_RUN_FACTS.filter((facts) => capabilityFactsOf(facts) !== undefined);
    expect(named.length).toBeGreaterThan(0);
    for (const facts of named) {
      expect(
        ADAPTERS.some((adapter) => adapter.id === facts.id),
        `${facts.id} names capability facts but has no adapter in the registry`,
      ).toBe(true);
    }
  });

  it('the control is not vacuous: an sdk CLI and an rpc CLI both name classes', () => {
    // Без этого проверка выше прошла бы и при «факты пусты у всех» — переносить было бы нечего.
    expect(capabilityFactsOf(claudeRunFacts)).toBeDefined();
    expect(capabilityFactsOf(codexRunFacts)).toBeDefined();
    expect(createClaudeAdapter().capability?.rungs.length).toBeGreaterThan(0);
    expect(createCodexAdapter().capability).toBeDefined();
  });
});
