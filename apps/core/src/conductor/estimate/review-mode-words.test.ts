import {
  isReviewMode,
  parseReviewModeTag,
  recogniseReviewMode,
  REVIEW_MODE_DEFAULT,
  REVIEW_MODE_MODELS,
  REVIEW_MODES,
  reviewModeLine,
  reviewModeTag,
} from '@agentdeck/contracts/review-mode';
import { describe, expect, it } from 'vitest';

/**
 * Слова режима ревью (D2): слово считается только рядом с «ревью», ё = е, основа с любым
 * окончанием, строгое > быстрое > «через Sonnet». Обе стороны: что должно узнаваться — узнаётся,
 * чего нет в тексте человека — не выдумывается.
 */

describe('review mode words', () => {
  it.each([
    ['сделай жёсткое ревью', 'strict', 'жёсткое'],
    ['сделай жесткое ревью', 'strict', 'жесткое'],
    ['Жёсткое РЕВЬЮ, пожалуйста', 'strict', 'Жёсткое'],
    ['нужно строгое ревью', 'strict', 'строгое'],
    ['отревьюй строго', 'strict', 'строго'],
    ['без строгого ревью не мержим', 'strict', 'строгого'],
    ['полное ревью ветки', 'strict', 'полное'],
    ['отревьюй полностью', 'strict', 'полностью'],
    ['тщательное ревью', 'strict', 'тщательное'],
    ['тщательно отревьюй правки', 'strict', 'тщательно'],
    ['отревьюй через Opus', 'strict', 'через Opus'],
    ['ревью через опус', 'strict', 'через опус'],
    ['быстрое ревью', 'fast', 'быстрое'],
    ['быстро отревьюй', 'fast', 'быстро'],
    ['поверхностное ревью', 'fast', 'поверхностное'],
    ['поверхностно отревьюй', 'fast', 'поверхностно'],
    ['ревью через Sonnet', 'mixed', 'через Sonnet'],
    ['отревьюй через соннет', 'mixed', 'через соннет'],
    ['strict review of the branch', 'strict', 'strict'],
    ['a thorough code review', 'strict', 'thorough'],
    ['full review please', 'strict', 'full'],
    ['a deep review', 'strict', 'deep'],
    ['review it on Opus', 'strict', 'on Opus'],
    ['quick review', 'fast', 'quick'],
    ['fast review', 'fast', 'fast'],
    ['shallow review', 'fast', 'shallow'],
    ['surface-level review', 'fast', 'surface-level'],
    ['reviewing via Sonnet', 'mixed', 'via Sonnet'],
  ])('%s → %s (%s)', (text, mode, word) => {
    expect(recogniseReviewMode(text)).toEqual({ mode, word });
  });

  it.each([
    ['сделай ревью'],
    ['отревьюй'],
    ['быстро сделай фичу'],
    ['строго по макету сверстай'],
    ['через Opus сделай фичу'],
    ['ревью Opus'],
    // Имя скилла не слово режима: «deep» здесь — часть «deep-review».
    ['запусти deep-review по ветке'],
    [''],
  ])('%s → no mode word', (text) => {
    expect(recogniseReviewMode(text)).toBeNull();
  });

  it('window: up to 4 words between counts, 5 and more do not', () => {
    expect(recogniseReviewMode('строгое а б в ревью')).toEqual({ mode: 'strict', word: 'строгое' });
    expect(recogniseReviewMode('ревью а б в строгое')).toEqual({ mode: 'strict', word: 'строгое' });
    expect(recogniseReviewMode('строгое а б в г ревью')).toBeNull();
    expect(recogniseReviewMode('строгое а б в г д е ревью')).toBeNull();
    expect(recogniseReviewMode('быстро сделай фичу, потом проверь тесты, потом ревью')).toBeNull();
  });

  it('priority: strict beats fast beats «через Sonnet», whatever the order', () => {
    expect(recogniseReviewMode('быстрое, но строгое ревью')).toEqual({
      mode: 'strict',
      word: 'строгое',
    });
    expect(recogniseReviewMode('строгое и быстрое ревью')).toEqual({
      mode: 'strict',
      word: 'строгое',
    });
    expect(recogniseReviewMode('ревью через Sonnet, быстрое')).toEqual({
      mode: 'fast',
      word: 'быстрое',
    });
    expect(recogniseReviewMode('быстрое ревью через Opus')).toEqual({
      mode: 'strict',
      word: 'через Opus',
    });
  });
});

describe('review mode models and the session line', () => {
  it('the model table is the skill table, literally', () => {
    expect(REVIEW_MODES).toEqual(['mixed', 'strict', 'fast']);
    expect(REVIEW_MODE_DEFAULT).toBe('mixed');
    expect(REVIEW_MODE_MODELS).toEqual({
      mixed: { lanes: 'sonnet', twin: 'opus', provers: 'opus', green: 'sonnet' },
      strict: { lanes: 'opus', twin: null, provers: 'opus', green: 'opus' },
      fast: { lanes: 'sonnet', twin: null, provers: 'opus', green: null },
    });
  });

  it.each(REVIEW_MODES.map((m) => [m]))('%s: the tag round-trips through the line', (mode) => {
    const line = reviewModeLine(mode);
    expect(line).toContain(reviewModeTag(mode));
    expect(parseReviewModeTag(line)).toEqual({ mode, ...REVIEW_MODE_MODELS[mode] });
  });

  it('tags are literal', () => {
    expect(reviewModeTag('mixed')).toBe(
      '[review-mode mixed lanes=sonnet twin=opus provers=opus green=sonnet]',
    );
    expect(reviewModeTag('strict')).toBe(
      '[review-mode strict lanes=opus twin=none provers=opus green=opus]',
    );
    expect(reviewModeTag('fast')).toBe(
      '[review-mode fast lanes=sonnet twin=none provers=opus green=none]',
    );
  });

  it('the line names the models in words', () => {
    expect(reviewModeLine('mixed')).toMatch(/lanes full depth, model 'sonnet'/);
    expect(reviewModeLine('mixed')).toMatch(/twin `plan … --twin`, Opus \(no model field\)/);
    expect(reviewModeLine('strict').replace(reviewModeTag('strict'), '')).not.toMatch(/sonnet/i);
    expect(reviewModeLine('strict')).toMatch(/no claims-lane twin/);
    expect(reviewModeLine('fast')).toMatch(/--preset breadth/);
    expect(reviewModeLine('fast')).toMatch(/one merge agent rates every finding, Opus/);
  });

  it('no tag → null; isReviewMode only knows the three', () => {
    expect(parseReviewModeTag('Review it as usual.')).toBeNull();
    expect(REVIEW_MODES.every(isReviewMode)).toBe(true);
    expect(isReviewMode('deep')).toBe(false);
    expect(isReviewMode(undefined)).toBe(false);
  });
});
