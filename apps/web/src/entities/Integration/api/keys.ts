/**
 * Ключи кэша внешних интеграций.
 *
 * Список коннекторов адресуется одним ключом: сервер отдаёт их все вместе. Привязки — ПУТЁМ проекта, как и всё в тестах: один и тот же проект
 * открывают из чата, из реестра и с телефона, и путь — единственное, что
 * делает эти входы одним кэшем.
 *
 * Поиск по Jira и Confluence кэшируется по запросу: человек листает результаты
 * туда-обратно, и повторять чужой сетевой вызов на каждый рендер незачем.
 */
const ROOT = 'integrations';

export const integrationKeys = {
  root: [ROOT],
  list: [ROOT, 'list'],
  // Под общим корнем: перенос и любая правка карточки сбрасывают и находки —
  // «уже подключено» у них считается от сохранённого.
  discover: [ROOT, 'discover'],
  links: (path: string | undefined) => [ROOT, 'links', path ?? ''],
  telegramAnswers: [ROOT, 'telegram', 'answers'],
  telegramConnect: [ROOT, 'telegram', 'connect'],
  jiraProjects: [ROOT, 'jira', 'projects'],
  // Под общим корнем: правка подключения в Настройках сбрасывает и полосу окна источников.
  connections: [ROOT, 'connections'],
  catalog: (kind: string, connId: string, catalog: string, q: string, projects: string) => [
    ROOT,
    'catalog',
    kind,
    connId,
    catalog,
    q,
    projects,
  ],
  jiraSearch: (query: string) => [ROOT, 'jira', 'search', query],
  confluenceSearch: (query: string) => [ROOT, 'confluence', 'search', query],
};
