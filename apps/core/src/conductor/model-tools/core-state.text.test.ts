import { MODEL_TOOL_DESCRIPTIONS } from '@agentdeck/contracts/core/model-tools';
import { describe, expect, it } from 'vitest';

/**
 * Текст инструмента `core_state` называет то, что ответ несёт: `handOffsView` отдаёт
 * `parentEditsReverted` и `linkRefused` (F-133), а модель читает только описание инструмента.
 */
describe('the core_state tool text names every note a settled hand-off carries', () => {
  it('parentEditsReverted: redo the edits; linkRefused: paths left alone behind a link, writing there leaves the copy', () => {
    const text = MODEL_TOOL_DESCRIPTIONS.core_state;
    expect(text).toContain('parentEditsReverted');
    expect(text).toContain('linkRefused');
    expect(text).toMatch(/linkRefused:.{0,120}lead out of the copy through a link/s);
    expect(text).toMatch(/writing there leaves the copy/);
  });
});
