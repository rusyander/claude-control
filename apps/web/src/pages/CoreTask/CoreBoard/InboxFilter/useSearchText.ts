import { useEffect, useRef, useState } from 'react';
import { useDebouncedValue } from '@shared/hooks/use-debounced-value';
import { inboxSearchText } from '../../model/boardSearch';

/**
 * Текст поиска «Входящих»: поле держит его само, в адрес он уходит после паузы в наборе — каждая
 * буква иначе перерисовывала бы доску из трёхсот карточек. Снаружи (сброс, перезагрузка с адресом)
 * поле догоняет адрес; своё отправленное значение назад не принимает — буква, набранная за паузу,
 * не пропадает. Тот же приём, что у поиска кейсов (`useDeferredQuery`), без переезда того модуля.
 */
export function useSearchText(
  applied: string,
  apply: (value: string) => void,
): [string, (value: string) => void] {
  const [text, setText] = useState(applied);
  const debounced = useDebouncedValue(text);
  const sent = useRef(applied);
  const applyRef = useRef(apply);
  applyRef.current = apply;

  useEffect(() => {
    if (debounced === sent.current) return;
    sent.current = debounced;
    applyRef.current(debounced);
  }, [debounced]);

  useEffect(() => {
    // Адрес хранит текст обрезанным («Кнопка » → «Кнопка»): это эхо своего же значения, не
    // правка снаружи — иначе пробел, набранный перед паузой, пропадал бы из поля.
    if (applied === sent.current || applied === inboxSearchText(sent.current)) return;
    sent.current = applied;
    setText(applied);
  }, [applied]);

  return [text, setText];
}
