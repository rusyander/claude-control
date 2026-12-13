import { describe, expect, it } from 'vitest';
import type { ModelInfo } from '@agentdeck/contracts';
import { composerModels } from './composerModels';

const dated = (id: string, family: string, releaseDate: string): ModelInfo => ({
  id,
  name: id,
  family,
  vendor: 'anthropic',
  releaseDate,
});

/**
 * Модели в композере телефона — та же выборка, что в панели: только самая свежая
 * модель семейства. Раньше брались первые восемь записей каталога, и старые
 * версии вытесняли свежие.
 */
describe('модели композера телефона', () => {
  const catalog = [
    dated('claude-opus-4-8', 'claude-opus', '2026-03-10'),
    dated('claude-opus-5', 'claude-opus', '2026-06-01'),
    dated('claude-opus-5-5', 'claude-opus', '2026-10-21'),
    dated('claude-sonnet-5', 'claude-sonnet', '2026-07-01'),
    dated('claude-sonnet-5-5', 'claude-sonnet', '2026-10-21'),
  ];

  it('из семейства — только самая свежая модель', () => {
    expect(composerModels(catalog, '').map((model) => model.id)).toEqual([
      'claude-opus-5-5',
      'claude-sonnet-5-5',
    ]);
  });

  it('выбранная старая модель остаётся чипом', () => {
    expect(composerModels(catalog, 'claude-opus-4-8').map((model) => model.id)).toEqual([
      'claude-opus-4-8',
      'claude-opus-5-5',
      'claude-sonnet-5-5',
    ]);
  });

  it('чипов не больше восьми, но выбранная модель не срезается', () => {
    const many = Array.from({ length: 10 }, (_, index) =>
      dated(`m-${index}`, `family-${index}`, '2026-10-01'),
    );

    expect(composerModels(many, '')).toHaveLength(8);
    expect(composerModels(many, 'm-9').map((model) => model.id)).toContain('m-9');
  });

  it('пропавшая у контура модель чипом не становится', () => {
    const retired = { ...dated('claude-haiku-5-5', 'claude-haiku', '2026-10-21'), retired: true };

    expect(composerModels([retired], '')).toEqual([]);
  });
});
