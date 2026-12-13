import { describe, expect, it } from 'vitest';
import type { PanelPendingAction } from '@agentdeck/contracts/panel-agent';
import { splitRunFrames } from '../api/runStream';
import { sectionLabelKey } from './pageContext';
import { contourKeyAnchor } from './pageTarget';
import { withPending } from './pending';
import { contextProject } from './contextProject';
import { buildPageContext } from './buildPageContext';
import { mcpSecretAnchor } from './mcpSecretAnchor';
import { envSecretAnchor } from './envSecretAnchor';
import { endpointTokenAnchor } from './endpointTokenAnchor';
import { integrationSecretAnchor } from './integrationSecretAnchor';
import { dlpRuleAnchor } from './dlpRuleAnchor';
import { isSecretAnchor } from './isSecretAnchor';
import { pageNavigation } from './pageNavigation';
import { withoutPending } from './withoutPending';
import { initialDecision } from './initialDecision';

const pending = (id: string, summary = 's'): PanelPendingAction => ({
  id,
  name: 'create_project',
  risk: 'change',
  preview: { summary, fields: [] },
  createdAt: '2026-09-17T10:00:00.000Z',
  expiresAt: '2026-09-17T10:05:00.000Z',
});

describe('pageNavigation', () => {
  it('доска ядра: повторённый ключ фильтра — список значений, единичный — строка', () => {
    expect(
      pageNavigation({
        route:
          '/core?view=board&insource=jira&insource=gitlab&inassignee=none&sel=filtered&prep=queue',
      }),
    ).toEqual({
      to: '/core',
      search: {
        view: 'board',
        insource: ['jira', 'gitlab'],
        inassignee: 'none',
        sel: 'filtered',
        prep: 'queue',
      },
    });
  });

  it('переводит focus чата в id разговора, а не в якорь', () => {
    expect(pageNavigation({ route: '/chat', focus: 'abc' })).toEqual({
      to: '/chat',
      search: { id: 'abc' },
    });
  });

  it('право списка: ?show= докручивает виртуальный список, якорь подсвечивает строку', () => {
    expect(pageNavigation({ route: '/permissions', focus: 'allow:Read' })).toEqual({
      to: '/permissions',
      search: { show: 'allow:Read' },
      anchor: 'allow:Read',
    });
    expect(pageNavigation({ route: '/permissions' })).toEqual({ to: '/permissions', search: {} });
  });

  it('тесты: проект из адреса доезжает до страницы вместе с вкладкой', () => {
    expect(pageNavigation({ route: '/tests?project=C%3A%2Fwork%2Fapp', focus: 'library' })).toEqual(
      { to: '/tests', search: { project: 'C:/work/app', tab: 'library' } },
    );
  });

  it('режим композера из адреса чата уходит в composerMode, а не в search', () => {
    expect(pageNavigation({ route: '/chat?mode=deck', focus: 'abc' })).toEqual({
      to: '/chat',
      search: { id: 'abc' },
      composerMode: 'deck',
    });
    expect(pageNavigation({ route: '/chat?mode=image' })).toEqual({
      to: '/chat',
      search: {},
      composerMode: 'image',
    });
    // Чужое значение не заказывает режим и не доезжает до адреса страницы.
    expect(pageNavigation({ route: '/chat?mode=text', focus: 'abc' })).toEqual({
      to: '/chat',
      search: { id: 'abc' },
    });
  });

  it('переводит focus тестов и настроек во вкладку', () => {
    expect(pageNavigation({ route: '/tests', focus: 'report' }).search).toEqual({ tab: 'report' });
    expect(pageNavigation({ route: '/settings', focus: 'integration:webhook' })).toEqual({
      to: '/settings',
      search: { tab: 'integrations' },
      anchor: 'integration:webhook',
    });
    expect(isSecretAnchor('integration:webhook')).toBe(false);
    // «Открой проект X» открывало список без выбора: страница проектов читает `?id=`.
    expect(pageNavigation({ route: '/projects', focus: 'p-42' })).toEqual({
      to: '/projects',
      search: { id: 'p-42' },
    });
    expect(pageNavigation({ route: '/settings?x=1', focus: 'prompts' }).search).toEqual({
      x: '1',
      tab: 'prompts',
    });
  });

  it('ключ контура: мастер на шаге ключа и якорь поля', () => {
    const focus = contourKeyAnchor('qa-dev');
    expect(pageNavigation({ route: '/platform', focus })).toEqual({
      to: '/platform',
      search: { id: 'qa-dev', tab: 'key' },
      anchor: 'contour-key:qa-dev',
    });
  });

  it('секрет MCP: форма этого сервера на полях секретов и якорь поля', () => {
    const focus = mcpSecretAnchor('github');
    expect(pageNavigation({ route: '/mcp', focus })).toEqual({
      to: '/mcp',
      search: { id: 'github', tab: 'secret' },
      anchor: 'mcp-secret:github',
    });
    expect(isSecretAnchor(focus)).toBe(true);
    expect(isSecretAnchor(contourKeyAnchor('dev'))).toBe(true);
    expect(isSecretAnchor('github')).toBe(false);
  });

  it('секрет env: переменная по ключу на правку и якорь поля значения', () => {
    const focus = envSecretAnchor('GITHUB_TOKEN');
    expect(pageNavigation({ route: '/env', focus })).toEqual({
      to: '/env',
      search: { id: 'GITHUB_TOKEN', tab: 'secret' },
      anchor: 'env-secret:GITHUB_TOKEN',
    });
    expect(isSecretAnchor(focus)).toBe(true);
    // Обычный фокус env (ключ без префикса) — якорь, адрес не трогаем.
    expect(pageNavigation({ route: '/env', focus: 'MY_FLAG' })).toEqual({
      to: '/env',
      search: {},
      anchor: 'MY_FLAG',
    });
  });

  it('токен эндпоинта: вкладка моделей с профилем; токен интеграции: вкладка интеграций', () => {
    const endpoint = endpointTokenAnchor('ep-1');
    expect(pageNavigation({ route: '/settings', focus: endpoint })).toEqual({
      to: '/settings',
      search: { id: 'ep-1', tab: 'models' },
      anchor: 'endpoint-token:ep-1',
    });
    const integration = integrationSecretAnchor('jira');
    expect(pageNavigation({ route: '/settings', focus: integration })).toEqual({
      to: '/settings',
      search: { tab: 'integrations' },
      anchor: 'integration-secret:jira',
    });
    expect(isSecretAnchor(endpoint)).toBe(true);
    expect(isSecretAnchor(integration)).toBe(true);
    // Вкладка настроек словом — по-прежнему вкладка, не секрет.
    expect(isSecretAnchor('prompts')).toBe(false);
  });

  it('чат проекта: вкладка проекта, а не id разговора', () => {
    expect(pageNavigation({ route: '/chat', focus: 'project:p-42' })).toEqual({
      to: '/chat',
      search: {},
      project: 'p-42',
    });
  });

  it('прочие разделы: focus остаётся якорем, без focus якоря нет', () => {
    expect(pageNavigation({ route: '/hooks', focus: 'h1' })).toEqual({
      to: '/hooks',
      search: {},
      anchor: 'h1',
    });
    expect(pageNavigation({ route: '/platform' })).toEqual({ to: '/platform', search: {} });
  });

  // Ревью 28.09 F-79/F-80: вкладка бралась из памяти, и строка на другой вкладке
  // не находилась — подсветка молча не срабатывала.
  it('правило и скрипт открываются на «Все»: там есть любой элемент списка', () => {
    expect(pageNavigation({ route: '/rules', focus: 'r1' })).toEqual({
      to: '/rules',
      search: { tab: 'all' },
      anchor: 'r1',
    });
    expect(pageNavigation({ route: '/scripts', focus: 'hooks/x.mjs' })).toEqual({
      to: '/scripts',
      search: { tab: 'all' },
      anchor: 'hooks/x.mjs',
    });
    expect(pageNavigation({ route: '/rules' })).toEqual({ to: '/rules', search: {} });
  });

  it('правило DLP открывается на вкладке правил', () => {
    expect(pageNavigation({ route: '/dlp', focus: dlpRuleAnchor('r1') })).toEqual({
      to: '/dlp',
      search: { tab: 'rules' },
      anchor: 'dlp-rule:r1',
    });
    expect(pageNavigation({ route: '/dlp' })).toEqual({ to: '/dlp', search: {} });
  });

  it('группа: страница групп свёрнута в доску — полосы групп ядра, якорь — полоса группы (D13)', () => {
    expect(pageNavigation({ route: '/groups', focus: 'group-g1' })).toEqual({
      to: '/core',
      search: { view: 'board', lane: 'group' },
      anchor: 'group-g1',
    });
    expect(pageNavigation({ route: '/groups' })).toEqual({
      to: '/core',
      search: { view: 'board', lane: 'group' },
    });
  });
});

describe('pending', () => {
  it('новая карточка в конец, повтор id заменяет, решённая уходит', () => {
    const list = withPending(withPending(undefined, pending('a')), pending('b'));
    expect(list.map((item) => item.id)).toEqual(['a', 'b']);
    const replaced = withPending(list, pending('a', 'новый'));
    expect(replaced.map((item) => item.preview.summary)).toEqual(['новый', 's']);
    expect(withoutPending(replaced, 'a').map((item) => item.id)).toEqual(['b']);
  });

  it('опасное действие фокусирует «Отклонить»', () => {
    expect(initialDecision('danger')).toBe('reject');
    expect(initialDecision('change')).toBe('approve');
  });
});

describe('pageContext', () => {
  it('самый длинный префикс, корень только сам себе', () => {
    expect(sectionLabelKey('/')).toBe('nav.overview');
    expect(sectionLabelKey('/chat/123')).toBe('nav.chat');
    expect(sectionLabelKey('/nowhere')).toBeUndefined();
    // Ярлык «Группы» тоже ведёт на `/core`, но подпись страницы — её собственный пункт.
    expect(sectionLabelKey('/core')).toBe('nav.coreTasks');
  });

  it('адрес с запросом, пустые поля не уходят', () => {
    expect(buildPageContext({ pathname: '/settings', searchStr: '?tab=prompts' })).toEqual({
      route: '/settings?tab=prompts',
    });
    expect(
      buildPageContext({ pathname: '/', searchStr: '?', title: 'Обзор', projectPath: 'C:/w' }),
    ).toEqual({ route: '/', title: 'Обзор', projectPath: 'C:/w' });
  });
});

describe('splitRunFrames', () => {
  it('кадры, пинг и битый JSON пропущены, хвост сохранён', () => {
    const buffer =
      ': ping\n\n' +
      'data: {"kind":"text","text":"привет"}\n\n' +
      'data: {broken\n\n' +
      'data: {"kind":"done","reply":"при';
    const { events, rest } = splitRunFrames(buffer);
    expect(events).toEqual([{ kind: 'text', text: 'привет' }]);
    expect(rest).toBe('data: {"kind":"done","reply":"при');
  });
});

describe('проект в контексте агента', () => {
  it('на «Тестировании» — проект, выбранный в разделе, а не проект рабочей области', () => {
    // «Что упало в последнем прогоне» на /tests уходило без проекта раздела, и
    // агент отвечал про самый свежий прогон любого проекта.
    expect(contextProject('/tests', 'C:/work/a', 'C:/work/b')).toBe('C:/work/b');
    expect(contextProject('/tests/x', undefined, 'C:/work/b')).toBe('C:/work/b');
    expect(contextProject('/tests', 'C:/work/a', undefined)).toBe('C:/work/a');
    expect(contextProject('/rules', 'C:/work/a', 'C:/work/b')).toBe('C:/work/a');
    expect(contextProject('/testsuite', 'C:/work/a', 'C:/work/b')).toBe('C:/work/a');
  });
});
