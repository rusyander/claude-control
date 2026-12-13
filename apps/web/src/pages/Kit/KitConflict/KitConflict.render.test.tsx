import { beforeAll, describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { KitItem } from '@agentdeck/contracts/kit';
import { i18n } from '@shared/config/i18n';
import { KitConflict } from './KitConflict';

/**
 * Одноимённый навык у человека и в наборе: пока выбора нет, а тексты разные, страница показывает
 * спор явно — «Нужен выбор», сравнение и два шага; выбор сделан или тексты совпали — спокойный
 * выбор победителя без тревожного блока.
 */

const item = (conflict: NonNullable<KitItem['conflict']>): KitItem =>
  ({ id: 'skills/read-before-edit/SKILL.md', conflict }) as KitItem;

const render = (value: KitItem): string =>
  renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <KitConflict item={value} globalDir="/home/u/.claude" onCompare={() => undefined} />
    </QueryClientProvider>,
  );

const USER_PATH = '/home/u/.claude/skills/read-before-edit/SKILL.md';

beforeAll(async () => {
  await i18n.changeLanguage('ru');
});

describe('спор одноимённого навыка на странице набора', () => {
  it('выбора нет, тексты разные — блок «Нужен выбор» с сравнением и двумя шагами', () => {
    const html = render(item({ userPath: USER_PATH, winner: 'user', chosen: false, same: false }));
    expect(html).toContain('Нужен выбор');
    expect(html).toContain('Сравнить: наш и ваш');
    expect(html).toContain('Оставить ваш');
    expect(html).toContain('Взять из набора');
    expect(html).not.toContain('<select');
  });

  it('выбор сделан — спокойный выбор победителя и сравнение, без блока «Нужен выбор»', () => {
    const html = render(item({ userPath: USER_PATH, winner: 'kit', chosen: true, same: false }));
    expect(html).not.toContain('Нужен выбор');
    expect(html).toContain('Сравнить: наш и ваш');
  });

  it('тексты совпадают — выбирать нечего: ни блока, ни сравнения', () => {
    const html = render(item({ userPath: USER_PATH, winner: 'user', chosen: false, same: true }));
    expect(html).not.toContain('Нужен выбор');
    expect(html).not.toContain('Сравнить');
  });

  it('у элемента нет двойника — пусто', () => {
    expect(render({ id: 'skills/x/SKILL.md' } as KitItem)).toBe('');
  });
});
