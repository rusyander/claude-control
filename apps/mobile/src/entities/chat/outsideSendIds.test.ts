import { describe, expect, it } from 'vitest';
import { createOutsideSendIds } from './outsideSendIds';

describe('метки сообщений в сессию вне панели', () => {
  const counter = () => {
    let n = 0;
    return () => `id-${(n += 1)}`;
  };

  it('тот же текст после отказа — с той же меткой', () => {
    const ids = createOutsideSendIds(counter());
    const first = ids.idFor('проверь тесты');
    expect(ids.idFor('проверь тесты')).toBe(first);
  });

  it('другой текст — новая метка, а возврат к прежнему не воскрешает старую', () => {
    const ids = createOutsideSendIds(counter());
    const first = ids.idFor('раз');
    const second = ids.idFor('два');
    expect(second).not.toBe(first);
    expect(ids.idFor('раз')).not.toBe(first);
  });

  it('принято — следующее сообщение с тем же текстом получает новую метку', () => {
    const ids = createOutsideSendIds(counter());
    const first = ids.idFor('да');
    ids.delivered();
    expect(ids.idFor('да')).not.toBe(first);
  });
});
