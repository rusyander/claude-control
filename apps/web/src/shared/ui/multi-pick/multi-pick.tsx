import { useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Content, Portal, Root, Trigger } from '@radix-ui/react-popover';
import { Button } from '@shared/ui/button';
import { Icon } from '@shared/ui/icon';
import { Stack } from '@shared/ui/stack';
import { Typography } from '@shared/ui/typography';
import { filterOptions, freeCandidate, tabLeavesList, toggleValue } from './multi-pick.lib';
import styles from './multi-pick.module.scss';
import type { MultiPickProps } from './multi-pick.types';

const FREE = '\u0000free';

/**
 * Выбор нескольких пунктов из списка системы: чипы выбранного + всплывающий список с поиском.
 * Список — `listbox` с несколькими отметками: стрелки двигают пункт, Enter отмечает, Escape
 * закрывает и возвращает фокус на кнопку (так делает Radix). Состояния — загрузка, пусто, причина
 * с «Повторить», обрезка; свободный ввод — пунктом «добавить» из поиска.
 */
export function MultiPick({
  label,
  values,
  onChange,
  options,
  texts,
  hint,
  loading,
  problem,
  onRetry,
  truncated,
  allowFree,
  normalize,
  max,
  onOpenChange,
  onQueryChange,
  disabled,
  dimmed,
  name,
}: MultiPickProps) {
  const id = useId();
  const labelId = `${id}-label`;
  const hintId = `${id}-hint`;
  const listId = `${id}-list`;
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);

  const shown = useMemo(() => filterOptions(options, query), [options, query]);
  const free = allowFree ? freeCandidate(query, options, values, normalize) : null;
  const rows = free ? [...shown, { value: FREE, label: texts.add(free) }] : shown;
  const labelOf = (value: string) => options.find((o) => o.value === value)?.label ?? value;
  const atMax = max !== undefined && values.length >= max;

  const changeOpen = (next: boolean) => {
    setOpen(next);
    if (!next) {
      setQuery('');
      onQueryChange?.('');
    }
    setActive(0);
    onOpenChange?.(next);
  };
  const changeQuery = (next: string) => {
    setQuery(next);
    setActive(0);
    onQueryChange?.(next);
  };
  const pick = (value: string) => {
    if (value === FREE) {
      if (free) onChange(toggleValue(values, free, max));
      changeQuery('');
      return;
    }
    onChange(toggleValue(values, value, max));
  };
  const onKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActive((i) => Math.min(i + 1, rows.length - 1));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActive((i) => Math.max(i - 1, 0));
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const row = rows[active];
      if (row) pick(row.value);
    }
  };
  const onListKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Tab') return;
    const focusable = [
      ...event.currentTarget.querySelectorAll<HTMLElement>('input, button:not([disabled])'),
    ];
    const index = focusable.indexOf(document.activeElement as HTMLElement);
    if (!tabLeavesList(focusable.length, index, event.shiftKey)) return;
    event.preventDefault();
    // Фокус на кнопку выбора — сразу, до закрытия: возврат фокуса Radix приходит после размонтирования,
    // и быстрый следующий Tab из пустоты (body) уходил на сторожевой span за окном.
    triggerRef.current?.focus();
    changeOpen(false);
  };
  const optionId = (i: number) => `${id}-opt-${i}`;
  const described = [hint ? hintId : '', dimmed ? `${hintId}-dim` : ''].filter(Boolean).join(' ');

  return (
    <Stack
      gap="var(--spacing-2xs)"
      className={dimmed ? styles.dimmed : undefined}
      data-multi-pick={name}
    >
      <Typography variant="body-sm" weight="medium" as="span" id={labelId}>
        {label}
      </Typography>
      <div className={styles.row}>
        {values.length === 0 ? (
          <Typography variant="body-sm" color="subtle" as="span">
            {texts.none}
          </Typography>
        ) : (
          <ul className={styles.chips} aria-labelledby={labelId}>
            {values.map((value) => (
              <li key={value} className={styles.chip} data-multi-pick-chip={value}>
                <span className={styles.chipText}>{labelOf(value)}</span>
                <Button
                  variant="ghost"
                  size="sm"
                  iconOnly
                  icon={<Icon name="close" size={12} />}
                  className={styles.chipRemove}
                  aria-label={texts.remove(labelOf(value))}
                  disabled={disabled}
                  onClick={() => onChange(values.filter((v) => v !== value))}
                />
              </li>
            ))}
          </ul>
        )}
        <Root open={open} onOpenChange={changeOpen}>
          <Trigger asChild disabled={disabled} ref={triggerRef}>
            <Button
              variant="secondary"
              size="sm"
              leftIcon={<Icon name="plus" size={14} />}
              aria-describedby={described || undefined}
              aria-label={`${texts.choose}: ${label}`}
              data-multi-pick-open
            >
              {texts.choose}
            </Button>
          </Trigger>
          <Portal>
            <Content
              className={styles.popover}
              aria-label={label}
              align="start"
              sideOffset={6}
              collisionPadding={12}
              onKeyDown={onListKey}
            >
              <Stack gap="var(--spacing-xs)">
                <input
                  className={styles.search}
                  type="search"
                  value={query}
                  aria-label={texts.search}
                  placeholder={texts.search}
                  role="combobox"
                  aria-expanded
                  aria-controls={listId}
                  aria-autocomplete="list"
                  aria-activedescendant={rows[active] ? optionId(active) : undefined}
                  onChange={(event) => changeQuery(event.target.value)}
                  onKeyDown={onKey}
                  data-multi-pick-search
                />
                {problem ? (
                  <Stack gap="var(--spacing-2xs)" data-multi-pick-problem>
                    <Typography variant="body-sm" color="danger" as="p" role="alert">
                      {problem}
                    </Typography>
                    {onRetry && (
                      <Button variant="secondary" size="sm" onClick={onRetry}>
                        {texts.retry}
                      </Button>
                    )}
                  </Stack>
                ) : null}
                {loading ? (
                  <Typography variant="body-sm" color="subtle" as="p" data-multi-pick-loading>
                    {texts.loading}
                  </Typography>
                ) : null}
                {!loading && !problem && rows.length === 0 ? (
                  <Typography variant="body-sm" color="subtle" as="p" data-multi-pick-empty>
                    {texts.empty}
                  </Typography>
                ) : null}
                {rows.length > 0 && (
                  <ul
                    id={listId}
                    className={styles.list}
                    role="listbox"
                    aria-multiselectable="true"
                    aria-label={label}
                  >
                    {rows.map((row, i) => {
                      const selected = row.value !== FREE && values.includes(row.value);
                      const locked = !selected && atMax;
                      return (
                        <li
                          key={row.value}
                          id={optionId(i)}
                          role="option"
                          aria-selected={selected}
                          aria-disabled={locked || undefined}
                          className={styles.option}
                          data-active={i === active}
                          data-multi-pick-option={row.value === FREE ? 'free' : row.value}
                          onMouseEnter={() => setActive(i)}
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => !locked && pick(row.value)}
                        >
                          <span className={styles.check} aria-hidden="true">
                            {selected ? <Icon name="check" size={14} /> : null}
                          </span>
                          <span className={styles.optionText}>{row.label}</span>
                        </li>
                      );
                    })}
                  </ul>
                )}
                {truncated ? (
                  <Typography variant="caption" color="subtle" as="p" data-multi-pick-truncated>
                    {truncated}
                  </Typography>
                ) : null}
              </Stack>
            </Content>
          </Portal>
        </Root>
      </div>
      {hint && (
        <Typography variant="caption" color="subtle" as="p" id={hintId} className={styles.hint}>
          {hint}
        </Typography>
      )}
      {dimmed && (
        <Typography variant="caption" color="warning" as="p" id={`${hintId}-dim`}>
          {dimmed}
        </Typography>
      )}
    </Stack>
  );
}
