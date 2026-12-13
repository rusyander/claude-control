import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import '@shared/config/i18n/instance';
import { ru } from '@shared/config/i18n/ru';
import { en } from '@shared/config/i18n/en';
import { useRunModelName, type RunModelNameInput } from './useRunModelName';

/**
 * Подпись ожидания «<модель> думает над ответом» (ревью W3-17a, M-F2): чат любого CLI теперь в
 * `/chat`, и разговор Qwen без выбранной модели подписывался моделью Claude по умолчанию —
 * «<модель Claude> думает», хотя пишет Qwen. План контура в этом рендере не приходит (запроса нет),
 * значит считается дорога без контура.
 */
function Caption(input: RunModelNameInput) {
  return <output>{useRunModelName(input)}</output>;
}

const caption = (input: RunModelNameInput): string =>
  renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <Caption {...input} />
    </QueryClientProvider>,
  ).replace(/<\/?output>/g, '');

describe('имя модели в подписи ожидания', () => {
  it('Claude без выбора — модель Claude по умолчанию', () => {
    expect(caption({ model: '' })).toBe('Модель по умолчанию');
    expect(caption({ model: '', cli: 'claude' })).toBe('Модель по умолчанию');
  });

  it('подписи модели Claude по умолчанию не называют версию', () => {
    // Умолчание CLI меняется с каждым поколением (15.11.2026 — Opus 5.5), а зашитая
    // в подпись версия молча врёт до следующей правки словаря.
    for (const label of [
      ru.chat.modelClaudeDefault,
      en.chat.modelClaudeDefault,
      ru.settings.chatModelAuto,
      en.settings.chatModelAuto,
    ])
      expect(label, label).not.toMatch(/\d/);
  });

  it('другой CLI без выбора — не модель Claude, а «Агент»', () => {
    expect(caption({ model: '', cli: 'qwen' })).toBe('Агент');
  });

  it('другой CLI с выбранной моделью — её имя', () => {
    expect(caption({ model: '', defaultModel: 'qwen3.8-max', cli: 'qwen' })).toBe('Qwen3.8-max');
  });
});
