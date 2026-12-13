import { describe, expect, it } from 'vitest';
import { matchRouterId } from './model-id.ts';

/**
 * Имя модели у маршрутизатора llama-server (`model-id.ts`): сборка 11583 пишет метку размера
 * заглавными и ищет имя точно. Ядро берёт имя из списка, только когда оно однозначно; иначе —
 * имя запроса, и отказ называет сам маршрутизатор (как до правки, без догадки ядра).
 */

describe('matchRouterId — the router id for an asked model name', () => {
  it('an exact id wins even when a case variant is listed beside it', () => {
    expect(matchRouterId(['qwen3.8:27b', 'qwen3.8:27B'], 'qwen3.8:27b')).toBe('qwen3.8:27b');
    expect(matchRouterId(['qwen3.8:27B'], 'qwen3.8:27B')).toBe('qwen3.8:27B');
  });

  it('exactly one id equal ignoring case: that id (build 11583 renamed the tag)', () => {
    expect(matchRouterId(['gemma-4:E4B', 'qwen3.8:27B'], 'qwen3.8:27b')).toBe('qwen3.8:27B');
  });

  it('several case variants: ambiguous, no id — the asked name goes out as is', () => {
    expect(matchRouterId(['Qwen3.8:27B', 'qwen3.8:27B'], 'qwen3.8:27b')).toBeUndefined();
  });

  it('no match, or a name that differs by more than case (suffix, prefix): no id', () => {
    expect(matchRouterId([], 'qwen3.8:27b')).toBeUndefined();
    expect(matchRouterId(['qwen3.8:27B-q4_K_M'], 'qwen3.8:27b')).toBeUndefined();
    expect(matchRouterId(['qwen3.8'], 'qwen3.8:27b')).toBeUndefined();
  });
});
