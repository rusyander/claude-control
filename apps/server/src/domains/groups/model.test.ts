import { describe, expect, it } from 'vitest';
import type { ModelInfo } from '@agentdeck/contracts';
import { ASSIGNABLE_MODELS } from '@agentdeck/contracts/model-cascade';
import { getProvider } from '../../providers/registry.ts';
import { cheapModelFor } from './model.ts';

/**
 * @covers domains/groups/model.ts
 * @scenario служебный вызов группы на дешёвой ступени: у CLI с лестницей (Codex, Gemini) берётся
 *   новейшая модель младшего семейства из каталога, у Claude — младший алиас, у CLI без лестницы
 *   (Qwen) — ничего (вызов идёт настройкой самого CLI).
 */

const model = (id: string, family: string, releaseDate: string): ModelInfo => ({
  id,
  name: id,
  family,
  vendor: 'openai',
  releaseDate,
});

/** Каталог OpenAI в форме models.dev: семейства и даты выхода как на 15.11.2026. */
const CATALOG: ModelInfo[] = [
  model('gpt-5.6-luna', 'gpt-luna', '2026-07-09'),
  model('gpt-6-luna', 'gpt-luna', '2026-09-22'),
  model('gpt-6.1-sol', 'gpt-sol', '2026-09-29'),
  model('gpt-6-astra', 'gpt-astra', '2026-09-04'),
  // Снятое кодовое семейство прежней лестницы: выбираться больше не должно.
  model('gpt-5.3-codex-spark', 'gpt-codex-spark', '2026-02-05'),
];

describe('cheapModelFor — дешёвая модель служебного вызова группы', () => {
  it('Codex: новейшая модель младшего семейства лестницы (gpt-luna), не снятый codex-spark', () => {
    // Лестница Luna → Terra → Sol вернулась после живой пробы 16.11.2026 на каждой
    // ступени (packages/providers/src/codex.ts).
    expect(getProvider('codex').modelLadder).toEqual(['gpt-luna', 'gpt-terra', 'gpt-sol']);
    expect(cheapModelFor(getProvider('codex'), CATALOG)).toBe('gpt-6-luna');
  });

  it('Codex без младшего семейства в каталоге — undefined, а не модель наугад', () => {
    const noLuna = CATALOG.filter((entry) => entry.family !== 'gpt-luna');
    expect(cheapModelFor(getProvider('codex'), noLuna)).toBeUndefined();
  });

  it('Gemini: новейшая модель младшего семейства лестницы', () => {
    const gemini = [
      model('gemini-3.5-flash-lite', 'gemini-flash-lite', '2026-10-01'),
      model('gemini-3.8-flash', 'gemini-flash', '2026-10-20'),
    ];
    expect(cheapModelFor(getProvider('gemini'), gemini)).toBe('gemini-3.5-flash-lite');
    expect(cheapModelFor(getProvider('gemini'), gemini.slice(1))).toBeUndefined();
  });

  it('Claude — младший алиас без каталога', () => {
    expect(cheapModelFor(getProvider('claude'), [])).toBe(ASSIGNABLE_MODELS[0]);
    expect(ASSIGNABLE_MODELS[0]).toBe('haiku');
  });

  it('CLI без лестницы — undefined', () => {
    const qwen = getProvider('qwen');
    expect(qwen.modelLadder).toBeUndefined();
    expect(cheapModelFor(qwen, CATALOG)).toBeUndefined();
  });
});
