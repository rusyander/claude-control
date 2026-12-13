import { describe, expect, it } from 'vitest';
import type { McpSourceRead } from '../../adapters/adapter.types.ts';
import { sessionMcp } from './mcp-list.ts';

/**
 * P199, граница MCP (этап 18, §3.4): сеанс делегата идёт на маршруте `local:own` тем же строгим
 * списком вида шага, что и сеанс D. Серверы человека, которых он для вида не выбрал, к делегату
 * не уходят: ни по умолчанию, ни «потому что маршрут свой». Список не зависит от маршрута, поэтому
 * делегат не получает больше D и не получает больше выбранного человеком.
 */

/** Серверы ядра и права идут в каждый сеанс; серверы человека — только выбранные. */
const CORE_SERVERS = ['agentdeck', 'agentdeck-permit'];
const stdio = (name: string) => ({ command: 'node', args: [`${name}.js`] });
const SOURCE: McpSourceRead = {
  servers: [
    { id: 'human-db', scope: 'user', file: 'u.json', entry: stdio('db') },
    { id: 'human-mail', scope: 'user', file: 'u.json', entry: stdio('mail') },
    { id: 'project-fs', scope: 'project', file: 'p.json', entry: stdio('fs') },
  ],
  unread: [],
};

describe('stage 18 P199: the MCP list of a delegate session is the strict per-kind list', () => {
  it('no pick for the step kind: no server of the human reaches the delegate route', () => {
    const got = sessionMcp('work', 'local:own', SOURCE, {});
    expect(got.human).toEqual({});
    expect(got.list?.servers).toEqual(CORE_SERVERS);
  });

  it('only the picked, offered server passes; an unoffered pick and a pick for another kind do not', () => {
    const got = sessionMcp('work', 'local:own', SOURCE, {
      work: ['human-db', 'never-offered'],
      review: ['human-mail'],
    });
    expect(Object.keys(got.human)).toEqual(['human-db']);
    expect(got.list?.servers).toEqual([...CORE_SERVERS, 'human-db']);
  });

  // F-223: `sessionMcp` пока не передаёт окно маршрута (`local: false`, `contextTokens: null`), поэтому
  // ветка локального маршрута `mcpListFor` этой дорогой недостижима и тест красным стать не может от
  // неё. Он закрепляет другое: id маршрута не входит в выбор серверов дорогой. Придёт `route.context`
  // — добавить случай локального маршрута с окном, где список сужается.
  it('the route id is no input of the list: delegate route and D route get the same servers and deny set while the road passes no route window', () => {
    const picks = { work: ['project-fs'] };
    const own = sessionMcp('work', 'local:own', SOURCE, picks);
    const d = sessionMcp('work', 'cli-login:claude', SOURCE, picks);
    expect(Object.keys(own.human)).toEqual(['project-fs']);
    expect(own.list?.servers).toEqual(d.list?.servers);
    expect(own.list?.deniedTools).toEqual(d.list?.deniedTools);
  });

  it('core tools of another step kind stay denied on the delegate route', () => {
    const got = sessionMcp('work', 'local:own', SOURCE, {});
    expect(got.list?.deniedTools).toContain('mcp__agentdeck__unit_diff');
    expect(got.list?.deniedTools).not.toContain('mcp__agentdeck__check');
  });
});
