/**
 * Разделы панели глазами агента: путь роутера веба и короткое английское
 * описание — модель читает его, выбирая, куда открыть страницу.
 *
 * Список ведётся руками, потому что сервер не может импортировать роутер веба
 * (это React и другой слой). Разойтись молча ему не дают: `sections.test.ts`
 * читает `apps/web/src/app/router/router.tsx` и краснеет на любом пути, который
 * есть там и отсутствует здесь, и наоборот.
 */
export interface PanelSection {
  route: string;
  title: string;
  description: string;
  /**
   * Ключи вкладок раздела — значение `focus` у open_page (веб кладёт его в
   * `?tab=`). Без них «открой настройки моделей» открывало общую вкладку.
   * Сверяются с вебом в `sections.test.ts`.
   */
  tabs?: readonly string[];
}

export const PANEL_SECTIONS: readonly PanelSection[] = [
  { route: '/', title: 'Overview', description: 'Summary of the whole configuration' },
  { route: '/search', title: 'Search', description: 'Search across rules, skills, hooks, MCP' },
  {
    route: '/groups',
    title: 'Groups',
    description:
      'Old address of groups; opens the group lanes of the core task board (/core?view=board&lane=group), ' +
      'one lane per core group with its tasks; open_page focus = core groupId highlights its lane. ' +
      'Old rule/skill/MCP groups are read-only: their «Path» is imported from the board («Импорт пунктов»)',
  },
  { route: '/history', title: 'History', description: 'Backups of edited files, restore' },
  {
    route: '/settings',
    title: 'Settings',
    description:
      'Panel settings by tab; open_page focus = tab key: general (theme, language), access (remote, token), ' +
      'phone (build/install the phone APK, questions from the computer to the phone), ' +
      'providers (active CLI), models (endpoint profiles, chat model), prompts, groups (group tasks run by the core), ' +
      'globalLayer (panel vs ~/.claude copies of one mechanism), ' +
      'integrations (tracker, messenger, webhook), spend, safety (backups, file watch), transfer',
    tabs: [
      'general',
      'access',
      'phone',
      'providers',
      'models',
      'prompts',
      'groups',
      'globalLayer',
      'integrations',
      'spend',
      'safety',
      'transfer',
    ],
  },
  { route: '/dlp', title: 'Data protection', description: 'Local DLP proxy and its rules' },
  {
    route: '/local-models',
    title: 'Local models',
    description: 'Models on this machine: runtime, downloads, benchmark, connection to CLIs',
  },
  {
    route: '/kit',
    title: 'Panel kit',
    description: 'Built-in skills, pipeline commands, rules and hooks; per-CLI kit mode',
  },
  { route: '/platform', title: 'Contour', description: 'Corporate model contours and gateway' },
  { route: '/compare', title: 'Compare CLIs', description: 'Side-by-side CLI provider comparison' },
  {
    route: '/portability',
    title: 'Environment passport',
    description: 'What one CLI actually has configured: items and named skips',
  },
  { route: '/help', title: 'Help', description: 'In-panel documentation' },
  { route: '/analytics', title: 'Analytics', description: 'Usage and cost from transcripts' },
  {
    route: '/chat',
    title: 'Chat',
    description:
      'CLI chats per project and their runs; open_page focus = chat id to open that chat',
  },
  {
    route: '/core',
    title: 'Core tasks',
    description:
      'Tasks of the execution core. Default view = board: columns inbox, queue, work, waiting, review, MR, ' +
      '«waiting for you» count, card window with only the allowed moves, closed tasks folded below; ' +
      '?view=list = task list; ?id=<taskId> = one task: step feed with reasons, journal, questions to the human. ' +
      'Inbox filter keys: inq, insource, inproject, intype, inlabel, inarea, inassignee, inauthor. ' +
      'Read the board with core_board; to move cards, core_board_prepare opens the board with the ' +
      'cards selected and the button armed (sel, prep) — the human presses it, you never move cards',
  },
  {
    route: '/core/launch',
    title: 'Launch a core task',
    description: 'Start a task in the core with an estimate first; MR review by link',
  },
  {
    route: '/core/scenarios',
    title: 'Core scenarios',
    description: 'Scenarios (presets) the core runs a task by, and their steps',
  },
  { route: '/rules', title: 'Rules', description: 'Rule files of the active CLI' },
  { route: '/claude-md', title: 'Global instructions', description: 'User-level CLAUDE.md' },
  { route: '/hooks', title: 'Hooks', description: 'CLI hooks' },
  { route: '/skills', title: 'Skills', description: 'CLI skills' },
  { route: '/commands', title: 'Commands', description: 'Slash commands' },
  { route: '/scripts', title: 'Scripts', description: 'Scripts under the config dir' },
  { route: '/plugins', title: 'Plugins', description: 'CLI plugins' },
  { route: '/mcp', title: 'MCP', description: 'MCP servers and their health' },
  { route: '/permissions', title: 'Permissions', description: 'Allow/deny permission rules' },
  { route: '/env', title: 'Environment', description: 'Environment variables of the CLI' },
  {
    route: '/projects',
    title: 'Projects',
    description:
      'Project registry and project configs; open_page focus = project id from list_projects (not a path)',
  },
  {
    route: '/tests',
    title: 'Testing',
    description:
      'QA workspace; open_page focus = tab key: library (cases, groups), plans, recorded (recorded browser walks: record, replay), runs, report, coverage',
    tabs: ['library', 'plans', 'recorded', 'runs', 'report', 'coverage'],
  },
];

/** Пути разделов кортежем — для `z.enum`: модель видит допустимые значения в схеме. */
export function sectionRoutes(): [string, ...string[]] {
  const [first, ...rest] = PANEL_SECTIONS.map((section) => section.route);
  if (first === undefined) throw new Error('PANEL_SECTIONS пуст');
  return [first, ...rest];
}
