import { useState } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { MultiPick } from './multi-pick';
import type { MultiPickProps } from './multi-pick.types';

const TEXTS = {
  choose: 'Выбрать',
  search: 'Поиск',
  empty: 'Ничего не нашлось',
  loading: 'Загружаю…',
  retry: 'Повторить',
  none: 'Ничего не выбрано',
  add: (value: string) => `Добавить «${value}»`,
  remove: (label: string) => `Убрать «${label}»`,
};

const OPTIONS = [
  { value: 'PROJ', label: 'PROJ — Платформа' },
  { value: 'OPS', label: 'OPS — Эксплуатация' },
  { value: 'WEB', label: 'WEB — Сайт' },
];

/** Несколько пунктов из списка системы: чипы + список с поиском. */
const meta = {
  title: 'Формы/MultiPick',
  component: MultiPick,
  parameters: {
    docs: {
      description: {
        component:
          'Проекты, доски, метки из подключённой системы. Список приходит с сервера; ' +
          'обрезанный — с подписью и поиском на стороне системы; причина — с «Повторить».',
      },
    },
  },
  args: {
    label: 'Проекты',
    values: ['PROJ'],
    onChange: () => undefined,
    options: OPTIONS,
    texts: TEXTS,
  },
} satisfies Meta<typeof MultiPick>;

export default meta;
type Story = StoryObj<typeof meta>;

function Live(props: MultiPickProps) {
  const [values, setValues] = useState<string[]>([...props.values]);
  return <MultiPick {...props} values={values} onChange={setValues} />;
}

export const Default: Story = { render: (args) => <Live {...args} /> };
export const FreeEntry: Story = {
  args: {
    label: 'Метки',
    values: [],
    options: [{ value: 'backend', label: 'backend' }],
    allowFree: true,
  },
  render: (args) => <Live {...args} />,
};
export const Problem: Story = {
  args: { problem: 'Нет доступа: ключ не принят', onRetry: () => undefined, options: [] },
};
export const Truncated: Story = { args: { truncated: 'Показаны не все — уточните поиск.' } };
export const Dimmed: Story = { args: { dimmed: 'Свой запрос заменяет выбор' } };
