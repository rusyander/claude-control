import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { CORE_PERMIT_TOOL } from '@agentdeck/contracts/chat-handoff';
import { i18n } from '@shared/config/i18n';
import { PermissionCard } from './PermissionCard';

/**
 * Значок карточки прав (этап 10, G5): имя инструмента CLI — как есть, вопрос права задачи ядра —
 * человеческой подписью «Вопрос ядра» / «Core question» вместо служебного `core-permit`; текст
 * вопроса ядра — строкой, а не JSON с удвоенными обратными косыми.
 */

const noop = (): void => undefined;
const question = 'The step needs a grant to edit C:\\repo\\guarded\\a1.txt (Write)';
const core = { toolName: CORE_PERMIT_TOOL, input: { question }, toolUseId: 'ask-1' };
const bash = { toolName: 'Bash', input: { command: 'ls -la' }, toolUseId: 'tu-1' };

const badges = (html: string): string[] =>
  [...html.matchAll(/class="[^"]*questionBadge[^"]*">([^<]*)</g)].map((m) => m[1] ?? '');

describe('значок карточки прав: вопрос ядра подписан словами', () => {
  // Перед КАЖДЫМ тестом: английский тест ниже переключает язык, и в перемешанном порядке
  // (`--sequence.shuffle`) русский тест после него видел «Core question».
  beforeEach(async () => {
    await i18n.changeLanguage('ru');
  });
  afterAll(async () => {
    await i18n.changeLanguage('ru');
  });

  it('живая карточка: «Вопрос ядра» вместо core-permit, инструмент CLI — своим именем', () => {
    const html = renderToStaticMarkup(
      <PermissionCard permissions={[core, bash]} onDecide={noop} />,
    );
    expect(badges(html)).toEqual(['Вопрос ядра', 'Bash']);
    expect(html).not.toContain('core-permit');
    // Текст вопроса — строкой: путь с одной обратной косой, без обёртки JSON.
    expect(html).toContain('C:\\repo\\guarded\\a1.txt (Write)');
    expect(html).not.toContain('{&quot;question&quot;');
  });

  it('защита бэкенда: каждое попадание, папка, один запуск и вызов целиком без обрезки', () => {
    const call =
      'psql -h db.prod.internal -c "select 1"' +
      ' '.repeat(400) +
      '; psql -h db.prod.internal -c "drop table orders"';
    const guarded = {
      ...core,
      guard: {
        rule: 'prod-target' as const,
        match: 'db.prod.internal',
        hits: [
          { rule: 'prod-target' as const, match: 'db.prod.internal' },
          { rule: 'sql-drop' as const, match: 'drop table' },
          { rule: 'guard-config' as const, match: 'backend-guard.json' },
        ],
        call,
        cwd: 'C:\\infra\\staging',
      },
    };
    const html = renderToStaticMarkup(<PermissionCard permissions={[guarded]} onDecide={noop} />);
    expect(html).toContain('Защита бэкенда узнала в вызове:');
    expect(html).toContain('команда обращается к проду');
    expect(html).toContain('снос таблицы, базы или схемы');
    expect(html).toContain('вызов трогает настройки самой защиты');
    expect(html).toContain('C:\\infra\\staging');
    expect(html).toContain('откроет один запуск именно этого вызова');
    // Вызов целиком: хвост за 400 пробелами виден, блок прокручивается с клавиатуры.
    expect(html).toContain(call.replace(/"/g, '&quot;'));
    expect(html).toMatch(/<pre[^>]*tabindex="0"[^>]*aria-label="Вызов целиком"/);
  });

  it('N3 знак смены направления и невидимые в вызове — метками ⟨U+XXXX⟩: показ не переставлен, сырых знаков нет', () => {
    const cp = (n: number) => String.fromCodePoint(n);
    // RLO переставлял показ: человек читал «select 1 …», а исполнялся снос таблицы.
    const call = `psql -c "select 1 ${cp(0x202e)}sresu elbat pord${cp(0x202c)}"${cp(0x200b)}${cp(0x1b)}[2K`;
    const guarded = {
      ...core,
      guard: {
        rule: 'sql-drop' as const,
        match: `drop${cp(0x2066)} table`,
        hits: [{ rule: 'sql-drop' as const, match: `drop${cp(0x2066)} table` }],
        call,
        cwd: `C:\\infra${cp(0x202e)}`,
      },
    };
    const html = renderToStaticMarkup(<PermissionCard permissions={[guarded]} onDecide={noop} />);
    expect(html).toContain(
      'psql -c &quot;select 1 ⟨U+202E⟩sresu elbat pord⟨U+202C⟩&quot;⟨U+200B⟩⟨U+001B⟩[2K',
    );
    expect(html).toContain('drop⟨U+2066⟩ table');
    expect(html).toContain('C:\\infra⟨U+202E⟩');
    for (const raw of [0x202e, 0x202c, 0x200b, 0x1b, 0x2066]) expect(html).not.toContain(cp(raw));
    // Вход без защиты (сводка) — так же.
    const plain = { toolName: 'Bash', input: { command: `ls ${cp(0x202e)}x` }, toolUseId: 'tu-2' };
    const shown = renderToStaticMarkup(<PermissionCard permissions={[plain]} onDecide={noop} />);
    expect(shown).toContain('ls ⟨U+202E⟩x');
    // M2: знак вне BMP (Tag) и мягкий перенос — тоже меткой, не сырым знаком.
    const astral = {
      toolName: 'Bash',
      input: { command: `rm a${cp(0xe0041)}b${cp(0xad)}c` },
      toolUseId: 'tu-3',
    };
    const tagged = renderToStaticMarkup(<PermissionCard permissions={[astral]} onDecide={noop} />);
    expect(tagged).toContain('rm a⟨U+E0041⟩b⟨U+00AD⟩c');
    expect(tagged).not.toContain(cp(0xe0041));
  });

  it('английский интерфейс — «Core question»', async () => {
    await i18n.changeLanguage('en');
    const html = renderToStaticMarkup(<PermissionCard permissions={[core]} onDecide={noop} />);
    expect(badges(html)).toEqual(['Core question']);
  });
});
